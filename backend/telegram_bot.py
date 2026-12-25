"""Notificador y bot interactivo de Telegram usando únicamente api.telegram.org."""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Awaitable, Callable

from .db import SQLiteStore, now_iso
from .security import mask_secret, timing_safe_equal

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
        self.commands_status: str | None = None
        self._loop_runner: Callable[[Awaitable[str]], str] | None = None

    def set_command_handler(
        self,
        handler: Callable[[str, list[str]], Awaitable[str]],
        runner: Callable[[Awaitable[str]], str],
    ) -> None:
        self._command_handler = handler
        self._loop_runner = runner

    def _effective_credentials(self) -> tuple[bool, str, str, bool]:
        cfg = self.store.get_telegram()
        env_token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
        env_chat = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
        token = env_token or str(cfg.get("botToken") or "").strip()
        chat_id = env_chat or str(cfg.get("chatId") or "").strip()
        env_override = bool(env_token or env_chat)
        enabled = bool(cfg.get("enabled")) or env_override
        return enabled, token, chat_id, env_override

    def get_config_view(self) -> dict[str, Any]:
        cfg = self.store.get_telegram()
        enabled, token, chat_id, env_override = self._effective_credentials()
        return {
            "enabled": enabled,
            "tokenConfigured": bool(token),
            "tokenMasked": mask_secret(token),
            "chatIdConfigured": bool(chat_id),
            "chatIdMasked": mask_secret(chat_id),
            "envOverride": env_override,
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
        if isinstance(payload.get("chatId"), str):
            chat = payload["chatId"].strip()
            if chat and not chat.startswith("••••"):
                cfg["chatId"] = chat
        rules = payload.get("rules")
        if isinstance(rules, dict):
            current = cfg["rules"]
            for int_key, lo, hi in (
                ("cpuThresholdPercent", 30, 100),
                ("cpuSustainedSamples", 1, 20),
                ("memoryThresholdPercent", 30, 100),
                ("diskThresholdPercent", 30, 100),
                ("cooldownMinutes", 1, 120),
                ("batteryLowThresholdPercent", 5, 60),
                ("batteryCriticalThresholdPercent", 2, 40),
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
        self, text: str, *, force: bool = False, cooldown_key: str | None = None
    ) -> dict[str, Any]:
        enabled, token, chat_id, _ = self._effective_credentials()
        if not force and not enabled:
            return {"ok": False, "detail": "Alertas de Telegram deshabilitadas."}
        if not token or not chat_id:
            return {"ok": False, "detail": "Faltan TELEGRAM_BOT_TOKEN o TELEGRAM_CHAT_ID."}

        cfg = self.store.get_telegram()
        cooldown_sec = max(60, int(cfg["rules"].get("cooldownMinutes", 5)) * 60)
        if not force and cooldown_key:
            last = self._last_sent.get(cooldown_key, 0.0)
            if time.time() - last < cooldown_sec:
                return {"ok": False, "detail": "Alerta suprimida temporalmente por enfriamiento."}

        try:
            res = self._tg_request(
                token,
                "sendMessage",
                {"chat_id": chat_id, "text": text[:3900]},
                timeout=8,
            )
            if not res.get("ok"):
                raise RuntimeError("Telegram devolvió respuesta de error.")
            if cooldown_key:
                self._last_sent[cooldown_key] = time.time()
            cfg["lastSentAt"] = now_iso()
            cfg["lastStatus"] = "Enviado correctamente"
            self.store.set_telegram(cfg)
            return {"ok": True, "detail": "Mensaje enviado."}
        except (urllib.error.URLError, TimeoutError, RuntimeError, ValueError) as exc:
            cfg["lastStatus"] = f"Error al enviar: {type(exc).__name__}"
            self.store.set_telegram(cfg)
            return {"ok": False, "detail": cfg["lastStatus"]}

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
        enabled, token, chat_id, _ = self._effective_credentials()
        if not enabled or not token or not chat_id:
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
        enabled, token, chat_id, _ = self._effective_credentials()
        if not enabled or not token or not chat_id or not cfg["rules"].get("enableCommands", True):
            self.commands_active = False
            self.commands_status = "Bot interactivo inactivo."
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
        self.start_polling()

    def _poll_loop(self) -> None:
        self.commands_active = True
        self.commands_status = "Escuchando comandos autorizados."
        while not self._stop_event.is_set():
            cfg = self.store.get_telegram()
            enabled, token, authorized_chat_id, _ = self._effective_credentials()
            if not enabled or not token or not authorized_chat_id or not cfg["rules"].get("enableCommands", True):
                self.commands_active = False
                self.commands_status = "Bot interactivo deshabilitado."
                break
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

                for upd in updates:
                    upd_id = int(upd.get("update_id", 0))
                    if upd_id >= self._update_offset:
                        self._update_offset = upd_id + 1
                    msg = upd.get("message") or {}
                    incoming_chat = str((msg.get("chat") or {}).get("id", "")).strip()
                    text = str(msg.get("text") or "").strip()
                    if not incoming_chat or not text.startswith("/"):
                        continue

                    if not timing_safe_equal(incoming_chat, authorized_chat_id):
                        last_warn = self._last_sent.get("tg_unauth", 0.0)
                        if time.time() - last_warn > 300:
                            self._last_sent["tg_unauth"] = time.time()
                            evt = self.store.add_event(
                                "warning",
                                "seguridad",
                                "telegram",
                                "Externo",
                                "Comando Telegram bloqueado",
                                "Se rechazó un comando desde un chat_id no autorizado.",
                            )
                            self.on_event(evt)
                        continue

                    parts = text.split()
                    cmd = parts[0].split("@", 1)[0].lower()
                    args = parts[1:]
                    if self._command_handler and self._loop_runner:
                        try:
                            reply = self._loop_runner(self._command_handler(cmd, args))
                        except Exception:
                            reply = "Ocurrió un error al ejecutar el comando."
                        self.send_message(reply, force=True)
            except Exception as exc:
                self.commands_status = f"Reconectando polling ({type(exc).__name__})."
                self._stop_event.wait(4.0)
