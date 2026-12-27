"""Monitor de intentos de acceso no autorizado (panel web, API, WebSocket y SSH del sistema)."""

from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Callable

from .db import SQLiteStore
from .telegram_bot import TelegramNotifier

logger = logging.getLogger("anodo.security_monitor")

_SAFE_VALUE_RE = re.compile(r"[^\w.@:/\- ]+")

# Patrones estándar de OpenSSH / PAM en auth.log, secure, messages y journald
_SSH_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "failed_password",
        re.compile(
            r"Failed password for (?:invalid user )?(?P<user>\S+) from (?P<ip>[0-9a-fA-F:.]+)",
            re.IGNORECASE,
        ),
    ),
    (
        "failed_publickey",
        re.compile(
            r"Failed publickey for (?:invalid user )?(?P<user>\S+) from (?P<ip>[0-9a-fA-F:.]+)",
            re.IGNORECASE,
        ),
    ),
    (
        "invalid_user",
        re.compile(
            r"Invalid user (?P<user>\S+) from (?P<ip>[0-9a-fA-F:.]+)",
            re.IGNORECASE,
        ),
    ),
    (
        "max_auth_attempts",
        re.compile(
            r"Maximum authentication attempts exceeded for (?:invalid user )?(?P<user>\S+) from (?P<ip>[0-9a-fA-F:.]+)",
            re.IGNORECASE,
        ),
    ),
    (
        "conn_closed_auth",
        re.compile(
            r"Connection closed by (?:invalid|authenticating) user (?P<user>\S+) (?P<ip>[0-9a-fA-F:.]+)",
            re.IGNORECASE,
        ),
    ),
    (
        "pam_auth_failure",
        re.compile(
            r"pam_unix\(sshd:auth\): authentication failure;.*?rhost=(?P<ip>[0-9a-fA-F:.]+)(?:.*?user=(?P<user>\S+))?",
            re.IGNORECASE,
        ),
    ),
)

_LOG_CANDIDATES: tuple[tuple[str, bool], ...] = (
    ("/var/log/auth.log", False),
    ("/var/log/secure", False),
    ("/var/log/messages", True),  # solo líneas de sshd
)


def _clean_text(raw: str | None, fallback: str = "desconocido", max_len: int = 80) -> str:
    text = str(raw or "").strip()
    if not text:
        return fallback
    cleaned = _SAFE_VALUE_RE.sub("", text).strip()
    return (cleaned or fallback)[:max_len]


def _reason_label(kind: str) -> str:
    return {
        "failed_password": "Contraseña incorrecta",
        "failed_publickey": "Clave pública rechazada",
        "invalid_user": "Usuario inexistente",
        "max_auth_attempts": "Máximo de intentos excedido",
        "conn_closed_auth": "Conexión cerrada durante autenticación",
        "pam_auth_failure": "Fallo de autenticación PAM",
    }.get(kind, "Intento de acceso fallido")


def extract_client_ip(request: Any) -> str:
    """Obtiene la IP del cliente desde request.client o cabeceras estándar de proxy."""
    try:
        headers = getattr(request, "headers", None)
        if headers is not None:
            forwarded = str(headers.get("x-forwarded-for") or "").strip()
            if forwarded:
                first = forwarded.split(",", 1)[0].strip()
                if first:
                    return _clean_text(first, "unknown", 64)
            real_ip = str(headers.get("x-real-ip") or "").strip()
            if real_ip:
                return _clean_text(real_ip, "unknown", 64)
        client = getattr(request, "client", None)
        if client and getattr(client, "host", None):
            return _clean_text(str(client.host), "unknown", 64)
    except Exception:
        pass
    return "unknown"


class SecurityMonitor:
    def __init__(
        self,
        store: SQLiteStore,
        telegram: TelegramNotifier,
        on_event: Callable[[dict[str, Any]], None],
    ) -> None:
        self.store = store
        self.telegram = telegram
        self.on_event = on_event
        self._lock = threading.Lock()
        self._event_cooldowns: dict[str, float] = {}
        self._ssh_counts: dict[str, int] = {}
        self._http_401_hits: dict[str, list[float]] = {}

        self._log_path: Path | None = None
        self._log_filter_sshd = False
        self._log_inode: int | None = None
        self._log_offset = 0
        self._log_initialized = False

        self._journalctl_path: str | None = shutil.which("journalctl")
        self._journal_cursor: str | None = None
        self._journal_initialized = False

    def record_unauthorized(
        self,
        *,
        source: str,
        actor: str,
        ip: str,
        action: str,
        detail: str,
        level: str = "warning",
        telegram_kind: str = "auth",
        cooldown_key: str | None = None,
        event_cooldown_sec: int = 0,
    ) -> bool:
        """Registra un intento no autorizado en SQLite/WebSocket y envía alerta por Telegram."""
        safe_actor = _clean_text(actor, "desconocido", 64)
        safe_ip = _clean_text(ip, "unknown", 64)
        key = cooldown_key or f"{source}:{safe_ip}:{safe_actor}"

        now = time.monotonic()
        if event_cooldown_sec > 0:
            with self._lock:
                last = self._event_cooldowns.get(key, 0.0)
                if (now - last) < event_cooldown_sec:
                    return False
                self._event_cooldowns[key] = now

        evt = self.store.add_event(
            level,
            "seguridad",
            safe_actor,
            source,
            action[:140],
            detail[:280],
        )
        try:
            self.on_event(evt)
        except Exception:
            pass

        self.telegram.notify_event(
            telegram_kind,
            action[:120],
            f"Origen: {source}\nIP: {safe_ip}\nUsuario: {safe_actor}\n{detail[:220]}",
            cooldown_key=f"sec_{key}",
        )
        return True

    def record_invalid_bearer_hit(self, ip: str, path: str) -> None:
        """Agrupa tokens Bearer inválidos repetidos para evitar ruido en pestañas expiradas."""
        safe_ip = _clean_text(ip, "unknown", 64)
        now = time.monotonic()
        should_alert = False
        count = 0
        with self._lock:
            hits = [t for t in self._http_401_hits.get(safe_ip, []) if now - t <= 60.0]
            hits.append(now)
            self._http_401_hits[safe_ip] = hits
            count = len(hits)
            if count >= 3:
                should_alert = True

        if should_alert:
            self.record_unauthorized(
                source="API Web",
                actor="token inválido",
                ip=safe_ip,
                action="Intento de acceso no autorizado a la API",
                detail=f"{count} peticiones con token inválido/expirado en 60s (ruta: {path[:100]}).",
                level="warning",
                telegram_kind="auth",
                cooldown_key=f"api401:{safe_ip}",
                event_cooldown_sec=300,
            )

    def _select_log_file(self) -> tuple[Path | None, bool]:
        for raw, filter_sshd in _LOG_CANDIDATES:
            p = Path(raw)
            try:
                if p.is_file() and os.access(p, os.R_OK):
                    return p, filter_sshd
            except OSError:
                continue
        return None, False

    def _parse_ssh_line(self, line: str, *, require_sshd: bool) -> tuple[str, str, str] | None:
        if "sshd" not in line.lower():
            if require_sshd or "pam_unix(" not in line.lower():
                return None
        for kind, pattern in _SSH_PATTERNS:
            m = pattern.search(line)
            if m:
                user = _clean_text(m.groupdict().get("user"), "desconocido", 64)
                ip = _clean_text(m.groupdict().get("ip"), "unknown", 64)
                return kind, user, ip
        return None

    def _read_new_log_lines(self) -> list[tuple[str, bool]]:
        path, filter_sshd = self._select_log_file()
        if path is None:
            return []
        try:
            st = path.stat()
        except OSError:
            return []

        if not self._log_initialized or self._log_path != path:
            # Primera lectura: empezar al final para no disparar alertas históricas
            self._log_path = path
            self._log_filter_sshd = filter_sshd
            self._log_inode = st.st_ino
            self._log_offset = st.st_size
            self._log_initialized = True
            return []

        if self._log_inode != st.st_ino or st.st_size < self._log_offset:
            # Rotación o truncamiento de log
            self._log_inode = st.st_ino
            self._log_offset = 0

        if st.st_size == self._log_offset:
            return []

        lines: list[tuple[str, bool]] = []
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                fh.seek(self._log_offset)
                # Limitar lectura por ciclo para mantener uso de CPU/RAM mínimo
                chunk = fh.read(256 * 1024)
                self._log_offset = fh.tell()
            for raw_line in chunk.splitlines():
                if raw_line:
                    lines.append((raw_line, self._log_filter_sshd))
        except OSError:
            return []
        return lines

    def _read_new_journal_lines(self) -> list[tuple[str, bool]]:
        if not self._journalctl_path:
            return []
        try:
            if not self._journal_initialized:
                proc = subprocess.run(
                    [
                        self._journalctl_path,
                        "-u",
                        "ssh",
                        "-u",
                        "sshd",
                        "-n",
                        "1",
                        "--no-pager",
                        "--show-cursor",
                        "-o",
                        "cat",
                    ],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=5,
                    shell=False,
                    check=False,
                )
                self._journal_initialized = True
                if proc.returncode == 0:
                    for ln in (proc.stdout or "").splitlines():
                        if ln.startswith("-- cursor: "):
                            self._journal_cursor = ln.split("-- cursor: ", 1)[1].strip()
                return []

            args = [
                self._journalctl_path,
                "-u",
                "ssh",
                "-u",
                "sshd",
                "--no-pager",
                "--show-cursor",
                "-o",
                "short-iso",
                "-n",
                "100",
            ]
            if self._journal_cursor:
                args.extend(["--after-cursor", self._journal_cursor])
            proc = subprocess.run(
                args,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=6,
                shell=False,
                check=False,
            )
            if proc.returncode != 0:
                return []
            out_lines: list[tuple[str, bool]] = []
            for ln in (proc.stdout or "").splitlines():
                if ln.startswith("-- cursor: "):
                    self._journal_cursor = ln.split("-- cursor: ", 1)[1].strip()
                elif ln and not ln.startswith("-- "):
                    out_lines.append((ln, False))
            return out_lines
        except (OSError, subprocess.SubprocessError):
            return []

    def poll_ssh_failures(self) -> int:
        """Lee nuevos intentos fallidos de SSH / PAM en Linux y emite alertas agrupadas."""
        try:
            raw_lines = self._read_new_log_lines()
            if not self._log_initialized:
                raw_lines = self._read_new_journal_lines()
        except Exception as exc:
            logger.debug("Error leyendo logs SSH: %s", exc)
            return 0

        if not raw_lines:
            return 0

        grouped: dict[tuple[str, str], tuple[int, str]] = {}
        for line, require_sshd in raw_lines:
            parsed = self._parse_ssh_line(line, require_sshd=require_sshd)
            if not parsed:
                continue
            kind, user, ip = parsed
            key = (ip, user)
            prev_count, _prev_kind = grouped.get(key, (0, kind))
            grouped[key] = (prev_count + 1, kind)

        if not grouped:
            return 0

        emitted = 0
        for (ip, user), (burst_count, kind) in grouped.items():
            key_str = f"ssh:{ip}:{user}"
            with self._lock:
                total_recent = self._ssh_counts.get(key_str, 0) + burst_count
                self._ssh_counts[key_str] = total_recent
            reason = _reason_label(kind)
            level = "critical" if burst_count >= 5 or total_recent >= 10 else "warning"
            detail = (
                f"{reason}. Intentos detectados en este ciclo: {burst_count} "
                f"(acumulado reciente: {total_recent})."
            )
            action = f"Intento de acceso SSH no autorizado ({user})"
            if self.record_unauthorized(
                source="SSH / Sistema",
                actor=user,
                ip=ip,
                action=action,
                detail=detail,
                level=level,
                telegram_kind="ssh",
                cooldown_key=key_str,
                event_cooldown_sec=45,
            ):
                emitted += 1
                with self._lock:
                    self._ssh_counts[key_str] = 0
        return emitted
