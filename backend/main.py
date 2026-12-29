"""Servidor principal FastAPI + WebSocket + SQLite3 para el panel Ánodo."""

from __future__ import annotations

import asyncio
import json
import os
import re
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from urllib.parse import quote

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, Response, StreamingResponse

from .battery import BatteryMonitor
from .db import SQLiteStore, now_iso
from .file_browser import MAX_UPLOAD_BYTES, FileAccessError, FileBrowserService
from .openvpn_manager import OpenVpnManager
from .power_manager import PowerManager, map_profile_alias
from .process_manager import ProcessManager
from .security import (
    ALL_PERMISSIONS,
    LoginRateLimiter,
    extract_bearer_token,
    generate_id,
    hash_password,
    is_privileged_os_user,
    is_valid_pam_service,
    is_valid_slug,
    is_valid_systemd_unit,
    is_valid_username,
    sanitize_permissions,
    sign_media_ticket,
    sign_session_token,
    timing_safe_equal,
    verify_media_ticket,
    verify_os_credentials,
    verify_password,
    verify_session_token,
)
from .remote_monitor import HostKeyMismatchError, RemoteHostMonitor
from .security_monitor import SecurityMonitor, extract_client_ip
from .telegram_bot import TelegramNotifier
from .telemetry import TelemetryCollector, get_suggested_os_user, list_os_users
from .vault_manager import VaultBusyError, VaultManager, VaultOwnershipError

RAW_AUTH_MODE = os.environ.get("AUTH_MODE", "auto").lower()
_raw_pam = os.environ.get("PAM_SERVICE", "login")
PAM_SERVICE = _raw_pam if is_valid_pam_service(_raw_pam) else "login"
INITIAL_SUPERADMINS = [
    s.strip() for s in os.environ.get("INITIAL_SUPERADMIN", "").split(",") if s.strip()
]

FASTAPI_BASE_DIR = Path(os.environ.get("FASTAPI_BASE_DIR", "fastapi_apps")).resolve()
FILE_BROWSER_ROOT = Path(os.environ.get("FILE_BROWSER_ROOT", ".")).resolve()
VAULT_BASE_DIR = Path(
    os.environ.get("VAULT_BASE_DIR", str(FILE_BROWSER_ROOT / "baules_cifrados"))
).resolve()
DIST_DIR = Path(os.getcwd()).resolve() / "dist"

store = SQLiteStore()
telemetry = TelemetryCollector(str(FASTAPI_BASE_DIR), str(FILE_BROWSER_ROOT), str(VAULT_BASE_DIR))
login_limiter = LoginRateLimiter(max_attempts=10, window_seconds=300)

_ws_clients: dict[WebSocket, dict[str, Any]] = {}
_main_loop: asyncio.AbstractEventLoop | None = None


def _schedule_broadcast(msg_type: str, payload: Any) -> None:
    if _main_loop is None or not _ws_clients:
        return
    asyncio.run_coroutine_threadsafe(_broadcast_ws(msg_type, payload), _main_loop)


async def _broadcast_ws(msg_type: str, payload: Any) -> None:
    if not _ws_clients:
        return
    encoded = json.dumps({"type": msg_type, "payload": payload})
    stale: list[WebSocket] = []
    for ws, meta in list(_ws_clients.items()):
        if msg_type == "event:new" and not meta.get("canReadEvents"):
            continue
        try:
            await ws.send_text(encoded)
        except Exception:
            stale.append(ws)
    for ws in stale:
        _ws_clients.pop(ws, None)


def emit_event(evt: dict[str, Any]) -> None:
    _schedule_broadcast("event:new", evt)


telegram = TelegramNotifier(store, emit_event)
for _env_admin in INITIAL_SUPERADMINS:
    telegram.register_known_env_user(_env_admin)
battery_monitor = BatteryMonitor(store, telegram, emit_event)
power_manager = PowerManager(store, battery_monitor, telegram, emit_event)
openvpn_manager = OpenVpnManager(store, emit_event)
file_browser = FileBrowserService(FILE_BROWSER_ROOT)
def _notify_vault_opened(vault: dict[str, Any], method: str, actor: str) -> None:
    def _send() -> None:
        try:
            owner = str(vault.get("ownerUsername") or actor)
            latest = telemetry.get_latest()
            host = str(((latest or {}).get("host") or {}).get("hostname") or "")
            if not host:
                try:
                    import socket
                    host = socket.gethostname()
                except OSError:
                    host = "servidor"
            engine = str(vault.get("engine") or "encfs")
            auto_lock_raw = vault.get("autoLockMinutes")
            auto_lock_min = int(auto_lock_raw) if auto_lock_raw is not None else 10
            lock_line = (
                f"Cierre automático: {auto_lock_min} min sin acceso a archivos."
                if auto_lock_min > 0
                else "Cierre automático: desactivado."
            )
            text = (
                f"Ánodo — Baúl cifrado abierto\n"
                f"Baúl: {vault.get('name')}\n"
                f"Titular: {owner}\n"
                f"Abierto por: {actor}\n"
                f"Método: {method} ({engine})\n"
                f"Servidor: {host}\n"
                f"{lock_line}"
            )
            res = telegram.send_to_user(owner, text)
            if not res.get("ok"):
                emit_event(
                    store.add_event(
                        "info",
                        "baul",
                        owner,
                        "Sistema",
                        f"Aviso Telegram de apertura pendiente: {vault.get('name')}",
                        str(res.get("detail") or ""),
                    )
                )
        except Exception:
            pass

    threading.Thread(target=_send, daemon=True).start()


def _notify_vault_security(vault: dict[str, Any], title: str, detail: str, _actor: str) -> None:
    def _send() -> None:
        try:
            owner = str(vault.get("ownerUsername") or _actor)
            latest = telemetry.get_latest()
            host = str(((latest or {}).get("host") or {}).get("hostname") or "servidor")
            text = (
                f"Ánodo — {title}\n"
                f"Baúl: {vault.get('name')}\n"
                f"Titular: {owner}\n"
                f"Servidor: {host}\n"
                f"{detail}"
            )
            telegram.send_to_user(owner, text)
        except Exception:
            pass

    threading.Thread(target=_send, daemon=True).start()


security_monitor = SecurityMonitor(store, telegram, emit_event)
remote_monitor = RemoteHostMonitor(store, telegram, emit_event)
vault_manager = VaultManager(
    store,
    VAULT_BASE_DIR,
    FILE_BROWSER_ROOT,
    emit_event,
    on_vault_opened=_notify_vault_opened,
    on_vault_security_event=_notify_vault_security,
)
telemetry.set_battery_provider(battery_monitor.get_latest)

process_manager = ProcessManager(
    store,
    telemetry,
    telegram,
    FASTAPI_BASE_DIR,
    on_event=emit_event,
    on_services_change=lambda: _schedule_broadcast(
        "services:update", process_manager.list_services()
    ),
    on_fastapi_change=lambda: _schedule_broadcast(
        "fastapi:update", process_manager.list_fastapi_apps()
    ),
)


def _effective_auth_mode() -> str:
    os_ready = bool(telemetry.get_capabilities().get("osAuthReady"))
    if RAW_AUTH_MODE == "local":
        return "local"
    if RAW_AUTH_MODE == "pam":
        return "pam" if os_ready else "local"
    return "pam" if os_ready else "local"


def _resolve_session_user(token: str | None) -> dict[str, Any] | None:
    payload = verify_session_token(token)
    if not payload:
        return None
    if payload.get("authSource") == "env":
        telegram.register_known_env_user(payload["sub"])
        super_role = store.find_role("superadmin")
        file_prefs = store.get_user_file_prefs(payload["sub"])
        return {
            "username": payload["sub"],
            "displayName": payload["sub"],
            "roleId": "superadmin",
            "roleName": super_role["name"] if super_role else "Superadministrador",
            "permissions": super_role["permissions"] if super_role else list(ALL_PERMISSIONS),
            "authSource": "env",
            "language": store.get_user_language_override(payload["sub"]),
            "telegramUsername": store.get_user_telegram_username(payload["sub"]),
            **file_prefs,
        }
    admin = store.find_admin(payload["sub"])
    if not admin or not admin["enabled"]:
        return None
    role = store.find_role(admin["roleId"])
    if not role:
        return None
    file_prefs = store.get_user_file_prefs(admin["username"])
    return {
        "username": admin["username"],
        "displayName": admin["displayName"] or admin["username"],
        "roleId": role["id"],
        "roleName": role["name"],
        "permissions": role["permissions"],
        "authSource": admin["authSource"],
        "language": "en" if admin.get("language") == "en" else "es",
        "telegramUsername": store.get_user_telegram_username(admin["username"]),
        **file_prefs,
    }


def require_auth(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    token = extract_bearer_token(authorization)
    user = _resolve_session_user(token)
    if not user:
        raise HTTPException(
            status_code=401,
            detail="Sesión no válida o expirada. Inicia sesión nuevamente.",
        )
    return user


def require_permission(perm: str):
    def _dep(user: dict[str, Any] = Depends(require_auth)) -> dict[str, Any]:
        if perm not in user.get("permissions", []):
            raise HTTPException(
                status_code=403,
                detail=f"Permiso insuficiente ({perm}) para el rol {user.get('roleName', 'desconocido')}.",
            )
        return user

    return _dep


def _make_forbidden_checker(username: str):
    return lambda abs_path: vault_manager.is_path_forbidden_for_user(abs_path, username)


def _touch_vault_path(raw_path: str, username: str) -> None:
    if not raw_path:
        return
    try:
        p = Path(raw_path)
        if not p.is_absolute():
            p = (FILE_BROWSER_ROOT / raw_path).resolve()
        else:
            p = p.resolve()
        vault_manager.touch_path(p, username)
    except Exception:
        pass


async def _handle_telegram_command(cmd: str, args: list[str]) -> str:
    latest = telemetry.get_latest()
    host = latest["host"]["hostname"]
    if cmd in ("/start", "/ayuda", "/help"):
        return "\n".join(
            [
                f"Comandos disponibles — Ánodo ({host})",
                "/estado — CPU, RAM, disco, temperatura, uptime y batería",
                "/energia — Perfil de energía y estado de batería",
                "/perfil <ahorro|equilibrado|rendimiento>",
                "/servicios — Estado de servicios",
                "/reiniciar <id_o_unidad>",
                "/fastapi — Backends FastAPI",
                "/restartapi <slug> — Reiniciar backend FastAPI",
                "/openvpn — Clientes VPN activos",
                "/baules — Resumen de baúles cifrados",
                "/apagar confirmar — Apagado controlado",
            ]
        )
    if cmd == "/estado":
        bat = latest["battery"]
        bat_line = (
            f"Batería: {bat['percent']}% ({bat['state']})" if bat.get("detected") else "Energía: AC (sin batería)"
        )
        temp_info = latest.get("temperature") or {}
        temp_line = (
            f"\nTemperatura: {float(temp_info['celsius']):.1f}°C ({temp_info.get('sensorName') or 'sensor'})"
            if temp_info.get("detected") and isinstance(temp_info.get("celsius"), (int, float))
            else ""
        )
        uptime_sec = int(latest["host"].get("uptimeSeconds") or 0)
        up_hours = uptime_sec // 3600
        up_mins = (uptime_sec % 3600) // 60
        return (
            f"Estado — {host}\n"
            f"CPU: {latest['cpu']['usagePercent']}%\n"
            f"RAM: {latest['memory']['usagePercent']}%\n"
            f"Disco: {latest['primaryDiskPercent']}%"
            f"{temp_line}\n"
            f"Uptime: {up_hours}h {up_mins}m\n"
            f"{bat_line}"
        )
    if cmd == "/energia":
        st = power_manager.get_status()
        return (
            f"Energía — {host}\n"
            f"Perfil: {st['currentProfile'] or st['currentRaw'] or 'N/D'} ({st['backend']})\n"
            f"Umbral apagado auto: {st['rules']['batteryCriticalThresholdPercent']}%"
        )
    if cmd == "/perfil":
        if not args:
            return "Uso: /perfil <ahorro|equilibrado|rendimiento>"
        mapped = map_profile_alias(args[0])
        if not mapped:
            return "Perfil no reconocido. Usa: ahorro, equilibrado o rendimiento."
        try:
            power_manager.set_profile(mapped, "telegram", "Bot autorizado")
            return f"Perfil de energía actualizado a: {mapped}."
        except Exception as exc:
            return f"No se pudo cambiar el perfil: {exc}"
    if cmd == "/servicios":
        svcs = process_manager.list_services()
        return "\n".join(f"• {s['name']} ({s['unitName']}): {s['state']}" for s in svcs) or "Sin servicios."
    if cmd == "/reiniciar":
        if not args:
            return "Uso: /reiniciar <id_o_unidad>"
        target = " ".join(args).strip().lower()
        match = next(
            (
                s
                for s in process_manager.list_services()
                if s["id"].lower() == target
                or s["unitName"].lower() == target
                or s["name"].lower() == target
            ),
            None,
        )
        if not match:
            return "Servicio no encontrado."
        _, msg = process_manager.control_service(match["id"], "restart", "telegram", "Bot autorizado")
        return msg
    if cmd == "/fastapi":
        apps = process_manager.list_fastapi_apps()
        return (
            "\n".join(f"• {a['name']} ({a['slug']}, :{a['port']}): {a['state']}" for a in apps)
            or "Sin backends FastAPI registrados."
        )
    if cmd == "/restartapi":
        if not args:
            return "Uso: /restartapi <slug>"
        target = " ".join(args).strip().lower()
        match = next(
            (
                a
                for a in process_manager.list_fastapi_apps()
                if a["slug"].lower() == target or a["name"].lower() == target
            ),
            None,
        )
        if not match:
            return f'Backend FastAPI "{target}" no encontrado. Consulta /fastapi.'
        ok, msg = process_manager.control_fastapi(match["id"], "restart", "telegram", "Bot autorizado")
        return f"✅ {msg}" if ok else f"⚠️ {msg}"
    if cmd == "/openvpn":
        st = openvpn_manager.get_status()
        lines = [f"OpenVPN: {st['serviceState']} · Activos: {len(st['activeClients'])}"]
        for c in st["activeClients"][:15]:
            lines.append(f"• {c['commonName']} ({c['virtualAddress'] or c['realAddress']})")
        return "\n".join(lines)
    if cmd == "/baules":
        all_vaults = store.list_vaults()
        mounted_count = sum(
            1
            for v in all_vaults
            if v.get("lastOpenedAt")
            and (not v.get("lastClosedAt") or v["lastOpenedAt"] > v["lastClosedAt"])
        )
        return (
            f"🔐 Baúles cifrados registrados: {len(all_vaults)} "
            f"(último estado abierto aprox.: {mounted_count}). "
            "Para abrir/cerrar usa el panel web por seguridad."
        )
    if cmd == "/apagar":
        if len(args) < 1 or args[0].lower() != "confirmar":
            return "Para confirmar el apagado envía: /apagar confirmar"
        res = power_manager.request_shutdown("telegram", "Bot autorizado", "Orden manual por Telegram")
        return res["message"]
    return "Comando no reconocido. Envía /ayuda para ver las opciones."


async def _background_loops() -> None:
    tick = 0
    # Desfasar primer sondeo SSH unos segundos para no coincidir con servicios/FastAPI/OpenVPN
    last_host_poll = time.monotonic() - max(0, remote_monitor.get_poll_interval() - 6)
    while True:
        await asyncio.sleep(2.0)
        tick += 1
        try:
            battery_monitor.poll()
            snap = telemetry.sample()
            telegram.evaluate_telemetry(snap)
            if _ws_clients:
                await _broadcast_ws("telemetry:tick", snap)
            if tick % 5 == 0:
                openvpn_manager.poll_connections()
                asyncio.get_running_loop().run_in_executor(None, security_monitor.poll_ssh_failures)
                if _ws_clients:
                    await _broadcast_ws("services:update", process_manager.list_services())
                    await _broadcast_ws("fastapi:update", process_manager.list_fastapi_apps())
            now_mono = time.monotonic()
            if (tick % 5 != 0) and (now_mono - last_host_poll >= remote_monitor.get_poll_interval()):
                last_host_poll = now_mono
                def _poll_hosts_bg() -> None:
                    hosts = remote_monitor.poll_all()
                    if hosts and _ws_clients:
                        _schedule_broadcast("hosts:update", hosts)
                asyncio.get_running_loop().run_in_executor(None, _poll_hosts_bg)
            if tick % 15 == 0:
                power_manager.record_heartbeat()
                closed_ids = vault_manager.enforce_idle_locks()
                if closed_ids and _ws_clients:
                    await _broadcast_ws("vaults:locked", {"ids": closed_ids})
            if tick % 300 == 15:
                asyncio.get_running_loop().run_in_executor(None, vault_manager.run_scheduled_backups)
        except Exception:
            pass


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global _main_loop
    _main_loop = asyncio.get_running_loop()
    caps = telemetry.init_capabilities()
    battery_monitor.set_capabilities(caps["upscAvailable"], caps["apcaccessAvailable"])
    power_manager.set_capabilities(
        caps["powerprofilesctlAvailable"], caps["cpupowerAvailable"], caps["tunedAvailable"]
    )
    openvpn_manager.set_capabilities(
        caps["openvpnAvailable"], caps["easyrsaAvailable"], caps["systemctlAvailable"]
    )
    vault_manager.set_capabilities(
        telemetry.encfs_path, telemetry.fusermount_path, telemetry.gocryptfs_path
    )
    battery_monitor.poll(force=True)
    openvpn_manager.poll_connections()
    telemetry.sample()

    telegram.set_command_handler(
        _handle_telegram_command,
        lambda coro: asyncio.run_coroutine_threadsafe(coro, _main_loop).result(timeout=20),
    )
    telegram.start_polling()
    try:
        latest_snap = telemetry.get_latest()
        host_name = str(((latest_snap or {}).get("host") or {}).get("hostname") or "")
        power_manager.notify_if_machine_booted(host_name or None)
    except Exception:
        pass
    bg_task = asyncio.create_task(_background_loops())
    try:
        yield
    finally:
        try:
            power_manager.record_heartbeat()
        except Exception:
            pass
        bg_task.cancel()
        telegram.stop_polling()
        try:
            remote_monitor.close_all_sockets()
        except Exception:
            pass
        process_manager.shutdown_all()
        store.close()


app = FastAPI(title="Ánodo Server Dashboard", docs_url=None, redoc_url=None, lifespan=lifespan)


@app.middleware("http")
async def security_headers_middleware(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    return response


@app.exception_handler(HTTPException)
async def http_exception_handler(request: Request, exc: HTTPException):
    try:
        path = request.url.path
        if path.startswith("/api/") and not path.startswith("/api/auth/login"):
            ip = extract_client_ip(request)
            if exc.status_code == 403:
                token = extract_bearer_token(request.headers.get("authorization"))
                session_user = _resolve_session_user(token) if token else None
                actor = session_user["username"] if session_user else "desconocido"
                security_monitor.record_unauthorized(
                    source="API Web (403)",
                    actor=actor,
                    ip=ip,
                    action=f"Acceso denegado a {path[:80]}",
                    detail=str(exc.detail)[:220],
                    level="warning",
                    cooldown_key=f"api403:{ip}:{actor}:{path[:40]}",
                    event_cooldown_sec=60,
                )
            elif exc.status_code == 401 and extract_bearer_token(request.headers.get("authorization")):
                security_monitor.record_invalid_bearer_hit(ip, path)
    except Exception:
        pass
    return JSONResponse(status_code=exc.status_code, content={"error": str(exc.detail)})


# ---- Auth ----
@app.get("/api/auth/status")
def auth_status():
    caps = telemetry.get_capabilities()
    mode = _effective_auth_mode()
    return {
        "needsBootstrap": False if mode == "pam" else store.needs_bootstrap(),
        "envOverrideActive": bool(os.environ.get("ADMIN_PASSCODE", "").strip()),
        "pamAvailable": bool(caps["pamtesterAvailable"] or caps["libpamAvailable"]),
        "libpamAvailable": bool(caps["libpamAvailable"]),
        "shadowReadable": bool(caps["shadowReadable"]),
        "osAuthReady": bool(caps["osAuthReady"]),
        "pamService": PAM_SERVICE,
        "authMode": mode,
        "suggestedOsUser": get_suggested_os_user(),
        "osUsers": [{**u, "homeDir": ""} for u in list_os_users()],
    }


@app.post("/api/auth/bootstrap", status_code=201)
async def auth_bootstrap(request: Request):
    if _effective_auth_mode() == "pam":
        raise HTTPException(
            status_code=409,
            detail="La autenticación nativa PAM está activa. Inicia sesión con tu usuario de Linux.",
        )
    if not store.needs_bootstrap():
        raise HTTPException(status_code=409, detail="El panel ya fue inicializado.")

    body = await request.json()
    username = str(body.get("username") or get_suggested_os_user()).strip()
    password = str(body.get("password") or "")
    display_name = str(body.get("displayName") or username).strip()[:60]
    if not is_valid_username(username):
        raise HTTPException(status_code=400, detail="Nombre de usuario inválido.")
    if len(password) < 8:
        raise HTTPException(status_code=400, detail="La contraseña debe tener al menos 8 caracteres.")

    now = now_iso()
    language = "en" if body.get("language") == "en" else "es"
    store.upsert_admin(
        {
            "username": username,
            "displayName": display_name or username,
            "roleId": "superadmin",
            "enabled": True,
            "authSource": "local",
            "language": language,
            "passwordHash": hash_password(password),
            "createdAt": now,
            "lastLoginAt": now,
        }
    )
    evt = store.add_event(
        "info",
        "seguridad",
        username,
        "Superadministrador",
        "Cuenta principal reclamada",
        f"Acceso inicializado para '{username}' en SQLite3.",
    )
    emit_event(evt)
    token = sign_session_token(username, "superadmin", "local")
    return {"token": token, "user": _resolve_session_user(token)}


@app.post("/api/auth/login")
async def auth_login(request: Request):
    body = await request.json()
    username = str(body.get("username") or "").strip()
    password = str(body.get("password") or "")
    client_ip = extract_client_ip(request)
    rate_key = f"{client_ip}:{username.lower()}"

    if login_limiter.is_blocked(rate_key):
        security_monitor.record_unauthorized(
            source="Panel Web (bloqueo)",
            actor=username or "desconocido",
            ip=client_ip,
            action="Bloqueo temporal por intentos fallidos",
            detail=f"Demasiados intentos de acceso para '{username}' desde {client_ip}.",
            level="critical",
            cooldown_key=f"login_lock:{client_ip}:{username.lower()}",
            event_cooldown_sec=60,
        )
        raise HTTPException(
            status_code=429,
            detail="Demasiados intentos fallidos. Espera 5 minutos antes de reintentar.",
        )
    if not is_valid_username(username) or not password:
        raise HTTPException(status_code=400, detail="Ingresa tu usuario y contraseña.")

    env_pass = os.environ.get("ADMIN_PASSCODE", "").strip()
    if env_pass and timing_safe_equal(password, env_pass):
        login_limiter.reset(rate_key)
        evt = store.add_event(
            "info",
            "seguridad",
            username,
            "Superadministrador",
            "Inicio de sesión (clave de entorno)",
            "Autenticación mediante ADMIN_PASSCODE.",
        )
        emit_event(evt)
        token = sign_session_token(username, "superadmin", "env")
        return {"token": token, "user": _resolve_session_user(token)}

    caps = telemetry.get_capabilities()
    mode = _effective_auth_mode()
    admin = store.find_admin(username)

    if not admin and mode == "pam" and len(store.list_admins()) == 0:
        allowed = (
            username in INITIAL_SUPERADMINS
            if INITIAL_SUPERADMINS
            else is_privileged_os_user(username)
        )
        if not allowed:
            login_limiter.record_failure(rate_key)
            security_monitor.record_unauthorized(
                source="Panel Web (PAM)",
                actor=username,
                ip=client_ip,
                action="Intento de acceso con usuario sin privilegios",
                detail=f"El usuario '{username}' intentó acceder desde {client_ip} sin privilegios iniciales.",
                level="warning",
                cooldown_key=f"login_nopriv:{client_ip}:{username.lower()}",
                event_cooldown_sec=30,
            )
            raise HTTPException(status_code=401, detail="Usuario sin privilegios iniciales.")
        ok, method = verify_os_credentials(
            username,
            password,
            pamtester_available=caps["pamtesterAvailable"],
            libpam_available=caps["libpamAvailable"],
            python_path=caps["pythonPath"],
            pam_service=PAM_SERVICE,
        )
        if not ok:
            login_limiter.record_failure(rate_key)
            security_monitor.record_unauthorized(
                source="Panel Web (PAM)",
                actor=username,
                ip=client_ip,
                action="Fallo de autenticación PAM",
                detail=f"Contraseña del sistema incorrecta para '{username}' desde {client_ip}.",
                level="warning",
                cooldown_key=f"login_pam:{client_ip}:{username.lower()}",
                event_cooldown_sec=15,
            )
            raise HTTPException(status_code=401, detail="Usuario o contraseña del sistema incorrectos.")
        now = now_iso()
        admin = {
            "username": username,
            "displayName": username,
            "roleId": "superadmin",
            "enabled": True,
            "authSource": "pam",
            "language": "en" if body.get("language") == "en" else "es",
            "passwordHash": None,
            "createdAt": now,
            "lastLoginAt": now,
        }
        store.upsert_admin(admin)
        login_limiter.reset(rate_key)
        token = sign_session_token(username, "superadmin", "pam")
        return {"token": token, "user": _resolve_session_user(token)}

    if not admin or not admin["enabled"]:
        login_limiter.record_failure(rate_key)
        security_monitor.record_unauthorized(
            source="Panel Web",
            actor=username,
            ip=client_ip,
            action="Intento de acceso con usuario no autorizado",
            detail=f"Usuario inexistente o deshabilitado: '{username}' desde {client_ip}.",
            level="warning",
            cooldown_key=f"login_unknown:{client_ip}:{username.lower()}",
            event_cooldown_sec=30,
        )
        raise HTTPException(status_code=401, detail="Credenciales inválidas o usuario sin acceso.")

    ok = False
    if (admin["authSource"] == "pam" or mode == "pam") and caps["osAuthReady"]:
        ok, _ = verify_os_credentials(
            username,
            password,
            pamtester_available=caps["pamtesterAvailable"],
            libpam_available=caps["libpamAvailable"],
            python_path=caps["pythonPath"],
            pam_service=PAM_SERVICE,
        )
    elif admin.get("passwordHash"):
        ok = verify_password(password, str(admin["passwordHash"]))

    if not ok:
        login_limiter.record_failure(rate_key)
        security_monitor.record_unauthorized(
            source="Panel Web",
            actor=username,
            ip=client_ip,
            action="Fallo de autenticación en el panel",
            detail=f"Contraseña incorrecta para '{username}' desde {client_ip}.",
            level="warning",
            cooldown_key=f"login_fail:{client_ip}:{username.lower()}",
            event_cooldown_sec=15,
        )
        raise HTTPException(status_code=401, detail="Usuario o contraseña incorrectos.")

    login_limiter.reset(rate_key)
    admin["lastLoginAt"] = now_iso()
    store.upsert_admin(admin)
    used_src = "pam" if (caps["osAuthReady"] and mode == "pam") else admin["authSource"]
    token = sign_session_token(admin["username"], admin["roleId"], used_src)
    return {"token": token, "user": _resolve_session_user(token)}


@app.get("/api/auth/me")
def auth_me(user: dict[str, Any] = Depends(require_auth)):
    return {"user": user}


@app.put("/api/auth/preferences")
async def update_auth_preferences(
    request: Request,
    user: dict[str, Any] = Depends(require_auth),
    authorization: str | None = Header(default=None),
):
    body = await request.json()
    has_lang = "language" in body
    has_sort_by = "fileSortBy" in body
    has_sort_dir = "fileSortDir" in body
    has_hidden = "showHiddenFiles" in body
    has_tg_user = "telegramUsername" in body
    if not (has_lang or has_sort_by or has_sort_dir or has_hidden or has_tg_user):
        raise HTTPException(status_code=400, detail="No se proporcionaron preferencias válidas.")

    if has_lang:
        lang = body.get("language")
        if lang not in ("es", "en"):
            raise HTTPException(status_code=400, detail='Idioma inválido. Usa "es" o "en".')
        if user["authSource"] == "env":
            store.set_user_language_override(user["username"], lang)
        else:
            admin = store.find_admin(user["username"])
            if not admin:
                raise HTTPException(status_code=404, detail="Usuario no encontrado.")
            admin["language"] = lang
            store.upsert_admin(admin)

    if has_sort_by or has_sort_dir or has_hidden:
        if has_sort_by and body.get("fileSortBy") not in ("name", "modified", "size", "type"):
            raise HTTPException(status_code=400, detail="Criterio de orden inválido.")
        if has_sort_dir and body.get("fileSortDir") not in ("asc", "desc"):
            raise HTTPException(status_code=400, detail="Dirección de orden inválida.")
        if has_hidden and not isinstance(body.get("showHiddenFiles"), bool):
            raise HTTPException(status_code=400, detail="Valor inválido para showHiddenFiles.")
        store.set_user_file_prefs(user["username"], body)

    if has_tg_user:
        raw_tg = body.get("telegramUsername")
        if not isinstance(raw_tg, str):
            raise HTTPException(status_code=400, detail="Nombre de usuario de Telegram inválido.")
        try:
            store.set_user_telegram_username(user["username"], raw_tg)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        telegram.restart_polling()

    token = extract_bearer_token(authorization)
    return {"user": _resolve_session_user(token)}


# ---- Telemetry & Capabilities ----
@app.get("/api/telemetry")
def get_telemetry(_user: dict[str, Any] = Depends(require_permission("metrics:read"))):
    return telemetry.get_latest()


@app.get("/api/capabilities")
def get_capabilities(_user: dict[str, Any] = Depends(require_auth)):
    return telemetry.get_capabilities()


@app.get("/api/battery")
def get_battery(_user: dict[str, Any] = Depends(require_permission("metrics:read"))):
    battery_monitor.poll(force=True)
    return battery_monitor.get_summary()


# ---- Services ----
@app.get("/api/services")
def list_services(_user: dict[str, Any] = Depends(require_permission("metrics:read"))):
    return {"services": process_manager.list_services()}


@app.get("/api/services/discover")
def discover_services(_user: dict[str, Any] = Depends(require_permission("metrics:read"))):
    return process_manager.discover_services()


@app.post("/api/services", status_code=201)
async def add_service(request: Request, user: dict[str, Any] = Depends(require_permission("services:control"))):
    body = await request.json()
    name = str(body.get("name") or "").strip()[:60]
    unit = str(body.get("unitName") or "").strip()
    desc = str(body.get("description") or "").strip()[:200]
    kind = "tcp" if str(body.get("kind") or "systemd") == "tcp" else "systemd"
    raw_port = body.get("port")
    port: int | None = None
    if raw_port not in (None, ""):
        try:
            port = int(raw_port)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="Puerto TCP inválido.")
        if port < 1 or port > 65535:
            raise HTTPException(status_code=400, detail="El puerto TCP debe estar entre 1 y 65535.")
    if kind == "tcp" and port is None:
        raise HTTPException(status_code=400, detail="Debes indicar un puerto TCP local.")
    if not name or not is_valid_systemd_unit(unit):
        raise HTTPException(status_code=400, detail="Nombre o unidad systemd inválidos.")
    norm_unit = unit.lower().removesuffix(".service")
    for existing in store.list_services():
        ex_norm = str(existing.get("unitName") or "").lower().removesuffix(".service")
        if ex_norm == norm_unit and existing.get("kind") == kind:
            raise HTTPException(status_code=409, detail=f"El servicio '{unit}' ya está registrado en el panel.")
    svc = {
        "id": generate_id("svc"),
        "name": name,
        "unitName": unit,
        "description": desc,
        "kind": kind,
        "port": port,
        "restartCount": 0,
        "lastActionAt": None,
    }
    store.upsert_service(svc)
    emit_event(store.add_event("info", "servicios", user["username"], user["roleName"], f"Servicio registrado: {name}", f"{unit} ({kind})"))
    return {"services": process_manager.list_services()}


@app.delete("/api/services/{service_id}")
def remove_service(service_id: str, user: dict[str, Any] = Depends(require_permission("services:control"))):
    if not store.delete_service(service_id):
        raise HTTPException(status_code=404, detail="Servicio no encontrado o protegido.")
    emit_event(store.add_event("warning", "servicios", user["username"], user["roleName"], "Servicio eliminado", service_id))
    return {"services": process_manager.list_services()}


@app.post("/api/services/unit/{unit_name}/{action}")
def control_service_unit(unit_name: str, action: str, user: dict[str, Any] = Depends(require_permission("services:control"))):
    ok, message = process_manager.control_discovered_unit(unit_name, action, user["username"], user["roleName"])
    if not ok:
        raise HTTPException(status_code=400, detail=message)
    return {
        "ok": True,
        "message": message,
        "services": process_manager.list_services(),
        "discovery": process_manager.discover_services(),
    }


@app.post("/api/services/{service_id}/{action}")
def control_service(service_id: str, action: str, user: dict[str, Any] = Depends(require_permission("services:control"))):
    ok, message = process_manager.control_service(service_id, action, user["username"], user["roleName"])
    if not ok:
        raise HTTPException(status_code=400, detail=message)
    return {"ok": True, "message": message, "services": process_manager.list_services()}


# ---- FastAPI Backends ----
@app.get("/api/fastapi")
def list_fastapi(_user: dict[str, Any] = Depends(require_permission("metrics:read"))):
    return {"apps": process_manager.list_fastapi_apps()}


@app.get("/api/fastapi/{app_id}/logs")
def fastapi_logs(app_id: str, _user: dict[str, Any] = Depends(require_permission("events:read"))):
    return {"logs": process_manager.get_logs(app_id)}


@app.post("/api/fastapi", status_code=201)
async def create_fastapi(request: Request, user: dict[str, Any] = Depends(require_permission("fastapi:manage"))):
    try:
        app_obj = process_manager.create_fastapi_app(await request.json(), user["username"], user["roleName"])
        return {"app": app_obj, "apps": process_manager.list_fastapi_apps()}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.put("/api/fastapi/{app_id}")
async def update_fastapi(app_id: str, request: Request, user: dict[str, Any] = Depends(require_permission("fastapi:manage"))):
    try:
        app_obj = process_manager.update_fastapi_app(app_id, await request.json(), user["username"], user["roleName"])
        return {"app": app_obj, "apps": process_manager.list_fastapi_apps()}
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.delete("/api/fastapi/{app_id}")
def delete_fastapi(app_id: str, user: dict[str, Any] = Depends(require_permission("fastapi:manage"))):
    if not process_manager.delete_fastapi_app(app_id, user["username"], user["roleName"]):
        raise HTTPException(status_code=404, detail="Backend FastAPI no encontrado.")
    return {"ok": True, "apps": process_manager.list_fastapi_apps()}


@app.post("/api/fastapi/{app_id}/provision")
async def provision_fastapi(app_id: str, request: Request, user: dict[str, Any] = Depends(require_permission("fastapi:manage"))):
    body = await request.json()
    raw_pkgs = body.get("packages") or ["fastapi", "uvicorn"]
    if isinstance(raw_pkgs, str):
        pkgs = [p.strip() for p in raw_pkgs.replace(",", " ").split() if p.strip()]
    else:
        pkgs = list(raw_pkgs)
    try:
        return process_manager.provision_venv(app_id, pkgs, user["username"], user["roleName"])
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.post("/api/fastapi/{app_id}/{action}")
def control_fastapi(app_id: str, action: str, user: dict[str, Any] = Depends(require_permission("fastapi:manage"))):
    ok, msg = process_manager.control_fastapi(app_id, action, user["username"], user["roleName"])
    if not ok:
        raise HTTPException(status_code=400, detail=msg)
    return {"ok": True, "message": msg, "apps": process_manager.list_fastapi_apps()}


# ---- Telegram ----
@app.get("/api/telegram")
def get_telegram(_user: dict[str, Any] = Depends(require_permission("metrics:read"))):
    return {"config": telegram.get_config_view()}


@app.put("/api/telegram")
async def put_telegram(request: Request, user: dict[str, Any] = Depends(require_permission("telegram:manage"))):
    view = telegram.update_config(await request.json())
    emit_event(
        store.add_event(
            "info",
            "telegram",
            user["username"],
            user["roleName"],
            "Configuración de Telegram actualizada",
            f"Alertas {'activadas' if view['enabled'] else 'desactivadas'} · Usuarios {view['enabledUserCount']}",
        )
    )
    return {"config": view}


@app.post("/api/telegram/test")
def test_telegram(user: dict[str, Any] = Depends(require_permission("telegram:manage"))):
    latest = telemetry.get_latest()
    message = "\n".join(
        [
            "✅ Prueba de alerta — Panel Ánodo",
            f"Host: {latest['host']['hostname']}",
            f"CPU: {latest['cpu']['usagePercent']}% · RAM: {latest['memory']['usagePercent']}% · Disco: {latest['primaryDiskPercent']}%",
            f"Enviado por: {user['username']} ({user['roleName']})",
        ]
    )
    res = telegram.send_message(message, force=True)
    if not res["ok"]:
        raise HTTPException(status_code=400, detail=res["detail"])
    return {
        "ok": True,
        "statusText": res["detail"],
        "config": telegram.get_config_view(),
    }


# ---- Events ----
@app.get("/api/events")
def get_events(
    level: str | None = Query(default=None),
    category: str | None = Query(default=None),
    q: str | None = Query(default=None),
    limit: int = Query(default=500, ge=1, le=500),
    _user: dict[str, Any] = Depends(require_permission("events:read")),
):
    return {"events": store.list_events(level=level, category=category, query=q, limit=limit)}


# ---- Users & Roles ----
@app.get("/api/users")
def get_users(_user: dict[str, Any] = Depends(require_permission("users:manage"))):
    return {
        "admins": store.list_admins(include_hash=False),
        "roles": store.list_roles(),
        "osUsers": [{**u, "homeDir": ""} for u in list_os_users()],
        "allPermissions": ALL_PERMISSIONS,
    }


@app.post("/api/users", status_code=201)
async def create_user(request: Request, user: dict[str, Any] = Depends(require_permission("users:manage"))):
    body = await request.json()
    username = str(body.get("username") or "").strip()
    display_name = str(body.get("displayName") or username).strip()[:60]
    role_id = str(body.get("roleId") or "viewer")
    auth_source = "pam" if body.get("authSource") == "pam" else "local"
    password = str(body.get("password") or "")
    if not is_valid_username(username):
        raise HTTPException(status_code=400, detail="Nombre de usuario inválido.")
    if store.find_admin(username):
        raise HTTPException(status_code=409, detail="El usuario ya está registrado.")
    if not store.find_role(role_id):
        raise HTTPException(status_code=400, detail="Rol no válido.")
    if auth_source == "local" and len(password) < 8:
        raise HTTPException(status_code=400, detail="La contraseña local debe tener al menos 8 caracteres.")
    language = "en" if body.get("language") == "en" else "es"
    store.upsert_admin(
        {
            "username": username,
            "displayName": display_name,
            "roleId": role_id,
            "enabled": True,
            "authSource": auth_source,
            "language": language,
            "passwordHash": hash_password(password) if auth_source == "local" else None,
            "createdAt": now_iso(),
            "lastLoginAt": None,
        }
    )
    emit_event(store.add_event("info", "usuarios", user["username"], user["roleName"], f"Administrador creado: {username}", role_id))
    return {"admins": store.list_admins(), "roles": store.list_roles()}


@app.put("/api/users/{username}")
async def update_user(username: str, request: Request, user: dict[str, Any] = Depends(require_permission("users:manage"))):
    admin = store.find_admin(username)
    if not admin:
        raise HTTPException(status_code=404, detail="Usuario no encontrado.")
    body = await request.json()
    if isinstance(body.get("displayName"), str):
        admin["displayName"] = body["displayName"].strip()[:60] or username
    if isinstance(body.get("roleId"), str) and store.find_role(body["roleId"]):
        admin["roleId"] = body["roleId"]
    if isinstance(body.get("enabled"), bool):
        if not body["enabled"] and admin["roleId"] == "superadmin" and store.count_enabled_superadmins() <= 1:
            raise HTTPException(status_code=400, detail="No puedes deshabilitar el último Superadministrador.")
        admin["enabled"] = body["enabled"]
    if isinstance(body.get("authSource"), str) and body["authSource"] in ("local", "pam"):
        admin["authSource"] = body["authSource"]
    if isinstance(body.get("language"), str) and body["language"] in ("es", "en"):
        admin["language"] = body["language"]
    if isinstance(body.get("password"), str) and body["password"]:
        if len(body["password"]) < 8:
            raise HTTPException(status_code=400, detail="La contraseña debe tener al menos 8 caracteres.")
        admin["passwordHash"] = hash_password(body["password"])
    store.upsert_admin(admin)
    telegram.restart_polling()
    emit_event(store.add_event("info", "usuarios", user["username"], user["roleName"], f"Administrador actualizado: {username}", ""))
    return {"admins": store.list_admins(), "roles": store.list_roles()}


@app.delete("/api/users/{username}")
def delete_user(username: str, user: dict[str, Any] = Depends(require_permission("users:manage"))):
    if username == user["username"]:
        raise HTTPException(status_code=400, detail="No puedes eliminar tu propia sesión activa.")
    admin = store.find_admin(username)
    if not admin:
        raise HTTPException(status_code=404, detail="Usuario no encontrado.")
    if admin["roleId"] == "superadmin" and store.count_enabled_superadmins() <= 1:
        raise HTTPException(status_code=400, detail="No puedes eliminar el último Superadministrador.")
    store.delete_admin(username)
    store.remove_user_telegram_data(username)
    telegram.restart_polling()
    emit_event(store.add_event("warning", "usuarios", user["username"], user["roleName"], f"Administrador eliminado: {username}", ""))
    return {"admins": store.list_admins(), "roles": store.list_roles()}


@app.post("/api/roles", status_code=201)
async def create_role(request: Request, user: dict[str, Any] = Depends(require_permission("users:manage"))):
    body = await request.json()
    role_id = str(body.get("id") or "").strip().lower()
    name = str(body.get("name") or "").strip()[:50]
    if not is_valid_slug(role_id) or not name:
        raise HTTPException(status_code=400, detail="ID o nombre de rol inválido.")
    if store.find_role(role_id):
        raise HTTPException(status_code=409, detail="Ese identificador de rol ya existe.")
    role = {
        "id": role_id,
        "name": name,
        "description": str(body.get("description") or "").strip()[:200],
        "permissions": sanitize_permissions(body.get("permissions")),
        "isSystem": False,
        "createdAt": now_iso(),
    }
    store.upsert_role(role)
    emit_event(store.add_event("info", "usuarios", user["username"], user["roleName"], f"Rol creado: {name}", role_id))
    return {"roles": store.list_roles()}


@app.put("/api/roles/{role_id}")
async def update_role(role_id: str, request: Request, user: dict[str, Any] = Depends(require_permission("users:manage"))):
    role = store.find_role(role_id)
    if not role:
        raise HTTPException(status_code=404, detail="Rol no encontrado.")
    body = await request.json()
    if isinstance(body.get("name"), str) and body["name"].strip():
        role["name"] = body["name"].strip()[:50]
    if isinstance(body.get("description"), str):
        role["description"] = body["description"].strip()[:200]
    if "permissions" in body:
        perms = sanitize_permissions(body["permissions"])
        if role_id == "superadmin":
            perms = list(dict.fromkeys([*perms, "users:manage", "metrics:read"]))
        role["permissions"] = perms
    store.upsert_role(role)
    emit_event(store.add_event("info", "usuarios", user["username"], user["roleName"], f"Rol actualizado: {role['name']}", ""))
    return {"roles": store.list_roles()}


@app.delete("/api/roles/{role_id}")
def delete_role(role_id: str, user: dict[str, Any] = Depends(require_permission("users:manage"))):
    if store.count_admins_with_role(role_id) > 0:
        raise HTTPException(status_code=400, detail="Reasigna los usuarios de este rol antes de eliminarlo.")
    if not store.delete_role(role_id):
        raise HTTPException(status_code=404, detail="Rol no encontrado o protegido.")
    emit_event(store.add_event("warning", "usuarios", user["username"], user["roleName"], f"Rol eliminado: {role_id}", ""))
    return {"roles": store.list_roles()}


# ---- Files ----
@app.get("/api/files")
def list_files(path: str = Query(default=""), user: dict[str, Any] = Depends(require_permission("files:read"))):
    try:
        res = file_browser.list_directory(
            path,
            _make_forbidden_checker(user["username"]),
            username=user["username"],
            default_to_home=True,
        )
        _touch_vault_path(str(res.get("absolutePath") or path), user["username"])
        return res
    except FileAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))


@app.get("/api/files/preview")
def preview_file(path: str = Query(default=""), user: dict[str, Any] = Depends(require_permission("files:read"))):
    try:
        res = file_browser.preview_file(
            path, _make_forbidden_checker(user["username"]), username=user["username"]
        )
        _touch_vault_path(path, user["username"])
        return res
    except FileAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))


@app.put("/api/files/save")
async def save_file(request: Request, user: dict[str, Any] = Depends(require_permission("files:manage"))):
    body = await request.json()
    try:
        target = str(body.get("path") or "")
        res = file_browser.save_file(
            target,
            str(body.get("content") or ""),
            _make_forbidden_checker(user["username"]),
            username=user["username"],
        )
        _touch_vault_path(target, user["username"])
        emit_event(store.add_event("info", "archivos", user["username"], user["roleName"], f"Archivo editado: {res['name']}", res["relativePath"]))
        return res
    except FileAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))


@app.post("/api/files/media-ticket")
async def media_ticket(request: Request, user: dict[str, Any] = Depends(require_permission("files:read"))):
    body = await request.json()
    rel = str(body.get("path") or "")
    try:
        info = file_browser.get_media_info(
            rel, _make_forbidden_checker(user["username"]), username=user["username"]
        )
        _touch_vault_path(rel, user["username"])
        ticket = sign_media_ticket(user["username"], rel, user["authSource"])
        return {
            "ticket": ticket,
            "mimeType": info["mimeType"],
            "sizeBytes": info["sizeBytes"],
            "name": info["name"],
            "mediaKind": info["mediaKind"],
        }
    except FileAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))


def _iter_tracked_file(file_path: Path, start: int, length: int, kind: str = "stream"):
    cancel_event = threading.Event()
    io_lock = threading.Lock()
    f = open(file_path, "rb")
    handle_id = vault_manager.register_open_handle(
        file_path,
        kind=kind,
        cancel_event=cancel_event,
        io_lock=io_lock,
        file_obj=f,
    )
    try:
        if start > 0:
            with io_lock:
                if cancel_event.is_set():
                    return
                f.seek(start)
        remaining = length
        while remaining > 0:
            if cancel_event.is_set():
                break
            with io_lock:
                if cancel_event.is_set():
                    break
                try:
                    chunk = f.read(min(65536, remaining))
                except (ValueError, OSError):
                    break
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk
    finally:
        vault_manager.unregister_open_handle(handle_id)
        with io_lock:
            try:
                if not f.closed:
                    f.close()
            except (OSError, ValueError):
                pass


@app.get("/api/files/stream")
def stream_media(ticket: str = Query(default=""), range_hdr: str | None = Header(default=None, alias="range")):
    payload = verify_media_ticket(ticket)
    if not payload:
        raise HTTPException(status_code=401, detail="Enlace multimedia inválido o expirado.")
    if payload["authSource"] == "env":
        if not os.environ.get("ADMIN_PASSCODE", "").strip():
            raise HTTPException(status_code=401, detail="Sesión inválida.")
    else:
        admin = store.find_admin(payload["sub"])
        role = store.find_role(admin["roleId"]) if admin else None
        if not admin or not admin["enabled"] or not role or "files:read" not in role["permissions"]:
            raise HTTPException(status_code=403, detail="Permiso revocado.")

    try:
        info = file_browser.get_media_info(
            payload["path"], _make_forbidden_checker(payload["sub"]), username=payload["sub"]
        )
    except FileAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))

    file_path: Path = info["fullPath"]
    _touch_vault_path(str(file_path), payload["sub"])
    total = int(info["sizeBytes"])
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Disposition": "inline",
        "Content-Security-Policy": "default-src 'none'",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
    }

    if total <= 0:
        return Response(status_code=200, media_type=info["mimeType"], headers=headers)

    if range_hdr and range_hdr.startswith("bytes="):
        parts = range_hdr[6:].split("-", 1)
        start = int(parts[0]) if parts[0].isdigit() else 0
        end = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else total - 1
        if start < 0 or end >= total or start > end:
            return JSONResponse(status_code=416, headers={"Content-Range": f"bytes */{total}"}, content={"error": "Rango inválido."})
        length = end - start + 1
        headers["Content-Range"] = f"bytes {start}-{end}/{total}"
        headers["Content-Length"] = str(length)
        return StreamingResponse(
            _iter_tracked_file(file_path, start, length, kind="stream"),
            status_code=206,
            media_type=info["mimeType"],
            headers=headers,
        )

    headers["Content-Length"] = str(total)
    return StreamingResponse(
        _iter_tracked_file(file_path, 0, total, kind="stream"),
        status_code=200,
        media_type=info["mimeType"],
        headers=headers,
    )


@app.get("/api/files/download")
def download_file(path: str = Query(default=""), user: dict[str, Any] = Depends(require_permission("files:read"))):
    try:
        full, name = file_browser.get_download_path(
            path, _make_forbidden_checker(user["username"]), username=user["username"]
        )
        _touch_vault_path(str(full), user["username"])
        safe_ascii = re.sub(r'[^A-Za-z0-9._ -]', "_", name) or "archivo"
        headers = {
            "Content-Disposition": f"attachment; filename=\"{safe_ascii}\"; filename*=UTF-8''{quote(name, safe='')}",
            "Content-Length": str(full.stat().st_size),
            "X-Content-Type-Options": "nosniff",
        }
        total = int(full.stat().st_size)
        if total <= 0:
            return Response(status_code=200, media_type="application/octet-stream", headers=headers)
        return StreamingResponse(
            _iter_tracked_file(full, 0, total, kind="download"),
            status_code=200,
            media_type="application/octet-stream",
            headers=headers,
        )
    except FileAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))


@app.post("/api/files/mkdir", status_code=201)
async def mkdir(request: Request, user: dict[str, Any] = Depends(require_permission("files:manage"))):
    body = await request.json()
    parent_path = str(body.get("parentPath") or "")
    name = str(body.get("name") or "")
    checker = _make_forbidden_checker(user["username"])
    try:
        file_browser.create_directory(parent_path, name, checker, username=user["username"])
        _touch_vault_path(parent_path, user["username"])
        emit_event(store.add_event("info", "archivos", user["username"], user["roleName"], f"Carpeta creada: {name}", f"{parent_path or '~'}"))
        return file_browser.list_directory(
            parent_path, checker, username=user["username"], default_to_home=True
        )
    except FileAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))
    except FileExistsError:
        raise HTTPException(status_code=409, detail="La carpeta ya existe.")


@app.post("/api/files/upload", status_code=201)
async def upload_file(
    request: Request,
    path: str = Query(default=""),
    name: str = Query(default=""),
    user: dict[str, Any] = Depends(require_permission("files:manage")),
):
    checker = _make_forbidden_checker(user["username"])
    try:
        target_dir, target_full, tmp_path, clean_name, mode = file_browser.prepare_upload_target(
            path, name, checker, username=user["username"]
        )
    except FileAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))

    content_length = request.headers.get("content-length")
    if content_length:
        try:
            if int(content_length) > MAX_UPLOAD_BYTES:
                limit_mb = MAX_UPLOAD_BYTES // (1024 * 1024)
                raise HTTPException(status_code=413, detail=f"El archivo supera el límite máximo de {limit_mb} MB.")
        except ValueError:
            pass

    bytes_written = 0
    try:
        fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    except PermissionError:
        raise HTTPException(status_code=403, detail="Permiso denegado para escribir en esta carpeta.")
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"No se pudo crear archivo temporal: {exc}")

    cancel_event = threading.Event()
    io_lock = threading.Lock()
    handle_id: str | None = None
    out_handle = None
    try:
        out_handle = os.fdopen(fd, "wb")
        handle_id = vault_manager.register_open_handle(
            tmp_path,
            kind="upload",
            cancel_event=cancel_event,
            io_lock=io_lock,
            file_obj=out_handle,
        )
        async for chunk in request.stream():
            if cancel_event.is_set():
                raise HTTPException(
                    status_code=409,
                    detail="Subida cancelada porque el baúl fue desmontado.",
                )
            if not chunk:
                continue
            bytes_written += len(chunk)
            if bytes_written > MAX_UPLOAD_BYTES:
                limit_mb = MAX_UPLOAD_BYTES // (1024 * 1024)
                raise HTTPException(
                    status_code=413,
                    detail=f"El archivo supera el límite máximo de {limit_mb} MB.",
                )
            with io_lock:
                if cancel_event.is_set() or out_handle.closed:
                    raise HTTPException(
                        status_code=409,
                        detail="Subida cancelada porque el baúl fue desmontado.",
                    )
                out_handle.write(chunk)
        with io_lock:
            if not out_handle.closed:
                out_handle.close()
        os.replace(str(tmp_path), str(target_full))
    except HTTPException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    except PermissionError:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise HTTPException(status_code=403, detail="Permiso denegado para guardar el archivo.")
    except Exception as exc:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise HTTPException(status_code=500, detail=f"Error guardando archivo: {exc}")
    finally:
        vault_manager.unregister_open_handle(handle_id)
        if out_handle is not None:
            with io_lock:
                try:
                    if not out_handle.closed:
                        out_handle.close()
                except (OSError, ValueError):
                    pass

    _touch_vault_path(str(target_full), user["username"])
    emit_event(
        store.add_event(
            "info",
            "archivos",
            user["username"],
            user["roleName"],
            f"Archivo cargado: {clean_name}",
            f"Ubicación: {target_dir.as_posix()} ({bytes_written} bytes)",
        )
    )
    return {
        "ok": True,
        "file": {
            "name": clean_name,
            "relativePath": target_full.as_posix(),
            "sizeBytes": bytes_written,
        },
        "listing": file_browser.list_directory(
            target_dir.as_posix(), checker, username=user["username"], default_to_home=True
        ),
    }


@app.post("/api/files/compress", status_code=201)
async def compress_files(request: Request, user: dict[str, Any] = Depends(require_permission("files:manage"))):
    body = await request.json()
    raw_paths = body.get("paths")
    if not isinstance(raw_paths, list):
        raise HTTPException(status_code=400, detail="Debes enviar una lista de rutas en 'paths'.")
    archive_format = str(body.get("format") or "zip")
    archive_name = str(body.get("name") or "")
    dest_dir = str(body.get("destDir") or "")
    checker = _make_forbidden_checker(user["username"])
    try:
        info = file_browser.compress_entries(
            [str(p) for p in raw_paths if isinstance(p, str)],
            archive_format=archive_format,
            archive_name=archive_name,
            dest_dir_raw=dest_dir,
            is_forbidden=checker,
            username=user["username"],
        )
        _touch_vault_path(str(info.get("relativePath") or dest_dir), user["username"])
        emit_event(
            store.add_event(
                "info",
                "archivos",
                user["username"],
                user["roleName"],
                f"Archivo comprimido: {info['name']}",
                f"{info['entryCount']} elemento(s) · {info['format']} · {info['relativePath']}",
            )
        )
        return {
            "ok": True,
            "archive": {
                "name": info["name"],
                "relativePath": info["relativePath"],
                "sizeBytes": info["sizeBytes"],
                "entryCount": info["entryCount"],
                "format": info["format"],
            },
            "listing": file_browser.list_directory(
                info["destDir"], checker, username=user["username"], default_to_home=True
            ),
        }
    except FileAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))


@app.post("/api/files/extract")
async def extract_file(request: Request, user: dict[str, Any] = Depends(require_permission("files:manage"))):
    body = await request.json()
    archive_path = str(body.get("path") or "")
    create_subfolder = bool(body.get("createSubfolder"))
    dest_dir = str(body.get("destDir") or "")
    checker = _make_forbidden_checker(user["username"])
    try:
        info = file_browser.extract_archive(
            archive_path,
            create_subfolder=create_subfolder,
            dest_dir_raw=dest_dir,
            is_forbidden=checker,
            username=user["username"],
        )
        _touch_vault_path(archive_path, user["username"])
        emit_event(
            store.add_event(
                "info",
                "archivos",
                user["username"],
                user["roleName"],
                f"Archivo descomprimido: {Path(archive_path).name}",
                f"{info['extractedCount']} archivo(s) en {info['destination']}",
            )
        )
        list_target = Path(archive_path).parent.as_posix() if create_subfolder and not dest_dir else info["destination"]
        return {
            "ok": True,
            "destination": info["destination"],
            "extractedCount": info["extractedCount"],
            "listing": file_browser.list_directory(
                list_target, checker, username=user["username"], default_to_home=True
            ),
        }
    except FileAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))


@app.delete("/api/files")
def delete_file(path: str = Query(default=""), user: dict[str, Any] = Depends(require_permission("files:manage"))):
    try:
        file_browser.delete_entry(
            path, _make_forbidden_checker(user["username"]), username=user["username"]
        )
        _touch_vault_path(path, user["username"])
        emit_event(store.add_event("warning", "archivos", user["username"], user["roleName"], "Elemento eliminado", path))
        return {"ok": True}
    except FileAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))


@app.post("/api/files/rename")
async def rename_file(request: Request, user: dict[str, Any] = Depends(require_permission("files:manage"))):
    body = await request.json()
    try:
        entry = file_browser.rename_entry(
            str(body.get("path") or ""),
            str(body.get("newName") or ""),
            _make_forbidden_checker(user["username"]),
            username=user["username"],
        )
        _touch_vault_path(str(entry.get("relativePath") or body.get("path") or ""), user["username"])
        emit_event(store.add_event("info", "archivos", user["username"], user["roleName"], f"Renombrado: {entry['name']}", entry["relativePath"]))
        return {"ok": True, "entry": entry}
    except FileAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))


# ---- Power ----
@app.get("/api/power")
def get_power(_user: dict[str, Any] = Depends(require_permission("metrics:read"))):
    battery_monitor.poll(force=True)
    return power_manager.get_status()


@app.put("/api/power/profile")
async def set_power_profile(request: Request, user: dict[str, Any] = Depends(require_permission("power:manage"))):
    body = await request.json()
    try:
        return power_manager.set_profile(str(body.get("profile") or ""), user["username"], user["roleName"])
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.put("/api/power/settings")
async def set_power_settings(request: Request, user: dict[str, Any] = Depends(require_permission("power:manage"))):
    return power_manager.update_battery_settings(await request.json(), user["username"], user["roleName"])


@app.post("/api/power/shutdown")
async def shutdown_server(request: Request, user: dict[str, Any] = Depends(require_permission("power:manage"))):
    body = await request.json()
    if body.get("confirm") is not True:
        raise HTTPException(status_code=400, detail="Debes confirmar explícitamente el apagado del servidor.")
    reason = str(body.get("reason") or "Apagado manual desde el panel web").strip()[:160]
    return power_manager.request_shutdown(user["username"], user["roleName"], reason)


# ---- OpenVPN ----
@app.get("/api/openvpn")
def get_openvpn(_user: dict[str, Any] = Depends(require_permission("metrics:read"))):
    return openvpn_manager.get_status()


@app.post("/api/openvpn/service/{action}")
def control_openvpn(action: str, user: dict[str, Any] = Depends(require_permission("openvpn:manage"))):
    try:
        return openvpn_manager.control_service(action, user["username"], user["roleName"])
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/openvpn/users", status_code=201)
async def create_openvpn_user(request: Request, user: dict[str, Any] = Depends(require_permission("openvpn:manage"))):
    body = await request.json()
    try:
        return openvpn_manager.create_user(
            str(body.get("username") or ""),
            str(body.get("email") or ""),
            str(body.get("notes") or ""),
            user["username"],
            user["roleName"],
        )
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/openvpn/users/{username}/revoke")
def revoke_openvpn_user(username: str, user: dict[str, Any] = Depends(require_permission("openvpn:manage"))):
    try:
        return openvpn_manager.revoke_user(username, user["username"], user["roleName"])
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.delete("/api/openvpn/users/{username}")
def delete_openvpn_user(username: str, user: dict[str, Any] = Depends(require_permission("openvpn:manage"))):
    try:
        if not openvpn_manager.delete_user_record(username, user["username"], user["roleName"]):
            raise HTTPException(status_code=404, detail="Usuario VPN no encontrado.")
        return openvpn_manager.get_status()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/openvpn/users/{username}/profile")
def download_openvpn_profile(username: str, _user: dict[str, Any] = Depends(require_permission("openvpn:manage"))):
    try:
        full, filename = openvpn_manager.get_client_profile_download(username)
        return FileResponse(full, filename=filename, media_type="application/x-openvpn-profile")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


# ---- Encrypted Vaults (per-user isolated) ----
def _vaults_meta(username: str) -> dict[str, Any]:
    caps = telemetry.get_capabilities()
    return {
        "vaults": vault_manager.list_vaults(username),
        "baseDir": str(vault_manager.vault_base_dir),
        "encfsAvailable": bool(caps.get("encfsAvailable")),
        "gocryptfsAvailable": bool(caps.get("gocryptfsAvailable")),
        "fusermountAvailable": bool(caps.get("fusermountAvailable")),
        "minPasswordLength": 10,
        "autoLockMinutes": 10,
        "backupRetentionCount": 3,
    }


@app.get("/api/vaults")
def list_vaults(user: dict[str, Any] = Depends(require_permission("metrics:read"))):
    return _vaults_meta(user["username"])


@app.post("/api/vaults", status_code=201)
async def create_vault(request: Request, user: dict[str, Any] = Depends(require_permission("vault:manage"))):
    try:
        result = vault_manager.register_vault(await request.json(), user["username"], user["roleName"])
        return {
            "vault": result["vault"],
            "initializedNow": result.get("initializedNow", False),
            "keyfileDownload": result.get("keyfileDownload"),
            "message": result.get("message", ""),
            **_vaults_meta(user["username"]),
        }
    except VaultOwnershipError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/vaults/{vault_id}/open")
async def open_vault(vault_id: str, request: Request, user: dict[str, Any] = Depends(require_permission("vault:manage"))):
    body = await request.json()
    secret = str(body.get("passphrase") or body.get("password") or "")
    keyfile_content = body.get("keyfileContent")
    try:
        vault = vault_manager.open_vault(
            vault_id,
            secret,
            user["username"],
            user["roleName"],
            keyfile_content=str(keyfile_content) if keyfile_content is not None and str(keyfile_content).strip() else None,
        )
        return {
            "ok": True,
            "message": f"Baúl \"{vault['name']}\" abierto correctamente.",
            "vault": vault,
            **_vaults_meta(user["username"]),
        }
    except VaultOwnershipError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/vaults/{vault_id}/keyfile/download")
def download_vault_keyfile(vault_id: str, user: dict[str, Any] = Depends(require_permission("vault:manage"))):
    try:
        keyfile_download = vault_manager.download_keyfile(vault_id, user["username"], user["roleName"])
        return {
            "ok": True,
            "keyfileDownload": keyfile_download,
        }
    except VaultOwnershipError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/vaults/{vault_id}/keyfile/regenerate")
async def regenerate_vault_keyfile(
    vault_id: str, request: Request, user: dict[str, Any] = Depends(require_permission("vault:manage"))
):
    body = await request.json()
    current_password = str(body.get("currentPassword") or body.get("password") or "")
    try:
        result = vault_manager.regenerate_keyfile(
            vault_id, current_password, user["username"], user["roleName"]
        )
        return {
            "ok": True,
            "message": result["message"],
            "vault": result["vault"],
            "keyfileDownload": result["keyfileDownload"],
            **_vaults_meta(user["username"]),
        }
    except VaultOwnershipError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/vaults/{vault_id}/reset-password")
async def reset_vault_password(vault_id: str, request: Request, user: dict[str, Any] = Depends(require_permission("vault:manage"))):
    body = await request.json()
    current_password = str(body.get("currentPassword") or "")
    keyfile_content = str(body.get("keyfileContent") or "")
    new_password = str(body.get("newPassword") or "")
    require_open = bool(body.get("requireOpen"))
    try:
        vault = vault_manager.reset_password(
            vault_id,
            new_password,
            user["username"],
            user["roleName"],
            current_password=current_password or None,
            keyfile_content=keyfile_content.strip() or None,
            require_open=require_open,
        )
        used_label = "key file" if keyfile_content.strip() else "contraseña actual"
        verb = "cambiada" if require_open else "restablecida"
        return {
            "ok": True,
            "message": f"Contraseña de \"{vault['name']}\" {verb} correctamente mediante {used_label}.",
            "vault": vault,
            **_vaults_meta(user["username"]),
        }
    except VaultOwnershipError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/vaults/{vault_id}/convert")
async def convert_vault(vault_id: str, request: Request, user: dict[str, Any] = Depends(require_permission("vault:manage"))):
    body = await request.json()
    current_password = str(body.get("currentPassword") or "")
    new_password = str(body.get("newPassword") or "")
    target_engine = str(body.get("targetEngine") or "")
    try:
        result = await asyncio.get_running_loop().run_in_executor(
            None,
            vault_manager.convert_vault,
            vault_id,
            current_password,
            new_password,
            target_engine,
            user["username"],
            user["roleName"],
        )
        return {
            "ok": True,
            "vault": result["vault"],
            "keyfileDownload": result["keyfileDownload"],
            "verifiedFiles": result["verifiedFiles"],
            "verifiedBytes": result["verifiedBytes"],
            "message": result["message"],
            **_vaults_meta(user["username"]),
        }
    except VaultOwnershipError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.patch("/api/vaults/{vault_id}/settings")
async def update_vault_settings(
    vault_id: str, request: Request, user: dict[str, Any] = Depends(require_permission("vault:manage"))
):
    try:
        vault = vault_manager.update_vault_settings(
            vault_id, await request.json(), user["username"], user["roleName"]
        )
        return {
            "ok": True,
            "vault": vault,
            **_vaults_meta(user["username"]),
        }
    except VaultOwnershipError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/vaults/{vault_id}/backups")
def list_vault_backups(vault_id: str, user: dict[str, Any] = Depends(require_permission("vault:manage"))):
    try:
        return {
            "backups": vault_manager.list_backups(vault_id, user["username"]),
            "progress": vault_manager.get_backup_progress(vault_id, user["username"]),
        }
    except VaultOwnershipError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.get("/api/vaults/{vault_id}/backups/progress")
def get_vault_backup_progress(vault_id: str, user: dict[str, Any] = Depends(require_permission("vault:manage"))):
    try:
        return {"progress": vault_manager.get_backup_progress(vault_id, user["username"])}
    except VaultOwnershipError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.post("/api/vaults/{vault_id}/backups", status_code=202)
async def create_vault_backup(vault_id: str, user: dict[str, Any] = Depends(require_permission("vault:manage"))):
    try:
        progress = vault_manager.start_backup_async(
            vault_id,
            "manual",
            user["username"],
            user["roleName"],
        )
        return {
            "ok": True,
            "started": True,
            "progress": progress,
            "backups": vault_manager.list_backups(vault_id, user["username"]),
            **_vaults_meta(user["username"]),
        }
    except VaultOwnershipError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/vaults/{vault_id}/backups/{backup_id}/restore")
async def restore_vault_backup(
    vault_id: str, backup_id: str, user: dict[str, Any] = Depends(require_permission("vault:manage"))
):
    try:
        vault = await asyncio.get_running_loop().run_in_executor(
            None,
            vault_manager.restore_backup,
            vault_id,
            backup_id,
            user["username"],
            user["roleName"],
        )
        return {
            "ok": True,
            "message": f"Baúl \"{vault['name']}\" restaurado desde la copia de seguridad.",
            "vault": vault,
            "backups": vault_manager.list_backups(vault_id, user["username"]),
            **_vaults_meta(user["username"]),
        }
    except VaultOwnershipError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/vaults/{vault_id}/close")
async def close_vault(
    vault_id: str,
    request: Request,
    user: dict[str, Any] = Depends(require_permission("vault:manage")),
):
    force_kill_pids: list[int] | None = None
    try:
        raw_body = await request.body()
        if raw_body and raw_body.strip():
            body = json.loads(raw_body.decode("utf-8"))
            if isinstance(body, dict) and isinstance(body.get("forceKillPids"), list):
                force_kill_pids = [
                    int(p)
                    for p in body["forceKillPids"]
                    if isinstance(p, int) and not isinstance(p, bool) and p > 1
                ]
    except (ValueError, UnicodeDecodeError):
        raise HTTPException(status_code=400, detail="Cuerpo JSON inválido.")

    try:
        result = await asyncio.get_running_loop().run_in_executor(
            None,
            lambda: vault_manager.close_vault_detailed(
                vault_id,
                user["username"],
                user["roleName"],
                force_kill_pids=force_kill_pids,
            ),
        )
        vault = result["vault"]
        released = int(result.get("releasedAnodoCount") or 0)
        killed = result.get("killedProcesses") or []
        notes: list[str] = []
        if released > 0:
            notes.append(f"se liberaron {released} archivo(s) en uso por Ánodo")
        if killed:
            notes.append(
                "se cerraron: " + ", ".join(f"{p['name']} (PID {p['pid']})" for p in killed)
            )
        suffix = f" ({'; '.join(notes)})" if notes else ""
        return {
            "ok": True,
            "message": f"Baúl \"{vault['name']}\" cerrado correctamente{suffix}.",
            "vault": vault,
            "releasedAnodoCount": released,
            "killedProcesses": killed,
            **_vaults_meta(user["username"]),
        }
    except VaultOwnershipError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except VaultBusyError as exc:
        return JSONResponse(
            status_code=409,
            content={
                "error": str(exc),
                "code": "vault_busy",
                "vaultId": exc.vault_id,
                "vaultName": exc.vault_name,
                "blockers": exc.blockers,
                "canKillExternal": exc.can_kill_external,
                "releasedAnodoCount": exc.released_anodo_count,
                "permissionDenied": exc.permission_denied,
            },
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.delete("/api/vaults/{vault_id}")
def delete_vault(vault_id: str, user: dict[str, Any] = Depends(require_permission("vault:manage"))):
    try:
        if not vault_manager.delete_vault(vault_id, user["username"], user["roleName"]):
            raise HTTPException(status_code=404, detail="Baúl cifrado no encontrado.")
        return {"ok": True, **_vaults_meta(user["username"])}
    except VaultOwnershipError as exc:
        raise HTTPException(status_code=403, detail=str(exc))


# ---- Remote LAN Hosts (SSH monitoring & network traffic) ----
@app.get("/api/hosts")
def list_remote_hosts(user: dict[str, Any] = Depends(require_permission("metrics:read"))):
    _ = user
    return remote_monitor.list_hosts_payload()


@app.put("/api/hosts/settings")
async def update_remote_hosts_settings(
    request: Request,
    user: dict[str, Any] = Depends(require_permission("hosts:manage")),
):
    body = await request.json()
    try:
        interval = remote_monitor.set_poll_interval(body.get("pollIntervalSeconds"))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    emit_event(
        store.add_event(
            "info",
            "red",
            user["username"],
            user["roleName"],
            "Intervalo de sondeo LAN actualizado",
            f"Frecuencia de lectura SSH ajustada a cada {interval} segundos.",
        )
    )
    return remote_monitor.list_hosts_payload()


@app.post("/api/hosts", status_code=201)
async def create_remote_host(
    request: Request,
    user: dict[str, Any] = Depends(require_permission("hosts:manage")),
):
    body = await request.json()
    try:
        host = await asyncio.get_running_loop().run_in_executor(
            None,
            remote_monitor.add_and_provision_host,
            body,
            user["username"],
            user["roleName"],
        )
        payload = remote_monitor.list_hosts_payload()
        if _ws_clients:
            await _broadcast_ws("hosts:update", payload["hosts"])
        return {
            "ok": True,
            "host": host,
            "message": f"Equipo \"{host['name']}\" configurado por SSH correctamente.",
            **payload,
        }
    except HostKeyMismatchError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/hosts/{host_id}/provision")
async def reprovision_remote_host(
    host_id: str,
    request: Request,
    user: dict[str, Any] = Depends(require_permission("hosts:manage")),
):
    body = await request.json()
    try:
        host = await asyncio.get_running_loop().run_in_executor(
            None,
            remote_monitor.reprovision_host,
            host_id,
            body,
            user["username"],
            user["roleName"],
        )
        payload = remote_monitor.list_hosts_payload()
        if _ws_clients:
            await _broadcast_ws("hosts:update", payload["hosts"])
        return {
            "ok": True,
            "host": host,
            "message": f"SSH de \"{host['name']}\" reconfigurado correctamente.",
            **payload,
        }
    except HostKeyMismatchError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/hosts/{host_id}/refresh")
async def refresh_remote_host(
    host_id: str,
    user: dict[str, Any] = Depends(require_permission("metrics:read")),
):
    _ = user
    try:
        host = await asyncio.get_running_loop().run_in_executor(
            None, remote_monitor.poll_host, host_id
        )
        payload = remote_monitor.list_hosts_payload()
        if _ws_clients:
            await _broadcast_ws("hosts:update", payload["hosts"])
        return {"ok": True, "host": host, **payload}
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/hosts/refresh-all")
async def refresh_all_remote_hosts(
    user: dict[str, Any] = Depends(require_permission("metrics:read")),
):
    _ = user
    await asyncio.get_running_loop().run_in_executor(None, remote_monitor.poll_all)
    payload = remote_monitor.list_hosts_payload()
    if _ws_clients:
        await _broadcast_ws("hosts:update", payload["hosts"])
    return {"ok": True, **payload}


@app.patch("/api/hosts/{host_id}")
async def update_remote_host(
    host_id: str,
    request: Request,
    user: dict[str, Any] = Depends(require_permission("hosts:manage")),
):
    body = await request.json()
    try:
        host = remote_monitor.update_host(host_id, body, user["username"], user["roleName"])
        payload = remote_monitor.list_hosts_payload()
        if _ws_clients:
            await _broadcast_ws("hosts:update", payload["hosts"])
        return {
            "ok": True,
            "host": host,
            "message": f"Configuración de \"{host['name']}\" guardada.",
            **payload,
        }
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.delete("/api/hosts/{host_id}")
async def delete_remote_host(
    host_id: str,
    user: dict[str, Any] = Depends(require_permission("hosts:manage")),
):
    if not remote_monitor.delete_host(host_id, user["username"], user["roleName"]):
        raise HTTPException(status_code=404, detail="Equipo remoto no encontrado.")
    payload = remote_monitor.list_hosts_payload()
    if _ws_clients:
        await _broadcast_ws("hosts:update", payload["hosts"])
    return {"ok": True, **payload}


# ---- WebSocket ----
@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await ws.accept()
    authenticated = False
    client_ip = extract_client_ip(ws)
    try:
        raw = await asyncio.wait_for(ws.receive_text(), timeout=6.0)
        if len(raw) > 65536:
            security_monitor.record_unauthorized(
                source="WebSocket",
                actor="desconocido",
                ip=client_ip,
                action="Handshake WebSocket rechazado (tamaño excedido)",
                detail=f"Trama de autenticación sobredimensionada desde {client_ip}.",
                cooldown_key=f"ws_big:{client_ip}",
                event_cooldown_sec=300,
            )
            await ws.close(code=4001)
            return
        msg = json.loads(raw)
        if msg.get("type") != "auth" or not isinstance(msg.get("token"), str):
            security_monitor.record_unauthorized(
                source="WebSocket",
                actor="desconocido",
                ip=client_ip,
                action="Intento de conexión WebSocket sin autenticación",
                detail=f"Mensaje inicial inválido desde {client_ip}.",
                cooldown_key=f"ws_noauth:{client_ip}",
                event_cooldown_sec=300,
            )
            await ws.close(code=4001)
            return
        user = _resolve_session_user(msg["token"])
        if not user:
            security_monitor.record_unauthorized(
                source="WebSocket",
                actor="token inválido",
                ip=client_ip,
                action="Conexión WebSocket rechazada (token inválido)",
                detail=f"Se intentó abrir el canal en tiempo real con un token inválido desde {client_ip}.",
                cooldown_key=f"ws_badtok:{client_ip}",
                event_cooldown_sec=300,
            )
            await ws.close(code=4001)
            return
        authenticated = True
        can_read_events = "events:read" in user["permissions"]
        _ws_clients[ws] = {"canReadEvents": can_read_events, "username": user["username"]}
        await ws.send_text(
            json.dumps(
                {
                    "type": "init",
                    "payload": {
                        "telemetry": telemetry.get_latest(),
                        "services": process_manager.list_services(),
                        "fastapiApps": process_manager.list_fastapi_apps(),
                        "events": store.list_events(limit=50) if can_read_events else [],
                    },
                }
            )
        )
        while True:
            incoming = await ws.receive_text()
            if len(incoming) <= 1024:
                try:
                    frame = json.loads(incoming)
                    if frame.get("type") == "ping":
                        await ws.send_text('{"type":"pong"}')
                except ValueError:
                    pass
    except (asyncio.TimeoutError, WebSocketDisconnect, ValueError, RuntimeError):
        pass
    finally:
        _ws_clients.pop(ws, None)
        if not authenticated:
            try:
                await ws.close(code=4001)
            except Exception:
                pass


ACME_WEBROOT = Path(os.environ.get("ACME_WEBROOT", str(Path.cwd() / "acme-webroot"))).resolve()
_ACME_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


# ---- Let's Encrypt HTTP-01 Challenge ----
@app.get("/.well-known/acme-challenge/{token}")
def acme_challenge(token: str):
    if not _ACME_TOKEN_RE.fullmatch(token):
        raise HTTPException(status_code=400, detail="Token ACME inválido.")
    challenge_dir = (ACME_WEBROOT / ".well-known" / "acme-challenge").resolve()
    challenge_file = (challenge_dir / token).resolve()
    if (
        not str(challenge_file).startswith(str(challenge_dir) + os.sep)
        or not challenge_file.is_file()
    ):
        raise HTTPException(status_code=404, detail="Challenge no encontrado.")
    return PlainTextResponse(challenge_file.read_text(encoding="utf-8"))


# ---- Serve Built React PWA (dist/) ----
@app.get("/{full_path:path}")
def serve_spa(full_path: str):
    if full_path.startswith("api/"):
        raise HTTPException(status_code=404, detail="Ruta API no encontrada.")
    if not DIST_DIR.exists() or not (DIST_DIR / "index.html").is_file():
        return JSONResponse(
            status_code=503,
            content={
                "error": "Interfaz web no compilada (falta dist/index.html). Copia la carpeta dist/ precompilada o usa install.sh --dist."
            },
        )
    no_store_headers = {
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache",
    }
    if full_path.lstrip("/") == "version.json":
        version_file = (DIST_DIR / "version.json").resolve()
        if str(version_file).startswith(str(DIST_DIR) + os.sep) and version_file.is_file():
            return FileResponse(version_file, media_type="application/json", headers=no_store_headers)
        raise HTTPException(status_code=404, detail="Manifiesto de versión no disponible.")
    candidate = (DIST_DIR / full_path).resolve()
    if (
        full_path
        and str(candidate).startswith(str(DIST_DIR) + os.sep)
        and candidate.is_file()
    ):
        headers: dict[str, str] = {}
        media_type: str | None = None
        if candidate.name == "manifest.webmanifest":
            media_type = "application/manifest+json"
            headers["Cache-Control"] = "no-cache"
        elif candidate.name == "sw.js":
            media_type = "text/javascript"
            headers["Cache-Control"] = "no-cache"
        elif candidate.name == "index.html":
            headers = dict(no_store_headers)
        return FileResponse(candidate, media_type=media_type, headers=headers)
    return FileResponse(DIST_DIR / "index.html", headers=no_store_headers)
