"""Control de servicios systemd y gestor dinámico de backends FastAPI con venv."""

from __future__ import annotations

import os
import re
import socket
import subprocess
import sys
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any, Callable

from .db import SQLiteStore, now_iso
from .security import (
    generate_id,
    is_valid_asgi_module,
    is_valid_env_key,
    is_valid_slug,
    is_valid_systemd_unit,
    is_valid_venv_name,
    resolve_confined_path,
)
from .service_control import (
    _normalize_unit_key,
    control_unit,
    discover_system_services,
    probe_unit_status,
)
from .telegram_bot import TelegramNotifier
from .telemetry import TelemetryCollector

MAX_LOGS_PER_APP = 300


def _tcp_probe(host: str, port: int, timeout: float = 0.6) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


class ProcessManager:
    def __init__(
        self,
        store: SQLiteStore,
        telemetry: TelemetryCollector,
        telegram: TelegramNotifier,
        fastapi_base_dir: str | Path,
        *,
        on_event: Callable[[dict[str, Any]], None],
        on_services_change: Callable[[], None],
        on_fastapi_change: Callable[[], None],
    ) -> None:
        self.store = store
        self.telemetry = telemetry
        self.telegram = telegram
        self.fastapi_base_dir = Path(fastapi_base_dir).resolve()
        self.fastapi_base_dir.mkdir(parents=True, exist_ok=True)
        self.on_event = on_event
        self.on_services_change = on_services_change
        self.on_fastapi_change = on_fastapi_change
        self._procs: dict[str, subprocess.Popen[str]] = {}
        self._states: dict[str, str] = {}
        self._started_at: dict[str, str] = {}
        self._last_error: dict[str, str | None] = {}
        self._logs: dict[str, deque[dict[str, str]]] = {}

    def _append_log(self, app_id: str, stream: str, message: str) -> None:
        buf = self._logs.setdefault(app_id, deque(maxlen=MAX_LOGS_PER_APP))
        buf.append({"timestamp": now_iso(), "stream": stream, "message": message[:1000]})

    def get_logs(self, app_id: str) -> list[dict[str, str]]:
        return list(self._logs.get(app_id, ()))

    # ---- Services ----
    @staticmethod
    def _safe_port(value: Any) -> int | None:
        if value is None or value == "" or isinstance(value, bool):
            return None
        try:
            port = int(value)
        except (TypeError, ValueError):
            return None
        return port if 1 <= port <= 65535 else None

    def list_services(self) -> list[dict[str, Any]]:
        caps = self.telemetry.get_capabilities()
        mgr_ok = bool(caps.get("serviceManagerAvailable") or caps.get("systemctlAvailable"))
        init_system = str(caps.get("initSystem") or "none")
        out: list[dict[str, Any]] = []
        for s in self.store.list_services():
            state = "unavailable"
            detail = "No disponible en este entorno"
            pid: int | None = None
            mem_bytes: int | None = None
            installed = False
            enabled: bool | None = None
            svc_init = init_system
            port = self._safe_port(s.get("port"))
            kind = str(s.get("kind") or "systemd")
            unit_name = str(s.get("unitName") or "")

            try:
                if kind == "internal":
                    state = "active"
                    detail = "Proceso FastAPI principal activo"
                    pid = os.getpid()
                    installed = True
                    enabled = True
                elif kind == "systemd" and mgr_ok and is_valid_systemd_unit(unit_name):
                    probed = probe_unit_status(unit_name)
                    state = str(probed.get("state") or "unavailable")
                    detail = str(probed.get("detail") or "Estado no disponible")
                    pid = probed.get("pid")
                    mem_bytes = probed.get("memoryBytes")
                    installed = bool(probed.get("installed", state != "unavailable"))
                    enabled = probed.get("enabled")
                    svc_init = str(probed.get("initSystem") or init_system)
                    if state == "unavailable" and port is not None:
                        if _tcp_probe("127.0.0.1", port):
                            state = "active"
                            installed = True
                            detail = f"Puerto {port} respondiendo"
                elif port is not None:
                    installed = True
                    if _tcp_probe("127.0.0.1", port):
                        state = "active"
                        detail = f"Puerto {port} respondiendo"
                    else:
                        state = "inactive"
                        detail = f"Puerto {port} sin respuesta"
            except Exception as exc:
                state = "unavailable"
                installed = False
                detail = f"Error al consultar servicio: {str(exc)[:120]}"

            out.append(
                {
                    **s,
                    "port": port,
                    "state": state,
                    "stateDetail": detail,
                    "pid": pid,
                    "memoryBytes": mem_bytes,
                    "installed": installed,
                    "enabled": enabled,
                    "initSystem": svc_init,
                    "lastCheckedAt": now_iso(),
                }
            )
        return out

    def discover_services(self) -> dict[str, Any]:
        payload = discover_system_services()
        monitored_map: dict[str, str] = {}
        for s in self.store.list_services():
            key = _normalize_unit_key(str(s.get("unitName") or ""))
            if key:
                monitored_map[key] = str(s["id"])
        for entry in payload.get("services", []):
            key = _normalize_unit_key(str(entry.get("unitName") or ""))
            svc_id = monitored_map.get(key)
            entry["monitored"] = svc_id is not None
            entry["serviceId"] = svc_id
        return payload

    def control_discovered_unit(
        self, unit_name: str, action: str, actor: str, actor_role: str
    ) -> tuple[bool, str]:
        if action not in ("start", "stop", "restart", "reload"):
            return False, "Acción no permitida."
        if not is_valid_systemd_unit(unit_name):
            return False, "Nombre de unidad inválido."
        caps = self.telemetry.get_capabilities()
        if not (caps.get("serviceManagerAvailable") or caps.get("systemctlAvailable")):
            return False, "No hay gestor de servicios (systemd/SysVinit/OpenRC) disponible en este entorno."

        ok, detail_msg, init_sys = control_unit(unit_name, action)
        if not ok:
            evt = self.store.add_event(
                "error",
                "servicios",
                actor,
                actor_role,
                f"Error en {unit_name} ({action})",
                detail_msg[:200],
            )
            self.on_event(evt)
            return False, f"{init_sys} rechazó la operación (verifica permisos sudo/root): {detail_msg[:160]}"

        # Si también está registrado en el panel, actualizar métricas de acción
        target_key = _normalize_unit_key(unit_name)
        for svc in self.store.list_services():
            if _normalize_unit_key(str(svc.get("unitName") or "")) == target_key:
                svc["restartCount"] = int(svc.get("restartCount") or 0) + (
                    1 if action in ("restart", "reload") else 0
                )
                svc["lastActionAt"] = now_iso()
                self.store.upsert_service(svc)
                break

        evt = self.store.add_event(
            "info",
            "servicios",
            actor,
            actor_role,
            f"Servicio {unit_name}: {action}",
            f"Unidad controlada directamente ({init_sys}).",
        )
        self.on_event(evt)
        self.telegram.notify_event("service", f"Servicio {unit_name}: {action}", f"Actor: {actor}")
        self.on_services_change()
        return True, f"Acción '{action}' aplicada en {unit_name} ({init_sys})."

    def control_service(
        self, service_id: str, action: str, actor: str, actor_role: str
    ) -> tuple[bool, str]:
        if action not in ("start", "stop", "restart", "reload"):
            return False, "Acción no permitida."
        svc = self.store.find_service(service_id)
        if not svc:
            return False, "Servicio no encontrado."
        if svc["kind"] == "internal":
            return False, "El panel principal no puede detenerse desde la interfaz."
        caps = self.telemetry.get_capabilities()
        if not (caps.get("serviceManagerAvailable") or caps.get("systemctlAvailable")):
            return False, "No hay gestor de servicios (systemd/SysVinit/OpenRC) disponible en este entorno."
        if not is_valid_systemd_unit(svc["unitName"]):
            return False, "Nombre de unidad inválido."

        ok, detail_msg, init_sys = control_unit(svc["unitName"], action)
        if not ok:
            evt = self.store.add_event(
                "error",
                "servicios",
                actor,
                actor_role,
                f"Error en {svc['name']} ({action})",
                detail_msg[:200],
            )
            self.on_event(evt)
            return False, f"{init_sys} rechazó la operación (verifica permisos sudo/root): {detail_msg[:160]}"

        svc["restartCount"] = int(svc.get("restartCount") or 0) + (
            1 if action in ("restart", "reload") else 0
        )
        svc["lastActionAt"] = now_iso()
        self.store.upsert_service(svc)
        evt = self.store.add_event(
            "info",
            "servicios",
            actor,
            actor_role,
            f"Servicio {svc['name']}: {action}",
            f"Unidad {svc['unitName']} actualizada ({init_sys}).",
        )
        self.on_event(evt)
        self.telegram.notify_event("service", f"Servicio {svc['name']}: {action}", f"Actor: {actor}")
        self.on_services_change()
        return True, f"Acción '{action}' aplicada en {svc['name']} ({init_sys})."

    # ---- FastAPI Backends ----
    def _public_app(self, d: dict[str, Any]) -> dict[str, Any]:
        proc = self._procs.get(d["id"])
        running = proc is not None and proc.poll() is None
        state = self._states.get(d["id"], "running" if running else "stopped")
        if not running and state == "running":
            state = "stopped"
        venv_python = Path(d["venvPath"]) / "bin" / "python"
        uvicorn_bin = Path(d["venvPath"]) / "bin" / "uvicorn"
        module_file = d["modulePath"].split(":", 1)[0].replace(".", "/") + ".py"
        has_main = (Path(d["projectDir"]) / module_file).exists()
        return {
            **d,
            "envVars": [
                {
                    "key": v.get("key", ""),
                    "value": "••••••" if (v.get("secret") and v.get("value")) else v.get("value", ""),
                    "secret": bool(v.get("secret")),
                }
                for v in (d.get("envVars") or [])
            ],
            "state": state,
            "pid": proc.pid if running and proc else None,
            "cpuPercent": None,
            "memoryBytes": None,
            "pythonReady": venv_python.exists(),
            "uvicornReady": uvicorn_bin.exists(),
            "hasMainFile": has_main,
            "startedAt": self._started_at.get(d["id"]) if running else None,
            "lastError": self._last_error.get(d["id"]),
        }

    def list_fastapi_apps(self) -> list[dict[str, Any]]:
        return [self._public_app(d) for d in self.store.list_fastapi_apps()]

    def _sanitize_env_vars(
        self, raw_vars: Any, existing: list[dict[str, Any]] | None = None
    ) -> list[dict[str, Any]]:
        if not isinstance(raw_vars, list):
            return existing or []
        prev_map = {str(v.get("key")): v for v in (existing or [])}
        cleaned: list[dict[str, Any]] = []
        for entry in raw_vars[:40]:
            if not isinstance(entry, dict):
                continue
            key = str(entry.get("key") or "").strip().upper()
            if not is_valid_env_key(key):
                continue
            secret = bool(entry.get("secret"))
            val = str(entry.get("value") or "")
            if secret and val == "••••••" and key in prev_map:
                val = str(prev_map[key].get("value") or "")
            cleaned.append({"key": key, "value": val[:512], "secret": secret})
        return cleaned

    def create_fastapi_app(
        self, payload: dict[str, Any], actor: str, actor_role: str
    ) -> dict[str, Any]:
        name = str(payload.get("name") or "").strip()[:60]
        slug = str(payload.get("slug") or "").strip().lower()
        module_path = str(payload.get("modulePath") or "main:app").strip()
        venv_name = str(payload.get("venvName") or ".venv").strip()
        host = str(payload.get("host") or "127.0.0.1").strip()
        port = int(payload.get("port") or 8001)
        workers = int(max(1, min(8, int(payload.get("workers") or 1))))
        description = str(payload.get("description") or "").strip()[:200]

        if not name or not is_valid_slug(slug):
            raise ValueError("Nombre o identificador (slug) inválido.")
        if not is_valid_asgi_module(module_path):
            raise ValueError("Módulo ASGI inválido (usa formato modulo:app).")
        if not is_valid_venv_name(venv_name):
            raise ValueError("Nombre de entorno virtual inválido.")
        if host not in ("127.0.0.1", "0.0.0.0", "localhost"):
            raise ValueError("Host inválido (usa 127.0.0.1, localhost o 0.0.0.0).")
        if port < 1024 or port > 65535:
            raise ValueError("El puerto debe estar entre 1024 y 65535.")

        project_dir = resolve_confined_path(self.fastapi_base_dir, slug)
        if not project_dir:
            raise ValueError("Ruta de proyecto inválida.")
        venv_path = resolve_confined_path(project_dir, venv_name)
        if not venv_path:
            raise ValueError("Ruta de venv inválida.")

        project_dir.mkdir(parents=True, exist_ok=True)
        main_py = project_dir / "main.py"
        if not main_py.exists():
            main_py.write_text(
                f'from fastapi import FastAPI\n\napp = FastAPI(title="{name}")\n\n@app.get("/health")\ndef health():\n    return {{"status": "ok", "service": "{slug}"}}\n',
                encoding="utf-8",
            )

        now = now_iso()
        rec = {
            "id": generate_id("api"),
            "name": name,
            "slug": slug,
            "projectDir": str(project_dir),
            "modulePath": module_path,
            "venvName": venv_name,
            "venvPath": str(venv_path),
            "host": host,
            "port": port,
            "workers": workers,
            "description": description,
            "envVars": self._sanitize_env_vars(payload.get("envVars")),
            "restartCount": 0,
            "createdAt": now,
            "updatedAt": now,
        }
        self.store.upsert_fastapi_app(rec)
        evt = self.store.add_event(
            "info", "fastapi", actor, actor_role, f"FastAPI registrada: {name}", f"{module_path} :{port}"
        )
        self.on_event(evt)
        self.on_fastapi_change()
        return self._public_app(rec)

    def update_fastapi_app(
        self, app_id: str, payload: dict[str, Any], actor: str, actor_role: str
    ) -> dict[str, Any]:
        rec = self.store.find_fastapi_app(app_id)
        if not rec:
            raise LookupError("Backend FastAPI no encontrado.")
        if isinstance(payload.get("name"), str) and payload["name"].strip():
            rec["name"] = payload["name"].strip()[:60]
        if isinstance(payload.get("modulePath"), str):
            mp = payload["modulePath"].strip()
            if not is_valid_asgi_module(mp):
                raise ValueError("Módulo ASGI inválido.")
            rec["modulePath"] = mp
        if isinstance(payload.get("venvName"), str):
            vn = payload["venvName"].strip()
            if not is_valid_venv_name(vn):
                raise ValueError("Nombre de entorno virtual inválido.")
            vp = resolve_confined_path(rec["projectDir"], vn)
            if not vp:
                raise ValueError("Ruta de venv inválida.")
            rec["venvName"] = vn
            rec["venvPath"] = str(vp)
        if isinstance(payload.get("port"), (int, float)):
            p = int(payload["port"])
            if p < 1024 or p > 65535:
                raise ValueError("Puerto fuera de rango.")
            rec["port"] = p
        if isinstance(payload.get("workers"), (int, float)):
            rec["workers"] = int(max(1, min(8, int(payload["workers"]))))
        if isinstance(payload.get("host"), str) and payload["host"].strip() in (
            "127.0.0.1",
            "0.0.0.0",
            "localhost",
        ):
            rec["host"] = payload["host"].strip()
        if isinstance(payload.get("description"), str):
            rec["description"] = payload["description"].strip()[:200]
        if "envVars" in payload:
            rec["envVars"] = self._sanitize_env_vars(payload["envVars"], rec.get("envVars"))
        rec["updatedAt"] = now_iso()
        self.store.upsert_fastapi_app(rec)
        evt = self.store.add_event(
            "info", "fastapi", actor, actor_role, f"FastAPI actualizada: {rec['name']}", ""
        )
        self.on_event(evt)
        self.on_fastapi_change()
        return self._public_app(rec)

    def delete_fastapi_app(self, app_id: str, actor: str, actor_role: str) -> bool:
        rec = self.store.find_fastapi_app(app_id)
        if not rec:
            return False
        self.control_fastapi(app_id, "stop", actor, actor_role)
        deleted = self.store.delete_fastapi_app(app_id)
        if deleted:
            evt = self.store.add_event(
                "warning", "fastapi", actor, actor_role, f"FastAPI eliminada: {rec['name']}", ""
            )
            self.on_event(evt)
            self.on_fastapi_change()
        return deleted

    def provision_venv(
        self, app_id: str, packages: list[str], actor: str, actor_role: str
    ) -> dict[str, Any]:
        rec = self.store.find_fastapi_app(app_id)
        if not rec:
            raise LookupError("Backend FastAPI no encontrado.")
        self._states[app_id] = "provisioning"
        self.on_fastapi_change()

        safe_pkgs = [
            p.strip()
            for p in packages
            if isinstance(p, str) and re.match(r"^[a-zA-Z0-9._\[\]>=<!~,-]{1,64}$", p.strip())
        ]
        if not safe_pkgs:
            safe_pkgs = ["fastapi", "uvicorn"]

        def _worker() -> None:
            try:
                self._append_log(app_id, "system", f"Creando venv en {rec['venvPath']}...")
                proc = subprocess.run(
                    [sys.executable, "-m", "venv", rec["venvPath"]],
                    capture_output=True,
                    text=True,
                    timeout=90,
                    shell=False,
                    check=False,
                )
                if proc.returncode != 0:
                    raise RuntimeError((proc.stderr or "Error creando venv").strip())
                pip_bin = str(Path(rec["venvPath"]) / "bin" / "pip")
                if Path(pip_bin).exists():
                    self._append_log(app_id, "system", f"Instalando: {', '.join(safe_pkgs)}")
                    iproc = subprocess.run(
                        [pip_bin, "install", *safe_pkgs],
                        capture_output=True,
                        text=True,
                        timeout=180,
                        shell=False,
                        check=False,
                    )
                    if iproc.returncode != 0:
                        raise RuntimeError((iproc.stderr or "Error instalando paquetes").strip())
                self._states[app_id] = "stopped"
                self._last_error[app_id] = None
                self._append_log(app_id, "system", "Entorno virtual listo.")
                evt = self.store.add_event(
                    "info", "fastapi", actor, actor_role, f"Venv listo: {rec['name']}", ""
                )
                self.on_event(evt)
            except Exception as exc:
                self._states[app_id] = "error"
                self._last_error[app_id] = str(exc)[:300]
                self._append_log(app_id, "stderr", str(exc)[:400])
            finally:
                self.on_fastapi_change()

        threading.Thread(target=_worker, daemon=True).start()
        return {"ok": True, "message": "Aprovisionamiento de entorno virtual iniciado."}

    def control_fastapi(
        self, app_id: str, action: str, actor: str, actor_role: str
    ) -> tuple[bool, str]:
        rec = self.store.find_fastapi_app(app_id)
        if not rec:
            return False, "Backend FastAPI no encontrado."
        if action not in ("start", "stop", "restart"):
            return False, "Acción inválida."

        if action in ("stop", "restart"):
            proc = self._procs.pop(app_id, None)
            if proc and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
            self._states[app_id] = "stopped"
            if action == "stop":
                self._append_log(app_id, "system", "Instancia detenida.")
                self.on_fastapi_change()
                return True, f"{rec['name']} detenida."

        uvicorn_bin = Path(rec["venvPath"]) / "bin" / "uvicorn"
        if not uvicorn_bin.exists():
            return False, "uvicorn no está instalado en el entorno virtual. Ejecuta Aprovisionar primero."

        env = os.environ.copy()
        for v in rec.get("envVars") or []:
            if is_valid_env_key(str(v.get("key", ""))):
                env[str(v["key"])] = str(v.get("value", ""))

        try:
            proc = subprocess.Popen(
                [
                    str(uvicorn_bin),
                    rec["modulePath"],
                    "--host",
                    rec["host"],
                    "--port",
                    str(rec["port"]),
                    "--workers",
                    str(rec["workers"]),
                ],
                cwd=rec["projectDir"],
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                shell=False,
            )
            self._procs[app_id] = proc
            self._states[app_id] = "running"
            self._started_at[app_id] = now_iso()
            self._last_error[app_id] = None
            rec["restartCount"] = int(rec.get("restartCount") or 0) + (1 if action == "restart" else 0)
            self.store.upsert_fastapi_app(rec)
            self._append_log(app_id, "system", f"Iniciado PID {proc.pid} en {rec['host']}:{rec['port']}")

            def _pipe(stream: Any, label: str) -> None:
                for line in iter(stream.readline, ""):
                    self._append_log(app_id, label, line.rstrip("\n"))

            if proc.stdout:
                threading.Thread(target=_pipe, args=(proc.stdout, "stdout"), daemon=True).start()
            if proc.stderr:
                threading.Thread(target=_pipe, args=(proc.stderr, "stderr"), daemon=True).start()

            evt = self.store.add_event(
                "info", "fastapi", actor, actor_role, f"FastAPI {action}: {rec['name']}", ""
            )
            self.on_event(evt)
            self.telegram.notify_event("fastapi", f"FastAPI {rec['name']}: {action}", f"Actor: {actor}")
            self.on_fastapi_change()
            return True, f"{rec['name']} iniciada en puerto {rec['port']}."
        except OSError as exc:
            self._states[app_id] = "error"
            self._last_error[app_id] = str(exc)
            return False, f"No se pudo iniciar uvicorn: {exc}"

    def shutdown_all(self) -> None:
        for app_id, proc in list(self._procs.items()):
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
        self._procs.clear()
