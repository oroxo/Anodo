"""Gestión de perfiles de energía Linux y apagado controlado con aviso por Telegram."""

from __future__ import annotations

import os
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .battery import (
    BatteryMonitor,
    format_duration_es,
    read_system_boot_id,
    read_system_uptime_seconds,
)
from .db import SQLiteStore, now_iso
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

    def _read_cpufreq_text(self, name: str) -> str | None:
        p = Path("/sys/devices/system/cpu/cpu0/cpufreq") / name
        try:
            if not p.exists():
                return None
            val = p.read_text(encoding="utf-8").strip()
            return val or None
        except OSError:
            return None

    def _read_cpufreq_mhz(self, name: str) -> int | None:
        raw = self._read_cpufreq_text(name)
        if not raw:
            return None
        try:
            return max(0, int(round(int(raw) / 1000.0)))
        except ValueError:
            return None

    def _detect_cpu_freq_info(self) -> dict[str, Any]:
        cpufreq_dir = Path("/sys/devices/system/cpu/cpu0/cpufreq")
        gov = self._read_cpufreq_text("scaling_governor")
        driver = self._read_cpufreq_text("scaling_driver")
        avail_raw = self._read_cpufreq_text("scaling_available_governors") or ""
        avail_govs = [g for g in avail_raw.split() if g]
        cur_mhz = self._read_cpufreq_mhz("scaling_cur_freq")
        min_mhz = self._read_cpufreq_mhz("scaling_min_freq")
        if min_mhz is None:
            min_mhz = self._read_cpufreq_mhz("cpuinfo_min_freq")
        max_mhz = self._read_cpufreq_mhz("scaling_max_freq")
        if max_mhz is None:
            max_mhz = self._read_cpufreq_mhz("cpuinfo_max_freq")

        supported = cpufreq_dir.is_dir() and bool(gov or driver)
        has_range = (
            min_mhz is not None and max_mhz is not None and max_mhz > min_mhz
        )
        can_switch_gov = len(avail_govs) > 1
        gov_path = cpufreq_dir / "scaling_governor"
        has_write_access = (
            os.access(gov_path, os.W_OK)
            or self.cpupower_available
            or (hasattr(os, "getuid") and os.getuid() == 0)
        )
        adjustable = bool(supported and (has_range or can_switch_gov) and has_write_access)
        return {
            "supported": supported,
            "adjustable": adjustable,
            "driver": driver,
            "currentMhz": cur_mhz,
            "minMhz": min_mhz,
            "maxMhz": max_mhz,
            "availableGovernors": avail_govs,
        }

    def _detect_governor(self) -> str | None:
        return self._read_cpufreq_text("scaling_governor")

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
                line = proc.stdout.strip()
                if not line or "no current active profile" in line.lower():
                    return (None, None)
                raw = line.split(":")[-1].strip()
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
        cpu_freq = self._detect_cpu_freq_info()
        return {
            "backend": backend,
            "canChangeProfile": backend != "none",
            "canShutdown": is_root,
            "currentProfile": current,
            "currentRaw": raw,
            "availableProfiles": list(VALID_PROFILES) if backend != "none" else [],
            "cpuGovernor": self._detect_governor(),
            "cpuFreq": cpu_freq,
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
            freq_info = self._detect_cpu_freq_info()
            gov = _GOVERNOR_MAP[profile]
            avail = freq_info.get("availableGovernors") or []
            if profile == "balanced" and avail and gov not in avail:
                for alt in ("ondemand", "conservative", "powersave"):
                    if alt in avail:
                        gov = alt
                        break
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

    def _current_boot_marker(self) -> tuple[str, float, int]:
        now_ts = time.time()
        uptime_sec = read_system_uptime_seconds() or 0
        boot_epoch = now_ts - uptime_sec
        boot_id = read_system_boot_id() or f"epoch-{int(boot_epoch // 60) * 60}"
        return boot_id, boot_epoch, uptime_sec

    def record_heartbeat(self, *, shutdown_requested: bool = False) -> None:
        boot_id, boot_epoch, _uptime_sec = self._current_boot_marker()
        now_ts = time.time()
        state: dict[str, Any] = {
            "bootId": boot_id,
            "bootAt": datetime.fromtimestamp(boot_epoch, tz=timezone.utc).isoformat(),
            "lastAliveEpoch": now_ts,
            "lastAliveAt": now_iso(),
        }
        if shutdown_requested:
            state["lastShutdownAt"] = now_iso()
        self.store.set_setting("machine_power_state", state)

    def notify_if_machine_booted(self, hostname: str | None = None) -> bool:
        """Envía alerta por Telegram cuando el host arranca de nuevo, incluyendo el tiempo apagado."""
        boot_id, boot_epoch, uptime_sec = self._current_boot_marker()
        prev = self.store.get_setting("machine_power_state", None)
        self.record_heartbeat()

        if not isinstance(prev, dict) or not prev.get("bootId"):
            return False
        if str(prev.get("bootId")) == boot_id:
            return False

        last_alive_epoch = prev.get("lastAliveEpoch")
        downtime_sec: int | None = None
        if isinstance(last_alive_epoch, (int, float)) and last_alive_epoch > 0:
            downtime_sec = max(0, int(boot_epoch - float(last_alive_epoch)))
        downtime_text = format_duration_es(downtime_sec)
        uptime_text = format_duration_es(uptime_sec)
        host_label = (hostname or "servidor").strip() or "servidor"

        evt = self.store.add_event(
            "info",
            "energia",
            "sistema",
            "Energía",
            "Servidor encendido",
            f"Host: {host_label}. Tiempo apagado: {downtime_text}. Uptime actual: {uptime_text}.",
        )
        self.on_event(evt)
        self.telegram.notify_event(
            "power",
            "Servidor encendido",
            f"Host: {host_label}\nTiempo que estuvo apagado: {downtime_text}\nUptime actual: {uptime_text}.",
            cooldown_key=f"boot_{boot_id}",
        )
        return True

    def request_shutdown(self, actor: str, actor_role: str, reason: str) -> dict[str, Any]:
        self.record_heartbeat(shutdown_requested=True)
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
