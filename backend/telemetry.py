"""Recolector ligero de métricas Linux (/proc, statvfs) y capacidades del host."""

from __future__ import annotations

import os
import platform
import shutil
import socket
import subprocess
import sys
import time
from collections import deque
from datetime import datetime
from typing import Any, Callable

from .security import can_read_shadow, command_exists, detect_libpam
from .service_control import detect_init_system

HISTORY_LIMIT = 60
VIRTUAL_FS = {
    "proc",
    "sysfs",
    "tmpfs",
    "devtmpfs",
    "devpts",
    "cgroup",
    "cgroup2",
    "overlay",
    "squashfs",
    "debugfs",
    "tracefs",
    "securityfs",
    "mqueue",
    "hugetlbfs",
    "fusectl",
    "pstore",
    "autofs",
    "nsfs",
    "efivarfs",
    "configfs",
    "binfmt_misc",
    "rpc_pipefs",
}


def _read_cpu_stat() -> tuple[tuple[int, int], list[tuple[int, int]]]:
    total = (0, 0)
    cores: list[tuple[int, int]] = []
    try:
        with open("/proc/stat", "r", encoding="utf-8") as f:
            for line in f:
                if not line.startswith("cpu"):
                    break
                parts = line.split()
                if len(parts) < 5:
                    continue
                nums = [int(x) for x in parts[1:]]
                idle = nums[3] + (nums[4] if len(nums) > 4 else 0)
                tot = sum(nums)
                if parts[0] == "cpu":
                    total = (tot, idle)
                else:
                    cores.append((tot, idle))
    except OSError:
        pass
    return total, cores


def _cpu_delta_percent(prev: tuple[int, int] | None, cur: tuple[int, int]) -> float:
    if prev is None:
        return 0.0
    dt = cur[0] - prev[0]
    di = cur[1] - prev[1]
    if dt <= 0:
        return 0.0
    return round(max(0.0, min(100.0, ((dt - di) / dt) * 100.0)), 1)


def _read_cpu_model() -> str:
    try:
        with open("/proc/cpuinfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("model name"):
                    return line.split(":", 1)[1].strip()
    except OSError:
        pass
    return platform.processor() or platform.machine() or "CPU Linux"


def _read_cpu_freq_mhz() -> float | None:
    freqs: list[float] = []
    cpu_root = "/sys/devices/system/cpu"
    if os.path.isdir(cpu_root):
        try:
            entries = sorted(os.listdir(cpu_root))
        except OSError:
            entries = []
        for entry in entries:
            if not (entry.startswith("cpu") and entry[3:].isdigit()):
                continue
            path = os.path.join(cpu_root, entry, "cpufreq", "scaling_cur_freq")
            raw = _read_text_file(path)
            if raw.isdigit():
                freqs.append(int(raw) / 1000.0)
    if freqs:
        return round(sum(freqs) / len(freqs), 1)

    cpuinfo_freqs: list[float] = []
    try:
        with open("/proc/cpuinfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("cpu MHz"):
                    try:
                        cpuinfo_freqs.append(float(line.split(":", 1)[1].strip()))
                    except (ValueError, IndexError):
                        continue
    except OSError:
        pass
    if cpuinfo_freqs:
        return round(sum(cpuinfo_freqs) / len(cpuinfo_freqs), 1)

    max_raw = _read_text_file("/sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq")
    if max_raw.isdigit():
        return round(int(max_raw) / 1000.0, 1)
    return None


def _read_memory() -> dict[str, Any]:
    vals: dict[str, int] = {}
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if ":" not in line:
                    continue
                k, v = line.split(":", 1)
                num = v.strip().split()[0]
                if num.isdigit():
                    vals[k.strip()] = int(num) * 1024
    except OSError:
        pass

    total = vals.get("MemTotal", 0)
    mem_free = vals.get("MemFree", vals.get("MemAvailable", 0))
    avail = vals.get("MemAvailable", mem_free)
    cached = vals.get("Cached", 0) + vals.get("Buffers", 0)
    used = max(0, total - avail)
    swap_total = vals.get("SwapTotal", 0)
    swap_free = vals.get("SwapFree", 0)
    swap_used = max(0, swap_total - swap_free)
    return {
        "totalBytes": total,
        "usedBytes": used,
        "availableBytes": avail,
        "freeBytes": mem_free,
        "cachedBytes": cached,
        "swapTotalBytes": swap_total,
        "swapUsedBytes": swap_used,
        "usagePercent": round((used / total) * 100.0, 1) if total > 0 else 0.0,
        "swapPercent": round((swap_used / swap_total) * 100.0, 1) if swap_total > 0 else 0.0,
    }


def _read_disks() -> list[dict[str, Any]]:
    seen_mounts: set[str] = set()
    disks: list[dict[str, Any]] = []
    try:
        with open("/proc/mounts", "r", encoding="utf-8") as f:
            for line in f:
                parts = line.split()
                if len(parts) < 3:
                    continue
                device, mount, fs_type = parts[0], parts[1], parts[2]
                if fs_type in VIRTUAL_FS or mount in seen_mounts:
                    continue
                if mount.startswith(("/proc", "/sys", "/dev", "/run")):
                    continue
                try:
                    usage = shutil.disk_usage(mount)
                except OSError:
                    continue
                if usage.total <= 0:
                    continue
                seen_mounts.add(mount)
                used = usage.total - usage.free
                disks.append(
                    {
                        "mount": mount,
                        "fsType": fs_type,
                        "device": device,
                        "totalBytes": usage.total,
                        "usedBytes": used,
                        "availableBytes": usage.free,
                        "usagePercent": round((used / usage.total) * 100.0, 1),
                    }
                )
    except OSError:
        pass

    if not disks:
        try:
            usage = shutil.disk_usage("/")
            used = usage.total - usage.free
            disks.append(
                {
                    "mount": "/",
                    "fsType": "unknown",
                    "device": "/",
                    "totalBytes": usage.total,
                    "usedBytes": used,
                    "availableBytes": usage.free,
                    "usagePercent": round((used / usage.total) * 100.0, 1)
                    if usage.total > 0
                    else 0.0,
                }
            )
        except OSError:
            pass
    return disks


def _read_uptime_seconds() -> int:
    try:
        with open("/proc/uptime", "r", encoding="utf-8") as f:
            return int(float(f.read().split()[0]))
    except (OSError, ValueError, IndexError):
        return 0


def _read_net_dev() -> dict[str, dict[str, int]]:
    stats: dict[str, dict[str, int]] = {}
    try:
        with open("/proc/net/dev", "r", encoding="utf-8") as f:
            for line in f:
                if ":" not in line:
                    continue
                iface, rest = line.split(":", 1)
                iface = iface.strip()
                if not iface or iface == "lo":
                    continue
                cols = rest.split()
                if len(cols) < 10:
                    continue
                try:
                    stats[iface] = {
                        "rxBytes": int(cols[0]),
                        "rxPackets": int(cols[1]),
                        "txBytes": int(cols[8]),
                        "txPackets": int(cols[9]),
                    }
                except ValueError:
                    continue
    except OSError:
        pass
    return stats


_PREFERRED_TEMP_TOKENS = (
    "package",
    "tctl",
    "tdie",
    "coretemp",
    "k10temp",
    "zenpower",
    "x86_pkg_temp",
    "cpu-thermal",
    "cpu_thermal",
    "soc-thermal",
    "soc_thermal",
    "core 0",
    "cpu",
    "soc",
)


def _read_text_file(path: str) -> str:
    try:
        with open(path, "r", encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def _parse_millidegrees(raw: str, *, allow_negative: bool = False) -> float | None:
    if not raw:
        return None
    try:
        val = float(raw)
    except ValueError:
        return None
    # Linux sysfs reports millidegrees Celsius; some rare drivers expose whole degrees.
    celsius = val / 1000.0 if abs(val) > 200 else val
    low = -40.0 if allow_negative else 0.0
    high = 150.0 if allow_negative else 200.0
    if celsius <= low or celsius >= high:
        return None
    return round(celsius, 1)


def _is_preferred_temp_sensor(reading: dict[str, Any]) -> bool:
    haystack = f"{reading.get('chip', '')} {reading.get('label', '')}".lower()
    return any(tok in haystack for tok in _PREFERRED_TEMP_TOKENS)


def _read_temperature() -> dict[str, Any]:
    checked_at = datetime.utcnow().isoformat() + "Z"
    readings: list[dict[str, Any]] = []

    hwmon_root = "/sys/class/hwmon"
    if os.path.isdir(hwmon_root):
        try:
            entries = sorted(os.listdir(hwmon_root))
        except OSError:
            entries = []
        for entry in entries:
            hw_dir = os.path.join(hwmon_root, entry)
            if not os.path.isdir(hw_dir):
                continue
            chip = _read_text_file(os.path.join(hw_dir, "name")) or entry
            try:
                files = sorted(os.listdir(hw_dir))
            except OSError:
                continue
            for fname in files:
                if not (fname.startswith("temp") and fname.endswith("_input")):
                    continue
                idx = fname[4:-6]
                if not idx.isdigit():
                    continue
                temp_c = _parse_millidegrees(
                    _read_text_file(os.path.join(hw_dir, fname)),
                    allow_negative=True,
                )
                if temp_c is None:
                    continue
                label = _read_text_file(os.path.join(hw_dir, f"temp{idx}_label"))
                if not label:
                    label = f"{chip} #{idx}"
                max_c = _parse_millidegrees(_read_text_file(os.path.join(hw_dir, f"temp{idx}_max")))
                crit_c = _parse_millidegrees(_read_text_file(os.path.join(hw_dir, f"temp{idx}_crit")))
                readings.append(
                    {
                        "label": label,
                        "chip": chip,
                        "source": "hwmon",
                        "celsius": temp_c,
                        "maxCelsius": max_c,
                        "criticalCelsius": crit_c,
                    }
                )

    if not readings:
        tz_root = "/sys/class/thermal"
        if os.path.isdir(tz_root):
            try:
                zones = sorted(os.listdir(tz_root))
            except OSError:
                zones = []
            for zone in zones:
                if not zone.startswith("thermal_zone"):
                    continue
                z_dir = os.path.join(tz_root, zone)
                if not os.path.isdir(z_dir):
                    continue
                temp_c = _parse_millidegrees(
                    _read_text_file(os.path.join(z_dir, "temp")),
                    allow_negative=True,
                )
                if temp_c is None:
                    continue
                zone_type = _read_text_file(os.path.join(z_dir, "type")) or zone
                max_c: float | None = None
                crit_c: float | None = None
                try:
                    z_files = sorted(os.listdir(z_dir))
                except OSError:
                    z_files = []
                for zf in z_files:
                    if not (zf.startswith("trip_point_") and zf.endswith("_type")):
                        continue
                    tp_idx = zf[len("trip_point_") : -len("_type")]
                    tp_type = _read_text_file(os.path.join(z_dir, zf)).lower()
                    tp_temp = _parse_millidegrees(
                        _read_text_file(os.path.join(z_dir, f"trip_point_{tp_idx}_temp"))
                    )
                    if tp_temp is None:
                        continue
                    if tp_type == "critical" and (crit_c is None or tp_temp < crit_c):
                        crit_c = tp_temp
                    elif tp_type in ("hot", "passive") and (max_c is None or tp_temp < max_c):
                        max_c = tp_temp
                readings.append(
                    {
                        "label": zone_type,
                        "chip": zone_type,
                        "source": "thermal_zone",
                        "celsius": temp_c,
                        "maxCelsius": max_c,
                        "criticalCelsius": crit_c,
                    }
                )

    if not readings:
        return {
            "detected": False,
            "source": "none",
            "sensorName": None,
            "celsius": None,
            "maxCelsius": None,
            "criticalCelsius": None,
            "sensors": [],
            "checkedAt": checked_at,
        }

    readings.sort(
        key=lambda r: (0 if _is_preferred_temp_sensor(r) else 1, -float(r["celsius"]))
    )
    primary = readings[0]
    return {
        "detected": True,
        "source": primary["source"],
        "sensorName": primary["label"],
        "celsius": primary["celsius"],
        "maxCelsius": primary["maxCelsius"],
        "criticalCelsius": primary["criticalCelsius"],
        "sensors": readings[:12],
        "checkedAt": checked_at,
    }


def _primary_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except OSError:
        return "127.0.0.1"


def list_os_users() -> list[dict[str, Any]]:
    users: list[dict[str, Any]] = []
    try:
        with open("/etc/passwd", "r", encoding="utf-8") as f:
            for line in f:
                parts = line.strip().split(":")
                if len(parts) < 7:
                    continue
                username, _, uid_s, gid_s, _, home, shell = parts[:7]
                try:
                    uid = int(uid_s)
                    gid = int(gid_s)
                except ValueError:
                    continue
                if "nologin" in shell or shell.endswith("/false"):
                    continue
                is_sys = uid != 0 and uid < 1000
                if is_sys:
                    continue
                users.append(
                    {
                        "username": username,
                        "uid": uid,
                        "gid": gid,
                        "homeDir": home,
                        "shell": shell,
                        "isSystemAccount": is_sys,
                    }
                )
    except OSError:
        pass
    return users


def get_suggested_os_user() -> str:
    for var in ("SUDO_USER", "USER", "LOGNAME"):
        val = os.environ.get(var, "").strip()
        if val and val != "root":
            return val
    return os.environ.get("USER", "admin") or "admin"


class TelemetryCollector:
    def __init__(self, fastapi_base_dir: str, file_browser_root: str, vault_base_dir: str) -> None:
        self._prev_total: tuple[int, int] | None = None
        self._prev_cores: list[tuple[int, int]] = []
        self._prev_net: dict[str, dict[str, int]] | None = None
        self._prev_net_mono: float | None = None
        self._history: deque[dict[str, Any]] = deque(maxlen=HISTORY_LIMIT)
        self._latest: dict[str, Any] | None = None
        self._battery_provider: Callable[[], dict[str, Any]] | None = None
        self._cpu_model = _read_cpu_model()
        self.encfs_path: str | None = None
        self.gocryptfs_path: str | None = None
        self.fusermount_path: str | None = None
        self.capabilities: dict[str, Any] = {
            "pythonPath": sys.executable,
            "pythonVersion": platform.python_version(),
            "systemctlAvailable": False,
            "initSystem": "none",
            "serviceManagerAvailable": False,
            "pamtesterAvailable": False,
            "libpamAvailable": False,
            "shadowReadable": False,
            "osAuthReady": False,
            "encfsAvailable": False,
            "gocryptfsAvailable": False,
            "fusermountAvailable": False,
            "upscAvailable": False,
            "apcaccessAvailable": False,
            "powerprofilesctlAvailable": False,
            "cpupowerAvailable": False,
            "tunedAvailable": False,
            "openvpnAvailable": False,
            "easyrsaAvailable": False,
            "fastapiBaseDir": fastapi_base_dir,
            "fileBrowserRoot": file_browser_root,
            "vaultBaseDir": vault_base_dir,
        }

    def set_battery_provider(self, provider: Callable[[], dict[str, Any]]) -> None:
        self._battery_provider = provider

    def init_capabilities(self) -> dict[str, Any]:
        python_path = command_exists("python3") or sys.executable
        python_ver = platform.python_version()
        if python_path:
            try:
                proc = subprocess.run(
                    [python_path, "--version"],
                    capture_output=True,
                    text=True,
                    timeout=3,
                    shell=False,
                    check=False,
                )
                raw = (proc.stdout or proc.stderr).strip()
                if raw:
                    python_ver = raw.replace("Python ", "")
            except (OSError, subprocess.SubprocessError):
                pass

        pamtester = command_exists("pamtester")
        libpam = detect_libpam()
        shadow = can_read_shadow()
        init_system, _init_bins = detect_init_system()
        service_mgr_ok = init_system in ("systemd", "sysvinit", "openrc")
        self.encfs_path = command_exists("encfs")
        self.gocryptfs_path = command_exists("gocryptfs")
        self.fusermount_path = command_exists("fusermount3") or command_exists("fusermount")

        self.capabilities.update(
            {
                "pythonPath": python_path,
                "pythonVersion": python_ver,
                "systemctlAvailable": service_mgr_ok,
                "initSystem": init_system,
                "serviceManagerAvailable": service_mgr_ok,
                "pamtesterAvailable": pamtester is not None,
                "libpamAvailable": libpam,
                "shadowReadable": shadow,
                "osAuthReady": bool(pamtester or (libpam and shadow)),
                "encfsAvailable": self.encfs_path is not None,
                "gocryptfsAvailable": self.gocryptfs_path is not None,
                "fusermountAvailable": self.fusermount_path is not None,
                "upscAvailable": command_exists("upsc") is not None,
                "apcaccessAvailable": command_exists("apcaccess") is not None,
                "powerprofilesctlAvailable": command_exists("powerprofilesctl") is not None,
                "cpupowerAvailable": command_exists("cpupower") is not None,
                "tunedAvailable": command_exists("tuned-adm") is not None,
                "openvpnAvailable": command_exists("openvpn") is not None,
                "easyrsaAvailable": command_exists("easyrsa") is not None,
            }
        )
        return self.capabilities

    def get_capabilities(self) -> dict[str, Any]:
        return self.capabilities

    def sample(self) -> dict[str, Any]:
        cur_total, cur_cores = _read_cpu_stat()
        usage_percent = _cpu_delta_percent(self._prev_total, cur_total)
        core_percents = [
            _cpu_delta_percent(self._prev_cores[i] if i < len(self._prev_cores) else None, c)
            for i, c in enumerate(cur_cores)
        ]
        self._prev_total = cur_total
        self._prev_cores = cur_cores

        try:
            load1, load5, load15 = os.getloadavg()
        except OSError:
            load1 = load5 = load15 = 0.0

        mem = _read_memory()
        disks = _read_disks()
        primary_disk = disks[0]["usagePercent"] if disks else 0.0
        battery = (
            self._battery_provider()
            if self._battery_provider
            else {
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
                "checkedAt": datetime.utcnow().isoformat() + "Z",
            }
        )

        temperature = _read_temperature()

        cur_net = _read_net_dev()
        now_mono = time.monotonic()
        dt = (
            max(0.05, now_mono - self._prev_net_mono)
            if self._prev_net_mono is not None
            else 0.0
        )
        net_interfaces: list[dict[str, Any]] = []
        total_rx = 0
        total_tx = 0
        total_rx_rate = 0.0
        total_tx_rate = 0.0
        for iface, cur_vals in cur_net.items():
            total_rx += cur_vals["rxBytes"]
            total_tx += cur_vals["txBytes"]
            rx_rate = 0.0
            tx_rate = 0.0
            if self._prev_net is not None and dt > 0 and iface in self._prev_net:
                prev_vals = self._prev_net[iface]
                drx = max(0, cur_vals["rxBytes"] - prev_vals["rxBytes"])
                dtx = max(0, cur_vals["txBytes"] - prev_vals["txBytes"])
                rx_rate = round(drx / dt, 1)
                tx_rate = round(dtx / dt, 1)
            total_rx_rate += rx_rate
            total_tx_rate += tx_rate
            net_interfaces.append(
                {
                    "name": iface,
                    "rxBytes": cur_vals["rxBytes"],
                    "txBytes": cur_vals["txBytes"],
                    "rxPackets": cur_vals["rxPackets"],
                    "txPackets": cur_vals["txPackets"],
                    "rxBytesPerSec": rx_rate,
                    "txBytesPerSec": tx_rate,
                }
            )
        net_interfaces.sort(
            key=lambda it: (
                -(it["rxBytesPerSec"] + it["txBytesPerSec"]),
                -(it["rxBytes"] + it["txBytes"]),
                it["name"],
            )
        )
        self._prev_net = cur_net
        self._prev_net_mono = now_mono
        network = {
            "rxBytesPerSec": round(total_rx_rate, 1),
            "txBytesPerSec": round(total_tx_rate, 1),
            "totalRxBytes": total_rx,
            "totalTxBytes": total_tx,
            "interfaces": net_interfaces,
        }

        now_ms = int(time.time() * 1000)
        label = datetime.now().strftime("%H:%M:%S")
        point = {
            "timestamp": now_ms,
            "label": label,
            "cpuPercent": usage_percent,
            "memoryPercent": mem["usagePercent"],
            "diskPercent": primary_disk,
            "load1m": round(load1, 2),
            "batteryPercent": battery.get("percent"),
            "temperatureCelsius": temperature.get("celsius") if temperature.get("detected") else None,
            "netRxBytesPerSec": network["rxBytesPerSec"],
            "netTxBytesPerSec": network["txBytesPerSec"],
        }
        self._history.append(point)

        snapshot = {
            "timestamp": now_ms,
            "cpu": {
                "usagePercent": usage_percent,
                "cores": core_percents,
                "model": self._cpu_model,
                "coreCount": max(1, len(cur_cores) or os.cpu_count() or 1),
                "freqMhz": _read_cpu_freq_mhz(),
                "loadAvg1m": round(load1, 2),
                "loadAvg5m": round(load5, 2),
                "loadAvg15m": round(load15, 2),
            },
            "memory": mem,
            "disks": disks,
            "primaryDiskPercent": primary_disk,
            "battery": battery,
            "temperature": temperature,
            "network": network,
            "host": {
                "hostname": socket.gethostname(),
                "platform": platform.system().lower(),
                "release": platform.release(),
                "arch": platform.machine(),
                "uptimeSeconds": _read_uptime_seconds(),
                "nodeVersion": f"Python {platform.python_version()} (FastAPI)",
                "pythonVersion": self.capabilities["pythonVersion"],
                "pythonPath": self.capabilities["pythonPath"],
                "systemctlAvailable": self.capabilities["systemctlAvailable"],
                "initSystem": self.capabilities.get("initSystem", "none"),
                "serviceManagerAvailable": self.capabilities.get("serviceManagerAvailable", False),
                "pamtesterAvailable": self.capabilities["pamtesterAvailable"],
                "fastapiBaseDir": self.capabilities["fastapiBaseDir"],
                "primaryIp": _primary_ip(),
            },
            "history": list(self._history),
        }
        self._latest = snapshot
        return snapshot

    def get_latest(self) -> dict[str, Any]:
        if self._latest is None:
            return self.sample()
        return self._latest
