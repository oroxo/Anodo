"""Abstracción segura multi-init (systemd, SysVinit, OpenRC) para servicios Linux."""

from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path
from typing import Any

from .security import command_exists, is_valid_systemd_unit

ALLOWED_ACTIONS = ("start", "stop", "restart", "reload")

_SYSV_SKIP_NAMES = {
    "README",
    "skeleton",
    "rc",
    "rcS",
    "halt",
    "reboot",
    "sendsigs",
    "killprocs",
    "single",
    "functions.sh",
    "checkfs.sh",
    "checkroot.sh",
    "checkroot-bootclean.sh",
    "mountall.sh",
    "mountall-bootclean.sh",
    "mountdevsubfs.sh",
    "mountkernfs.sh",
    "mountnfs.sh",
    "mountnfs-bootclean.sh",
    "umountfs",
    "umountnfs.sh",
    "umountroot",
    "rmnologin",
    "bootmisc.sh",
    "bootlogs",
    "brightness",
    "hwclock.sh",
    "hostname.sh",
    "urandom",
}

_UNIT_ALIASES: dict[str, tuple[str, ...]] = {
    "sshd": ("ssh", "sshd"),
    "ssh": ("ssh", "sshd"),
    "cron": ("cron", "crond"),
    "crond": ("crond", "cron"),
    "openvpn-server@server": ("openvpn", "openvpn-server"),
}


def _has_init_scripts() -> bool:
    try:
        return bool(os.listdir("/etc/init.d"))
    except OSError:
        return False


def detect_init_system() -> tuple[str, dict[str, str | None]]:
    """Detecta el sistema de init activo real en el host."""
    systemctl = command_exists("systemctl")
    rc_service = command_exists("rc-service")
    service_bin = command_exists("service")

    if Path("/run/systemd/system").is_dir() and systemctl:
        init = "systemd"
    elif rc_service and (
        Path("/run/openrc").exists()
        or Path("/etc/openrc.conf").exists()
        or Path("/sbin/openrc-run").exists()
    ):
        init = "openrc"
    elif Path("/etc/init.d").is_dir() and (service_bin or _has_init_scripts()):
        init = "sysvinit"
    elif rc_service:
        init = "openrc"
    else:
        init = "none"

    return init, {
        "systemctl": systemctl,
        "rcService": rc_service,
        "service": service_bin,
    }


def _candidate_init_names(unit_name: str) -> list[str]:
    clean = unit_name.strip()
    if clean.endswith(".service"):
        clean = clean[: -len(".service")]
    candidates: list[str] = []
    if clean in _UNIT_ALIASES:
        candidates.extend(_UNIT_ALIASES[clean])
    if "@" in clean:
        base = clean.split("@", 1)[0]
        if base in _UNIT_ALIASES:
            candidates.extend(_UNIT_ALIASES[base])
        candidates.append(base)
        if base.startswith("openvpn-"):
            candidates.append("openvpn")
    candidates.append(clean)
    # Preservar orden sin duplicados y validar estrictamente
    out: list[str] = []
    seen: set[str] = set()
    for c in candidates:
        if c and c not in seen and is_valid_systemd_unit(c) and "/" not in c and ".." not in c:
            seen.add(c)
            out.append(c)
    return out


def resolve_sysv_script(unit_name: str) -> tuple[str | None, Path | None]:
    init_dir = Path("/etc/init.d")
    try:
        if not init_dir.is_dir():
            return None, None
        for name in _candidate_init_names(unit_name):
            script = init_dir / name
            if script.is_file() and os.access(script, os.X_OK):
                return name, script
    except OSError:
        return None, None
    return None, None


def resolve_openrc_name(unit_name: str) -> str | None:
    init_dir = Path("/etc/init.d")
    try:
        for name in _candidate_init_names(unit_name):
            if (init_dir / name).is_file():
                return name
    except OSError:
        pass
    cands = _candidate_init_names(unit_name)
    return cands[0] if cands else None


def probe_unit_status(unit_name: str) -> dict[str, Any]:
    """Consulta el estado real de una unidad según el init del sistema."""
    if not is_valid_systemd_unit(unit_name):
        return {
            "state": "unavailable",
            "detail": "Nombre de unidad inválido",
            "pid": None,
            "memoryBytes": None,
            "initSystem": "none",
            "installed": False,
            "enabled": None,
        }

    try:
        init, bins = detect_init_system()
    except OSError:
        return {
            "state": "unavailable",
            "detail": "No se pudo detectar el gestor de servicios",
            "pid": None,
            "memoryBytes": None,
            "initSystem": "none",
            "installed": False,
            "enabled": None,
        }
    pid: int | None = None
    mem_bytes: int | None = None

    if init == "systemd" and bins["systemctl"]:
        try:
            proc = subprocess.run(
                [
                    bins["systemctl"],
                    "show",
                    unit_name,
                    "--property=ActiveState,SubState,LoadState,UnitFileState,MainPID,MemoryCurrent",
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=3,
                shell=False,
                check=False,
            )
            kv: dict[str, str] = {}
            for line in (proc.stdout or "").splitlines():
                if "=" in line:
                    k, v = line.split("=", 1)
                    kv[k.strip()] = v.strip()
            load_state = kv.get("LoadState", "")
            unit_file_state = kv.get("UnitFileState", "")
            active = kv.get("ActiveState", "")
            sub = kv.get("SubState", "")
            installed = load_state not in ("", "not-found")
            enabled: bool | None = None
            if unit_file_state in ("enabled", "enabled-runtime"):
                enabled = True
            elif unit_file_state in ("disabled", "masked", "masked-runtime"):
                enabled = False

            if not installed:
                return {
                    "state": "unavailable",
                    "detail": "No instalado · systemd",
                    "pid": None,
                    "memoryBytes": None,
                    "initSystem": init,
                    "installed": False,
                    "enabled": None,
                }

            if active in ("active", "reloading"):
                state = "active"
            elif active == "activating":
                state = "degraded"
            elif active == "failed":
                state = "failed"
            elif active in ("inactive", "deactivating"):
                state = "inactive"
            else:
                state = "unavailable"
            detail = f"{active} ({sub}) · systemd" if active else f"{load_state} · systemd"
            if kv.get("MainPID", "0").isdigit() and int(kv["MainPID"]) > 0:
                pid = int(kv["MainPID"])
            if kv.get("MemoryCurrent", "").isdigit():
                mem_val = int(kv["MemoryCurrent"])
                if 0 < mem_val < 10**14:
                    mem_bytes = mem_val
            return {
                "state": state,
                "detail": detail,
                "pid": pid,
                "memoryBytes": mem_bytes,
                "initSystem": init,
                "installed": True,
                "enabled": enabled,
            }
        except (OSError, subprocess.SubprocessError, ValueError):
            return {
                "state": "unavailable",
                "detail": "No se pudo consultar systemd",
                "pid": None,
                "memoryBytes": None,
                "initSystem": init,
                "installed": False,
                "enabled": None,
            }

    if init == "openrc" and bins["rcService"]:
        name = resolve_openrc_name(unit_name)
        if not name or not (Path("/etc/init.d") / name).is_file():
            return {
                "state": "unavailable",
                "detail": "No instalado (OpenRC)",
                "pid": None,
                "memoryBytes": None,
                "initSystem": init,
                "installed": False,
                "enabled": None,
            }
        try:
            proc = subprocess.run(
                [bins["rcService"], name, "status"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=4,
                shell=False,
                check=False,
            )
            combined = f"{proc.stdout or ''} {proc.stderr or ''}".lower()
            installed = True
            if proc.returncode == 0 or "started" in combined:
                state = "active"
                detail = f"activo ({name} · OpenRC)"
            elif "crashed" in combined or "failed" in combined:
                state = "failed"
                detail = f"falló ({name} · OpenRC)"
            elif "could not find" in combined or "not found" in combined:
                state = "unavailable"
                installed = False
                detail = f"no instalado ({name} · OpenRC)"
            else:
                state = "inactive"
                detail = f"inactivo ({name} · OpenRC)"
            return {
                "state": state,
                "detail": detail,
                "pid": None,
                "memoryBytes": None,
                "initSystem": init,
                "installed": installed,
                "enabled": None,
            }
        except (OSError, subprocess.SubprocessError, ValueError):
            return {
                "state": "unavailable",
                "detail": "No se pudo consultar OpenRC",
                "pid": None,
                "memoryBytes": None,
                "initSystem": init,
                "installed": False,
                "enabled": None,
            }

    if init == "sysvinit":
        name, script = resolve_sysv_script(unit_name)
        if not name or not script:
            return {
                "state": "unavailable",
                "detail": "No instalado (/etc/init.d)",
                "pid": None,
                "memoryBytes": None,
                "initSystem": init,
                "installed": False,
                "enabled": None,
            }
        cmd = [bins["service"], name, "status"] if bins["service"] else [str(script), "status"]
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=4,
                shell=False,
                check=False,
            )
            combined = f"{proc.stdout or ''} {proc.stderr or ''}".lower()
            if proc.returncode == 0:
                state = "active"
                detail = f"activo ({name} · SysVinit)"
            elif proc.returncode == 3 or "not running" in combined or "stopped" in combined or "is stopped" in combined:
                state = "inactive"
                detail = f"inactivo ({name} · SysVinit)"
            elif "failed" in combined or "dead" in combined:
                state = "failed"
                detail = f"falló ({name} · SysVinit)"
            else:
                state = "inactive"
                detail = f"inactivo ({name} · SysVinit)"
            return {
                "state": state,
                "detail": detail,
                "pid": None,
                "memoryBytes": None,
                "initSystem": init,
                "installed": True,
                "enabled": None,
            }
        except (OSError, subprocess.SubprocessError, ValueError):
            return {
                "state": "unavailable",
                "detail": "No se pudo consultar SysVinit",
                "pid": None,
                "memoryBytes": None,
                "initSystem": init,
                "installed": False,
                "enabled": None,
            }

    return {
        "state": "unavailable",
        "detail": "Gestor de servicios no disponible",
        "pid": None,
        "memoryBytes": None,
        "initSystem": "none",
        "installed": False,
        "enabled": None,
    }


def _human_service_name(unit_name: str) -> str:
    clean = unit_name.strip()
    if clean.endswith(".service"):
        clean = clean[: -len(".service")]
    clean = clean.replace("@", " ").replace("_", " ").replace("-", " ")
    return clean.strip().title() if clean.strip() else unit_name


def _normalize_unit_key(unit_name: str) -> str:
    clean = unit_name.strip().lower()
    if clean.endswith(".service"):
        clean = clean[: -len(".service")]
    return clean


def discover_system_services(limit: int = 250) -> dict[str, Any]:
    """Descubre de forma ligera todos los servicios instalados en el sistema."""
    try:
        init, bins = detect_init_system()
    except OSError:
        init, bins = "none", {"systemctl": None, "rcService": None, "service": None}

    items: dict[str, dict[str, Any]] = {}

    if init == "systemd" and bins["systemctl"]:
        # 1) Unidades conocidas/cargadas por systemd (estado en ejecución real)
        try:
            proc_units = subprocess.run(
                [
                    bins["systemctl"],
                    "list-units",
                    "--type=service",
                    "--all",
                    "--no-pager",
                    "--no-legend",
                    "--plain",
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=6,
                shell=False,
                check=False,
            )
            for raw_line in (proc_units.stdout or "").splitlines():
                line = raw_line.strip()
                if not line:
                    continue
                parts = line.split(None, 4)
                if len(parts) < 4:
                    continue
                unit, load_state, active_state, sub_state = parts[0], parts[1], parts[2], parts[3]
                desc = parts[4].strip() if len(parts) >= 5 else ""
                if not unit.endswith(".service") or unit.endswith("@.service"):
                    continue
                if load_state == "not-found" or not is_valid_systemd_unit(unit):
                    continue
                if active_state in ("active", "reloading"):
                    state = "active"
                elif active_state == "failed":
                    state = "failed"
                elif active_state == "activating":
                    state = "degraded"
                else:
                    state = "inactive"
                items[unit] = {
                    "unitName": unit,
                    "name": _human_service_name(unit),
                    "description": desc[:180],
                    "state": state,
                    "subState": sub_state,
                    "loadState": load_state,
                    "unitFileState": None,
                    "enabled": None,
                    "installed": True,
                    "initSystem": init,
                }
        except (OSError, subprocess.SubprocessError):
            pass

        # 2) Archivos de unidad instalados (incluye deshabilitados/no cargados)
        try:
            proc_files = subprocess.run(
                [
                    bins["systemctl"],
                    "list-unit-files",
                    "--type=service",
                    "--no-pager",
                    "--no-legend",
                    "--plain",
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=6,
                shell=False,
                check=False,
            )
            for raw_line in (proc_files.stdout or "").splitlines():
                parts = raw_line.strip().split()
                if len(parts) < 2:
                    continue
                unit, file_state = parts[0], parts[1]
                if not unit.endswith(".service") or unit.endswith("@.service"):
                    continue
                if not is_valid_systemd_unit(unit):
                    continue
                enabled: bool | None = None
                if file_state in ("enabled", "enabled-runtime"):
                    enabled = True
                elif file_state in ("disabled", "masked", "masked-runtime"):
                    enabled = False

                if unit in items:
                    items[unit]["unitFileState"] = file_state
                    items[unit]["enabled"] = enabled
                else:
                    items[unit] = {
                        "unitName": unit,
                        "name": _human_service_name(unit),
                        "description": "",
                        "state": "inactive",
                        "subState": file_state,
                        "loadState": "installed",
                        "unitFileState": file_state,
                        "enabled": enabled,
                        "installed": True,
                        "initSystem": init,
                    }
        except (OSError, subprocess.SubprocessError):
            pass

    elif init == "openrc":
        statuses: dict[str, str] = {}
        rc_status_bin = command_exists("rc-status")
        if rc_status_bin:
            try:
                proc = subprocess.run(
                    [rc_status_bin, "-a"],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=6,
                    shell=False,
                    check=False,
                )
                for line in (proc.stdout or "").splitlines():
                    m = re.match(r"^\s*([a-zA-Z0-9_.@-]+)\s+\[\s*([a-zA-Z0-9_ -]+)\s*\]", line)
                    if m:
                        statuses[m.group(1)] = m.group(2).strip().lower()
            except (OSError, subprocess.SubprocessError):
                pass
        init_dir = Path("/etc/init.d")
        if init_dir.is_dir():
            try:
                for entry in sorted(init_dir.iterdir()):
                    name = entry.name
                    if (
                        name.startswith(".")
                        or name in _SYSV_SKIP_NAMES
                        or not entry.is_file()
                        or not os.access(entry, os.X_OK)
                        or not is_valid_systemd_unit(name)
                    ):
                        continue
                    raw_st = statuses.get(name, "stopped")
                    if "started" in raw_st:
                        state = "active"
                    elif "crashed" in raw_st or "failed" in raw_st:
                        state = "failed"
                    else:
                        state = "inactive"
                    items[name] = {
                        "unitName": name,
                        "name": _human_service_name(name),
                        "description": "Servicio OpenRC (/etc/init.d)",
                        "state": state,
                        "subState": raw_st,
                        "loadState": "installed",
                        "unitFileState": "enabled" if name in statuses else None,
                        "enabled": True if name in statuses else None,
                        "installed": True,
                        "initSystem": init,
                    }
            except OSError:
                pass

    elif init == "sysvinit":
        statuses_sysv: dict[str, str] = {}
        if bins["service"]:
            try:
                proc = subprocess.run(
                    [bins["service"], "--status-all"],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=8,
                    shell=False,
                    check=False,
                )
                combined = f"{proc.stdout or ''}\n{proc.stderr or ''}"
                for line in combined.splitlines():
                    m = re.match(r"^\s*\[\s*([+\-?])\s*\]\s+(\S+)", line)
                    if m:
                        statuses_sysv[m.group(2)] = m.group(1)
            except (OSError, subprocess.SubprocessError):
                pass
        init_dir = Path("/etc/init.d")
        if init_dir.is_dir():
            try:
                for entry in sorted(init_dir.iterdir()):
                    name = entry.name
                    if (
                        name.startswith(".")
                        or name in _SYSV_SKIP_NAMES
                        or ".dpkg-" in name
                        or name.endswith((".bak", ".orig", ".old"))
                        or not entry.is_file()
                        or not os.access(entry, os.X_OK)
                        or not is_valid_systemd_unit(name)
                    ):
                        continue
                    mark = statuses_sysv.get(name, "?")
                    if mark == "+":
                        state = "active"
                        sub = "running"
                    elif mark == "-":
                        state = "inactive"
                        sub = "stopped"
                    else:
                        state = "inactive"
                        sub = "unknown"
                    items[name] = {
                        "unitName": name,
                        "name": _human_service_name(name),
                        "description": "Servicio SysVinit (/etc/init.d)",
                        "state": state,
                        "subState": sub,
                        "loadState": "installed",
                        "unitFileState": None,
                        "enabled": None,
                        "installed": True,
                        "initSystem": init,
                    }
            except OSError:
                pass

    state_rank = {"active": 0, "failed": 1, "degraded": 2, "inactive": 3}
    services = sorted(
        items.values(),
        key=lambda s: (state_rank.get(s["state"], 9), s["unitName"].lower()),
    )
    running = sum(1 for s in services if s["state"] == "active")
    failed = sum(1 for s in services if s["state"] in ("failed", "degraded"))
    stopped = len(services) - running - failed

    return {
        "initSystem": init,
        "available": init in ("systemd", "openrc", "sysvinit"),
        "services": services[:limit],
        "summary": {
            "total": len(services),
            "running": running,
            "stopped": stopped,
            "failed": failed,
        },
    }


def control_unit(unit_name: str, action: str) -> tuple[bool, str, str]:
    """Ejecuta start/stop/restart/reload con systemd, OpenRC o SysVinit.

    Devuelve (ok, mensaje_detalle, init_system).
    """
    if action not in ALLOWED_ACTIONS:
        return False, "Acción no permitida.", "none"
    if not is_valid_systemd_unit(unit_name):
        return False, "Nombre de unidad inválido.", "none"

    init, bins = detect_init_system()

    if init == "systemd" and bins["systemctl"]:
        cmd = [bins["systemctl"], action, unit_name]
    elif init == "openrc" and bins["rcService"]:
        name = resolve_openrc_name(unit_name)
        if not name:
            return False, f"Servicio '{unit_name}' no encontrado en OpenRC.", init
        cmd = [bins["rcService"], name, action]
    elif init == "sysvinit":
        name, script = resolve_sysv_script(unit_name)
        if not name or not script:
            return False, f"Script para '{unit_name}' no encontrado en /etc/init.d.", init
        cmd = [bins["service"], name, action] if bins["service"] else [str(script), action]
    else:
        return False, "No hay gestor de servicios (systemd/SysVinit/OpenRC) disponible.", "none"

    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
            shell=False,
            check=False,
        )
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        return False, f"Error ejecutando {init}: {exc}"[:220], init

    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or f"Falló {init}.").strip()
        return False, err[:220], init

    return True, f"Ejecutado mediante {init}.", init
