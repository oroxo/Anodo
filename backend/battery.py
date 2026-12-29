"""Monitor de batería de laptop (/sys/class/power_supply) y UPS (NUT / apcupsd)."""

from __future__ import annotations

import os
import re
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .db import SQLiteStore, now_iso
from .security import generate_id
from .telegram_bot import TelegramNotifier


def _read_text(path: Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError:
        return None


def _parse_num(raw: str | None) -> float | None:
    if raw is None:
        return None
    m = re.search(r"-?\d+(?:\.\d+)?", raw)
    return float(m.group(0)) if m else None


def read_system_uptime_seconds() -> int | None:
    """Lee el uptime real del sistema desde /proc/uptime."""
    raw = _read_text(Path("/proc/uptime"))
    if not raw:
        return None
    try:
        return max(0, int(float(raw.split()[0])))
    except (ValueError, IndexError):
        return None


def read_system_boot_id() -> str | None:
    """Lee el identificador único del arranque actual del kernel."""
    boot_id = _read_text(Path("/proc/sys/kernel/random/boot_id"))
    if boot_id:
        return boot_id.strip()
    return None


def format_duration_es(seconds: int | None) -> str:
    """Formatea segundos a texto legible (ej. 1d 2h 15m 10s)."""
    if seconds is None:
        return "desconocido"
    total = max(0, int(seconds))
    days, rem = divmod(total, 86400)
    hours, rem = divmod(rem, 3600)
    minutes, secs = divmod(rem, 60)
    parts: list[str] = []
    if days > 0:
        parts.append(f"{days}d")
    if hours > 0 or days > 0:
        parts.append(f"{hours}h")
    if minutes > 0 or hours > 0 or days > 0:
        parts.append(f"{minutes}m")
    parts.append(f"{secs}s")
    return " ".join(parts)


class BatteryMonitor:
    def __init__(
        self,
        store: SQLiteStore,
        telegram: TelegramNotifier,
        on_event: Callable[[dict[str, Any]], None],
    ) -> None:
        self.store = store
        self.telegram = telegram
        self.on_event = on_event
        self.upsc_available = False
        self.apcaccess_available = False
        self._last_poll = 0.0
        self._shutdown_issued = False
        self._latest: dict[str, Any] = self._empty_status()

    def set_capabilities(self, upsc_available: bool, apcaccess_available: bool) -> None:
        self.upsc_available = upsc_available
        self.apcaccess_available = apcaccess_available

    def _empty_status(self) -> dict[str, Any]:
        return {
            "detected": False,
            "source": "none",
            "deviceName": None,
            "model": None,
            "manufacturer": None,
            "percent": None,
            "state": "not_detected",
            "acOnline": None,
            "powerWatts": None,
            "voltageVolts": None,
            "estimatedMinutesLeft": None,
            "cycleCount": None,
            "technology": None,
            "checkedAt": now_iso(),
        }

    def _probe_sysfs(self) -> dict[str, Any] | None:
        base = Path("/sys/class/power_supply")
        if not base.exists():
            return None
        try:
            entries = sorted(base.iterdir())
        except OSError:
            return None

        ac_online: bool | None = None
        bat_dir: Path | None = None
        for entry in entries:
            t = (_read_text(entry / "type") or "").lower()
            if t == "mains":
                val = _read_text(entry / "online")
                if val is not None:
                    ac_online = val == "1"
            elif t == "battery" and bat_dir is None:
                bat_dir = entry

        if bat_dir is None:
            return None

        cap = _parse_num(_read_text(bat_dir / "capacity"))
        status_raw = (_read_text(bat_dir / "status") or "unknown").lower()
        if "discharg" in status_raw:
            state = "discharging"
            if ac_online is None:
                ac_online = False
        elif "charg" in status_raw:
            state = "charging"
            if ac_online is None:
                ac_online = True
        elif "full" in status_raw:
            state = "full"
            if ac_online is None:
                ac_online = True
        else:
            state = "ac_online" if ac_online else "unknown"

        power_uw = _parse_num(_read_text(bat_dir / "power_now"))
        volt_uv = _parse_num(_read_text(bat_dir / "voltage_now"))
        energy_now = _parse_num(_read_text(bat_dir / "energy_now"))
        est_min: int | None = None
        if state == "discharging" and power_uw and power_uw > 0 and energy_now and energy_now > 0:
            est_min = int(round((energy_now / power_uw) * 60))

        cycles = _parse_num(_read_text(bat_dir / "cycle_count"))
        return {
            "detected": True,
            "source": "sysfs",
            "deviceName": bat_dir.name,
            "model": _read_text(bat_dir / "model_name"),
            "manufacturer": _read_text(bat_dir / "manufacturer"),
            "percent": round(cap, 1) if cap is not None else None,
            "state": state,
            "acOnline": ac_online,
            "powerWatts": round(power_uw / 1_000_000, 1) if power_uw else None,
            "voltageVolts": round(volt_uv / 1_000_000, 2) if volt_uv else None,
            "estimatedMinutesLeft": est_min,
            "cycleCount": int(cycles) if cycles is not None else None,
            "technology": _read_text(bat_dir / "technology"),
            "checkedAt": now_iso(),
        }

    def _probe_nut(self) -> dict[str, Any] | None:
        if not self.upsc_available:
            return None
        target = (os.environ.get("NUT_UPS_NAME") or os.environ.get("UPS_NUT_NAME") or "").strip()
        try:
            if not target:
                lst = subprocess.run(
                    ["upsc", "-l"],
                    capture_output=True,
                    text=True,
                    timeout=3,
                    shell=False,
                    check=False,
                )
                lines = [l.strip() for l in lst.stdout.splitlines() if l.strip()]
                if not lines:
                    return None
                target = lines[0]
            if not re.match(r"^[a-zA-Z0-9._@:/-]{1,64}$", target):
                return None
            proc = subprocess.run(
                ["upsc", target],
                capture_output=True,
                text=True,
                timeout=3,
                shell=False,
                check=False,
            )
            if proc.returncode != 0:
                return None
            kv: dict[str, str] = {}
            for line in proc.stdout.splitlines():
                if ":" in line:
                    k, v = line.split(":", 1)
                    kv[k.strip()] = v.strip()
            status_raw = kv.get("ups.status", "").upper()
            on_battery = "OB" in status_raw.split()
            pct = _parse_num(kv.get("battery.charge"))
            runtime = _parse_num(kv.get("battery.runtime"))
            return {
                "detected": True,
                "source": "nut",
                "deviceName": target,
                "model": kv.get("ups.model") or kv.get("device.model"),
                "manufacturer": kv.get("ups.mfr") or kv.get("device.mfr"),
                "percent": round(pct, 1) if pct is not None else None,
                "state": "discharging" if on_battery else "ac_online",
                "acOnline": not on_battery,
                "powerWatts": _parse_num(kv.get("ups.realpower")),
                "voltageVolts": _parse_num(kv.get("battery.voltage")),
                "estimatedMinutesLeft": int(round(runtime / 60)) if runtime else None,
                "cycleCount": None,
                "technology": kv.get("battery.type"),
                "checkedAt": now_iso(),
            }
        except (OSError, subprocess.SubprocessError):
            return None

    def _probe_apcupsd(self) -> dict[str, Any] | None:
        if not self.apcaccess_available:
            return None
        try:
            proc = subprocess.run(
                ["apcaccess", "status"],
                capture_output=True,
                text=True,
                timeout=3,
                shell=False,
                check=False,
            )
            if proc.returncode != 0:
                return None
            kv: dict[str, str] = {}
            for line in proc.stdout.splitlines():
                if ":" in line:
                    k, v = line.split(":", 1)
                    kv[k.strip().upper()] = v.strip()
            status_raw = kv.get("STATUS", "").upper()
            on_battery = "ONBATT" in status_raw
            pct = _parse_num(kv.get("BCHARGE"))
            timeleft = _parse_num(kv.get("TIMELEFT"))
            return {
                "detected": True,
                "source": "apcupsd",
                "deviceName": kv.get("UPSNAME") or "apcupsd",
                "model": kv.get("MODEL"),
                "manufacturer": "APC",
                "percent": round(pct, 1) if pct is not None else None,
                "state": "discharging" if on_battery else "ac_online",
                "acOnline": not on_battery,
                "powerWatts": _parse_num(kv.get("LOADPCT")),
                "voltageVolts": _parse_num(kv.get("BATTV")),
                "estimatedMinutesLeft": int(round(timeleft)) if timeleft else None,
                "cycleCount": None,
                "technology": None,
                "checkedAt": now_iso(),
            }
        except (OSError, subprocess.SubprocessError):
            return None

    def poll(self, force: bool = False) -> dict[str, Any]:
        if not force and time.time() - self._last_poll < 2.0:
            return self._latest
        self._last_poll = time.time()

        status = self._probe_sysfs() or self._probe_nut() or self._probe_apcupsd() or self._empty_status()
        self._latest = status
        if not status["detected"]:
            return status

        on_battery = status["state"] == "discharging" or status["acOnline"] is False
        pct = status["percent"]
        active = self.store.get_setting("active_battery_session", None)
        rules = self.store.get_telegram()["rules"]

        critical_threshold = float(rules.get("batteryCriticalThresholdPercent", 10))
        if on_battery:
            if not active:
                uptime_sec = read_system_uptime_seconds()
                uptime_text = format_duration_es(uptime_sec)
                active = {
                    "id": generate_id("bat"),
                    "deviceName": status["deviceName"] or "bateria",
                    "source": status["source"],
                    "disconnectedAt": now_iso(),
                    "endedAt": None,
                    "startPercent": pct,
                    "endPercent": pct,
                    "minPercent": pct,
                    "durationSeconds": 0,
                    "criticalReachedAt": None,
                    "criticalDurationSeconds": None,
                    "uptimeAtDisconnectSeconds": uptime_sec,
                    "reason": "active",
                    "shutdownTriggered": False,
                }
                self.store.set_setting("active_battery_session", active)
                evt = self.store.add_event(
                    "warning",
                    "energia",
                    "sistema",
                    "Energía",
                    "Alimentación desconectada",
                    f"{active['deviceName']} operando en batería ({pct if pct is not None else '?'}%). Uptime: {uptime_text}.",
                )
                self.on_event(evt)
                if rules.get("alertOnPowerDisconnect", True):
                    self.telegram.enqueue_message(
                        f"Ánodo — Corte de energía detectado\n"
                        f"Equipo operando con batería ({active['deviceName']}, {pct if pct is not None else '?'}%).\n"
                        f"Uptime al momento del evento: {uptime_text}.",
                        cooldown_key="power_disconnect",
                    )
            else:
                started = datetime.fromisoformat(active["disconnectedAt"].replace("Z", "+00:00"))
                elapsed = max(0, int((datetime.now(timezone.utc) - started).total_seconds()))
                active["durationSeconds"] = elapsed
                active["endPercent"] = pct
                if pct is not None and (active.get("minPercent") is None or pct < active["minPercent"]):
                    active["minPercent"] = pct
                if pct is not None and pct <= critical_threshold and active.get("criticalReachedAt") is None:
                    active["criticalReachedAt"] = now_iso()
                    active["criticalDurationSeconds"] = elapsed
                self.store.set_setting("active_battery_session", active)

            if pct is not None and pct <= float(rules.get("batteryLowThresholdPercent", 20)):
                self.telegram.enqueue_message(
                    f"Ánodo — Batería baja ({pct:.0f}%)\nDispositivo: {status['deviceName']}.",
                    cooldown_key="battery_low",
                )

            if (
                pct is not None
                and pct <= critical_threshold
                and rules.get("autoShutdownOnCriticalBattery", False)
                and not self._shutdown_issued
            ):
                self._shutdown_issued = True
                started = datetime.fromisoformat(active["disconnectedAt"].replace("Z", "+00:00"))
                elapsed = max(0, int((datetime.now(timezone.utc) - started).total_seconds()))
                if active.get("criticalReachedAt") is None:
                    active["criticalReachedAt"] = now_iso()
                    active["criticalDurationSeconds"] = elapsed
                active["durationSeconds"] = int(active["criticalDurationSeconds"])
                active["endedAt"] = now_iso()
                active["reason"] = "low_battery_shutdown"
                active["shutdownTriggered"] = True
                self.store.set_setting("active_battery_session", None)
                self.store.add_battery_session(active)
                evt = self.store.add_event(
                    "critical",
                    "energia",
                    "sistema",
                    "Energía",
                    "Apagado automático por batería crítica",
                    f"Batería al {pct:.0f}% tras {format_duration_es(active['durationSeconds'])}. Enviando orden de apagado.",
                )
                self.on_event(evt)
                self.telegram.send_message(
                    f"Ánodo — APAGADO DE EMERGENCIA\n"
                    f"Batería crítica ({pct:.0f}%) tras {format_duration_es(active['durationSeconds'])}. "
                    "El servidor se está enviando a apagar ahora.",
                    force=True,
                )
                try:
                    subprocess.Popen(
                        ["shutdown", "-h", "now"],
                        shell=False,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                except OSError:
                    pass
        elif active:
            started = datetime.fromisoformat(active["disconnectedAt"].replace("Z", "+00:00"))
            total_elapsed = max(0, int((datetime.now(timezone.utc) - started).total_seconds()))
            active["endedAt"] = now_iso()
            active["endPercent"] = pct
            if active.get("criticalReachedAt") is not None and active.get("criticalDurationSeconds") is not None:
                active["durationSeconds"] = int(active["criticalDurationSeconds"])
                active["reason"] = "low_battery_shutdown"
            else:
                active["durationSeconds"] = total_elapsed
                active["reason"] = "power_restored"
            self.store.set_setting("active_battery_session", None)
            self.store.add_battery_session(active)
            self._shutdown_issued = False
            evt = self.store.add_event(
                "info",
                "energia",
                "sistema",
                "Energía",
                "Alimentación restaurada",
                f"Duración en batería: {format_duration_es(total_elapsed)}.",
            )
            self.on_event(evt)
            if rules.get("alertOnPowerDisconnect", True):
                self.telegram.enqueue_message(
                    f"Ánodo — Energía restaurada\nDuración en batería: {format_duration_es(total_elapsed)} ({pct if pct is not None else '?'}%).",
                    cooldown_key="power_restored",
                )

        return status

    def get_latest(self) -> dict[str, Any]:
        return self._latest

    def get_summary(self) -> dict[str, Any]:
        sessions = self.store.list_battery_sessions()
        active = self.store.get_setting("active_battery_session", None)
        critical_pct = float(
            self.store.get_telegram()["rules"].get("batteryCriticalThresholdPercent", 10)
        )
        # Las estadísticas de duración consideran únicamente descargas que llegaron a estado crítico
        critical_sessions: list[int] = []
        for s in sessions:
            reached_critical = (
                s.get("reason") == "low_battery_shutdown"
                or bool(s.get("shutdownTriggered"))
                or (s.get("criticalReachedAt") is not None)
                or (s.get("minPercent") is not None and float(s["minPercent"]) <= critical_pct)
            )
            if not reached_critical:
                continue
            raw_dur = s.get("criticalDurationSeconds")
            dur = int(raw_dur) if raw_dur is not None else int(s.get("durationSeconds") or 0)
            if dur > 0:
                critical_sessions.append(dur)
        return {
            "current": self._latest,
            "activeSession": active,
            "sessions": sessions,
            "totalCycles": len(critical_sessions),
            "avgDurationSeconds": (
                int(round(sum(critical_sessions) / len(critical_sessions)))
                if critical_sessions
                else 0
            ),
            "maxDurationSeconds": max(critical_sessions) if critical_sessions else 0,
            "lowBatteryShutdownCount": sum(1 for s in sessions if s.get("shutdownTriggered")),
        }
