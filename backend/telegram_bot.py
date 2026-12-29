"""Notificador y bot interactivo de Telegram basado en usuarios habilitados por @usuario."""

from __future__ import annotations

import json
import logging
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Awaitable, Callable

from .db import SQLiteStore, normalize_telegram_username, now_iso
from .security import mask_secret

TELEGRAM_API_BASE = "https://api.telegram.org"
MAX_QUEUE_ATTEMPTS = 3
DEFAULT_RETRY_BACKOFF_SECONDS: tuple[float, ...] = (20.0, 45.0)
logger = logging.getLogger("anodo.telegram")


def _is_retryable_tg_code(error_code: Any) -> bool:
    try:
        code = int(error_code)
    except (TypeError, ValueError):
        return False
    return code == 429 or code >= 500


def _short_notification_title(text: str) -> str:
    first_line = str(text or "").strip().splitlines()[0] if str(text or "").strip() else "Notificación"
    return first_line[:90]


class TelegramNotifier:
    def __init__(self, store: SQLiteStore, on_event: Callable[[dict[str, Any]], None]) -> None:
        self.store = store
        self.on_event = on_event
        self._last_sent: dict[str, float] = {}
        self._cpu_high_samples = 0
        self._command_handler: Callable[[str, list[str]], Awaitable[str]] | None = None
        self._polling_thread: threading.Thread | None = None
        self._stop_event = threading.Event()
        self._wakeup_event = threading.Event()
        self._queue_thread: threading.Thread | None = None
        self._queue_stop_event = threading.Event()
        self._queue_wakeup_event = threading.Event()
        self._queue_process_lock = threading.Lock()
        self._queue_processed_since_prune = 0
        self.max_queue_attempts = MAX_QUEUE_ATTEMPTS
        self.retry_backoff_seconds: tuple[float, ...] = DEFAULT_RETRY_BACKOFF_SECONDS
        self._cfg_lock = threading.RLock()
        self._get_updates_lock = threading.Lock()
        self._update_offset = 0
        self._initialized_offset = False
        self.commands_active = False
        self.commands_status: str | None = "En espera de configuración"
        self._loop_runner: Callable[[Awaitable[str]], str] | None = None
        self._known_env_users: set[str] = set()

    def set_command_handler(
        self,
        handler: Callable[[str, list[str]], Awaitable[str]],
        runner: Callable[[Awaitable[str]], str],
    ) -> None:
        self._command_handler = handler
        self._loop_runner = runner

    def register_known_env_user(self, username: str) -> None:
        clean = (username or "").strip()
        if clean:
            self._known_env_users.add(clean)

    def _effective_credentials(self) -> tuple[bool, str, bool]:
        cfg = self.store.get_telegram()
        env_token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
        token = env_token or str(cfg.get("botToken") or "").strip()
        env_override = bool(env_token)
        enabled = bool(cfg.get("enabled"))
        return enabled, token, env_override

    def _build_authorized_users_view(self) -> list[dict[str, Any]]:
        cfg = self.store.get_telegram()
        enabled_set = set(cfg.get("enabledUsers") or [])
        linked_map: dict[str, str] = cfg.get("linkedChatIds") or {}
        roles_by_id = {r["id"]: r["name"] for r in self.store.list_roles()}
        seen: set[str] = set()
        result: list[dict[str, Any]] = []

        for admin in self.store.list_admins():
            uname = admin["username"]
            seen.add(uname)
            tg_user = self.store.get_user_telegram_username(uname)
            result.append(
                {
                    "username": uname,
                    "displayName": admin.get("displayName") or uname,
                    "roleName": roles_by_id.get(admin["roleId"], admin["roleId"]),
                    "accountEnabled": bool(admin.get("enabled")),
                    "telegramUsername": tg_user,
                    "enabledInTelegram": uname in enabled_set,
                    "linked": bool(tg_user and linked_map.get(tg_user)),
                }
            )

        super_name = roles_by_id.get("superadmin", "Superadministrador")
        for env_user in sorted(self._known_env_users):
            if env_user in seen:
                continue
            seen.add(env_user)
            tg_user = self.store.get_user_telegram_username(env_user)
            result.append(
                {
                    "username": env_user,
                    "displayName": env_user,
                    "roleName": super_name,
                    "accountEnabled": True,
                    "telegramUsername": tg_user,
                    "enabledInTelegram": env_user in enabled_set,
                    "linked": bool(tg_user and linked_map.get(tg_user)),
                }
            )

        result.sort(key=lambda u: u["username"].lower())
        return result

    def _get_authorized_recipients(self) -> list[dict[str, str]]:
        linked_map: dict[str, str] = self.store.get_telegram().get("linkedChatIds") or {}
        return [
            {
                "panelUsername": u["username"],
                "telegramUsername": u["telegramUsername"],
                "chatId": str(linked_map.get(u["telegramUsername"]) or ""),
            }
            for u in self._build_authorized_users_view()
            if u["accountEnabled"] and u["enabledInTelegram"] and u["telegramUsername"]
        ]

    def get_config_view(self) -> dict[str, Any]:
        cfg = self.store.get_telegram()
        enabled, token, env_override = self._effective_credentials()
        authorized_users = self._build_authorized_users_view()
        active_enabled = [u for u in authorized_users if u["enabledInTelegram"] and u["accountEnabled"]]
        linked_count = sum(1 for u in active_enabled if u["telegramUsername"] and u["linked"])
        return {
            "enabled": enabled,
            "tokenConfigured": bool(token),
            "tokenMasked": mask_secret(token),
            "envOverride": env_override,
            "enabledUsers": list(cfg.get("enabledUsers") or []),
            "authorizedUsers": authorized_users,
            "linkedCount": linked_count,
            "enabledUserCount": len(active_enabled),
            "rules": cfg["rules"],
            "lastSentAt": cfg.get("lastSentAt"),
            "lastStatus": cfg.get("lastStatus"),
            "commandsActive": self.commands_active,
            "commandsStatus": self.commands_status,
            "queue": self.store.get_notification_queue_stats(),
        }

    def update_config(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self._cfg_lock:
            cfg = self.store.get_telegram()
            if isinstance(payload.get("enabled"), bool):
                cfg["enabled"] = payload["enabled"]
            if isinstance(payload.get("botToken"), str):
                token = payload["botToken"].strip()
                if token and not token.startswith("••••"):
                    previous_token = str(cfg.get("botToken") or "").strip()
                    cfg["botToken"] = token
                    if token != previous_token:
                        self._initialized_offset = False
                        self._update_offset = 0
            if isinstance(payload.get("enabledUsers"), list):
                valid_users = {u["username"] for u in self._build_authorized_users_view()}
                clean_users: list[str] = []
                seen: set[str] = set()
                for item in payload["enabledUsers"]:
                    if isinstance(item, str):
                        u = item.strip()
                        if u and u in valid_users and u not in seen:
                            clean_users.append(u)
                            seen.add(u)
                cfg["enabledUsers"] = clean_users

            rules = payload.get("rules")
            if isinstance(rules, dict):
                current = cfg["rules"]
                for int_key, lo, hi in (
                    ("cpuThresholdPercent", 20, 100),
                    ("cpuSustainedSamples", 1, 30),
                    ("memoryThresholdPercent", 20, 100),
                    ("diskThresholdPercent", 20, 100),
                    ("cooldownMinutes", 1, 120),
                    ("batteryLowThresholdPercent", 5, 95),
                    ("batteryCriticalThresholdPercent", 2, 50),
                    ("temperatureThresholdCelsius", 40, 115),
                ):
                    if isinstance(rules.get(int_key), (int, float)):
                        current[int_key] = int(max(lo, min(hi, round(rules[int_key]))))
                if current["batteryCriticalThresholdPercent"] >= current["batteryLowThresholdPercent"]:
                    current["batteryCriticalThresholdPercent"] = max(
                        2, current["batteryLowThresholdPercent"] - 1
                    )
                for bool_key in (
                    "alertOnServiceEvent",
                    "alertOnFastApiEvent",
                    "alertOnAuthFailure",
                    "alertOnSshFailure",
                    "alertOnPowerDisconnect",
                    "autoShutdownOnCriticalBattery",
                    "alertOnHighTemperature",
                    "enableCommands",
                ):
                    if isinstance(rules.get(bool_key), bool):
                        current[bool_key] = rules[bool_key]

            self.store.set_telegram(cfg)
        self.restart_polling()
        return self.get_config_view()

    def _tg_request(self, token: str, method: str, body: dict[str, Any], timeout: int = 8) -> dict[str, Any]:
        if method not in ("sendMessage", "getUpdates"):
            raise ValueError("Método de Telegram no permitido.")
        url = f"{TELEGRAM_API_BASE}/bot{urllib.parse.quote(token, safe=':')}/{method}"
        data = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            raw_body = ""
            try:
                raw_body = exc.read().decode("utf-8", errors="replace")
            except Exception:
                pass
            if raw_body:
                try:
                    parsed = json.loads(raw_body)
                    if isinstance(parsed, dict):
                        parsed.setdefault("ok", False)
                        parsed.setdefault("error_code", exc.code)
                        return parsed
                except ValueError:
                    pass
            return {
                "ok": False,
                "error_code": exc.code,
                "description": f"HTTP {exc.code}: {exc.reason or 'Error de Telegram'}",
            }

    def _describe_tg_error(self, res: dict[str, Any]) -> str:
        code = res.get("error_code")
        desc = str(res.get("description") or "Error de Telegram").strip()
        if code:
            return f"{desc} (HTTP {code})"
        return desc

    def _process_updates(self, updates: list[dict[str, Any]], *, allow_commands: bool) -> int:
        linked_now = 0
        current_recipients = self._get_authorized_recipients()
        now_ts = time.time()

        for upd in updates:
            upd_id = int(upd.get("update_id", 0))
            if upd_id >= self._update_offset:
                self._update_offset = upd_id + 1
            msg = upd.get("message") or {}
            chat = msg.get("chat") or {}
            if chat.get("type") != "private":
                continue
            incoming_chat = str(chat.get("id", "")).strip()
            from_username = normalize_telegram_username(
                str((msg.get("from") or {}).get("username") or "")
            )
            text = str(msg.get("text") or "").strip()
            msg_date = msg.get("date")
            is_fresh = not isinstance(msg_date, (int, float)) or (now_ts - float(msg_date) <= 600)
            if not incoming_chat:
                continue

            matched = (
                [r for r in current_recipients if r["telegramUsername"] == from_username]
                if from_username
                else []
            )
            if not matched:
                if allow_commands and is_fresh and text.startswith("/"):
                    warn_key = f"tg_unauth_{from_username or incoming_chat}"
                    last_warn = self._last_sent.get(warn_key, 0.0)
                    if time.time() - last_warn > 300:
                        self._last_sent[warn_key] = time.time()
                        evt = self.store.add_event(
                            "warning",
                            "seguridad",
                            f"@{from_username}" if from_username else "telegram",
                            "Externo",
                            "Comando Telegram bloqueado",
                            "El usuario de Telegram no está habilitado o no coincide con ningún perfil activo.",
                        )
                        self.on_event(evt)
                continue

            with self._cfg_lock:
                latest_cfg = self.store.get_telegram()
                if latest_cfg["linkedChatIds"].get(from_username) != incoming_chat:
                    latest_cfg["linkedChatIds"][from_username] = incoming_chat
                    self.store.set_telegram(latest_cfg)
                    linked_now += 1
                    evt = self.store.add_event(
                        "info",
                        "telegram",
                        matched[0]["panelUsername"],
                        "Bot Telegram",
                        f"Usuario de Telegram vinculado: @{from_username}",
                        "Chat privado enlazado para alertas y comandos.",
                    )
                    self.on_event(evt)

            if not text.startswith("/"):
                continue

            parts = text.split()
            cmd = parts[0].split("@", 1)[0].lower()
            args = parts[1:]

            if cmd == "/start":
                if allow_commands or is_fresh:
                    welcome = (
                        "✅ Vinculado correctamente a Ánodo.\n"
                        f"Cuenta: {matched[0]['panelUsername']} (@{from_username})\n"
                        "Envía /ayuda para ver los comandos disponibles."
                    )
                    self.send_message(welcome, force=True, target_chat_id=incoming_chat)
                continue

            if not allow_commands:
                continue

            evt = self.store.add_event(
                "info",
                "telegram",
                f"{matched[0]['panelUsername']} (@{from_username})",
                "Bot Telegram",
                f"Comando recibido: {cmd}",
                f"Parámetros: {' '.join(args)[:80]}" if args else "Sin parámetros",
            )
            self.on_event(evt)

            if self._command_handler and self._loop_runner:
                try:
                    reply = self._loop_runner(self._command_handler(cmd, args))
                except Exception as exc:
                    logger.warning("Error ejecutando comando Telegram %s: %s", cmd, exc)
                    err_text = str(exc)[:180] or type(exc).__name__
                    reply = f"⚠️ Ocurrió un error al ejecutar {cmd}: {err_text}"
                if reply:
                    send_res = self.send_message(reply, force=True, target_chat_id=incoming_chat)
                    if not send_res.get("ok"):
                        logger.warning(
                            "No se pudo responder comando Telegram %s a %s: %s",
                            cmd,
                            incoming_chat,
                            send_res.get("detail"),
                        )
            else:
                logger.warning("Comando Telegram %s recibido sin command_handler configurado.", cmd)

        return linked_now

    def _sync_pending_links(self, token: str) -> str | None:
        if not self._get_updates_lock.acquire(timeout=6.0):
            return "Consulta de Telegram ocupada."
        try:
            recipients = self._get_authorized_recipients()
            if not any(not r["chatId"] for r in recipients):
                return None
            body: dict[str, Any] = {
                "timeout": 0,
                "limit": 100,
                "allowed_updates": ["message"],
            }
            if self._initialized_offset and self._update_offset > 0:
                body["offset"] = self._update_offset
            data = self._tg_request(token, "getUpdates", body, timeout=8)
            if not data.get("ok"):
                err_desc = self._describe_tg_error(data)
                self.commands_status = f"Error de Telegram: {err_desc}"
                if _is_retryable_tg_code(data.get("error_code")):
                    return err_desc
                return None
            updates = data.get("result") or []
            if updates:
                self._process_updates(updates, allow_commands=False)
            self._initialized_offset = True
            return None
        except Exception as exc:
            reason = getattr(exc, "reason", None)
            err_detail = str(reason or exc or type(exc).__name__)
            self.commands_status = f"Error consultando updates ({type(exc).__name__}: {err_detail})."
            return err_detail
        finally:
            self._get_updates_lock.release()

    def send_message(
        self,
        text: str,
        *,
        force: bool = False,
        cooldown_key: str | None = None,
        target_chat_id: str | None = None,
    ) -> dict[str, Any]:
        enabled, token, _ = self._effective_credentials()
        if not force and not enabled:
            return {"ok": False, "retryable": False, "detail": "Alertas de Telegram deshabilitadas."}
        if not token:
            msg = "Falta configurar el token del bot de Telegram."
            with self._cfg_lock:
                cfg = self.store.get_telegram()
                cfg["lastStatus"] = msg
                self.store.set_telegram(cfg)
            return {"ok": False, "retryable": False, "detail": msg}

        missing_tg_users: list[str] = []
        pending_start_users: list[str] = []

        if target_chat_id:
            targets = [target_chat_id]
        else:
            auth_users = self._build_authorized_users_view()
            missing_tg_users = [
                u["username"]
                for u in auth_users
                if u["accountEnabled"] and u["enabledInTelegram"] and not u["telegramUsername"]
            ]
            recipients = self._get_authorized_recipients()
            if not recipients:
                if missing_tg_users:
                    msg = (
                        "Los usuarios habilitados no tienen @usuario de Telegram configurado "
                        f"({', '.join(missing_tg_users)}). Configúralo en Parámetros de usuario."
                    )
                else:
                    msg = "No hay usuarios habilitados con nombre de usuario de Telegram configurado."
                with self._cfg_lock:
                    cfg = self.store.get_telegram()
                    cfg["lastStatus"] = msg
                    self.store.set_telegram(cfg)
                return {"ok": False, "retryable": False, "detail": msg}

            sync_err: str | None = None
            has_unlinked = any(not r["chatId"] for r in recipients)
            if has_unlinked:
                sync_err = self._sync_pending_links(token)
                recipients = self._get_authorized_recipients()

            seen_ids: set[str] = set()
            targets = []
            for r in recipients:
                cid = r["chatId"]
                if cid:
                    if cid not in seen_ids:
                        seen_ids.add(cid)
                        targets.append(cid)
                else:
                    pending_start_users.append(f"@{r['telegramUsername']}")

            if not targets:
                pending_label = ", ".join(dict.fromkeys(pending_start_users))
                if sync_err:
                    msg = f"Sin conexión con Telegram para verificar vinculación ({sync_err})."
                else:
                    msg = (
                        f"Ningún usuario habilitado ha enviado /start al bot todavía ({pending_label}). "
                        "Abre el bot en Telegram y envía /start desde tu cuenta."
                    )
                with self._cfg_lock:
                    cfg = self.store.get_telegram()
                    cfg["lastStatus"] = msg
                    self.store.set_telegram(cfg)
                return {"ok": False, "retryable": bool(sync_err), "detail": msg}

        cfg = self.store.get_telegram()
        cooldown_sec = max(60, int(cfg["rules"].get("cooldownMinutes", 5)) * 60)
        if not force and cooldown_key:
            last = self._last_sent.get(cooldown_key, 0.0)
            if time.time() - last < cooldown_sec:
                return {"ok": False, "retryable": False, "detail": "Alerta suprimida temporalmente por enfriamiento."}

        sent_ok = 0
        last_err = ""
        any_retryable = False
        for cid in targets:
            try:
                res = self._tg_request(
                    token,
                    "sendMessage",
                    {"chat_id": cid, "text": text[:3900], "disable_web_page_preview": True},
                    timeout=8,
                )
                if res.get("ok"):
                    sent_ok += 1
                else:
                    last_err = self._describe_tg_error(res)
                    if _is_retryable_tg_code(res.get("error_code")):
                        any_retryable = True
            except (urllib.error.URLError, TimeoutError, OSError, RuntimeError, ValueError) as exc:
                reason = getattr(exc, "reason", None)
                last_err = str(reason or exc or type(exc).__name__)
                any_retryable = True

        if cooldown_key and sent_ok > 0:
            self._last_sent[cooldown_key] = time.time()

        with self._cfg_lock:
            cfg = self.store.get_telegram()
            cfg["lastSentAt"] = now_iso()
            if sent_ok == 0:
                cfg["lastStatus"] = f"Error al enviar: {last_err or 'Sin respuesta'}"
                self.store.set_telegram(cfg)
                return {
                    "ok": False,
                    "retryable": any_retryable or not last_err,
                    "detail": cfg["lastStatus"],
                }

            detail = (
                f"Enviado correctamente a {sent_ok} usuario(s)."
                if sent_ok == len(targets)
                else f"Enviado a {sent_ok}/{len(targets)} usuario(s) ({last_err})."
            )
            notes: list[str] = []
            if pending_start_users:
                notes.append(f"pendientes de /start: {', '.join(dict.fromkeys(pending_start_users))}")
            if missing_tg_users:
                notes.append(f"sin @usuario: {', '.join(missing_tg_users)}")
            if notes:
                detail = f"{detail} ({'; '.join(notes)})"
            cfg["lastStatus"] = detail
            self.store.set_telegram(cfg)
        return {"ok": True, "detail": detail}

    def enqueue_message(
        self,
        text: str,
        *,
        force: bool = False,
        cooldown_key: str | None = None,
        target_chat_id: str | None = None,
        delay_seconds: float = 0.0,
        max_attempts: int | None = None,
    ) -> dict[str, Any]:
        """Encola una notificación para envío asíncrono persistente con reintentos."""
        enabled, token, _ = self._effective_credentials()
        if not force and not enabled:
            return {"ok": False, "queued": False, "detail": "Alertas de Telegram deshabilitadas."}
        if not token:
            return {"ok": False, "queued": False, "detail": "Falta configurar el token del bot de Telegram."}

        if not force and cooldown_key:
            cfg = self.store.get_telegram()
            cooldown_sec = max(60, int(cfg["rules"].get("cooldownMinutes", 5)) * 60)
            last = self._last_sent.get(cooldown_key, 0.0)
            if time.time() - last < cooldown_sec:
                return {"ok": False, "queued": False, "detail": "Alerta suprimida temporalmente por enfriamiento."}
            if self.store.has_pending_notification_cooldown(cooldown_key):
                return {"ok": True, "queued": False, "detail": "Alerta ya está en cola."}

        due_ts = time.time() + max(0.0, float(delay_seconds))
        item = self.store.enqueue_notification(
            kind="broadcast",
            text=text,
            target_chat_id=target_chat_id,
            force=force,
            cooldown_key=cooldown_key,
            max_attempts=max_attempts or self.max_queue_attempts,
            next_attempt_at=due_ts,
        )
        self._queue_wakeup_event.set()
        return {"ok": True, "queued": True, "id": item["id"]}

    def enqueue_user_message(
        self,
        username: str,
        text: str,
        *,
        fallback_broadcast: bool = False,
        delay_seconds: float = 0.0,
        max_attempts: int | None = None,
    ) -> dict[str, Any]:
        """Encola una notificación directa para un usuario titular con reintentos persistentes."""
        clean_user = (username or "").strip()
        if not clean_user:
            if fallback_broadcast:
                return self.enqueue_message(
                    text,
                    force=True,
                    delay_seconds=delay_seconds,
                    max_attempts=max_attempts,
                )
            return {"ok": False, "queued": False, "detail": "Usuario destino vacío."}
        _, token, _ = self._effective_credentials()
        if not token:
            return {"ok": False, "queued": False, "detail": "Token de Telegram no configurado."}

        due_ts = time.time() + max(0.0, float(delay_seconds))
        item = self.store.enqueue_notification(
            kind="direct",
            target_user=clean_user,
            fallback_broadcast=fallback_broadcast,
            text=text,
            force=True,
            max_attempts=max_attempts or self.max_queue_attempts,
            next_attempt_at=due_ts,
        )
        self._queue_wakeup_event.set()
        return {"ok": True, "queued": True, "id": item["id"]}

    def notify_event(
        self,
        kind: str,
        title: str,
        detail: str,
        cooldown_key: str | None = None,
        *,
        delay_seconds: float = 0.0,
    ) -> None:
        cfg = self.store.get_telegram()
        enabled, token, _ = self._effective_credentials()
        if not enabled:
            logger.warning("Evento Telegram omitido (%s: %s): alertas deshabilitadas.", kind, title)
            return
        if not token:
            logger.warning("Evento Telegram omitido (%s: %s): falta token del bot.", kind, title)
            return
        rules = cfg["rules"]
        if kind == "service" and not rules.get("alertOnServiceEvent"):
            return
        if kind == "fastapi" and not rules.get("alertOnFastApiEvent"):
            return
        if kind == "auth" and not rules.get("alertOnAuthFailure", True):
            return
        if kind == "ssh" and not rules.get("alertOnSshFailure", True):
            return
        if kind == "power" and not rules.get("alertOnPowerDisconnect"):
            return

        self.enqueue_message(
            f"Ánodo — {title}\n{detail}",
            cooldown_key=cooldown_key,
            delay_seconds=delay_seconds,
        )

    def send_to_user(self, username: str, text: str) -> dict[str, Any]:
        """Envía una notificación directa por Telegram al titular de una cuenta si tiene @usuario vinculado."""
        _, token, _ = self._effective_credentials()
        if not token:
            return {"ok": False, "retryable": False, "detail": "Token de Telegram no configurado."}

        tg_user = self.store.get_user_telegram_username(username)
        if not tg_user:
            admin = self.store.find_admin(username)
            if admin:
                tg_user = normalize_telegram_username(str(admin.get("telegramUsername") or ""))
        if not tg_user:
            return {
                "ok": False,
                "retryable": False,
                "detail": f"{username} no tiene @usuario de Telegram configurado.",
            }

        cfg = self.store.get_telegram()
        linked_map = cfg.get("linkedChatIds") if isinstance(cfg.get("linkedChatIds"), dict) else {}
        chat_id = str(linked_map.get(tg_user) or "")
        sync_err: str | None = None
        if not chat_id:
            sync_err = self._sync_pending_links(token)
            cfg = self.store.get_telegram()
            linked_map = cfg.get("linkedChatIds") if isinstance(cfg.get("linkedChatIds"), dict) else {}
            chat_id = str(linked_map.get(tg_user) or "")
        if not chat_id:
            if sync_err:
                detail = f"Sin conexión con Telegram para verificar vinculación de @{tg_user} ({sync_err})."
            else:
                detail = f"@{tg_user} aún no ha iniciado el bot con /start."
            logger.warning("Alerta directa Telegram pendiente para %s: %s", username, detail)
            return {"ok": False, "retryable": bool(sync_err), "detail": detail}

        try:
            res = self._tg_request(
                token,
                "sendMessage",
                {"chat_id": chat_id, "text": text[:3900], "disable_web_page_preview": True},
                timeout=8,
            )
            with self._cfg_lock:
                latest_cfg = self.store.get_telegram()
                latest_cfg["lastSentAt"] = now_iso()
                if res.get("ok"):
                    detail = f"Notificación directa enviada a @{tg_user}."
                    latest_cfg["lastStatus"] = detail
                    self.store.set_telegram(latest_cfg)
                    return {"ok": True, "detail": detail}
                err_detail = self._describe_tg_error(res)
                retryable = _is_retryable_tg_code(res.get("error_code"))
                latest_cfg["lastStatus"] = f"Error al enviar a @{tg_user}: {err_detail}"
                self.store.set_telegram(latest_cfg)
                logger.warning("Error enviando alerta directa Telegram a @%s: %s", tg_user, err_detail)
                return {"ok": False, "retryable": retryable, "detail": err_detail}
        except (urllib.error.URLError, TimeoutError, OSError, RuntimeError, ValueError) as exc:
            reason = getattr(exc, "reason", None)
            err_detail = str(reason or exc or type(exc).__name__)
            logger.warning("Excepción enviando alerta directa Telegram a @%s: %s", tg_user, err_detail)
            return {"ok": False, "retryable": True, "detail": err_detail}

    def process_queue_once(self, now_ts: float | None = None, limit: int = 10) -> int:
        """Procesa notificaciones vencidas de la cola persistente. Devuelve cuántas intentó enviar."""
        if not self._queue_process_lock.acquire(blocking=False):
            return 0
        processed = 0
        try:
            ref_now = float(now_ts) if now_ts is not None else time.time()
            due_items = self.store.get_due_notifications(ref_now, limit=limit)
            for item in due_items:
                if self._queue_stop_event.is_set():
                    break
                processed += 1
                notif_id = item["id"]
                kind = item["kind"]
                text = item["text"]
                attempts = int(item.get("attempts") or 0) + 1
                max_attempts = max(1, int(item.get("maxAttempts") or self.max_queue_attempts))

                if kind == "direct":
                    target_user = str(item.get("targetUser") or "")
                    res = self.send_to_user(target_user, text)
                    if not res.get("ok") and item.get("fallbackBroadcast") and not res.get("retryable"):
                        res = self.send_message(text, force=True)
                else:
                    res = self.send_message(
                        text,
                        force=bool(item.get("force")),
                        cooldown_key=item.get("cooldownKey"),
                        target_chat_id=item.get("targetChatId"),
                    )

                attempt_ts = float(now_ts) if now_ts is not None else time.time()
                if res.get("ok"):
                    self.store.update_notification_state(
                        notif_id,
                        status="sent",
                        attempts=attempts,
                        next_attempt_at=attempt_ts,
                        last_error=None,
                    )
                    continue

                err_detail = str(res.get("detail") or "Error al enviar")
                retryable = bool(res.get("retryable", False))
                if retryable and attempts < max_attempts:
                    backoff_list = self.retry_backoff_seconds or DEFAULT_RETRY_BACKOFF_SECONDS
                    delay = float(backoff_list[min(attempts - 1, len(backoff_list) - 1)])
                    next_ts = attempt_ts + max(0.0, delay)
                    self.store.update_notification_state(
                        notif_id,
                        status="pending",
                        attempts=attempts,
                        next_attempt_at=next_ts,
                        last_error=err_detail,
                    )
                    logger.warning(
                        "Notificación Telegram reencolada (%d/%d, reintento en %.0fs): %s — %s",
                        attempts,
                        max_attempts,
                        delay,
                        _short_notification_title(text),
                        err_detail,
                    )
                else:
                    self.store.update_notification_state(
                        notif_id,
                        status="discarded",
                        attempts=attempts,
                        next_attempt_at=attempt_ts,
                        last_error=err_detail,
                    )
                    if "enfriamiento" not in err_detail.lower():
                        title_line = _short_notification_title(text)
                        logger.warning(
                            "Notificación Telegram descartada (%d/%d): %s — %s",
                            attempts,
                            max_attempts,
                            title_line,
                            err_detail,
                        )
                        try:
                            evt = self.store.add_event(
                                "warning",
                                "telegram",
                                "sistema",
                                "Cola Telegram",
                                f"Notificación descartada ({attempts}/{max_attempts} intentos)",
                                f"{title_line} · {err_detail}",
                            )
                            self.on_event(evt)
                        except Exception:
                            pass

            if processed > 0:
                self._queue_processed_since_prune += processed
                if self._queue_processed_since_prune >= 50:
                    self._queue_processed_since_prune = 0
                    self.store.prune_notification_queue(200)
        finally:
            self._queue_process_lock.release()
        return processed

    def _queue_loop(self) -> None:
        while not self._queue_stop_event.is_set():
            self._queue_wakeup_event.clear()
            try:
                self.process_queue_once()
            except Exception as exc:
                logger.warning("Error procesando cola de notificaciones Telegram: %s", exc)
            if self._queue_stop_event.is_set():
                break
            next_due = self.store.get_next_notification_due_time()
            if next_due is None:
                wait_sec = 60.0
            else:
                remaining = next_due - time.time()
                if remaining <= 0:
                    wait_sec = 0.2
                else:
                    wait_sec = min(30.0, max(0.5, remaining))
            self._queue_wakeup_event.wait(timeout=wait_sec)

    def start_queue_worker(self) -> None:
        self._queue_stop_event.clear()
        if self._queue_thread and self._queue_thread.is_alive():
            self._queue_wakeup_event.set()
            return
        self._queue_wakeup_event.clear()
        self._queue_thread = threading.Thread(
            target=self._queue_loop,
            name="anodo-tg-queue",
            daemon=True,
        )
        self._queue_thread.start()

    def stop_queue_worker(self) -> None:
        self._queue_stop_event.set()
        self._queue_wakeup_event.set()

    def evaluate_telemetry(self, snapshot: dict[str, Any]) -> None:
        enabled, token, _ = self._effective_credentials()
        if not enabled or not token or not self._get_authorized_recipients():
            return
        rules = self.store.get_telegram()["rules"]
        cpu = float(snapshot["cpu"]["usagePercent"])
        mem = float(snapshot["memory"]["usagePercent"])
        disk = float(snapshot["primaryDiskPercent"])

        if cpu >= float(rules.get("cpuThresholdPercent", 85)):
            self._cpu_high_samples += 1
            if self._cpu_high_samples >= int(rules.get("cpuSustainedSamples", 3)):
                self.enqueue_message(
                    f"Ánodo — Alerta de CPU\nUso sostenido en {cpu:.1f}% ({snapshot['host']['hostname']}).",
                    cooldown_key="metric_cpu",
                )
        else:
            self._cpu_high_samples = 0

        if mem >= float(rules.get("memoryThresholdPercent", 85)):
            self.enqueue_message(
                f"Ánodo — Alerta de Memoria\nRAM al {mem:.1f}% ({snapshot['host']['hostname']}).",
                cooldown_key="metric_mem",
            )

        if disk >= float(rules.get("diskThresholdPercent", 90)):
            self.enqueue_message(
                f"Ánodo — Alerta de Almacenamiento\nDisco principal al {disk:.1f}% ({snapshot['host']['hostname']}).",
                cooldown_key="metric_disk",
            )

        temp_info = snapshot.get("temperature") or {}
        if (
            rules.get("alertOnHighTemperature", True)
            and temp_info.get("detected")
            and isinstance(temp_info.get("celsius"), (int, float))
        ):
            temp_c = float(temp_info["celsius"])
            temp_threshold = float(rules.get("temperatureThresholdCelsius", 80))
            if temp_c >= temp_threshold:
                sensor_label = str(temp_info.get("sensorName") or "sensor")
                self.enqueue_message(
                    f"Ánodo — Alerta de Temperatura\n"
                    f"{sensor_label}: {temp_c:.1f}°C (umbral {temp_threshold:.0f}°C) en {snapshot['host']['hostname']}.",
                    cooldown_key="metric_temp",
                )

    def _check_polling_state(self, *, update_status: bool = True) -> tuple[bool, str, list[dict[str, str]], str]:
        cfg = self.store.get_telegram()
        _enabled, token, _ = self._effective_credentials()
        recipients = self._get_authorized_recipients()
        if not cfg["rules"].get("enableCommands", True):
            self.commands_active = False
            self.commands_status = "Comandos desactivados por el administrador."
            return False, token, recipients, self.commands_status
        if not token:
            self.commands_active = False
            self.commands_status = "En pausa (configura el token del bot)."
            return False, token, recipients, self.commands_status
        if not recipients:
            self.commands_active = False
            self.commands_status = "En pausa (habilita al menos un usuario con @usuario de Telegram)."
            return False, token, recipients, self.commands_status
        linked_count = sum(1 for r in recipients if r["chatId"])
        status_text = (
            f"Escuchando comandos ({linked_count}/{len(recipients)} usuario(s) vinculados)"
            if linked_count > 0
            else f"Esperando /start de {len(recipients)} usuario(s) habilitado(s)"
        )
        if update_status:
            self.commands_active = True
            self.commands_status = status_text
        return True, token, recipients, status_text

    def start_polling(self) -> None:
        self._stop_event.clear()
        self.start_queue_worker()
        self._check_polling_state(update_status=False)
        if self._polling_thread and self._polling_thread.is_alive():
            self._wakeup_event.set()
            return
        self._wakeup_event.clear()
        self._polling_thread = threading.Thread(target=self._poll_loop, daemon=True)
        self._polling_thread.start()

    def stop_polling(self) -> None:
        self._stop_event.set()
        self._wakeup_event.set()
        self.stop_queue_worker()
        self.commands_active = False
        self.commands_status = "Bot detenido."

    def restart_polling(self) -> None:
        self._stop_event.clear()
        self.start_queue_worker()
        self._check_polling_state(update_status=False)
        if self._polling_thread and self._polling_thread.is_alive():
            self._wakeup_event.set()
            return
        self._wakeup_event.clear()
        self._polling_thread = threading.Thread(target=self._poll_loop, daemon=True)
        self._polling_thread.start()

    def _poll_loop(self) -> None:
        while not self._stop_event.is_set():
            self._wakeup_event.clear()
            ready, token, _recipients, status_text = self._check_polling_state(update_status=False)
            if not ready:
                self._wakeup_event.wait(timeout=3.0)
                continue

            if not self._get_updates_lock.acquire(timeout=1.0):
                self._wakeup_event.wait(timeout=1.0)
                continue

            try:
                is_initial = not self._initialized_offset
                body: dict[str, Any] = {
                    "timeout": 0 if is_initial else 5,
                    "limit": 100 if is_initial else 20,
                    "allowed_updates": ["message"],
                }
                if not is_initial and self._update_offset > 0:
                    body["offset"] = self._update_offset

                data = self._tg_request(token, "getUpdates", body, timeout=15)
                if not data.get("ok"):
                    err_desc = self._describe_tg_error(data)
                    self.commands_active = False
                    self.commands_status = f"Error de Telegram: {err_desc}"
                    logger.warning("Telegram getUpdates falló: %s", err_desc)
                    self._wakeup_event.wait(timeout=8.0)
                    continue

                updates = data.get("result") or []
                if is_initial:
                    if updates:
                        self._process_updates(updates, allow_commands=False)
                    self._initialized_offset = True
                elif updates:
                    self._process_updates(updates, allow_commands=True)

                updated_recipients = self._get_authorized_recipients()
                linked_count = sum(1 for r in updated_recipients if r["chatId"])
                self.commands_active = True
                self.commands_status = (
                    f"Escuchando comandos ({linked_count}/{len(updated_recipients)} usuario(s) vinculados)"
                    if linked_count > 0
                    else (
                        f"Esperando /start de {len(updated_recipients)} usuario(s) habilitado(s)"
                        if updated_recipients
                        else status_text
                    )
                )
            except Exception as exc:
                reason = getattr(exc, "reason", None)
                detail = str(reason or exc or type(exc).__name__)
                self.commands_active = False
                self.commands_status = f"Reconectando polling ({detail})."
                logger.warning("Error en polling de Telegram: %s", detail)
                self._wakeup_event.wait(timeout=4.0)
            finally:
                self._get_updates_lock.release()
