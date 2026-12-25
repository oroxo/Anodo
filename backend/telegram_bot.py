"""Notificador y bot interactivo de Telegram basado en usuarios habilitados por @usuario."""

from __future__ import annotations

import json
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


class TelegramNotifier:
    def __init__(self, store: SQLiteStore, on_event: Callable[[dict[str, Any]], None]) -> None:
        self.store = store
        self.on_event = on_event
        self._last_sent: dict[str, float] = {}
        self._cpu_high_samples = 0
        self._command_handler: Callable[[str, list[str]], Awaitable[str]] | None = None
        self._polling_thread: threading.Thread | None = None
        self._stop_event = threading.Event()
        self._update_offset = -1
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
        }

    def update_config(self, payload: dict[str, Any]) -> dict[str, Any]:
        cfg = self.store.get_telegram()
        if isinstance(payload.get("enabled"), bool):
            cfg["enabled"] = payload["enabled"]
        if isinstance(payload.get("botToken"), str):
            token = payload["botToken"].strip()
            if token and not token.startswith("••••"):
                cfg["botToken"] = token
                self._initialized_offset = False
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
            self._initialized_offset = False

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
                "alertOnPowerDisconnect",
                "autoShutdownOnCriticalBattery",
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
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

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
            return {"ok": False, "detail": "Alertas de Telegram deshabilitadas."}
        if not token:
            return {"ok": False, "detail": "Falta configurar el token del bot de Telegram."}

        cfg = self.store.get_telegram()
        if target_chat_id:
            targets = [target_chat_id]
        else:
            recipients = self._get_authorized_recipients()
            if not recipients:
                msg = "No hay usuarios habilitados con nombre de usuario de Telegram configurado."
                cfg["lastStatus"] = msg
                self.store.set_telegram(cfg)
                return {"ok": False, "detail": msg}
            seen_ids: set[str] = set()
            targets = []
            for r in recipients:
                cid = r["chatId"]
                if cid and cid not in seen_ids:
                    seen_ids.add(cid)
                    targets.append(cid)
            if not targets:
                msg = (
                    "Ningún usuario habilitado ha enviado /start al bot todavía. "
                    "Abre el bot en Telegram y envía /start desde tu cuenta."
                )
                cfg["lastStatus"] = msg
                self.store.set_telegram(cfg)
                return {"ok": False, "detail": msg}

        cooldown_sec = max(60, int(cfg["rules"].get("cooldownMinutes", 5)) * 60)
        if not force and cooldown_key:
            last = self._last_sent.get(cooldown_key, 0.0)
            if time.time() - last < cooldown_sec:
                return {"ok": False, "detail": "Alerta suprimida temporalmente por enfriamiento."}

        sent_ok = 0
        last_err = ""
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
                    last_err = str(res.get("description") or "Error de Telegram")
            except (urllib.error.URLError, TimeoutError, RuntimeError, ValueError) as exc:
                last_err = type(exc).__name__

        if cooldown_key and sent_ok > 0:
            self._last_sent[cooldown_key] = time.time()

        cfg["lastSentAt"] = now_iso()
        if sent_ok == 0:
            cfg["lastStatus"] = f"Error al enviar: {last_err or 'Sin respuesta'}"
            self.store.set_telegram(cfg)
            return {"ok": False, "detail": cfg["lastStatus"]}

        detail = (
            f"Enviado correctamente a {sent_ok} usuario(s)."
            if sent_ok == len(targets)
            else f"Enviado a {sent_ok}/{len(targets)} usuario(s)."
        )
        cfg["lastStatus"] = detail
        self.store.set_telegram(cfg)
        return {"ok": True, "detail": detail}

    def notify_event(self, kind: str, title: str, detail: str, cooldown_key: str | None = None) -> None:
        cfg = self.store.get_telegram()
        rules = cfg["rules"]
        if kind == "service" and not rules.get("alertOnServiceEvent"):
            return
        if kind == "fastapi" and not rules.get("alertOnFastApiEvent"):
            return
        if kind == "auth" and not rules.get("alertOnAuthFailure"):
            return
        if kind == "power" and not rules.get("alertOnPowerDisconnect"):
            return
        self.send_message(f"Ánodo — {title}\n{detail}", cooldown_key=cooldown_key)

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
                self.send_message(
                    f"Ánodo — Alerta de CPU\nUso sostenido en {cpu:.1f}% ({snapshot['host']['hostname']}).",
                    cooldown_key="metric_cpu",
                )
        else:
            self._cpu_high_samples = 0

        if mem >= float(rules.get("memoryThresholdPercent", 85)):
            self.send_message(
                f"Ánodo — Alerta de Memoria\nRAM al {mem:.1f}% ({snapshot['host']['hostname']}).",
                cooldown_key="metric_mem",
            )

        if disk >= float(rules.get("diskThresholdPercent", 90)):
            self.send_message(
                f"Ánodo — Alerta de Almacenamiento\nDisco principal al {disk:.1f}% ({snapshot['host']['hostname']}).",
                cooldown_key="metric_disk",
            )

    def start_polling(self) -> None:
        if self._polling_thread and self._polling_thread.is_alive():
            return
        cfg = self.store.get_telegram()
        enabled, token, _ = self._effective_credentials()
        recipients = self._get_authorized_recipients()
        if not cfg["rules"].get("enableCommands", True):
            self.commands_active = False
            self.commands_status = "Comandos desactivados por el administrador."
            return
        if not enabled or not token:
            self.commands_active = False
            self.commands_status = "En pausa (activa Telegram y configura el token del bot)."
            return
        if not recipients:
            self.commands_active = False
            self.commands_status = "En pausa (habilita al menos un usuario con @usuario de Telegram)."
            return
        self._stop_event.clear()
        self._initialized_offset = False
        self._polling_thread = threading.Thread(target=self._poll_loop, daemon=True)
        self._polling_thread.start()

    def stop_polling(self) -> None:
        self._stop_event.set()
        self.commands_active = False
        self.commands_status = "Bot detenido."

    def restart_polling(self) -> None:
        self.stop_polling()
        if self._polling_thread and self._polling_thread.is_alive():
            self._polling_thread.join(timeout=1.0)
        self.start_polling()

    def _poll_loop(self) -> None:
        self.commands_active = True
        while not self._stop_event.is_set():
            cfg = self.store.get_telegram()
            enabled, token, _ = self._effective_credentials()
            recipients = self._get_authorized_recipients()
            if not enabled or not token or not recipients or not cfg["rules"].get("enableCommands", True):
                self.commands_active = False
                self.commands_status = "Bot interactivo deshabilitado."
                break

            linked_count = sum(1 for r in recipients if r["chatId"])
            self.commands_status = (
                f"Escuchando comandos ({linked_count}/{len(recipients)} usuario(s) vinculados)"
                if linked_count > 0
                else f"Esperando /start de {len(recipients)} usuario(s) habilitado(s)"
            )

            try:
                body: dict[str, Any] = {"timeout": 15, "allowed_updates": ["message"]}
                if not self._initialized_offset:
                    body["offset"] = -1
                else:
                    body["offset"] = self._update_offset
                data = self._tg_request(token, "getUpdates", body, timeout=22)
                updates = data.get("result") or []
                if not self._initialized_offset:
                    if updates:
                        self._update_offset = int(updates[-1]["update_id"]) + 1
                    self._initialized_offset = True
                    continue

                current_recipients = self._get_authorized_recipients()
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
                    if not incoming_chat:
                        continue

                    matched = (
                        [r for r in current_recipients if r["telegramUsername"] == from_username]
                        if from_username
                        else []
                    )
                    if not matched:
                        if text.startswith("/"):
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

                    latest_cfg = self.store.get_telegram()
                    if latest_cfg["linkedChatIds"].get(from_username) != incoming_chat:
                        latest_cfg["linkedChatIds"][from_username] = incoming_chat
                        self.store.set_telegram(latest_cfg)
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
                        welcome = (
                            "✅ Vinculado correctamente a Ánodo.\n"
                            f"Cuenta: {matched[0]['panelUsername']} (@{from_username})\n"
                            "Envía /ayuda para ver los comandos disponibles."
                        )
                        self.send_message(welcome, force=True, target_chat_id=incoming_chat)
                        continue

                    if self._command_handler and self._loop_runner:
                        try:
                            reply = self._loop_runner(self._command_handler(cmd, args))
                        except Exception:
                            reply = "Ocurrió un error al ejecutar el comando."
                        self.send_message(reply, force=True, target_chat_id=incoming_chat)
            except Exception as exc:
                self.commands_status = f"Reconectando polling ({type(exc).__name__})."
                self._stop_event.wait(4.0)
