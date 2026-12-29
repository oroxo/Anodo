"""Monitoreo remoto por SSH sin agente: aprovisionamiento automático con clave Ed25519,
telemetría de recursos, temperatura, tráfico de red y alertas individuales por equipo.
"""

from __future__ import annotations

import base64
import hashlib
import ipaddress
import logging
import os
import re
import shlex
import shutil
import stat
import subprocess
import tempfile
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

from .db import SQLiteStore, now_iso
from .security import generate_id, is_valid_username

try:
    import paramiko  # type: ignore

    PARAMIKO_AVAILABLE = True
except Exception:
    paramiko = None  # type: ignore
    PARAMIKO_AVAILABLE = False

HOST_HISTORY_LIMIT = 45
SSH_CONNECT_TIMEOUT = 8
SSH_EXEC_TIMEOUT = 10
ALLOWED_POLL_INTERVALS = (10, 15, 30, 60, 120, 300)
DB_LAST_SEEN_PERSIST_INTERVAL = 300.0
logger = logging.getLogger("anodo.remote_monitor")

_HOSTNAME_RE = re.compile(
    r"^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$"
)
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

# Script estático POSIX de solo lectura (no requiere instalar agente en el equipo remoto)
REMOTE_PROBE_SCRIPT = r"""
echo "===META==="
echo "HOSTNAME=$(hostname 2>/dev/null || uname -n)"
OS_PRETTY=""
if [ -r /etc/os-release ]; then
  OS_PRETTY=$(sed -n 's/^PRETTY_NAME=//p' /etc/os-release | head -n1 | tr -d '"')
fi
echo "OS=${OS_PRETTY:-$(uname -s)}"
echo "KERNEL=$(uname -r)"
echo "ARCH=$(uname -m)"
echo "UPTIME=$(cut -d' ' -f1 /proc/uptime 2>/dev/null || echo 0)"
echo "LOAD=$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null || echo '0 0 0')"
echo "CORES=$(nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo 2>/dev/null || echo 1)"
CPU_MODEL=$(sed -n 's/^model name[[:space:]]*:[[:space:]]*//p' /proc/cpuinfo 2>/dev/null | head -n1 || true)
if [ -z "$CPU_MODEL" ]; then
  CPU_MODEL=$(sed -n 's/^Hardware[[:space:]]*:[[:space:]]*//p' /proc/cpuinfo 2>/dev/null | head -n1 || true)
fi
echo "CPU_MODEL=$CPU_MODEL"
CPU_FREQ_KHZ_LIST=""
for _cf in /sys/devices/system/cpu/cpu*/cpufreq/scaling_cur_freq; do
  [ -r "$_cf" ] || continue
  _fv=$(cat "$_cf" 2>/dev/null || true)
  case "$_fv" in
    ''|*[!0-9]*) continue ;;
  esac
  CPU_FREQ_KHZ_LIST="$CPU_FREQ_KHZ_LIST $_fv"
done
if [ -n "$CPU_FREQ_KHZ_LIST" ]; then
  echo "CPU_FREQ_KHZ_LIST=$CPU_FREQ_KHZ_LIST"
else
  CPU_FREQ_MHZ=$(awk -F: '/^cpu MHz[ \t]*:/ {s+=$2; c++} END {if (c>0) printf "%.1f", s/c}' /proc/cpuinfo 2>/dev/null || true)
  if [ -n "$CPU_FREQ_MHZ" ]; then
    echo "CPU_FREQ_MHZ=$CPU_FREQ_MHZ"
  elif [ -r /sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq ]; then
    echo "CPU_FREQ_KHZ_LIST=$(cat /sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq 2>/dev/null || true)"
  fi
fi

echo "===CPU==="
head -n1 /proc/stat 2>/dev/null || true

echo "===MEM==="
cat /proc/meminfo 2>/dev/null | grep -E '^(MemTotal|MemFree|MemAvailable|Buffers|Cached|SwapTotal|SwapFree):' || true

echo "===DISK==="
(df -P -k -x tmpfs -x devtmpfs -x squashfs -x overlay -x devpts -x sysfs -x proc -x cgroup -x cgroup2 -x fusectl -x efivarfs 2>/dev/null || df -P -k 2>/dev/null) | tail -n +2 | head -n 40 || true

echo "===BLOCK==="
if [ -d /sys/block ]; then
  for b in /sys/block/*; do
    [ -d "$b" ] || continue
    BNAME=$(basename "$b")
    case "$BNAME" in
      loop*|ram*|zram*|sr*) continue ;;
    esac
    BSIZE=$(cat "$b/size" 2>/dev/null || echo 0)
    case "$BSIZE" in
      ''|*[!0-9]*) continue ;;
    esac
    [ "$BSIZE" -gt 0 ] || continue
    BROT=$(cat "$b/queue/rotational" 2>/dev/null || echo "")
    BMOD=$(tr -d '\r\n|' < "$b/device/model" 2>/dev/null | sed 's/^[[:space:]]*//;s/[[:space:]]*$//' || true)
    printf 'BLK|%s|%s|%s|%s\n' "$BNAME" "$BSIZE" "$BROT" "$BMOD"
  done | head -n 32 || true
fi

echo "===NET==="
cat /proc/net/dev 2>/dev/null | tail -n +3 || true

echo "===TEMP==="
FOUND_TEMP=0
if [ -d /sys/class/hwmon ]; then
  for h in /sys/class/hwmon/hwmon*; do
    [ -d "$h" ] || continue
    CHIP=$(cat "$h/name" 2>/dev/null || basename "$h")
    for inp in "$h"/temp*_input; do
      [ -r "$inp" ] || continue
      VAL=$(cat "$inp" 2>/dev/null || true)
      [ -n "$VAL" ] || continue
      BASE="${inp%_input}"
      LBL=$(cat "${BASE}_label" 2>/dev/null || true)
      MAX=$(cat "${BASE}_max" 2>/dev/null || true)
      CRIT=$(cat "${BASE}_crit" 2>/dev/null || true)
      printf 'HWMON|%s|%s|%s|%s|%s\n' "$CHIP" "$LBL" "$VAL" "$MAX" "$CRIT"
      FOUND_TEMP=1
    done
  done
fi
if [ "$FOUND_TEMP" -eq 0 ] && [ -d /sys/class/thermal ]; then
  for z in /sys/class/thermal/thermal_zone*; do
    [ -d "$z" ] || continue
    VAL=$(cat "$z/temp" 2>/dev/null || true)
    [ -n "$VAL" ] || continue
    ZTYPE=$(cat "$z/type" 2>/dev/null || basename "$z")
    printf 'TZ|%s|%s|%s||\n' "$ZTYPE" "$ZTYPE" "$VAL"
    FOUND_TEMP=1
  done
fi
if [ "$FOUND_TEMP" -eq 0 ] && command -v sensors >/dev/null 2>&1; then
  sensors 2>/dev/null | grep -E '\+[0-9]+(\.[0-9]+)?°C' | head -n 12 | while IFS= read -r line; do
    printf 'SENSORS|%s\n' "$line"
  done
fi
echo "===END==="
"""

# Script estático para instalar la llave pública recibida por stdin y verificar sensores
REMOTE_SETUP_SCRIPT = r"""
set -eu
KEY=$(cat | tr -d '\r\n')
if [ -z "$KEY" ]; then
  echo "ERR=EMPTY_KEY"
  exit 1
fi
case "$KEY" in
  ssh-ed25519\ *) ;;
  *)
    echo "ERR=INVALID_KEY_TYPE"
    exit 1
    ;;
esac
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
touch "$HOME/.ssh/authorized_keys"
chmod 600 "$HOME/.ssh/authorized_keys"
if grep -Fqx "$KEY" "$HOME/.ssh/authorized_keys" 2>/dev/null; then
  echo "KEY_STATUS=already_present"
else
  printf '%s\n' "$KEY" >> "$HOME/.ssh/authorized_keys"
  echo "KEY_STATUS=installed"
fi

if [ "${ANODO_INSTALL_SENSORS:-0}" = "1" ] && ! command -v sensors >/dev/null 2>&1; then
  if [ "$(id -u)" -eq 0 ]; then
    if command -v apt-get >/dev/null 2>&1; then
      DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1 || true
      DEBIAN_FRONTEND=noninteractive apt-get install -y -qq lm-sensors >/dev/null 2>&1 || true
    elif command -v dnf >/dev/null 2>&1; then
      dnf install -y -q lm_sensors >/dev/null 2>&1 || true
    elif command -v apk >/dev/null 2>&1; then
      apk add --quiet lm-sensors >/dev/null 2>&1 || true
    fi
  elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
    if command -v apt-get >/dev/null 2>&1; then
      sudo -n apt-get install -y -qq lm-sensors >/dev/null 2>&1 || true
    elif command -v dnf >/dev/null 2>&1; then
      sudo -n dnf install -y -q lm_sensors >/dev/null 2>&1 || true
    elif command -v apk >/dev/null 2>&1; then
      sudo -n apk add --quiet lm-sensors >/dev/null 2>&1 || true
    fi
  fi
fi

HW_COUNT=$(ls /sys/class/hwmon/hwmon*/temp*_input 2>/dev/null | wc -l | tr -d ' ')
TZ_COUNT=$(ls /sys/class/thermal/thermal_zone*/temp 2>/dev/null | wc -l | tr -d ' ')
HAS_SENSORS=0
command -v sensors >/dev/null 2>&1 && HAS_SENSORS=1
echo "HW_COUNT=${HW_COUNT:-0}"
echo "TZ_COUNT=${TZ_COUNT:-0}"
echo "HAS_SENSORS=${HAS_SENSORS}"
echo "HOSTNAME=$(hostname 2>/dev/null || uname -n)"
OS_PRETTY=""
if [ -r /etc/os-release ]; then
  OS_PRETTY=$(sed -n 's/^PRETTY_NAME=//p' /etc/os-release | head -n1 | tr -d '"')
fi
echo "OS=${OS_PRETTY:-$(uname -s)}"
echo "OK=1"
"""


class HostKeyMismatchError(RuntimeError):
    """La clave pública SSH del equipo remoto cambió respecto a la fijada."""


def default_host_notifications() -> dict[str, Any]:
    return {
        "enabled": False,
        "notifyOffline": True,
        "notifyRecovery": True,
        "notifyHighCpu": False,
        "cpuThresholdPercent": 85,
        "notifyHighMemory": False,
        "memoryThresholdPercent": 85,
        "notifyHighDisk": False,
        "diskThresholdPercent": 90,
        "notifyHighTemperature": True,
        "temperatureThresholdCelsius": 80,
    }


def sanitize_notifications(
    raw: Any, base: dict[str, Any] | None = None
) -> dict[str, Any]:
    cfg = dict(default_host_notifications())
    if isinstance(base, dict):
        cfg.update(base)
    if not isinstance(raw, dict):
        return cfg
    for bk in (
        "enabled",
        "notifyOffline",
        "notifyRecovery",
        "notifyHighCpu",
        "notifyHighMemory",
        "notifyHighDisk",
        "notifyHighTemperature",
    ):
        if isinstance(raw.get(bk), bool):
            cfg[bk] = raw[bk]
    for ik, lo, hi in (
        ("cpuThresholdPercent", 20, 100),
        ("memoryThresholdPercent", 20, 100),
        ("diskThresholdPercent", 20, 100),
        ("temperatureThresholdCelsius", 40, 115),
    ):
        val = raw.get(ik)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            cfg[ik] = int(max(lo, min(hi, round(val))))
    return cfg


def validate_host_target(raw: str) -> str:
    clean = (raw or "").strip()
    if not clean or len(clean) > 253 or any(ch.isspace() for ch in clean):
        raise ValueError("La IP o nombre de equipo no es válido.")
    if clean.startswith("-"):
        raise ValueError("La IP o nombre de equipo no es válido.")
    try:
        ipaddress.ip_address(clean)
        return clean
    except ValueError:
        pass
    if not _HOSTNAME_RE.match(clean):
        raise ValueError("La IP o nombre de equipo contiene caracteres no permitidos.")
    return clean


def validate_port(raw: Any, default: int = 22) -> int:
    if raw is None or raw == "":
        return default
    if isinstance(raw, bool):
        raise ValueError("El puerto SSH debe ser un número entre 1 y 65535.")
    try:
        port = int(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError("El puerto SSH debe ser un número entre 1 y 65535.") from exc
    if port < 1 or port > 65535:
        raise ValueError("El puerto SSH debe estar entre 1 y 65535.")
    return port


def _parse_millidegrees(raw: str) -> float | None:
    raw = (raw or "").strip()
    if not raw:
        return None
    try:
        val = float(raw)
    except ValueError:
        return None
    celsius = val / 1000.0 if abs(val) > 200 else val
    if celsius <= -40.0 or celsius >= 150.0:
        return None
    return round(celsius, 1)


def _is_preferred_temp_sensor(reading: dict[str, Any]) -> bool:
    hay = f"{reading.get('chip', '')} {reading.get('label', '')}".lower()
    return any(tok in hay for tok in _PREFERRED_TEMP_TOKENS)


def _key_fingerprint_sha256(key_b64: str) -> str:
    try:
        raw = base64.b64decode(key_b64.encode("ascii"))
        digest = hashlib.sha256(raw).digest()
        return "SHA256:" + base64.b64encode(digest).decode("ascii").rstrip("=")
    except Exception:
        return "SHA256:unknown"


def _parse_probe_output(
    raw_output: str,
    prev_state: dict[str, Any] | None = None,
    now_mono: float | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Parsea la salida de REMOTE_PROBE_SCRIPT en métricas estructuradas + nuevo estado delta."""
    sections: dict[str, list[str]] = {}
    current: str | None = None
    for line in raw_output.splitlines():
        stripped = line.strip()
        if stripped.startswith("===") and stripped.endswith("==="):
            marker = stripped[3:-3]
            if marker == "END":
                current = None
            else:
                current = marker
                sections.setdefault(current, [])
            continue
        if current is not None and stripped:
            sections[current].append(stripped)

    # META
    meta: dict[str, str] = {}
    for line in sections.get("META", []):
        if "=" in line:
            k, v = line.split("=", 1)
            meta[k.strip()] = v.strip()

    try:
        uptime_sec = int(float(meta.get("UPTIME", "0")))
    except ValueError:
        uptime_sec = 0
    load_parts = meta.get("LOAD", "0 0 0").split()
    try:
        load1 = round(float(load_parts[0]), 2) if len(load_parts) > 0 else 0.0
        load5 = round(float(load_parts[1]), 2) if len(load_parts) > 1 else 0.0
        load15 = round(float(load_parts[2]), 2) if len(load_parts) > 2 else 0.0
    except ValueError:
        load1 = load5 = load15 = 0.0
    try:
        cores = max(1, int(meta.get("CORES", "1")))
    except ValueError:
        cores = 1

    # CPU
    cpu_tot = 0
    cpu_idle = 0
    cpu_lines = sections.get("CPU", [])
    if cpu_lines:
        parts = cpu_lines[0].split()
        if len(parts) >= 5 and parts[0].startswith("cpu"):
            try:
                nums = [int(x) for x in parts[1:]]
                cpu_idle = nums[3] + (nums[4] if len(nums) > 4 else 0)
                cpu_tot = sum(nums)
            except ValueError:
                pass
    cpu_pct = 0.0
    if prev_state and isinstance(prev_state.get("cpu"), tuple) and cpu_tot > 0:
        pt, pi = prev_state["cpu"]
        dt = cpu_tot - pt
        di = cpu_idle - pi
        if dt > 0:
            cpu_pct = round(max(0.0, min(100.0, ((dt - di) / dt) * 100.0)), 1)

    # CPU FREQ (MHz)
    cpu_freq_mhz: float | None = None
    freq_khz_raw = meta.get("CPU_FREQ_KHZ_LIST", "").split()
    freq_vals = [int(tok) / 1000.0 for tok in freq_khz_raw if tok.isdigit()]
    if freq_vals:
        cpu_freq_mhz = round(sum(freq_vals) / len(freq_vals), 1)
    else:
        raw_mhz = meta.get("CPU_FREQ_MHZ", "").strip()
        if raw_mhz:
            try:
                parsed_mhz = float(raw_mhz)
                if parsed_mhz > 0:
                    cpu_freq_mhz = round(parsed_mhz, 1)
            except ValueError:
                cpu_freq_mhz = None

    # MEM
    mem_vals: dict[str, int] = {}
    for line in sections.get("MEM", []):
        if ":" not in line:
            continue
        k, v = line.split(":", 1)
        tok = v.strip().split()
        if tok and tok[0].isdigit():
            mem_vals[k.strip()] = int(tok[0]) * 1024
    mem_total = mem_vals.get("MemTotal", 0)
    mem_free = mem_vals.get("MemFree", mem_vals.get("MemAvailable", 0))
    mem_avail = mem_vals.get("MemAvailable", mem_free)
    mem_cached = mem_vals.get("Cached", 0) + mem_vals.get("Buffers", 0)
    mem_used = max(0, mem_total - mem_avail)
    swap_total = mem_vals.get("SwapTotal", 0)
    swap_free = mem_vals.get("SwapFree", 0)
    swap_used = max(0, swap_total - swap_free)

    # DISK
    disks: list[dict[str, Any]] = []
    seen_mounts: set[str] = set()
    for line in sections.get("DISK", []):
        parts = line.split()
        if len(parts) < 6:
            continue
        device = parts[0]
        mount = parts[5]
        if mount in seen_mounts or mount.startswith(("/proc", "/sys", "/dev", "/run")):
            continue
        try:
            total_b = int(parts[1]) * 1024
            used_b = int(parts[2]) * 1024
            avail_b = int(parts[3]) * 1024
        except ValueError:
            continue
        if total_b <= 0:
            continue
        seen_mounts.add(mount)
        disks.append(
            {
                "device": device,
                "mount": mount,
                "fsType": "",
                "totalBytes": total_b,
                "usedBytes": used_b,
                "availableBytes": avail_b,
                "usagePercent": round((used_b / total_b) * 100.0, 1),
            }
        )
    disks.sort(key=lambda d: (0 if d["mount"] == "/" else 1, -d["totalBytes"]))
    primary_disk_pct = disks[0]["usagePercent"] if disks else 0.0

    # BLOCK (discos físicos)
    block_disks: list[dict[str, Any]] = []
    for line in sections.get("BLOCK", []):
        if not line.startswith("BLK|"):
            continue
        parts = line.split("|", 4)
        if len(parts) < 5:
            continue
        bname = parts[1].strip()
        try:
            sectors = int(parts[2].strip())
        except ValueError:
            continue
        if not bname or sectors <= 0:
            continue
        rot_raw = parts[3].strip()
        if rot_raw == "0":
            disk_type = "SSD"
        elif rot_raw == "1":
            disk_type = "HDD"
        else:
            disk_type = "unknown"
        model = parts[4].strip() or None
        block_disks.append(
            {
                "name": bname,
                "sizeBytes": sectors * 512,
                "type": disk_type,
                "model": model,
            }
        )
    block_disks.sort(key=lambda b: (-b["sizeBytes"], b["name"]))

    # NET
    cur_net: dict[str, dict[str, int]] = {}
    for line in sections.get("NET", []):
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
            cur_net[iface] = {
                "rxBytes": int(cols[0]),
                "rxPackets": int(cols[1]),
                "txBytes": int(cols[8]),
                "txPackets": int(cols[9]),
            }
        except ValueError:
            continue

    cur_mono = now_mono if now_mono is not None else time.monotonic()
    prev_net = prev_state.get("net") if prev_state else None
    prev_mono = prev_state.get("mono") if prev_state else None
    dt_sec = max(0.5, cur_mono - float(prev_mono)) if isinstance(prev_mono, (int, float)) else 0.0
    net_interfaces: list[dict[str, Any]] = []
    total_rx = 0
    total_tx = 0
    total_rx_rate = 0.0
    total_tx_rate = 0.0
    for iface, vals in cur_net.items():
        total_rx += vals["rxBytes"]
        total_tx += vals["txBytes"]
        rx_rate = 0.0
        tx_rate = 0.0
        if isinstance(prev_net, dict) and dt_sec > 0 and iface in prev_net:
            pv = prev_net[iface]
            drx = max(0, vals["rxBytes"] - int(pv["rxBytes"]))
            dtx = max(0, vals["txBytes"] - int(pv["txBytes"]))
            rx_rate = round(drx / dt_sec, 1)
            tx_rate = round(dtx / dt_sec, 1)
        total_rx_rate += rx_rate
        total_tx_rate += tx_rate
        net_interfaces.append(
            {
                "name": iface,
                "rxBytes": vals["rxBytes"],
                "txBytes": vals["txBytes"],
                "rxPackets": vals["rxPackets"],
                "txPackets": vals["txPackets"],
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

    # TEMP
    readings: list[dict[str, Any]] = []
    for line in sections.get("TEMP", []):
        if line.startswith("HWMON|") or line.startswith("TZ|"):
            parts = line.split("|")
            if len(parts) < 4:
                continue
            kind_raw, chip, label, raw_val = parts[0], parts[1], parts[2], parts[3]
            max_raw = parts[4] if len(parts) > 4 else ""
            crit_raw = parts[5] if len(parts) > 5 else ""
            temp_c = _parse_millidegrees(raw_val)
            if temp_c is None:
                continue
            readings.append(
                {
                    "label": label or chip,
                    "chip": chip or kind_raw.lower(),
                    "source": "hwmon" if kind_raw == "HWMON" else "thermal_zone",
                    "celsius": temp_c,
                    "maxCelsius": _parse_millidegrees(max_raw),
                    "criticalCelsius": _parse_millidegrees(crit_raw),
                }
            )
        elif line.startswith("SENSORS|"):
            body = line[8:]
            if ":" in body:
                lbl_raw, val_part = body.split(":", 1)
                m = re.search(r"\+(\d+(?:\.\d+)?)°C", val_part)
                if m:
                    temp_c = round(float(m.group(1)), 1)
                    if -40.0 < temp_c < 150.0:
                        readings.append(
                            {
                                "label": lbl_raw.strip(),
                                "chip": "lm-sensors",
                                "source": "hwmon",
                                "celsius": temp_c,
                                "maxCelsius": None,
                                "criticalCelsius": None,
                            }
                        )

    checked_at = now_iso()
    if readings:
        readings.sort(
            key=lambda r: (0 if _is_preferred_temp_sensor(r) else 1, -float(r["celsius"]))
        )
        primary = readings[0]
        temperature = {
            "detected": True,
            "source": primary["source"],
            "sensorName": primary["label"],
            "celsius": primary["celsius"],
            "maxCelsius": primary["maxCelsius"],
            "criticalCelsius": primary["criticalCelsius"],
            "sensors": readings[:12],
            "checkedAt": checked_at,
        }
    else:
        temperature = {
            "detected": False,
            "source": "none",
            "sensorName": None,
            "celsius": None,
            "maxCelsius": None,
            "criticalCelsius": None,
            "sensors": [],
            "checkedAt": checked_at,
        }

    metrics = {
        "checkedAt": checked_at,
        "hostname": meta.get("HOSTNAME") or None,
        "osInfo": meta.get("OS") or None,
        "kernel": meta.get("KERNEL") or None,
        "arch": meta.get("ARCH") or None,
        "uptimeSeconds": uptime_sec,
        "loadAvg1m": load1,
        "loadAvg5m": load5,
        "loadAvg15m": load15,
        "cpuPercent": cpu_pct,
        "cpuCores": cores,
        "cpuModel": meta.get("CPU_MODEL") or None,
        "cpuFreqMhz": cpu_freq_mhz,
        "memory": {
            "totalBytes": mem_total,
            "usedBytes": mem_used,
            "availableBytes": mem_avail,
            "freeBytes": mem_free,
            "cachedBytes": mem_cached,
            "swapTotalBytes": swap_total,
            "swapUsedBytes": swap_used,
            "usagePercent": round((mem_used / mem_total) * 100.0, 1) if mem_total > 0 else 0.0,
            "swapPercent": round((swap_used / swap_total) * 100.0, 1) if swap_total > 0 else 0.0,
        },
        "disks": disks,
        "blockDisks": block_disks,
        "primaryDiskPercent": primary_disk_pct,
        "temperature": temperature,
        "network": {
            "rxBytesPerSec": round(total_rx_rate, 1),
            "txBytesPerSec": round(total_tx_rate, 1),
            "totalRxBytes": total_rx,
            "totalTxBytes": total_tx,
            "interfaces": net_interfaces,
        },
    }
    next_state = {
        "cpu": (cpu_tot, cpu_idle),
        "net": cur_net,
        "mono": cur_mono,
    }
    return metrics, next_state


def _make_pin_policy(
    expected_type: str | None,
    expected_b64: str | None,
    trust_new: bool,
    captured: dict[str, str],
):
    class _TofuOrPinnedPolicy(paramiko.MissingHostKeyPolicy):  # type: ignore
        def missing_host_key(self, client, hostname, key) -> None:
            actual_type = key.get_name()
            actual_b64 = key.get_base64()
            actual_fp = _key_fingerprint_sha256(actual_b64)
            if expected_b64 and not trust_new:
                if actual_b64 != expected_b64 or (expected_type and actual_type != expected_type):
                    raise HostKeyMismatchError(
                        f"La clave SSH de {hostname} cambió ({actual_fp}). "
                        "Verifica que no haya suplantación antes de confiar en la nueva clave."
                    )
            captured["type"] = actual_type
            captured["b64"] = actual_b64
            captured["fingerprint"] = actual_fp

    return _TofuOrPinnedPolicy()


class RemoteHostMonitor:
    """Gestiona equipos remotos por SSH (clave Ed25519 propia, sin almacenar contraseñas)."""

    def __init__(
        self,
        store: SQLiteStore,
        telegram: Any,
        on_event: Callable[[dict[str, Any]], None],
    ) -> None:
        self.store = store
        self.telegram = telegram
        self.on_event = on_event
        self.ssh_dir = (self.store.state_dir / "ssh").resolve()
        self.priv_key_path = self.ssh_dir / "anodo_ed25519"
        self.pub_key_path = self.ssh_dir / "anodo_ed25519.pub"
        # Ruta corta para sockets ControlMaster (límite Unix sun_path ~108 bytes)
        uid = os.getuid() if hasattr(os, "getuid") else 0
        self.ctl_dir = Path(tempfile.gettempdir()) / f"anodo-ssh-ctl-{uid}"
        self.ssh_bin = shutil.which("ssh")
        self.ssh_keygen_bin = shutil.which("ssh-keygen")
        self.cpu_count = max(1, os.cpu_count() or 1)

        self._lock = threading.RLock()
        self._poll_lock = threading.Lock()
        self._prev_states: dict[str, dict[str, Any]] = {}
        self._metrics: dict[str, dict[str, Any]] = {}
        self._history: dict[str, deque[dict[str, Any]]] = {}
        self._online: dict[str, bool] = {}
        self._last_alert_sent: dict[str, float] = {}
        self._last_db_persist: dict[str, float] = {}

        self._ensure_ssh_dir()

    def _ensure_ssh_dir(self) -> None:
        self.ssh_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            os.chmod(self.ssh_dir, 0o700)
        except OSError:
            pass
        try:
            self.ctl_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            os.chmod(self.ctl_dir, 0o700)
        except OSError:
            pass

    def _ctl_socket_path(self, host_id: str) -> Path:
        digest = hashlib.sha256(host_id.encode("utf-8")).hexdigest()[:16]
        return self.ctl_dir / f"h-{digest}.s"

    def close_host_socket(self, host_id: str, host: str | None = None, port: int = 22, username: str | None = None) -> None:
        sock = self._ctl_socket_path(host_id)
        if not sock.exists():
            return
        if self.ssh_bin and host and username:
            try:
                subprocess.run(
                    [
                        self.ssh_bin,
                        "-p",
                        str(port),
                        "-S",
                        str(sock),
                        "-O",
                        "exit",
                        "--",
                        f"{username}@{host}",
                    ],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=2,
                    shell=False,
                    check=False,
                )
            except Exception:
                pass
        try:
            sock.unlink(missing_ok=True)
        except OSError:
            pass

    def close_all_sockets(self) -> None:
        try:
            hosts = self.store.list_remote_hosts()
        except Exception:
            hosts = []
        for h in hosts:
            self.close_host_socket(
                h["id"], h.get("host"), int(h.get("port") or 22), h.get("username")
            )
        if self.ctl_dir.is_dir():
            for entry in self.ctl_dir.glob("h-*.s"):
                try:
                    entry.unlink(missing_ok=True)
                except OSError:
                    pass

    def get_poll_interval(self) -> int:
        default_interval = 10
        raw = self.store.get_setting("remote_hosts_poll_interval", default_interval)
        try:
            val = int(raw)
        except (TypeError, ValueError):
            return default_interval
        if val in ALLOWED_POLL_INTERVALS:
            return val
        return min(ALLOWED_POLL_INTERVALS, key=lambda x: abs(x - val))

    def set_poll_interval(self, raw_seconds: Any) -> int:
        try:
            val = int(raw_seconds)
        except (TypeError, ValueError) as exc:
            raise ValueError("Intervalo de sondeo inválido.") from exc
        if val not in ALLOWED_POLL_INTERVALS:
            raise ValueError(
                f"El intervalo debe ser uno de: {', '.join(str(v) for v in ALLOWED_POLL_INTERVALS)} segundos."
            )
        self.store.set_setting("remote_hosts_poll_interval", val)
        return val

    def ensure_keypair(self) -> tuple[str | None, str | None]:
        """Crea (o carga) el par Ed25519 dedicado de Ánodo para monitoreo SSH."""
        with self._lock:
            self._ensure_ssh_dir()
            if self.priv_key_path.is_file() and self.pub_key_path.is_file():
                pub = self.pub_key_path.read_text(encoding="utf-8", errors="replace").strip()
                parts = pub.split()
                fp = _key_fingerprint_sha256(parts[1]) if len(parts) >= 2 else None
                return pub, fp

            if PARAMIKO_AVAILABLE:
                key = paramiko.Ed25519Key.generate()
                key.write_private_key_file(str(self.priv_key_path))
                pub_b64 = key.get_base64()
                pub_line = f"{key.get_name()} {pub_b64} anodo-monitor"
                self.pub_key_path.write_text(pub_line + "\n", encoding="utf-8")
                try:
                    os.chmod(self.priv_key_path, 0o600)
                    os.chmod(self.pub_key_path, 0o644)
                except OSError:
                    pass
                return pub_line, _key_fingerprint_sha256(pub_b64)

            if self.ssh_keygen_bin:
                proc = subprocess.run(
                    [
                        self.ssh_keygen_bin,
                        "-q",
                        "-t",
                        "ed25519",
                        "-N",
                        "",
                        "-C",
                        "anodo-monitor",
                        "-f",
                        str(self.priv_key_path),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    shell=False,
                    check=False,
                )
                if proc.returncode == 0 and self.pub_key_path.is_file():
                    try:
                        os.chmod(self.priv_key_path, 0o600)
                        os.chmod(self.pub_key_path, 0o644)
                    except OSError:
                        pass
                    pub = self.pub_key_path.read_text(encoding="utf-8", errors="replace").strip()
                    parts = pub.split()
                    fp = _key_fingerprint_sha256(parts[1]) if len(parts) >= 2 else None
                    return pub, fp

            return None, None

    def get_public_key_info(self) -> tuple[str | None, str | None]:
        if self.pub_key_path.is_file():
            pub = self.pub_key_path.read_text(encoding="utf-8", errors="replace").strip()
            parts = pub.split()
            fp = _key_fingerprint_sha256(parts[1]) if len(parts) >= 2 else None
            return pub, fp
        return None, None

    def _public_view(self, rec: dict[str, Any]) -> dict[str, Any]:
        hid = rec["id"]
        with self._lock:
            metrics = self._metrics.get(hid)
            history = list(self._history.get(hid, ()))
            online = self._online.get(hid, False)
        return {
            "id": hid,
            "name": rec["name"],
            "host": rec["host"],
            "port": int(rec.get("port") or 22),
            "username": rec["username"],
            "ownerUsername": rec.get("ownerUsername"),
            "hostKeyFingerprint": rec.get("hostKeyFingerprint"),
            "hostKeyType": rec.get("hostKeyType"),
            "osInfo": rec.get("osInfo"),
            "hostname": rec.get("hostname"),
            "sshStatus": rec.get("sshStatus") or "pending",
            "online": online,
            "lastSetupAt": rec.get("lastSetupAt"),
            "lastSetupSummary": rec.get("lastSetupSummary"),
            "lastSeenAt": rec.get("lastSeenAt"),
            "lastError": rec.get("lastError"),
            "notifications": sanitize_notifications(rec.get("notifications")),
            "metrics": metrics,
            "history": history,
            "createdAt": rec.get("createdAt"),
            "updatedAt": rec.get("updatedAt"),
        }

    def list_hosts_payload(self) -> dict[str, Any]:
        pub, fp = self.ensure_keypair() if (PARAMIKO_AVAILABLE or self.ssh_keygen_bin) else self.get_public_key_info()
        hosts = [self._public_view(r) for r in self.store.list_remote_hosts()]
        return {
            "hosts": hosts,
            "publicKey": pub,
            "publicKeyFingerprint": fp,
            "paramikoAvailable": PARAMIKO_AVAILABLE,
            "sshCliAvailable": self.ssh_bin is not None,
            "pollIntervalSeconds": self.get_poll_interval(),
            "cpuCount": self.cpu_count,
        }

    def _ssh_exec_paramiko(
        self,
        *,
        host: str,
        port: int,
        username: str,
        command: str,
        password: str | None = None,
        use_key: bool = False,
        stdin_data: str | None = None,
        expected_key_type: str | None = None,
        expected_key_b64: str | None = None,
        trust_new_key: bool = False,
        timeout: int = SSH_EXEC_TIMEOUT,
    ) -> tuple[str, dict[str, str]]:
        captured: dict[str, str] = {}
        client = paramiko.SSHClient()
        client.set_missing_host_key_policy(
            _make_pin_policy(expected_key_type, expected_key_b64, trust_new_key, captured)
        )
        try:
            kwargs: dict[str, Any] = {
                "hostname": host,
                "port": port,
                "username": username,
                "timeout": SSH_CONNECT_TIMEOUT,
                "banner_timeout": SSH_CONNECT_TIMEOUT,
                "auth_timeout": SSH_CONNECT_TIMEOUT,
                "allow_agent": False,
                "look_for_keys": False,
            }
            if use_key:
                kwargs["pkey"] = paramiko.Ed25519Key.from_private_key_file(str(self.priv_key_path))
            elif password is not None:
                kwargs["password"] = password
            else:
                raise RuntimeError("No se proporcionó credencial SSH.")

            client.connect(**kwargs)
            stdin, stdout, stderr = client.exec_command(command, timeout=timeout)
            if stdin_data is not None:
                stdin.write(stdin_data)
                stdin.flush()
                stdin.channel.shutdown_write()
            out = stdout.read().decode("utf-8", errors="replace")
            err = stderr.read().decode("utf-8", errors="replace").strip()
            rc = stdout.channel.recv_exit_status()
            if rc != 0:
                raise RuntimeError(err[:220] or f"Comando SSH terminó con código {rc}.")
            return out, captured
        except HostKeyMismatchError:
            raise
        except paramiko.AuthenticationException as exc:
            raise RuntimeError("Autenticación SSH rechazada. Verifica usuario y contraseña o llave pública.") from exc
        except paramiko.SSHException as exc:
            raise RuntimeError(f"Error de protocolo SSH: {exc}") from exc
        except OSError as exc:
            raise RuntimeError(f"No se pudo conectar por SSH a {host}:{port} ({exc}).") from exc
        finally:
            try:
                client.close()
            except Exception:
                pass

    def _ssh_exec_cli(
        self,
        *,
        host: str,
        port: int,
        username: str,
        command: str,
        password: str | None = None,
        use_key: bool = False,
        stdin_data: str | None = None,
        expected_key_type: str | None = None,
        expected_key_b64: str | None = None,
        trust_new_key: bool = False,
        timeout: int = SSH_EXEC_TIMEOUT,
        host_id: str | None = None,
    ) -> tuple[str, dict[str, str]]:
        if not self.ssh_bin:
            raise RuntimeError(
                "No está disponible 'paramiko' ni el cliente 'ssh' en este servidor."
            )
        captured: dict[str, str] = {}
        tmp_dir = Path(tempfile.mkdtemp(prefix="anodo-ssh-"))
        try:
            os.chmod(tmp_dir, 0o700)
            known_hosts = tmp_dir / "known_hosts"
            host_entry = f"[{host}]:{port}" if port != 22 else host
            is_pinned = bool(expected_key_type and expected_key_b64 and not trust_new_key)
            if is_pinned:
                known_hosts.write_text(
                    f"{host_entry} {expected_key_type} {expected_key_b64}\n",
                    encoding="utf-8",
                )
                strict_opt = "StrictHostKeyChecking=yes"
            else:
                known_hosts.write_text("", encoding="utf-8")
                strict_opt = "StrictHostKeyChecking=accept-new"

            args = [
                self.ssh_bin,
                "-p",
                str(port),
                "-o",
                f"ConnectTimeout={SSH_CONNECT_TIMEOUT}",
                "-o",
                strict_opt,
                "-o",
                f"UserKnownHostsFile={known_hosts}",
                "-o",
                "GlobalKnownHostsFile=/dev/null",
                "-o",
                "HashKnownHosts=no",
                "-o",
                "LogLevel=ERROR",
                "-o",
                "Compression=no",
                "-o",
                "ServerAliveInterval=15",
                "-o",
                "ServerAliveCountMax=2",
            ]
            # Multiplexado SSH solo para sondeos con clave fija (evita renegociar Ed25519 en cada poll)
            if use_key and is_pinned and host_id:
                self._ensure_ssh_dir()
                sock_path = self._ctl_socket_path(host_id)
                args.extend(
                    [
                        "-o",
                        "ControlMaster=auto",
                        "-o",
                        f"ControlPath={sock_path}",
                        "-o",
                        "ControlPersist=10m",
                    ]
                )
            env = dict(os.environ)
            if use_key:
                args.extend(
                    [
                        "-i",
                        str(self.priv_key_path),
                        "-o",
                        "IdentitiesOnly=yes",
                        "-o",
                        "BatchMode=yes",
                    ]
                )
            elif password is not None:
                askpass = tmp_dir / "askpass.sh"
                askpass.write_text("#!/bin/sh\nprintf '%s\\n' \"$ANODO_SSH_PASS\"\n", encoding="utf-8")
                os.chmod(askpass, stat.S_IRUSR | stat.S_IXUSR)
                args.extend(
                    [
                        "-o",
                        "PubkeyAuthentication=no",
                        "-o",
                        "PreferredAuthentications=password,keyboard-interactive",
                        "-o",
                        "NumberOfPasswordPrompts=1",
                    ]
                )
                env["SSH_ASKPASS"] = str(askpass)
                env["SSH_ASKPASS_REQUIRE"] = "force"
                env["DISPLAY"] = "anodo:0"
                env["ANODO_SSH_PASS"] = password
            else:
                raise RuntimeError("No se proporcionó credencial SSH.")

            args.extend(["--", f"{username}@{host}", command])
            proc = subprocess.run(
                args,
                input=stdin_data,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout + SSH_CONNECT_TIMEOUT,
                shell=False,
                check=False,
                env=env,
                start_new_session=True,
            )
            if proc.returncode != 0:
                err_txt = (proc.stderr or proc.stdout or "").strip()[:240]
                if "REMOTE HOST IDENTIFICATION HAS CHANGED" in err_txt.upper():
                    raise HostKeyMismatchError(
                        f"La clave SSH de {host} cambió. Verifica el equipo antes de confiar en la nueva clave."
                    )
                raise RuntimeError(err_txt or f"Error SSH (código {proc.returncode}).")

            if known_hosts.is_file():
                for line in known_hosts.read_text(encoding="utf-8", errors="replace").splitlines():
                    parts = line.strip().split()
                    if len(parts) >= 3 and parts[1].startswith(("ssh-", "ecdsa-")):
                        captured["type"] = parts[1]
                        captured["b64"] = parts[2]
                        captured["fingerprint"] = _key_fingerprint_sha256(parts[2])
                        break

            return proc.stdout, captured
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(f"Tiempo de espera agotado conectando por SSH a {host}:{port}.") from exc
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    def _ssh_exec(self, **kwargs: Any) -> tuple[str, dict[str, str]]:
        if PARAMIKO_AVAILABLE:
            kwargs.pop("host_id", None)
            return self._ssh_exec_paramiko(**kwargs)
        return self._ssh_exec_cli(**kwargs)

    def _run_setup_and_verify(
        self,
        *,
        host: str,
        port: int,
        username: str,
        password: str,
        expected_key_type: str | None = None,
        expected_key_b64: str | None = None,
        trust_new_key: bool = False,
        install_sensors: bool = False,
    ) -> dict[str, Any]:
        pub_key, _pub_fp = self.ensure_keypair()
        if not pub_key:
            raise RuntimeError(
                "No se pudo generar el par de claves SSH Ed25519 en el servidor Ánodo "
                "(instala 'paramiko' o 'openssh-client')."
            )

        prefix_env = "ANODO_INSTALL_SENSORS=1 " if install_sensors else "ANODO_INSTALL_SENSORS=0 "
        setup_out, captured = self._ssh_exec(
            host=host,
            port=port,
            username=username,
            command=f"env {prefix_env}sh -c {shlex.quote(REMOTE_SETUP_SCRIPT)}",
            password=password,
            use_key=False,
            stdin_data=pub_key + "\n",
            expected_key_type=expected_key_type,
            expected_key_b64=expected_key_b64,
            trust_new_key=trust_new_key,
            timeout=35 if install_sensors else 15,
        )

        kv: dict[str, str] = {}
        for line in setup_out.splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                kv[k.strip()] = v.strip()
        if kv.get("OK") != "1":
            raise RuntimeError("No se completó la configuración SSH en el equipo remoto.")

        pinned_type = captured.get("type") or expected_key_type
        pinned_b64 = captured.get("b64") or expected_key_b64
        pinned_fp = captured.get("fingerprint") or (
            _key_fingerprint_sha256(pinned_b64) if pinned_b64 else None
        )

        # Verificar inmediatamente inicio de sesión SIN contraseña usando solo la clave Ed25519
        probe_out, _ = self._ssh_exec(
            host=host,
            port=port,
            username=username,
            command="sh -s",
            use_key=True,
            stdin_data=REMOTE_PROBE_SCRIPT,
            expected_key_type=pinned_type,
            expected_key_b64=pinned_b64,
            trust_new_key=False,
            timeout=SSH_EXEC_TIMEOUT,
        )
        metrics, next_state = _parse_probe_output(probe_out, prev_state=None)

        hw_count = int(kv.get("HW_COUNT") or 0)
        tz_count = int(kv.get("TZ_COUNT") or 0)
        has_sensors = kv.get("HAS_SENSORS") == "1"
        key_status = "ya instalada" if kv.get("KEY_STATUS") == "already_present" else "instalada"
        temp_note = (
            f"sensores hwmon: {hw_count}, thermal: {tz_count}"
            if (hw_count or tz_count)
            else ("lm-sensors disponible" if has_sensors else "sin sensores térmicos detectados")
        )
        summary = f"Clave Ed25519 {key_status} y verificada ({temp_note})."

        return {
            "hostKeyType": pinned_type,
            "hostKeyB64": pinned_b64,
            "hostKeyFingerprint": pinned_fp,
            "hostname": metrics.get("hostname") or kv.get("HOSTNAME") or None,
            "osInfo": metrics.get("osInfo") or kv.get("OS") or None,
            "summary": summary,
            "metrics": metrics,
            "nextState": next_state,
        }

    def add_and_provision_host(
        self,
        payload: dict[str, Any],
        actor: str,
        actor_role: str,
    ) -> dict[str, Any]:
        name = str(payload.get("name") or "").strip()[:60]
        raw_host = str(payload.get("host") or "").strip()
        host = validate_host_target(raw_host)
        port = validate_port(payload.get("port"), 22)
        username = str(payload.get("username") or "").strip()
        password = str(payload.get("password") or "")
        install_sensors = bool(payload.get("installSensors", False))
        trust_new_key = bool(payload.get("trustNewHostKey", False))
        notifications = sanitize_notifications(payload.get("notifications"))

        if not name:
            name = host
        if not is_valid_username(username):
            raise ValueError("El usuario SSH no es válido.")
        if not password:
            raise ValueError("Debes proporcionar la contraseña SSH para la configuración inicial.")

        for existing in self.store.list_remote_hosts():
            if (
                existing["host"].lower() == host.lower()
                and int(existing.get("port") or 22) == port
                and existing["username"] == username
            ):
                raise ValueError(f"Ya existe un equipo registrado para {username}@{host}:{port}.")

        setup = self._run_setup_and_verify(
            host=host,
            port=port,
            username=username,
            password=password,
            trust_new_key=trust_new_key,
            install_sensors=install_sensors,
        )
        password = ""  # descartar referencia en memoria

        host_id = generate_id("hst")
        now_ts = now_iso()
        rec = {
            "id": host_id,
            "name": name,
            "host": host,
            "port": port,
            "username": username,
            "ownerUsername": actor,
            "hostKeyFingerprint": setup["hostKeyFingerprint"],
            "hostKeyType": setup["hostKeyType"],
            "hostKeyB64": setup["hostKeyB64"],
            "osInfo": setup["osInfo"],
            "hostname": setup["hostname"],
            "sshStatus": "configured",
            "lastSetupAt": now_ts,
            "lastSetupSummary": setup["summary"],
            "lastSeenAt": now_ts,
            "lastError": None,
            "notifications": notifications,
            "createdAt": now_ts,
            "updatedAt": now_ts,
        }
        saved = self.store.upsert_remote_host(rec)
        self._store_sample(host_id, setup["metrics"], setup["nextState"])

        evt = self.store.add_event(
            "info",
            "red",
            actor,
            actor_role,
            f"Equipo remoto agregado: {name}",
            f"{username}@{host}:{port} configurado por SSH con clave Ed25519. {setup['summary']}",
        )
        self.on_event(evt)
        return self._public_view(saved)

    def reprovision_host(
        self,
        host_id: str,
        payload: dict[str, Any],
        actor: str,
        actor_role: str,
    ) -> dict[str, Any]:
        rec = self.store.get_remote_host(host_id)
        if not rec:
            raise LookupError("Equipo remoto no encontrado.")
        password = str(payload.get("password") or "")
        if not password:
            raise ValueError("Debes proporcionar la contraseña SSH para reconfigurar el equipo.")
        install_sensors = bool(payload.get("installSensors", False))
        trust_new_key = bool(payload.get("trustNewHostKey", False))
        self.close_host_socket(host_id, rec["host"], int(rec.get("port") or 22), rec["username"])

        setup = self._run_setup_and_verify(
            host=rec["host"],
            port=int(rec.get("port") or 22),
            username=rec["username"],
            password=password,
            expected_key_type=rec.get("hostKeyType"),
            expected_key_b64=rec.get("hostKeyB64"),
            trust_new_key=trust_new_key,
            install_sensors=install_sensors,
        )
        password = ""

        now_ts = now_iso()
        rec.update(
            {
                "hostKeyFingerprint": setup["hostKeyFingerprint"],
                "hostKeyType": setup["hostKeyType"],
                "hostKeyB64": setup["hostKeyB64"],
                "osInfo": setup["osInfo"] or rec.get("osInfo"),
                "hostname": setup["hostname"] or rec.get("hostname"),
                "sshStatus": "configured",
                "lastSetupAt": now_ts,
                "lastSetupSummary": setup["summary"],
                "lastSeenAt": now_ts,
                "lastError": None,
                "updatedAt": now_ts,
            }
        )
        saved = self.store.upsert_remote_host(rec)
        self._store_sample(host_id, setup["metrics"], setup["nextState"])

        evt = self.store.add_event(
            "info",
            "red",
            actor,
            actor_role,
            f"SSH reconfigurado: {rec['name']}",
            f"{rec['username']}@{rec['host']}:{rec['port']}. {setup['summary']}",
        )
        self.on_event(evt)
        return self._public_view(saved)

    def update_host(
        self,
        host_id: str,
        payload: dict[str, Any],
        actor: str,
        actor_role: str,
    ) -> dict[str, Any]:
        rec = self.store.get_remote_host(host_id)
        if not rec:
            raise LookupError("Equipo remoto no encontrado.")
        if "name" in payload:
            new_name = str(payload.get("name") or "").strip()[:60]
            if not new_name:
                raise ValueError("El nombre del equipo no puede estar vacío.")
            rec["name"] = new_name
        if "port" in payload:
            rec["port"] = validate_port(payload.get("port"), int(rec.get("port") or 22))
        if "notifications" in payload:
            rec["notifications"] = sanitize_notifications(
                payload.get("notifications"), rec.get("notifications")
            )
        if not rec.get("ownerUsername") and actor:
            rec["ownerUsername"] = actor
        rec["updatedAt"] = now_iso()
        saved = self.store.upsert_remote_host(rec)

        notif_state = "activas" if saved["notifications"]["enabled"] else "desactivadas"
        evt = self.store.add_event(
            "info",
            "red",
            actor,
            actor_role,
            f"Equipo remoto actualizado: {saved['name']}",
            f"Notificaciones individuales: {notif_state}.",
        )
        self.on_event(evt)
        return self._public_view(saved)

    def delete_host(self, host_id: str, actor: str, actor_role: str) -> bool:
        rec = self.store.get_remote_host(host_id)
        if not rec:
            return False
        deleted = self.store.delete_remote_host(host_id)
        if deleted:
            self.close_host_socket(host_id, rec["host"], int(rec.get("port") or 22), rec["username"])
            with self._lock:
                self._prev_states.pop(host_id, None)
                self._metrics.pop(host_id, None)
                self._history.pop(host_id, None)
                self._online.pop(host_id, None)
                self._last_db_persist.pop(host_id, None)
            evt = self.store.add_event(
                "info",
                "red",
                actor,
                actor_role,
                f"Equipo remoto eliminado: {rec['name']}",
                f"Se quitó {rec['username']}@{rec['host']}:{rec['port']} del monitoreo.",
            )
            self.on_event(evt)
        return deleted

    def _store_sample(
        self, host_id: str, metrics: dict[str, Any], next_state: dict[str, Any]
    ) -> None:
        now_ms = int(time.time() * 1000)
        label = datetime.now().strftime("%H:%M:%S")
        point = {
            "timestamp": now_ms,
            "label": label,
            "cpuPercent": metrics["cpuPercent"],
            "memoryPercent": metrics["memory"]["usagePercent"],
            "diskPercent": metrics["primaryDiskPercent"],
            "temperatureCelsius": (
                metrics["temperature"]["celsius"]
                if metrics["temperature"].get("detected")
                else None
            ),
            "netRxBytesPerSec": metrics["network"]["rxBytesPerSec"],
            "netTxBytesPerSec": metrics["network"]["txBytesPerSec"],
        }
        with self._lock:
            self._prev_states[host_id] = next_state
            self._metrics[host_id] = metrics
            hist = self._history.get(host_id)
            if hist is None:
                hist = deque(maxlen=HOST_HISTORY_LIMIT)
                self._history[host_id] = hist
            hist.append(point)
            self._online[host_id] = True

    def _resolve_owner_username(self, rec: dict[str, Any]) -> str:
        owner = str(rec.get("ownerUsername") or "").strip()
        if owner:
            return owner
        try:
            admins = self.store.list_admins()
            for adm in admins:
                uname = str(adm.get("username") or "")
                if adm.get("enabled", True) and uname:
                    tg_u = self.store.get_user_telegram_username(uname)
                    if tg_u:
                        return uname
            for adm in admins:
                if adm.get("enabled", True) and adm.get("roleId") == "superadmin":
                    return str(adm["username"])
            if admins:
                return str(admins[0]["username"])
        except Exception:
            pass
        return ""

    def _send_host_alert(
        self,
        rec: dict[str, Any],
        kind: str,
        title: str,
        detail: str,
        level: str = "warning",
    ) -> None:
        notif = sanitize_notifications(rec.get("notifications"))
        if not notif.get("enabled"):
            return

        # Aplicar enfriamiento por (equipo, tipo) para métricas sostenidas; offline/recovery siempre pasan.
        cooldown_key = f"host_{rec['id']}_{kind}"
        cooldown_sec = 300
        try:
            tg_cfg = self.store.get_telegram()
            cooldown_sec = max(60, int((tg_cfg.get("rules") or {}).get("cooldownMinutes", 5)) * 60)
        except Exception:
            pass
        now_ts = time.time()
        if kind not in ("offline", "recovery"):
            with self._lock:
                last_ts = self._last_alert_sent.get(cooldown_key, 0.0)
                if now_ts - last_ts < cooldown_sec:
                    return
                self._last_alert_sent[cooldown_key] = now_ts

        evt = self.store.add_event(
            level,
            "red",
            "sistema",
            "Monitor SSH",
            f"[{rec['name']}] {title}",
            detail,
        )
        self.on_event(evt)

        owner = self._resolve_owner_username(rec)
        text = (
            f"Ánodo — {rec['name']} ({rec['host']})\n"
            f"{title}\n"
            f"{detail}"
            + (f"\nTitular: {owner}" if owner else "")
        )

        if not self.telegram:
            return
        if hasattr(self.telegram, "enqueue_user_message"):
            if owner:
                res = self.telegram.enqueue_user_message(owner, text, fallback_broadcast=True)
            else:
                res = self.telegram.enqueue_message(text, force=True)
            if not res.get("ok"):
                err_detail = str(res.get("detail") or "No se pudo encolar la alerta de Telegram.")
                logger.warning(
                    "Fallo encolando alerta Telegram de equipo LAN %s (%s): %s",
                    rec.get("name"),
                    kind,
                    err_detail,
                )
            return

        def _dispatch() -> None:
            try:
                res: dict[str, Any] | None = None
                if owner and hasattr(self.telegram, "send_to_user"):
                    res = self.telegram.send_to_user(owner, text)
                if not res or not res.get("ok"):
                    fallback_res = self.telegram.send_message(text, force=True)
                    if fallback_res.get("ok"):
                        return
                    err_detail = str(
                        (res or {}).get("detail")
                        or fallback_res.get("detail")
                        or "No se pudo entregar por Telegram."
                    )
                    logger.warning(
                        "Fallo alerta Telegram de equipo LAN %s (%s): %s",
                        rec.get("name"),
                        kind,
                        err_detail,
                    )
                    warn_key = f"tg_warn_{rec['id']}"
                    emit_warn = False
                    with self._lock:
                        if time.time() - self._last_alert_sent.get(warn_key, 0.0) >= max(600, cooldown_sec):
                            self._last_alert_sent[warn_key] = time.time()
                            emit_warn = True
                    if emit_warn:
                        warn_evt = self.store.add_event(
                            "info",
                            "red",
                            owner or "sistema",
                            "Sistema",
                            f"Aviso Telegram pendiente: {rec['name']}",
                            err_detail,
                        )
                        self.on_event(warn_evt)
            except Exception as exc:
                logger.warning(
                    "Excepción enviando alerta Telegram de equipo LAN %s (%s): %s",
                    rec.get("name"),
                    kind,
                    exc,
                )

        threading.Thread(target=_dispatch, daemon=True).start()

    def _evaluate_host_notifications(
        self,
        rec: dict[str, Any],
        metrics: dict[str, Any],
        was_online: bool | None,
    ) -> None:
        notif = sanitize_notifications(rec.get("notifications"))
        if not notif.get("enabled"):
            return
        if was_online is False and notif.get("notifyRecovery", True):
            self._send_host_alert(
                rec,
                "recovery",
                "Equipo en línea nuevamente",
                f"Conexión SSH restablecida con {rec['username']}@{rec['host']}:{rec['port']}.",
                level="info",
            )
        if notif.get("notifyHighCpu") and metrics["cpuPercent"] >= float(notif["cpuThresholdPercent"]):
            self._send_host_alert(
                rec,
                "cpu",
                "Uso alto de CPU",
                f"CPU en {metrics['cpuPercent']:.1f}% (umbral {notif['cpuThresholdPercent']}%).",
            )
        mem_pct = float(metrics["memory"]["usagePercent"])
        if notif.get("notifyHighMemory") and mem_pct >= float(notif["memoryThresholdPercent"]):
            self._send_host_alert(
                rec,
                "memory",
                "Uso alto de memoria RAM",
                f"RAM en {mem_pct:.1f}% (umbral {notif['memoryThresholdPercent']}%).",
            )
        disk_pct = float(metrics["primaryDiskPercent"])
        if notif.get("notifyHighDisk") and disk_pct >= float(notif["diskThresholdPercent"]):
            self._send_host_alert(
                rec,
                "disk",
                "Almacenamiento casi lleno",
                f"Disco principal en {disk_pct:.1f}% (umbral {notif['diskThresholdPercent']}%).",
            )
        temp_info = metrics.get("temperature") or {}
        if (
            notif.get("notifyHighTemperature")
            and temp_info.get("detected")
            and isinstance(temp_info.get("celsius"), (int, float))
        ):
            temp_c = float(temp_info["celsius"])
            thr = float(notif["temperatureThresholdCelsius"])
            if temp_c >= thr:
                sensor = str(temp_info.get("sensorName") or "sensor")
                self._send_host_alert(
                    rec,
                    "temperature",
                    "Temperatura alta",
                    f"{sensor}: {temp_c:.1f}°C (umbral {thr:.0f}°C).",
                    level="critical" if temp_c >= thr + 10 else "warning",
                )

    def poll_host(self, host_id: str) -> dict[str, Any]:
        rec = self.store.get_remote_host(host_id)
        if not rec:
            raise LookupError("Equipo remoto no encontrado.")
        with self._lock:
            was_online = self._online.get(host_id)
            prev_state = self._prev_states.get(host_id)

        try:
            probe_out, _ = self._ssh_exec(
                host=rec["host"],
                port=int(rec.get("port") or 22),
                username=rec["username"],
                command="sh -s",
                use_key=True,
                stdin_data=REMOTE_PROBE_SCRIPT,
                expected_key_type=rec.get("hostKeyType"),
                expected_key_b64=rec.get("hostKeyB64"),
                trust_new_key=False,
                timeout=SSH_EXEC_TIMEOUT,
                host_id=host_id,
            )
            metrics, next_state = _parse_probe_output(probe_out, prev_state=prev_state)
            self._store_sample(host_id, metrics, next_state)
            now_ts = now_iso()
            now_mono = time.monotonic()
            new_hostname = metrics.get("hostname") or rec.get("hostname")
            new_os = metrics.get("osInfo") or rec.get("osInfo")
            changed = (
                rec.get("lastError") is not None
                or rec.get("sshStatus") != "configured"
                or new_hostname != rec.get("hostname")
                or new_os != rec.get("osInfo")
            )
            rec["lastSeenAt"] = now_ts
            rec["lastError"] = None
            rec["sshStatus"] = "configured"
            rec["hostname"] = new_hostname
            rec["osInfo"] = new_os
            rec["updatedAt"] = now_ts
            with self._lock:
                last_persist = self._last_db_persist.get(host_id, 0.0)
                should_persist = changed or (now_mono - last_persist >= DB_LAST_SEEN_PERSIST_INTERVAL)
                if should_persist:
                    self._last_db_persist[host_id] = now_mono
            saved = self.store.upsert_remote_host(rec) if should_persist else rec
            self._evaluate_host_notifications(saved, metrics, was_online)
            return self._public_view(saved)
        except Exception as exc:
            err_msg = str(exc)[:240]
            if isinstance(exc, HostKeyMismatchError):
                self.close_host_socket(host_id, rec["host"], int(rec.get("port") or 22), rec["username"])
            with self._lock:
                self._online[host_id] = False
            new_status = "error" if isinstance(exc, HostKeyMismatchError) else rec.get("sshStatus", "configured")
            changed = rec.get("lastError") != err_msg or rec.get("sshStatus") != new_status
            rec["lastError"] = err_msg
            rec["sshStatus"] = new_status
            rec["updatedAt"] = now_iso()
            now_mono = time.monotonic()
            with self._lock:
                last_persist = self._last_db_persist.get(host_id, 0.0)
                should_persist = changed or (now_mono - last_persist >= DB_LAST_SEEN_PERSIST_INTERVAL)
                if should_persist:
                    self._last_db_persist[host_id] = now_mono
            saved = self.store.upsert_remote_host(rec) if should_persist else rec
            notif = sanitize_notifications(saved.get("notifications"))
            if was_online is not False and notif.get("enabled") and notif.get("notifyOffline", True):
                self._send_host_alert(
                    saved,
                    "offline",
                    "Equipo sin conexión",
                    f"No se pudo obtener métricas por SSH: {err_msg}",
                    level="warning",
                )
            return self._public_view(saved)

    def poll_all(self) -> list[dict[str, Any]]:
        if not self._poll_lock.acquire(blocking=False):
            return []
        try:
            hosts = self.store.list_remote_hosts()
            if not hosts:
                return []
            if not (PARAMIKO_AVAILABLE or self.ssh_bin):
                return [self._public_view(h) for h in hosts]
            results: list[dict[str, Any]] = []
            # En servidores de 1-2 núcleos sondear en serie para evitar picos de CPU
            if self.cpu_count <= 2 or len(hosts) == 1:
                for idx, h in enumerate(hosts):
                    if idx > 0:
                        time.sleep(0.35)
                    try:
                        results.append(self.poll_host(h["id"]))
                    except Exception:
                        continue
            else:
                max_workers = min(4, max(1, len(hosts)))
                with ThreadPoolExecutor(max_workers=max_workers) as pool:
                    futs = {pool.submit(self.poll_host, h["id"]): h["id"] for h in hosts}
                    for fut in as_completed(futs):
                        try:
                            results.append(fut.result())
                        except Exception:
                            continue
            results.sort(key=lambda r: r["name"].lower())
            return results
        finally:
            self._poll_lock.release()
