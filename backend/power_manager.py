"""Gestión de perfiles de energía Linux y apagado controlado con aviso por Telegram."""

from __future__ import annotations

import os
import subprocess
import threading
from pathlib import Path
from typing import Any, Callable

from .battery import BatteryMonitor
from .db import SQLiteStore
from .telegram_bot import TelegramNotifier

VALID_PROFILES = ("power-saver", "balanced", "performance")

_TUNED_MAP = {
    "power-saver": "powersave",
    "balanced": "balanced",
    "performance": "throughput-performance",
}
_GOVERNOR_MAP = {
    "power-saver": "powersave",
    "balanced": "schedutil",
    "performance": "performance",
}


def map_profile_alias(raw: str) -> str | None:
    key = raw.strip().lower()
    if key in ("power-saver", "powersave", "ahorro", "eco", "bajo"):
        return "power-saver"
    if key in ("balanced", "equilibrado", "normal", "balanceado"):
        return "balanced"
    if key in ("performance", "rendimiento", "alto", "turbo"):
        return "performance"
    return None


class PowerManager:
    def __init__(
        self,
        store: SQLiteStore,
        battery: BatteryMonitor,
        telegram: TelegramNotifier,
        on_event: Callable[[dict[str, Any]], None],
    ) -> None:
        self.store = store
        self.battery = battery
        self.telegram = telegram
        self.on_event = on_event
        self.powerprofilesctl_available = False
        self.cpupower_available = False
        self.tuned_available = False

    def set_capabilities(
        self, powerprofilesctl: bool, cpupower: bool, tuned: bool
    ) -> None:
        self.powerprofilesctl_available = powerprofilesctl
        self.cpupower_available = cpupower
        self.tuned_available = tuned

    def _detect_governor(self) -> str | None:
        p = Path("/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor")
        try:
            return p.read_text(encoding="utf-8").strip() if p.exists() else None
        except OSError:
            return None

    def _detect_backend(self) -> str:
        if self.powerprofilesctl_available:
            return "powerprofilesctl"
        if self.tuned_available:
            return "tuned"
        if self.cpupower_available or self._detect_governor() is not None:
            return "cpufreq"
        return "none"

    def _get_current_profile(self, backend: str) -> tuple[str | None, str | None]:
        try:
            if backend == "powerprofilesctl":
                proc = subprocess.run(
                    ["powerprofilesctl", "get"],
                    capture_output=True,
                    text=True,
                    timeout=3,
                    shell=False,
                    check=False,
                )
                raw = proc.stdout.strip()
                return (raw if raw in VALID_PROFILES else None, raw or None)
            if backend == "tuned":
                proc = subprocess.run(
                    ["tuned-adm", "active"],
                    capture_output=True,
                    text=True,
                    timeout=3,
                    shell=False,
                    check=False,
                )
                raw = proc.stdout.strip().split(":")[-1].strip()
                mapped = (
                    "power-saver"
                    if "save" in raw
                    else "performance"
                    if "perf" in raw or "latency" in raw
                    else "balanced"
                )
                return (mapped, raw or None)
            if backend == "cpufreq":
                gov = self._detect_governor()
                if not gov:
                    return (None, None)
                mapped = (
                    "power-saver"
                    if gov == "powersave"
                    else "performance"
                    if gov == "performance"
                    else "balanced"
                )
                return (mapped, gov)
        except (OSError, subprocess.SubprocessError):
            pass
        return (None, None)

    def get_status(self) -> dict[str, Any]:
        backend = self._detect_backend()
        current, raw = self._get_current_profile(backend)
        rules = self.store.get_telegram()["rules"]
        is_root = hasattr(os, "getuid") and os.getuid() == 0
        return {
            "backend": backend,
            "canChangeProfile": backend != "none",
            "canShutdown": is_root,
            "currentProfile": current,
            "currentRaw": raw,
            "availableProfiles": list(VALID_PROFILES) if backend != "none" else [],
            "cpuGovernor": self._detect_governor(),
            "battery": self.battery.get_summary(),
            "rules": {
                "batteryLowThresholdPercent": rules.get("batteryLowThresholdPercent", 20),
                "batteryCriticalThresholdPercent": rules.get("batteryCriticalThresholdPercent", 10),
                "autoShutdownOnCriticalBattery": bool(
                    rules.get("autoShutdownOnCriticalBattery", False)
                ),
                "alertOnPowerDisconnect": bool(rules.get("alertOnPowerDisconnect", True)),
            },
        }

    def set_profile(self, profile: str, actor: str, actor_role: str) -> dict[str, Any]:
        if profile not in VALID_PROFILES:
            raise ValueError("Perfil de energía no válido.")
        backend = self._detect_backend()
        if backend == "none":
            raise RuntimeError(
                "No se detectó powerprofilesctl, tuned-adm ni cpufreq en este equipo."
            )
        if backend == "powerprofilesctl":
            proc = subprocess.run(
                ["powerprofilesctl", "set", profile],
                capture_output=True,
                text=True,
                timeout=5,
                shell=False,
                check=False,
            )
            if proc.returncode != 0:
                raise RuntimeError("No se pudo cambiar el perfil con powerprofilesctl.")
        elif backend == "tuned":
            target = _TUNED_MAP[profile]
            proc = subprocess.run(
                ["tuned-adm", "profile", target],
                capture_output=True,
                text=True,
                timeout=6,
                shell=False,
                check=False,
            )
            if proc.returncode != 0:
                raise RuntimeError("No se pudo cambiar el perfil con tuned-adm.")
        elif backend == "cpufreq":
            gov = _GOVERNOR_MAP[profile]
            if self.cpupower_available:
                proc = subprocess.run(
                    ["cpupower", "frequency-set", "-g", gov],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    shell=False,
                    check=False,
                )
                if proc.returncode != 0:
                    raise RuntimeError("No se pudo cambiar el gobernador con cpupower.")
            else:
                written = False
                for gov_file in Path("/sys/devices/system/cpu").glob(
                    "cpu[0-9]*/cpufreq/scaling_governor"
                ):
                    try:
                        gov_file.write_text(gov, encoding="utf-8")
                        written = True
                    except OSError:
                        pass
                if not written:
                    raise RuntimeError("Permisos insuficientes para ajustar scaling_governor.")

        evt = self.store.add_event(
            "info",
            "energia",
            actor,
            actor_role,
            f"Perfil de energía: {profile}",
            f"Aplicado mediante {backend}.",
        )
        self.on_event(evt)
        return self.get_status()

    def update_battery_settings(
        self, payload: dict[str, Any], actor: str, actor_role: str
    ) -> dict[str, Any]:
        cfg = self.store.get_telegram()
        rules = cfg["rules"]
        if isinstance(payload.get("batteryLowThresholdPercent"), (int, float)):
            rules["batteryLowThresholdPercent"] = int(
                max(5, min(60, round(payload["batteryLowThresholdPercent"])))
            )
        if isinstance(payload.get("batteryCriticalThresholdPercent"), (int, float)):
            rules["batteryCriticalThresholdPercent"] = int(
                max(2, min(40, round(payload["batteryCriticalThresholdPercent"])))
            )
        if rules["batteryCriticalThresholdPercent"] >= rules["batteryLowThresholdPercent"]:
            rules["batteryCriticalThresholdPercent"] = max(
                2, rules["batteryLowThresholdPercent"] - 1
            )
        if isinstance(payload.get("autoShutdownOnCriticalBattery"), bool):
            rules["autoShutdownOnCriticalBattery"] = payload["autoShutdownOnCriticalBattery"]
        if isinstance(payload.get("alertOnPowerDisconnect"), bool):
            rules["alertOnPowerDisconnect"] = payload["alertOnPowerDisconnect"]
        self.store.set_telegram(cfg)
        evt = self.store.add_event(
            "info",
            "energia",
            actor,
            actor_role,
            "Reglas de batería actualizadas",
            f"Baja: {rules['batteryLowThresholdPercent']}% · Crítica: {rules['batteryCriticalThresholdPercent']}% · Apagado auto: {'sí' if rules['autoShutdownOnCriticalBattery'] else 'no'}.",
        )
        self.on_event(evt)
        return self.get_status()

    def request_shutdown(self, actor: str, actor_role: str, reason: str) -> dict[str, Any]:
        evt = self.store.add_event(
            "critical",
            "energia",
            actor,
            actor_role,
            "Orden de apagado del servidor",
            reason,
        )
        self.on_event(evt)
        self.telegram.send_message(
            f"Ánodo — APAGADO DEL SERVIDOR\nSolicitado por: {actor} ({actor_role})\nMotivo: {reason}",
            force=True,
        )
        if hasattr(os, "getuid") and os.getuid() != 0:
            return {
                "ok": False,
                "message": "Notificación enviada por Telegram, pero el proceso no tiene privilegios root para apagar el equipo.",
            }

        def _do_shutdown() -> None:
            for cmd in (["shutdown", "-h", "now"], ["poweroff"], ["halt", "-p"]):
                try:
                    proc = subprocess.run(
                        cmd,
                        shell=False,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        check=False,
                    )
                    if proc.returncode == 0:
                        return
                except OSError:
                    continue

        timer = threading.Timer(1.0, _do_shutdown)
        timer.daemon = True
        timer.start()
        return {"ok": True, "message": "Apagado programado y notificación enviada por Telegram."}
