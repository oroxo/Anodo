"""Utilidades de seguridad, autenticación PAM/local, tokens HMAC y validación de entradas."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

ALL_PERMISSIONS: list[str] = [
    "metrics:read",
    "services:control",
    "fastapi:manage",
    "events:read",
    "telegram:manage",
    "users:manage",
    "files:read",
    "files:manage",
    "vault:manage",
    "power:manage",
    "openvpn:manage",
    "hosts:manage",
]

TOKEN_TTL_SECONDS = 60 * 60 * 12  # 12 horas
_ENV_SESSION_SECRET = os.environ.get("SESSION_SECRET", "")
SESSION_SECRET: bytes = (
    _ENV_SESSION_SECRET.encode("utf-8")
    if len(_ENV_SESSION_SECRET) >= 16
    else secrets.token_bytes(32)
)

PAM_HELPER_SCRIPT = Path(os.getcwd()) / "scripts" / "verify_os_auth.py"

_USERNAME_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_.-]{0,31}$")
_PAM_SERVICE_RE = re.compile(r"^[a-zA-Z0-9._-]{1,32}$")
_SLUG_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{1,40}$")
_SYSTEMD_UNIT_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,64}$")
_ASGI_MODULE_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_.]*:[a-zA-Z_][a-zA-Z0-9_]*$")
_VENV_NAME_RE = re.compile(r"^[.]?[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$")
_ENV_KEY_RE = re.compile(r"^[A-Z_][A-Z0-9_]{0,63}$")
_VPN_USERNAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{1,40}$")
_BIN_RE = re.compile(r"^[a-zA-Z0-9_-]+$")


def _b64u_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64u_decode(data: str) -> bytes:
    padding = "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(data + padding)


def hash_password(password: str) -> str:
    """Genera hash scrypt compatible con Node.js (salt_hex:derived_hex)."""
    salt = secrets.token_hex(16)
    derived = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt.encode("utf-8"),
        n=16384,
        r=8,
        p=1,
        dklen=64,
    ).hex()
    return f"{salt}:{derived}"


def verify_password(password: str, stored_hash: str) -> bool:
    if not stored_hash or ":" not in stored_hash:
        return False
    salt, expected_hex = stored_hash.split(":", 1)
    if not salt or not expected_hex:
        return False
    try:
        derived = hashlib.scrypt(
            password.encode("utf-8"),
            salt=salt.encode("utf-8"),
            n=16384,
            r=8,
            p=1,
            dklen=64,
        )
        expected = bytes.fromhex(expected_hex)
    except ValueError:
        return False
    return len(derived) == len(expected) and hmac.compare_digest(derived, expected)


def timing_safe_equal(a: str, b: str) -> bool:
    ha = hashlib.sha256(a.encode("utf-8")).digest()
    hb = hashlib.sha256(b.encode("utf-8")).digest()
    return hmac.compare_digest(ha, hb)


def sign_session_token(username: str, role_id: str, auth_source: str) -> str:
    now_ms = int(time.time() * 1000)
    payload = {
        "sub": username,
        "roleId": role_id,
        "authSource": auth_source,
        "iat": now_ms,
        "exp": now_ms + TOKEN_TTL_SECONDS * 1000,
    }
    encoded = _b64u_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    sig = _b64u_encode(hmac.new(SESSION_SECRET, encoded.encode("utf-8"), hashlib.sha256).digest())
    return f"{encoded}.{sig}"


def verify_session_token(token: str | None) -> dict[str, Any] | None:
    if not token or not isinstance(token, str):
        return None
    parts = token.split(".")
    if len(parts) != 2 or not parts[0] or not parts[1]:
        return None
    encoded, sig = parts
    expected = _b64u_encode(
        hmac.new(SESSION_SECRET, encoded.encode("utf-8"), hashlib.sha256).digest()
    )
    if not hmac.compare_digest(sig, expected):
        return None
    try:
        payload = json.loads(_b64u_decode(encoded).decode("utf-8"))
    except Exception:
        return None
    if not isinstance(payload, dict):
        return None
    if not payload.get("sub") or not payload.get("roleId"):
        return None
    exp = payload.get("exp")
    if not isinstance(exp, (int, float)) or time.time() * 1000 > exp:
        return None
    return payload


def extract_bearer_token(auth_header: str | None) -> str | None:
    if not auth_header or not auth_header.startswith("Bearer "):
        return None
    token = auth_header[7:].strip()
    return token or None


def sign_media_ticket(
    username: str,
    relative_path: str,
    auth_source: str = "local",
    ttl_seconds: int = 300,
) -> str:
    payload = {
        "sub": username,
        "path": relative_path,
        "authSource": auth_source,
        "exp": int(time.time() * 1000) + ttl_seconds * 1000,
        "purpose": "media",
    }
    encoded = _b64u_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    sig = _b64u_encode(
        hmac.new(SESSION_SECRET, f"media:{encoded}".encode("utf-8"), hashlib.sha256).digest()
    )
    return f"{encoded}.{sig}"


def verify_media_ticket(ticket: str | None) -> dict[str, Any] | None:
    if not ticket or not isinstance(ticket, str):
        return None
    parts = ticket.split(".")
    if len(parts) != 2 or not parts[0] or not parts[1]:
        return None
    encoded, sig = parts
    expected = _b64u_encode(
        hmac.new(SESSION_SECRET, f"media:{encoded}".encode("utf-8"), hashlib.sha256).digest()
    )
    if not hmac.compare_digest(sig, expected):
        return None
    try:
        payload = json.loads(_b64u_decode(encoded).decode("utf-8"))
    except Exception:
        return None
    if (
        payload.get("purpose") != "media"
        or not payload.get("sub")
        or not isinstance(payload.get("path"), str)
        or not payload.get("path")
        or not isinstance(payload.get("exp"), (int, float))
    ):
        return None
    if time.time() * 1000 > payload["exp"]:
        return None
    src = payload.get("authSource")
    payload["authSource"] = src if src in ("env", "pam", "local") else "local"
    return payload


class LoginRateLimiter:
    """Limitador de ventana deslizante contra intentos repetidos de acceso."""

    def __init__(self, max_attempts: int = 10, window_seconds: int = 300) -> None:
        self.max_attempts = max_attempts
        self.window_seconds = window_seconds
        self._attempts: dict[str, list[float]] = {}
        self._lock = threading.Lock()

    def _prune(self, key: str, now: float) -> list[float]:
        entries = [t for t in self._attempts.get(key, []) if now - t < self.window_seconds]
        if entries:
            self._attempts[key] = entries
        else:
            self._attempts.pop(key, None)
        return entries

    def is_blocked(self, key: str) -> bool:
        with self._lock:
            return len(self._prune(key, time.time())) >= self.max_attempts

    def record_failure(self, key: str) -> None:
        with self._lock:
            now = time.time()
            entries = self._prune(key, now)
            entries.append(now)
            self._attempts[key] = entries

    def reset(self, key: str) -> None:
        with self._lock:
            self._attempts.pop(key, None)


def mask_secret(value: str | None) -> str | None:
    if not value or not value.strip():
        return None
    clean = value.strip()
    if len(clean) <= 4:
        return "••••"
    return f"••••{clean[-4:]}"


def resolve_confined_path(base_dir: str | Path, relative_or_name: str) -> Path | None:
    if not relative_or_name or "\x00" in relative_or_name:
        return None
    normalized_base = Path(base_dir).resolve()
    target = (normalized_base / relative_or_name).resolve()
    if target == normalized_base:
        return None
    if not str(target).startswith(str(normalized_base) + os.sep):
        return None
    return target


def is_valid_username(name: str) -> bool:
    return bool(_USERNAME_RE.match(name))


def is_valid_pam_service(name: str) -> bool:
    return bool(_PAM_SERVICE_RE.match(name))


def is_valid_slug(slug: str) -> bool:
    return bool(_SLUG_RE.match(slug))


def is_valid_systemd_unit(unit: str) -> bool:
    return bool(_SYSTEMD_UNIT_RE.match(unit))


def is_valid_asgi_module(module_path: str) -> bool:
    return bool(_ASGI_MODULE_RE.match(module_path))


def is_valid_venv_name(name: str) -> bool:
    return bool(_VENV_NAME_RE.match(name)) and ".." not in name


def is_valid_env_key(key: str) -> bool:
    return bool(_ENV_KEY_RE.match(key))


def is_valid_vpn_username(name: str) -> bool:
    return bool(_VPN_USERNAME_RE.match(name)) and ".." not in name


def sanitize_permissions(perms: Any) -> list[str]:
    if not isinstance(perms, list):
        return []
    allowed = set(ALL_PERMISSIONS)
    out: list[str] = []
    seen: set[str] = set()
    for p in perms:
        if isinstance(p, str) and p in allowed and p not in seen:
            out.append(p)
            seen.add(p)
    return out


def detect_libpam() -> bool:
    candidates = (
        "/lib/x86_64-linux-gnu/libpam.so.0",
        "/usr/lib/x86_64-linux-gnu/libpam.so.0",
        "/lib/aarch64-linux-gnu/libpam.so.0",
        "/usr/lib/aarch64-linux-gnu/libpam.so.0",
        "/lib64/libpam.so.0",
        "/usr/lib64/libpam.so.0",
        "/usr/lib/libpam.so.0",
        "/lib/libpam.so.0",
    )
    return any(os.path.exists(p) for p in candidates)


def can_read_shadow() -> bool:
    try:
        if hasattr(os, "getuid") and os.getuid() == 0:
            return True
        return os.access("/etc/shadow", os.R_OK)
    except OSError:
        return False


def os_user_exists(username: str) -> bool:
    if not is_valid_username(username):
        return False
    try:
        with open("/etc/passwd", "r", encoding="utf-8") as f:
            return any(line.startswith(f"{username}:") for line in f)
    except OSError:
        return False


def is_privileged_os_user(username: str) -> bool:
    if username == "root":
        return True
    try:
        with open("/etc/group", "r", encoding="utf-8") as f:
            for line in f:
                parts = line.strip().split(":")
                if len(parts) < 4:
                    continue
                if parts[0] in ("sudo", "wheel", "admin"):
                    members = [m.strip() for m in parts[3].split(",")]
                    if username in members:
                        return True
    except OSError:
        pass
    return False


def verify_pam_credentials(username: str, password: str, service: str = "login") -> bool:
    if (
        not is_valid_username(username)
        or not is_valid_pam_service(service)
        or not password
        or len(password) > 256
    ):
        return False
    try:
        proc = subprocess.run(
            ["pamtester", service, username, "authenticate"],
            input=f"{password}\n",
            capture_output=True,
            text=True,
            timeout=5,
            shell=False,
            check=False,
        )
        return proc.returncode == 0 and "successfully authenticated" in proc.stdout.lower()
    except (OSError, subprocess.SubprocessError):
        return False


def verify_libpam_via_python(
    python_path: str, username: str, password: str, service: str = "login"
) -> bool:
    if (
        not python_path
        or not PAM_HELPER_SCRIPT.exists()
        or not is_valid_username(username)
        or not is_valid_pam_service(service)
        or not password
        or len(password) > 256
    ):
        return False
    try:
        proc = subprocess.run(
            [python_path, str(PAM_HELPER_SCRIPT)],
            input=json.dumps({"username": username, "password": password, "service": service}),
            capture_output=True,
            text=True,
            timeout=6,
            shell=False,
            check=False,
        )
        if proc.returncode != 0:
            return False
        parsed = json.loads(proc.stdout.strip())
        return bool(parsed.get("ok"))
    except (OSError, subprocess.SubprocessError, ValueError):
        return False


def verify_os_credentials(
    username: str,
    password: str,
    *,
    pamtester_available: bool,
    libpam_available: bool,
    python_path: str | None,
    pam_service: str = "login",
) -> tuple[bool, str]:
    service = pam_service if is_valid_pam_service(pam_service) else "login"
    if not os_user_exists(username):
        return (False, "none")
    if pamtester_available:
        return (verify_pam_credentials(username, password, service), "pamtester")
    if libpam_available and python_path:
        return (verify_libpam_via_python(python_path, username, password, service), "libpam")
    return (False, "none")


_FALLBACK_BIN_DIRS = (
    "/usr/local/sbin",
    "/usr/local/bin",
    "/usr/sbin",
    "/usr/bin",
    "/sbin",
    "/bin",
)


def command_exists(binary: str) -> str | None:
    if not _BIN_RE.match(binary):
        return None
    found = shutil.which(binary)
    if found:
        return found
    for directory in _FALLBACK_BIN_DIRS:
        candidate = os.path.join(directory, binary)
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def generate_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(6)}"
