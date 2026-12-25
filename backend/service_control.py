"""Abstracción segura multi-init (systemd, SysVinit, OpenRC) para servicios Linux."""

from __future__ import annotations

import os
import subprocess
from pathlib import Path
from typing import Any

from .security import command_exists, is_valid_systemd_unit

ALLOWED_ACTIONS = ("start", "stop", "restart", "reload")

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
                    "--property=ActiveState,SubState,MainPID,MemoryCurrent",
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
            active = kv.get("ActiveState", "")
            sub = kv.get("SubState", "")
            if active == "active":
                state = "active"
            elif active == "failed":
                state = "failed"
            elif active in ("inactive", "deactivating"):
                state = "inactive"
            else:
                state = "unavailable"
            detail = f"{active} ({sub}) · systemd" if active else "Unidad no encontrada"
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
            }
        except (OSError, subprocess.SubprocessError, ValueError):
            return {
                "state": "unavailable",
                "detail": "No se pudo consultar systemd",
                "pid": None,
                "memoryBytes": None,
                "initSystem": init,
            }

    if init == "openrc" and bins["rcService"]:
        name = resolve_openrc_name(unit_name)
        if not name:
            return {
                "state": "unavailable",
                "detail": "Servicio no encontrado (OpenRC)",
                "pid": None,
                "memoryBytes": None,
                "initSystem": init,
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
            if proc.returncode == 0 or "started" in combined:
                state = "active"
                detail = f"activo ({name} · OpenRC)"
            elif "crashed" in combined or "failed" in combined:
                state = "failed"
                detail = f"falló ({name} · OpenRC)"
            elif "could not find" in combined or "not found" in combined:
                state = "unavailable"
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
            }
        except (OSError, subprocess.SubprocessError, ValueError):
            return {
                "state": "unavailable",
                "detail": "No se pudo consultar OpenRC",
                "pid": None,
                "memoryBytes": None,
                "initSystem": init,
            }

    if init == "sysvinit":
        name, script = resolve_sysv_script(unit_name)
        if not name or not script:
            return {
                "state": "unavailable",
                "detail": "Script no encontrado en /etc/init.d",
                "pid": None,
                "memoryBytes": None,
                "initSystem": init,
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
            }
        except (OSError, subprocess.SubprocessError, ValueError):
            return {
                "state": "unavailable",
                "detail": "No se pudo consultar SysVinit",
                "pid": None,
                "memoryBytes": None,
                "initSystem": init,
            }

    return {
        "state": "unavailable",
        "detail": "Gestor de servicios no disponible",
        "pid": None,
        "memoryBytes": None,
        "initSystem": "none",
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
