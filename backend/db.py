"""Capa de persistencia SQLite3 compartida (.anodo/anodo.db) con consultas parametrizadas."""

from __future__ import annotations

import json
import os
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .security import ALL_PERMISSIONS, generate_id

MAX_EVENTS = 500
MAX_BATTERY_SESSIONS = 200
MAX_VPN_ACCESS_LOG = 400

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  permissions_json TEXT NOT NULL,
  is_system INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admins (
  username TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  auth_source TEXT NOT NULL DEFAULT 'local',
  language TEXT NOT NULL DEFAULT 'es',
  password_hash TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT,
  FOREIGN KEY (role_id) REFERENCES roles(id) ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  unit_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'systemd',
  port INTEGER,
  restart_count INTEGER NOT NULL DEFAULT 0,
  last_action_at TEXT
);

CREATE TABLE IF NOT EXISTS fastapi_apps (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  project_dir TEXT NOT NULL,
  module_path TEXT NOT NULL,
  venv_name TEXT NOT NULL,
  venv_path TEXT NOT NULL,
  host TEXT NOT NULL DEFAULT '127.0.0.1',
  port INTEGER NOT NULL,
  workers INTEGER NOT NULL DEFAULT 1,
  description TEXT NOT NULL DEFAULT '',
  env_vars_json TEXT NOT NULL DEFAULT '[]',
  restart_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vaults (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  owner_username TEXT NOT NULL,
  cipher_dir TEXT NOT NULL,
  mount_dir TEXT NOT NULL,
  engine TEXT NOT NULL DEFAULT 'encfs',
  key_mode TEXT NOT NULL DEFAULT 'legacy',
  keyfile_fingerprint TEXT,
  keyfile_created_at TEXT,
  auto_lock_minutes INTEGER NOT NULL DEFAULT 10,
  last_accessed_at TEXT,
  last_backup_at TEXT,
  last_opened_at TEXT,
  last_closed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_backups (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL,
  owner_username TEXT NOT NULL,
  engine TEXT NOT NULL,
  key_mode TEXT NOT NULL,
  keyfile_fingerprint TEXT,
  archive_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'weekly',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_vault_backups_vault_time ON vault_backups(vault_id, created_at DESC);

CREATE TABLE IF NOT EXISTS battery_sessions (
  id TEXT PRIMARY KEY,
  device_name TEXT NOT NULL,
  source TEXT NOT NULL,
  disconnected_at TEXT NOT NULL,
  ended_at TEXT,
  start_percent REAL,
  end_percent REAL,
  min_percent REAL,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  shutdown_triggered INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_battery_sessions_time ON battery_sessions(disconnected_at DESC);

CREATE TABLE IF NOT EXISTS vpn_users (
  username TEXT PRIMARY KEY,
  email TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  last_connected_at TEXT,
  has_profile INTEGER NOT NULL DEFAULT 0,
  cert_source TEXT NOT NULL DEFAULT 'registro'
);

CREATE TABLE IF NOT EXISTS vpn_access_log (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  action TEXT NOT NULL,
  real_address TEXT NOT NULL DEFAULT '',
  virtual_address TEXT NOT NULL DEFAULT '',
  bytes_received INTEGER NOT NULL DEFAULT 0,
  bytes_sent INTEGER NOT NULL DEFAULT 0,
  timestamp TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_vpn_log_time ON vpn_access_log(timestamp DESC);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL,
  level TEXT NOT NULL,
  category TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_time ON events(timestamp DESC);

CREATE TABLE IF NOT EXISTS remote_hosts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 22,
  username TEXT NOT NULL,
  owner_username TEXT,
  host_key_fingerprint TEXT,
  host_key_type TEXT,
  host_key_b64 TEXT,
  os_info TEXT,
  hostname TEXT,
  ssh_status TEXT NOT NULL DEFAULT 'pending',
  last_setup_at TEXT,
  last_setup_summary TEXT,
  last_seen_at TEXT,
  last_error TEXT,
  notifications_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notification_queue (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target_user TEXT,
  target_chat_id TEXT,
  fallback_broadcast INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL,
  force INTEGER NOT NULL DEFAULT 0,
  cooldown_key TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_attempt_at REAL NOT NULL,
  last_error TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notif_queue_due ON notification_queue(status, next_attempt_at ASC);
"""


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def default_roles() -> list[dict[str, Any]]:
    now = now_iso()
    return [
        {
            "id": "superadmin",
            "name": "Superadministrador",
            "description": (
                "Control completo sobre servicios, entornos FastAPI, archivos, "
                "baúles cifrados, energía, OpenVPN, alertas y roles."
            ),
            "permissions": list(ALL_PERMISSIONS),
            "isSystem": True,
            "createdAt": now,
        },
        {
            "id": "operator",
            "name": "Operador",
            "description": (
                "Monitoreo en tiempo real, reinicio remoto de servicios, FastAPI y lectura de archivos."
            ),
            "permissions": [
                "metrics:read",
                "services:control",
                "fastapi:manage",
                "events:read",
                "files:read",
            ],
            "isSystem": True,
            "createdAt": now,
        },
        {
            "id": "viewer",
            "name": "Observador",
            "description": (
                "Acceso de solo lectura a métricas del servidor, estado de servicios y registro de eventos."
            ),
            "permissions": ["metrics:read", "events:read"],
            "isSystem": True,
            "createdAt": now,
        },
    ]


def default_services() -> list[dict[str, Any]]:
    return [
        {
            "id": "svc_anodo_panel",
            "name": "Panel Ánodo",
            "unitName": "anodo-panel",
            "description": "Backend FastAPI y flujo WebSocket de telemetría en tiempo real.",
            "kind": "internal",
            "port": int(os.environ.get("PORT", "8000")),
            "restartCount": 0,
            "lastActionAt": None,
        },
        {
            "id": "svc_nginx",
            "name": "Nginx",
            "unitName": "nginx",
            "description": "Proxy inverso HTTP/HTTPS y balanceo de carga.",
            "kind": "systemd",
            "port": 80,
            "restartCount": 0,
            "lastActionAt": None,
        },
        {
            "id": "svc_postgresql",
            "name": "PostgreSQL",
            "unitName": "postgresql",
            "description": "Motor de base de datos relacional principal.",
            "kind": "systemd",
            "port": 5432,
            "restartCount": 0,
            "lastActionAt": None,
        },
        {
            "id": "svc_redis",
            "name": "Redis",
            "unitName": "redis-server",
            "description": "Almacén en memoria para caché y colas de tareas.",
            "kind": "systemd",
            "port": 6379,
            "restartCount": 0,
            "lastActionAt": None,
        },
        {
            "id": "svc_docker",
            "name": "Docker Engine",
            "unitName": "docker",
            "description": "Demonio de ejecución para contenedores Linux.",
            "kind": "systemd",
            "port": None,
            "restartCount": 0,
            "lastActionAt": None,
        },
        {
            "id": "svc_ssh",
            "name": "OpenSSH",
            "unitName": "ssh",
            "description": "Acceso remoto cifrado para administración del host.",
            "kind": "systemd",
            "port": 22,
            "restartCount": 0,
            "lastActionAt": None,
        },
    ]


def normalize_telegram_username(raw: str) -> str:
    return (raw or "").strip().lstrip("@").lower()


def is_valid_telegram_username(username: str) -> bool:
    import re

    return bool(re.fullmatch(r"[a-z][a-z0-9_]{4,31}", username))


def default_telegram() -> dict[str, Any]:
    return {
        "enabled": False,
        "botToken": "",
        "chatId": "",
        "enabledUsers": [],
        "linkedChatIds": {},
        "rules": {
            "cpuThresholdPercent": 85,
            "cpuSustainedSamples": 3,
            "memoryThresholdPercent": 85,
            "diskThresholdPercent": 90,
            "cooldownMinutes": 5,
            "alertOnServiceEvent": True,
            "alertOnFastApiEvent": True,
            "alertOnAuthFailure": True,
            "alertOnSshFailure": True,
            "alertOnPowerDisconnect": True,
            "batteryLowThresholdPercent": 20,
            "batteryCriticalThresholdPercent": 10,
            "autoShutdownOnCriticalBattery": False,
            "alertOnHighTemperature": True,
            "temperatureThresholdCelsius": 80,
            "enableCommands": True,
        },
        "lastSentAt": None,
        "lastStatus": None,
    }


def _safe_json(raw: Any, fallback: Any) -> Any:
    if not isinstance(raw, str):
        return fallback
    try:
        return json.loads(raw)
    except ValueError:
        return fallback


class SQLiteStore:
    """Almacén transaccional SQLite3 de Ánodo (modo WAL)."""

    def __init__(self, db_path: str | Path | None = None) -> None:
        env_path = os.environ.get("ANODO_DB_PATH", "").strip()
        if db_path is not None:
            self.db_path = Path(db_path).resolve()
        elif env_path:
            self.db_path = Path(env_path).resolve()
        else:
            self.db_path = Path(os.getcwd()).resolve() / ".anodo" / "anodo.db"

        self.state_dir = self.db_path.parent
        self.legacy_json = self.state_dir / "state.json"
        self._lock = threading.RLock()

        self._ensure_dir()
        self.conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode = WAL;")
        self.conn.execute("PRAGMA busy_timeout = 5000;")
        self.conn.execute("PRAGMA foreign_keys = ON;")
        self.conn.executescript(SCHEMA_SQL)
        self._ensure_schema_migrations()
        self.conn.commit()
        self._secure_modes()

        self._initialize_if_empty()

    def _ensure_schema_migrations(self) -> None:
        cols = {row["name"] for row in self.conn.execute("PRAGMA table_info(admins)").fetchall()}
        if "language" not in cols:
            self.conn.execute("ALTER TABLE admins ADD COLUMN language TEXT NOT NULL DEFAULT 'es'")
        vault_cols = {row["name"] for row in self.conn.execute("PRAGMA table_info(vaults)").fetchall()}
        vault_migrations = {
            "engine": "TEXT NOT NULL DEFAULT 'encfs'",
            "key_mode": "TEXT NOT NULL DEFAULT 'legacy'",
            "keyfile_fingerprint": "TEXT",
            "keyfile_created_at": "TEXT",
            "auto_lock_minutes": "INTEGER NOT NULL DEFAULT 10",
            "last_accessed_at": "TEXT",
            "last_backup_at": "TEXT",
        }
        for col, ddl in vault_migrations.items():
            if col not in vault_cols:
                self.conn.execute(f"ALTER TABLE vaults ADD COLUMN {col} {ddl}")
        host_cols = {row["name"] for row in self.conn.execute("PRAGMA table_info(remote_hosts)").fetchall()}
        if "owner_username" not in host_cols:
            self.conn.execute("ALTER TABLE remote_hosts ADD COLUMN owner_username TEXT")

    def _ensure_dir(self) -> None:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.state_dir, 0o700)
        except OSError:
            pass

    def _secure_modes(self) -> None:
        for suffix in ("", "-wal", "-shm"):
            candidate = Path(f"{self.db_path}{suffix}")
            if candidate.exists():
                try:
                    os.chmod(candidate, 0o600)
                except OSError:
                    pass

    def _initialize_if_empty(self) -> None:
        with self._lock:
            row = self.conn.execute("SELECT COUNT(*) AS c FROM roles").fetchone()
            if row and row["c"] > 0:
                self._ensure_superadmin_permissions()
                return

            legacy = self._load_legacy_json()
            if legacy:
                self._import_state(legacy)
                self.add_event(
                    "info",
                    "sistema",
                    "sistema",
                    "Núcleo",
                    "Migración a SQLite3 completada",
                    "Se importaron los datos previos desde state.json hacia anodo.db.",
                )
            else:
                self._import_state(
                    {
                        "roles": default_roles(),
                        "admins": [],
                        "services": default_services(),
                        "fastapiApps": [],
                        "vaults": [],
                        "batterySessions": [],
                        "activeBatterySession": None,
                        "vpnUsers": [],
                        "vpnAccessLog": [],
                        "telegram": default_telegram(),
                        "events": [
                            {
                                "id": generate_id("evt"),
                                "timestamp": now_iso(),
                                "level": "info",
                                "category": "sistema",
                                "actor": "sistema",
                                "actorRole": "Núcleo",
                                "action": "Backend FastAPI y SQLite3 iniciados",
                                "detail": "Ánodo está almacenando registros y configuración en SQLite3.",
                            }
                        ],
                    }
                )
            self.conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
                ("schema_version", "1"),
            )
            self.conn.commit()
            self._secure_modes()

    def _load_legacy_json(self) -> dict[str, Any] | None:
        if not self.legacy_json.exists():
            return None
        try:
            data = json.loads(self.legacy_json.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except (OSError, ValueError):
            pass
        return None

    def _ensure_superadmin_permissions(self) -> None:
        row = self.conn.execute(
            "SELECT permissions_json FROM roles WHERE id = ?", ("superadmin",)
        ).fetchone()
        if not row:
            return
        perms = _safe_json(row["permissions_json"], [])
        perm_set = set(perms) if isinstance(perms, list) else set()
        updated = False
        for p in ALL_PERMISSIONS:
            if p not in perm_set:
                perm_set.add(p)
                updated = True
        if updated:
            self.conn.execute(
                "UPDATE roles SET permissions_json = ? WHERE id = ?",
                (json.dumps(sorted(perm_set)), "superadmin"),
            )
            self.conn.commit()

    def _import_state(self, data: dict[str, Any]) -> None:
        roles = data.get("roles") or default_roles()
        admins = data.get("admins") or []
        services = data.get("services") or default_services()
        tg = default_telegram()
        if isinstance(data.get("telegram"), dict):
            tg.update({k: v for k, v in data["telegram"].items() if k != "rules"})
            if isinstance(data["telegram"].get("rules"), dict):
                tg["rules"].update(data["telegram"]["rules"])

        with self.conn:
            for r in roles:
                perms = list(r.get("permissions") or [])
                if r.get("id") == "superadmin":
                    perms = list(dict.fromkeys([*perms, *ALL_PERMISSIONS]))
                self.conn.execute(
                    """INSERT OR REPLACE INTO roles
                       (id, name, description, permissions_json, is_system, created_at)
                       VALUES (?, ?, ?, ?, ?, ?)""",
                    (
                        r["id"],
                        r["name"],
                        r.get("description", ""),
                        json.dumps(perms),
                        1 if r.get("isSystem") else 0,
                        r.get("createdAt") or now_iso(),
                    ),
                )

            role_ids = {r["id"] for r in roles}
            for a in admins:
                role_id = a.get("roleId") if a.get("roleId") in role_ids else "viewer"
                self.conn.execute(
                    """INSERT OR REPLACE INTO admins
                       (username, display_name, role_id, enabled, auth_source, language, password_hash, created_at, last_login_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        a["username"],
                        a.get("displayName") or a["username"],
                        role_id,
                        1 if a.get("enabled", True) else 0,
                        "pam" if a.get("authSource") == "pam" else "local",
                        "en" if a.get("language") == "en" else "es",
                        a.get("passwordHash"),
                        a.get("createdAt") or now_iso(),
                        a.get("lastLoginAt"),
                    ),
                )

            for s in services:
                self.conn.execute(
                    """INSERT OR REPLACE INTO services
                       (id, name, unit_name, description, kind, port, restart_count, last_action_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        s["id"],
                        s["name"],
                        s["unitName"],
                        s.get("description", ""),
                        s.get("kind", "systemd"),
                        s.get("port"),
                        int(s.get("restartCount") or 0),
                        s.get("lastActionAt"),
                    ),
                )

            for f in data.get("fastapiApps") or []:
                self.conn.execute(
                    """INSERT OR REPLACE INTO fastapi_apps
                       (id, name, slug, project_dir, module_path, venv_name, venv_path, host, port, workers, description, env_vars_json, restart_count, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        f["id"],
                        f["name"],
                        f["slug"],
                        f["projectDir"],
                        f["modulePath"],
                        f["venvName"],
                        f["venvPath"],
                        f.get("host", "127.0.0.1"),
                        int(f["port"]),
                        int(f.get("workers") or 1),
                        f.get("description", ""),
                        json.dumps(f.get("envVars") or []),
                        int(f.get("restartCount") or 0),
                        f.get("createdAt") or now_iso(),
                        f.get("updatedAt") or now_iso(),
                    ),
                )

            fallback_owner = admins[0]["username"] if admins else ""
            for v in data.get("vaults") or []:
                self.conn.execute(
                    """INSERT OR REPLACE INTO vaults
                       (id, name, slug, description, owner_username, cipher_dir, mount_dir, last_opened_at, last_closed_at, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        v["id"],
                        v["name"],
                        v["slug"],
                        v.get("description", ""),
                        v.get("ownerUsername") or fallback_owner,
                        v["cipherDir"],
                        v["mountDir"],
                        v.get("lastOpenedAt"),
                        v.get("lastClosedAt"),
                        v.get("createdAt") or now_iso(),
                    ),
                )

            for b in (data.get("batterySessions") or [])[:MAX_BATTERY_SESSIONS]:
                self.conn.execute(
                    """INSERT OR REPLACE INTO battery_sessions
                       (id, device_name, source, disconnected_at, ended_at, start_percent, end_percent, min_percent, duration_seconds, reason, shutdown_triggered)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        b["id"],
                        b["deviceName"],
                        b["source"],
                        b["disconnectedAt"],
                        b.get("endedAt"),
                        b.get("startPercent"),
                        b.get("endPercent"),
                        b.get("minPercent"),
                        int(b.get("durationSeconds") or 0),
                        b["reason"],
                        1 if b.get("shutdownTriggered") else 0,
                    ),
                )

            for u in data.get("vpnUsers") or []:
                self.conn.execute(
                    """INSERT OR REPLACE INTO vpn_users
                       (username, email, notes, status, created_at, revoked_at, last_connected_at, has_profile, cert_source)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        u["username"],
                        u.get("email", ""),
                        u.get("notes", ""),
                        "revoked" if u.get("status") == "revoked" else "active",
                        u.get("createdAt") or now_iso(),
                        u.get("revokedAt"),
                        u.get("lastConnectedAt"),
                        1 if u.get("hasProfile") else 0,
                        u.get("certSource", "registro"),
                    ),
                )

            for l in (data.get("vpnAccessLog") or [])[:MAX_VPN_ACCESS_LOG]:
                self.conn.execute(
                    """INSERT OR REPLACE INTO vpn_access_log
                       (id, username, action, real_address, virtual_address, bytes_received, bytes_sent, timestamp, detail)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        l["id"],
                        l["username"],
                        l["action"],
                        l.get("realAddress", ""),
                        l.get("virtualAddress", ""),
                        int(l.get("bytesReceived") or 0),
                        int(l.get("bytesSent") or 0),
                        l["timestamp"],
                        l.get("detail", ""),
                    ),
                )

            self.conn.execute(
                "INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)",
                ("telegram", json.dumps(tg)),
            )
            self.conn.execute(
                "INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)",
                ("active_battery_session", json.dumps(data.get("activeBatterySession"))),
            )

            for e in (data.get("events") or [])[:MAX_EVENTS]:
                self.conn.execute(
                    """INSERT OR REPLACE INTO events
                       (id, timestamp, level, category, actor, actor_role, action, detail)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        e["id"],
                        e["timestamp"],
                        e["level"],
                        e["category"],
                        e["actor"],
                        e["actorRole"],
                        e["action"],
                        e["detail"],
                    ),
                )

    def needs_bootstrap(self) -> bool:
        if os.environ.get("ADMIN_PASSCODE", "").strip():
            return False
        with self._lock:
            row = self.conn.execute("SELECT COUNT(*) AS c FROM admins").fetchone()
            return (row["c"] if row else 0) == 0

    # ---- Roles ----
    def list_roles(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute(
                "SELECT * FROM roles ORDER BY is_system DESC, name ASC"
            ).fetchall()
        return [
            {
                "id": r["id"],
                "name": r["name"],
                "description": r["description"],
                "permissions": _safe_json(r["permissions_json"], []),
                "isSystem": bool(r["is_system"]),
                "createdAt": r["created_at"],
            }
            for r in rows
        ]

    def find_role(self, role_id: str) -> dict[str, Any] | None:
        with self._lock:
            r = self.conn.execute("SELECT * FROM roles WHERE id = ?", (role_id,)).fetchone()
        if not r:
            return None
        return {
            "id": r["id"],
            "name": r["name"],
            "description": r["description"],
            "permissions": _safe_json(r["permissions_json"], []),
            "isSystem": bool(r["is_system"]),
            "createdAt": r["created_at"],
        }

    def upsert_role(self, role: dict[str, Any]) -> None:
        with self._lock, self.conn:
            self.conn.execute(
                """INSERT INTO roles (id, name, description, permissions_json, is_system, created_at)
                   VALUES (?, ?, ?, ?, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     name=excluded.name,
                     description=excluded.description,
                     permissions_json=excluded.permissions_json""",
                (
                    role["id"],
                    role["name"],
                    role.get("description", ""),
                    json.dumps(role["permissions"]),
                    1 if role.get("isSystem") else 0,
                    role.get("createdAt") or now_iso(),
                ),
            )

    def delete_role(self, role_id: str) -> bool:
        with self._lock, self.conn:
            cur = self.conn.execute(
                "DELETE FROM roles WHERE id = ? AND is_system = 0", (role_id,)
            )
            return cur.rowcount > 0

    def count_admins_with_role(self, role_id: str) -> int:
        with self._lock:
            row = self.conn.execute(
                "SELECT COUNT(*) AS c FROM admins WHERE role_id = ?", (role_id,)
            ).fetchone()
            return int(row["c"]) if row else 0

    # ---- Admins ----
    def list_admins(self, include_hash: bool = False) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute("SELECT * FROM admins ORDER BY username ASC").fetchall()
        result: list[dict[str, Any]] = []
        for a in rows:
            item: dict[str, Any] = {
                "username": a["username"],
                "displayName": a["display_name"],
                "roleId": a["role_id"],
                "enabled": bool(a["enabled"]),
                "authSource": "pam" if a["auth_source"] == "pam" else "local",
                "language": "en" if a["language"] == "en" else "es",
                "hasPassword": bool(a["password_hash"]),
                "createdAt": a["created_at"],
                "lastLoginAt": a["last_login_at"],
            }
            if include_hash:
                item["passwordHash"] = a["password_hash"]
            result.append(item)
        return result

    def find_admin(self, username: str) -> dict[str, Any] | None:
        with self._lock:
            a = self.conn.execute(
                "SELECT * FROM admins WHERE username = ?", (username,)
            ).fetchone()
        if not a:
            return None
        return {
            "username": a["username"],
            "displayName": a["display_name"],
            "roleId": a["role_id"],
            "enabled": bool(a["enabled"]),
            "authSource": "pam" if a["auth_source"] == "pam" else "local",
            "language": "en" if a["language"] == "en" else "es",
            "passwordHash": a["password_hash"],
            "hasPassword": bool(a["password_hash"]),
            "createdAt": a["created_at"],
            "lastLoginAt": a["last_login_at"],
        }

    def upsert_admin(self, admin: dict[str, Any]) -> None:
        with self._lock, self.conn:
            self.conn.execute(
                """INSERT INTO admins
                   (username, display_name, role_id, enabled, auth_source, language, password_hash, created_at, last_login_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(username) DO UPDATE SET
                     display_name=excluded.display_name,
                     role_id=excluded.role_id,
                     enabled=excluded.enabled,
                     auth_source=excluded.auth_source,
                     language=excluded.language,
                     password_hash=excluded.password_hash,
                     last_login_at=excluded.last_login_at""",
                (
                    admin["username"],
                    admin.get("displayName") or admin["username"],
                    admin["roleId"],
                    1 if admin.get("enabled", True) else 0,
                    "pam" if admin.get("authSource") == "pam" else "local",
                    "en" if admin.get("language") == "en" else "es",
                    admin.get("passwordHash"),
                    admin.get("createdAt") or now_iso(),
                    admin.get("lastLoginAt"),
                ),
            )

    def get_user_language_override(self, username: str) -> str:
        val = self.get_setting(f"user_lang:{username}", "es")
        return "en" if val == "en" else "es"

    def set_user_language_override(self, username: str, language: str) -> None:
        self.set_setting(f"user_lang:{username}", "en" if language == "en" else "es")

    def get_user_file_prefs(self, username: str) -> dict[str, Any]:
        raw = self.get_setting(f"user_file_prefs:{username}", {})
        if not isinstance(raw, dict):
            raw = {}
        sort_by = raw.get("fileSortBy")
        if sort_by not in ("name", "modified", "size", "type"):
            sort_by = "name"
        sort_dir = "desc" if raw.get("fileSortDir") == "desc" else "asc"
        show_hidden = bool(raw.get("showHiddenFiles") is True)
        return {
            "fileSortBy": sort_by,
            "fileSortDir": sort_dir,
            "showHiddenFiles": show_hidden,
        }

    def set_user_file_prefs(self, username: str, prefs: dict[str, Any]) -> dict[str, Any]:
        current = self.get_user_file_prefs(username)
        sort_by = prefs.get("fileSortBy")
        if sort_by in ("name", "modified", "size", "type"):
            current["fileSortBy"] = sort_by
        sort_dir = prefs.get("fileSortDir")
        if sort_dir in ("asc", "desc"):
            current["fileSortDir"] = sort_dir
        if isinstance(prefs.get("showHiddenFiles"), bool):
            current["showHiddenFiles"] = prefs["showHiddenFiles"]
        self.set_setting(f"user_file_prefs:{username}", current)
        return current

    def get_user_telegram_username(self, username: str) -> str:
        raw = self.get_setting(f"user_telegram_username:{username}", "")
        return normalize_telegram_username(raw) if isinstance(raw, str) else ""

    def is_telegram_username_in_use(self, tg_username: str) -> bool:
        target = normalize_telegram_username(tg_username)
        if not target:
            return False
        with self._lock:
            rows = self.conn.execute(
                "SELECT value_json FROM settings WHERE key LIKE 'user_telegram_username:%'"
            ).fetchall()
        for row in rows:
            val = _safe_json(row["value_json"], "")
            if isinstance(val, str) and normalize_telegram_username(val) == target:
                return True
        return False

    def set_user_telegram_username(self, username: str, raw_tg_username: str) -> str:
        previous = self.get_user_telegram_username(username)
        normalized = normalize_telegram_username(raw_tg_username)
        if normalized and not is_valid_telegram_username(normalized):
            raise ValueError(
                "Nombre de usuario de Telegram inválido (5-32 caracteres, inicia con letra, solo letras, números y _)."
            )
        if normalized:
            self.set_setting(f"user_telegram_username:{username}", normalized)
        else:
            with self._lock, self.conn:
                self.conn.execute(
                    "DELETE FROM settings WHERE key = ?",
                    (f"user_telegram_username:{username}",),
                )
        if previous and previous != normalized and not self.is_telegram_username_in_use(previous):
            tg = self.get_telegram()
            if previous in tg["linkedChatIds"]:
                tg["linkedChatIds"].pop(previous, None)
                self.set_telegram(tg)
        return normalized

    def remove_user_telegram_data(self, username: str) -> None:
        previous = self.get_user_telegram_username(username)
        with self._lock, self.conn:
            self.conn.execute(
                "DELETE FROM settings WHERE key = ?",
                (f"user_telegram_username:{username}",),
            )
        tg = self.get_telegram()
        changed = False
        if username in tg["enabledUsers"]:
            tg["enabledUsers"] = [u for u in tg["enabledUsers"] if u != username]
            changed = True
        if previous and not self.is_telegram_username_in_use(previous) and previous in tg["linkedChatIds"]:
            tg["linkedChatIds"].pop(previous, None)
            changed = True
        if changed:
            self.set_telegram(tg)

    def delete_admin(self, username: str) -> bool:
        with self._lock, self.conn:
            cur = self.conn.execute("DELETE FROM admins WHERE username = ?", (username,))
            return cur.rowcount > 0

    def count_enabled_superadmins(self) -> int:
        with self._lock:
            row = self.conn.execute(
                "SELECT COUNT(*) AS c FROM admins WHERE role_id = 'superadmin' AND enabled = 1"
            ).fetchone()
            return int(row["c"]) if row else 0

    # ---- Services ----
    def list_services(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute("SELECT * FROM services").fetchall()
        return [
            {
                "id": s["id"],
                "name": s["name"],
                "unitName": s["unit_name"],
                "description": s["description"],
                "kind": s["kind"],
                "port": s["port"],
                "restartCount": int(s["restart_count"] or 0),
                "lastActionAt": s["last_action_at"],
            }
            for s in rows
        ]

    def find_service(self, service_id: str) -> dict[str, Any] | None:
        with self._lock:
            s = self.conn.execute("SELECT * FROM services WHERE id = ?", (service_id,)).fetchone()
        if not s:
            return None
        return {
            "id": s["id"],
            "name": s["name"],
            "unitName": s["unit_name"],
            "description": s["description"],
            "kind": s["kind"],
            "port": s["port"],
            "restartCount": int(s["restart_count"] or 0),
            "lastActionAt": s["last_action_at"],
        }

    def upsert_service(self, svc: dict[str, Any]) -> None:
        with self._lock, self.conn:
            self.conn.execute(
                """INSERT INTO services
                   (id, name, unit_name, description, kind, port, restart_count, last_action_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     name=excluded.name,
                     unit_name=excluded.unit_name,
                     description=excluded.description,
                     kind=excluded.kind,
                     port=excluded.port,
                     restart_count=excluded.restart_count,
                     last_action_at=excluded.last_action_at""",
                (
                    svc["id"],
                    svc["name"],
                    svc["unitName"],
                    svc.get("description", ""),
                    svc.get("kind", "systemd"),
                    svc.get("port"),
                    int(svc.get("restartCount") or 0),
                    svc.get("lastActionAt"),
                ),
            )

    def delete_service(self, service_id: str) -> bool:
        with self._lock, self.conn:
            cur = self.conn.execute(
                "DELETE FROM services WHERE id = ? AND kind != 'internal'", (service_id,)
            )
            return cur.rowcount > 0

    # ---- FastAPI Apps ----
    def list_fastapi_apps(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute(
                "SELECT * FROM fastapi_apps ORDER BY created_at DESC"
            ).fetchall()
        return [self._row_to_fastapi(r) for r in rows]

    def find_fastapi_app(self, app_id: str) -> dict[str, Any] | None:
        with self._lock:
            r = self.conn.execute(
                "SELECT * FROM fastapi_apps WHERE id = ?", (app_id,)
            ).fetchone()
        return self._row_to_fastapi(r) if r else None

    def _row_to_fastapi(self, r: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": r["id"],
            "name": r["name"],
            "slug": r["slug"],
            "projectDir": r["project_dir"],
            "modulePath": r["module_path"],
            "venvName": r["venv_name"],
            "venvPath": r["venv_path"],
            "host": r["host"],
            "port": int(r["port"]),
            "workers": int(r["workers"]),
            "description": r["description"],
            "envVars": _safe_json(r["env_vars_json"], []),
            "restartCount": int(r["restart_count"] or 0),
            "createdAt": r["created_at"],
            "updatedAt": r["updated_at"],
        }

    def upsert_fastapi_app(self, app_def: dict[str, Any]) -> None:
        with self._lock, self.conn:
            self.conn.execute(
                """INSERT INTO fastapi_apps
                   (id, name, slug, project_dir, module_path, venv_name, venv_path, host, port, workers, description, env_vars_json, restart_count, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     name=excluded.name,
                     module_path=excluded.module_path,
                     venv_name=excluded.venv_name,
                     venv_path=excluded.venv_path,
                     host=excluded.host,
                     port=excluded.port,
                     workers=excluded.workers,
                     description=excluded.description,
                     env_vars_json=excluded.env_vars_json,
                     restart_count=excluded.restart_count,
                     updated_at=excluded.updated_at""",
                (
                    app_def["id"],
                    app_def["name"],
                    app_def["slug"],
                    app_def["projectDir"],
                    app_def["modulePath"],
                    app_def["venvName"],
                    app_def["venvPath"],
                    app_def.get("host", "127.0.0.1"),
                    int(app_def["port"]),
                    int(app_def.get("workers") or 1),
                    app_def.get("description", ""),
                    json.dumps(app_def.get("envVars") or []),
                    int(app_def.get("restartCount") or 0),
                    app_def.get("createdAt") or now_iso(),
                    app_def.get("updatedAt") or now_iso(),
                ),
            )

    def delete_fastapi_app(self, app_id: str) -> bool:
        with self._lock, self.conn:
            cur = self.conn.execute("DELETE FROM fastapi_apps WHERE id = ?", (app_id,))
            return cur.rowcount > 0

    # ---- Vaults ----
    def list_vaults(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute("SELECT * FROM vaults ORDER BY created_at DESC").fetchall()
        out: list[dict[str, Any]] = []
        for v in rows:
            keys = set(v.keys())
            out.append(
                {
                    "id": v["id"],
                    "name": v["name"],
                    "slug": v["slug"],
                    "description": v["description"],
                    "ownerUsername": v["owner_username"],
                    "cipherDir": v["cipher_dir"],
                    "mountDir": v["mount_dir"],
                    "engine": v["engine"] if "engine" in keys and v["engine"] else "encfs",
                    "keyMode": v["key_mode"] if "key_mode" in keys and v["key_mode"] else "legacy",
                    "keyfileFingerprint": v["keyfile_fingerprint"] if "keyfile_fingerprint" in keys else None,
                    "keyfileCreatedAt": v["keyfile_created_at"] if "keyfile_created_at" in keys else None,
                    "autoLockMinutes": (
                        int(v["auto_lock_minutes"])
                        if "auto_lock_minutes" in keys and v["auto_lock_minutes"] is not None
                        else 10
                    ),
                    "lastAccessedAt": v["last_accessed_at"] if "last_accessed_at" in keys else None,
                    "lastBackupAt": v["last_backup_at"] if "last_backup_at" in keys else None,
                    "lastOpenedAt": v["last_opened_at"],
                    "lastClosedAt": v["last_closed_at"],
                    "createdAt": v["created_at"],
                }
            )
        return out

    def upsert_vault(self, v: dict[str, Any]) -> None:
        with self._lock, self.conn:
            self.conn.execute(
                """INSERT INTO vaults
                   (id, name, slug, description, owner_username, cipher_dir, mount_dir,
                    engine, key_mode, keyfile_fingerprint, keyfile_created_at,
                    auto_lock_minutes, last_accessed_at, last_backup_at,
                    last_opened_at, last_closed_at, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     name=excluded.name,
                     description=excluded.description,
                     cipher_dir=excluded.cipher_dir,
                     mount_dir=excluded.mount_dir,
                     engine=excluded.engine,
                     key_mode=excluded.key_mode,
                     keyfile_fingerprint=excluded.keyfile_fingerprint,
                     keyfile_created_at=excluded.keyfile_created_at,
                     auto_lock_minutes=excluded.auto_lock_minutes,
                     last_accessed_at=excluded.last_accessed_at,
                     last_backup_at=excluded.last_backup_at,
                     last_opened_at=excluded.last_opened_at,
                     last_closed_at=excluded.last_closed_at""",
                (
                    v["id"],
                    v["name"],
                    v["slug"],
                    v.get("description", ""),
                    v["ownerUsername"],
                    v["cipherDir"],
                    v["mountDir"],
                    v.get("engine") or "encfs",
                    v.get("keyMode") or "legacy",
                    v.get("keyfileFingerprint"),
                    v.get("keyfileCreatedAt"),
                    int(v["autoLockMinutes"]) if v.get("autoLockMinutes") is not None else 10,
                    v.get("lastAccessedAt"),
                    v.get("lastBackupAt"),
                    v.get("lastOpenedAt"),
                    v.get("lastClosedAt"),
                    v.get("createdAt") or now_iso(),
                ),
            )

    def delete_vault(self, vault_id: str) -> bool:
        with self._lock, self.conn:
            cur = self.conn.execute("DELETE FROM vaults WHERE id = ?", (vault_id,))
            return cur.rowcount > 0

    def list_vault_backups(self, vault_id: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute(
                "SELECT * FROM vault_backups WHERE vault_id = ? ORDER BY created_at DESC",
                (vault_id,),
            ).fetchall()
        return [
            {
                "id": b["id"],
                "vaultId": b["vault_id"],
                "ownerUsername": b["owner_username"],
                "engine": b["engine"],
                "keyMode": b["key_mode"],
                "keyfileFingerprint": b["keyfile_fingerprint"],
                "archivePath": b["archive_path"],
                "sizeBytes": int(b["size_bytes"] or 0),
                "sha256": b["sha256"],
                "reason": b["reason"],
                "createdAt": b["created_at"],
            }
            for b in rows
        ]

    def get_vault_backup(self, backup_id: str) -> dict[str, Any] | None:
        with self._lock:
            b = self.conn.execute(
                "SELECT * FROM vault_backups WHERE id = ?",
                (backup_id,),
            ).fetchone()
        if not b:
            return None
        return {
            "id": b["id"],
            "vaultId": b["vault_id"],
            "ownerUsername": b["owner_username"],
            "engine": b["engine"],
            "keyMode": b["key_mode"],
            "keyfileFingerprint": b["keyfile_fingerprint"],
            "archivePath": b["archive_path"],
            "sizeBytes": int(b["size_bytes"] or 0),
            "sha256": b["sha256"],
            "reason": b["reason"],
            "createdAt": b["created_at"],
        }

    def add_vault_backup(self, b: dict[str, Any]) -> None:
        with self._lock, self.conn:
            self.conn.execute(
                """INSERT INTO vault_backups
                   (id, vault_id, owner_username, engine, key_mode, keyfile_fingerprint,
                    archive_path, size_bytes, sha256, reason, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    b["id"],
                    b["vaultId"],
                    b["ownerUsername"],
                    b["engine"],
                    b["keyMode"],
                    b.get("keyfileFingerprint"),
                    b["archivePath"],
                    int(b.get("sizeBytes") or 0),
                    b["sha256"],
                    b.get("reason") or "weekly",
                    b.get("createdAt") or now_iso(),
                ),
            )

    def delete_vault_backup_row(self, backup_id: str) -> None:
        """Uso exclusivo interno para rotación automática (mantener últimas 3 copias)."""
        with self._lock, self.conn:
            self.conn.execute("DELETE FROM vault_backups WHERE id = ?", (backup_id,))

    # ---- Battery ----
    def list_battery_sessions(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute(
                "SELECT * FROM battery_sessions ORDER BY disconnected_at DESC LIMIT ?",
                (MAX_BATTERY_SESSIONS,),
            ).fetchall()
        return [
            {
                "id": b["id"],
                "deviceName": b["device_name"],
                "source": b["source"],
                "disconnectedAt": b["disconnected_at"],
                "endedAt": b["ended_at"],
                "startPercent": b["start_percent"],
                "endPercent": b["end_percent"],
                "minPercent": b["min_percent"],
                "durationSeconds": int(b["duration_seconds"] or 0),
                "reason": b["reason"],
                "shutdownTriggered": bool(b["shutdown_triggered"]),
            }
            for b in rows
        ]

    def add_battery_session(self, session: dict[str, Any]) -> None:
        with self._lock, self.conn:
            self.conn.execute(
                """INSERT OR REPLACE INTO battery_sessions
                   (id, device_name, source, disconnected_at, ended_at, start_percent, end_percent, min_percent, duration_seconds, reason, shutdown_triggered)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    session["id"],
                    session["deviceName"],
                    session["source"],
                    session["disconnectedAt"],
                    session.get("endedAt"),
                    session.get("startPercent"),
                    session.get("endPercent"),
                    session.get("minPercent"),
                    int(session.get("durationSeconds") or 0),
                    session["reason"],
                    1 if session.get("shutdownTriggered") else 0,
                ),
            )
            self.conn.execute(
                """DELETE FROM battery_sessions WHERE id NOT IN (
                   SELECT id FROM battery_sessions ORDER BY disconnected_at DESC LIMIT ?
                )""",
                (MAX_BATTERY_SESSIONS,),
            )

    def get_setting(self, key: str, fallback: Any = None) -> Any:
        with self._lock:
            row = self.conn.execute(
                "SELECT value_json FROM settings WHERE key = ?", (key,)
            ).fetchone()
        if not row:
            return fallback
        return _safe_json(row["value_json"], fallback)

    def set_setting(self, key: str, value: Any) -> None:
        with self._lock, self.conn:
            self.conn.execute(
                """INSERT INTO settings (key, value_json) VALUES (?, ?)
                   ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json""",
                (key, json.dumps(value)),
            )

    def get_telegram(self) -> dict[str, Any]:
        base = default_telegram()
        stored = self.get_setting("telegram", {})
        if isinstance(stored, dict):
            base.update({k: v for k, v in stored.items() if k not in ("rules", "enabledUsers", "linkedChatIds")})
            if isinstance(stored.get("enabledUsers"), list):
                base["enabledUsers"] = [str(u) for u in stored["enabledUsers"] if isinstance(u, str) and u.strip()]
            if isinstance(stored.get("linkedChatIds"), dict):
                base["linkedChatIds"] = {
                    normalize_telegram_username(str(k)): str(v).strip()
                    for k, v in stored["linkedChatIds"].items()
                    if isinstance(k, str) and str(v).strip()
                }
            if isinstance(stored.get("rules"), dict):
                base["rules"].update(stored["rules"])
        return base

    def set_telegram(self, config: dict[str, Any]) -> None:
        self.set_setting("telegram", config)

    # ---- OpenVPN ----
    def list_vpn_users(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute("SELECT * FROM vpn_users ORDER BY username ASC").fetchall()
        return [
            {
                "username": u["username"],
                "email": u["email"],
                "notes": u["notes"],
                "status": "revoked" if u["status"] == "revoked" else "active",
                "createdAt": u["created_at"],
                "revokedAt": u["revoked_at"],
                "lastConnectedAt": u["last_connected_at"],
                "hasProfile": bool(u["has_profile"]),
                "certSource": "easyrsa" if u["cert_source"] == "easyrsa" else "registro",
            }
            for u in rows
        ]

    def upsert_vpn_user(self, user: dict[str, Any]) -> None:
        with self._lock, self.conn:
            self.conn.execute(
                """INSERT INTO vpn_users
                   (username, email, notes, status, created_at, revoked_at, last_connected_at, has_profile, cert_source)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(username) DO UPDATE SET
                     email=excluded.email,
                     notes=excluded.notes,
                     status=excluded.status,
                     revoked_at=excluded.revoked_at,
                     last_connected_at=excluded.last_connected_at,
                     has_profile=excluded.has_profile,
                     cert_source=excluded.cert_source""",
                (
                    user["username"],
                    user.get("email", ""),
                    user.get("notes", ""),
                    "revoked" if user.get("status") == "revoked" else "active",
                    user.get("createdAt") or now_iso(),
                    user.get("revokedAt"),
                    user.get("lastConnectedAt"),
                    1 if user.get("hasProfile") else 0,
                    "easyrsa" if user.get("certSource") == "easyrsa" else "registro",
                ),
            )

    def delete_vpn_user(self, username: str) -> bool:
        with self._lock, self.conn:
            cur = self.conn.execute("DELETE FROM vpn_users WHERE username = ?", (username,))
            return cur.rowcount > 0

    def list_vpn_access_log(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute(
                "SELECT * FROM vpn_access_log ORDER BY timestamp DESC LIMIT ?",
                (MAX_VPN_ACCESS_LOG,),
            ).fetchall()
        return [
            {
                "id": l["id"],
                "username": l["username"],
                "action": l["action"],
                "realAddress": l["real_address"],
                "virtualAddress": l["virtual_address"],
                "bytesReceived": int(l["bytes_received"] or 0),
                "bytesSent": int(l["bytes_sent"] or 0),
                "timestamp": l["timestamp"],
                "detail": l["detail"],
            }
            for l in rows
        ]

    def add_vpn_access_log(
        self,
        username: str,
        action: str,
        real_address: str = "",
        virtual_address: str = "",
        bytes_received: int = 0,
        bytes_sent: int = 0,
        detail: str = "",
    ) -> dict[str, Any]:
        entry = {
            "id": generate_id("vpn"),
            "username": username,
            "action": action,
            "realAddress": real_address,
            "virtualAddress": virtual_address,
            "bytesReceived": bytes_received,
            "bytesSent": bytes_sent,
            "timestamp": now_iso(),
            "detail": detail,
        }
        with self._lock, self.conn:
            self.conn.execute(
                """INSERT INTO vpn_access_log
                   (id, username, action, real_address, virtual_address, bytes_received, bytes_sent, timestamp, detail)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    entry["id"],
                    entry["username"],
                    entry["action"],
                    entry["realAddress"],
                    entry["virtualAddress"],
                    entry["bytesReceived"],
                    entry["bytesSent"],
                    entry["timestamp"],
                    entry["detail"],
                ),
            )
            self.conn.execute(
                """DELETE FROM vpn_access_log WHERE id NOT IN (
                   SELECT id FROM vpn_access_log ORDER BY timestamp DESC LIMIT ?
                )""",
                (MAX_VPN_ACCESS_LOG,),
            )
        return entry

    # ---- Events ----
    def list_events(
        self,
        level: str | None = None,
        category: str | None = None,
        query: str | None = None,
        limit: int = MAX_EVENTS,
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        params: list[Any] = []
        if level and level != "all":
            clauses.append("level = ?")
            params.append(level)
        if category and category != "all":
            clauses.append("category = ?")
            params.append(category)
        if query:
            pattern = f"%{query.lower()}%"
            clauses.append(
                "(LOWER(action) LIKE ? OR LOWER(detail) LIKE ? OR LOWER(actor) LIKE ? OR LOWER(category) LIKE ?)"
            )
            params.extend([pattern, pattern, pattern, pattern])

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        safe_limit = max(1, min(int(limit), MAX_EVENTS))
        params.append(safe_limit)
        with self._lock:
            rows = self.conn.execute(
                f"SELECT * FROM events {where_sql} ORDER BY timestamp DESC LIMIT ?",
                params,
            ).fetchall()
        return [
            {
                "id": e["id"],
                "timestamp": e["timestamp"],
                "level": e["level"],
                "category": e["category"],
                "actor": e["actor"],
                "actorRole": e["actor_role"],
                "action": e["action"],
                "detail": e["detail"],
            }
            for e in rows
        ]

    def add_event(
        self,
        level: str,
        category: str,
        actor: str,
        actor_role: str,
        action: str,
        detail: str,
    ) -> dict[str, Any]:
        evt = {
            "id": generate_id("evt"),
            "timestamp": now_iso(),
            "level": level,
            "category": category,
            "actor": actor,
            "actorRole": actor_role,
            "action": action,
            "detail": detail,
        }
        with self._lock, self.conn:
            self.conn.execute(
                """INSERT INTO events (id, timestamp, level, category, actor, actor_role, action, detail)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    evt["id"],
                    evt["timestamp"],
                    evt["level"],
                    evt["category"],
                    evt["actor"],
                    evt["actorRole"],
                    evt["action"],
                    evt["detail"],
                ),
            )
            self.conn.execute(
                """DELETE FROM events WHERE id NOT IN (
                   SELECT id FROM events ORDER BY timestamp DESC LIMIT ?
                )""",
                (MAX_EVENTS,),
            )
        return evt

    # ---- Remote SSH hosts (no passwords stored) ----
    def _row_to_remote_host(self, row: sqlite3.Row) -> dict[str, Any]:
        default_notif = {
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
        raw_notif = _safe_json(row["notifications_json"], {})
        if isinstance(raw_notif, dict):
            default_notif.update(raw_notif)
        return {
            "id": row["id"],
            "name": row["name"],
            "host": row["host"],
            "port": int(row["port"] or 22),
            "username": row["username"],
            "ownerUsername": row["owner_username"] if "owner_username" in row.keys() else None,
            "hostKeyFingerprint": row["host_key_fingerprint"],
            "hostKeyType": row["host_key_type"],
            "hostKeyB64": row["host_key_b64"],
            "osInfo": row["os_info"],
            "hostname": row["hostname"],
            "sshStatus": row["ssh_status"] or "pending",
            "lastSetupAt": row["last_setup_at"],
            "lastSetupSummary": row["last_setup_summary"],
            "lastSeenAt": row["last_seen_at"],
            "lastError": row["last_error"],
            "notifications": default_notif,
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }

    def list_remote_hosts(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute(
                "SELECT * FROM remote_hosts ORDER BY LOWER(name) ASC, created_at ASC"
            ).fetchall()
        return [self._row_to_remote_host(r) for r in rows]

    def get_remote_host(self, host_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self.conn.execute(
                "SELECT * FROM remote_hosts WHERE id = ?", (host_id,)
            ).fetchone()
        return self._row_to_remote_host(row) if row else None

    def upsert_remote_host(self, rec: dict[str, Any]) -> dict[str, Any]:
        now = now_iso()
        with self._lock, self.conn:
            self.conn.execute(
                """INSERT INTO remote_hosts (
                       id, name, host, port, username, owner_username,
                       host_key_fingerprint, host_key_type, host_key_b64,
                       os_info, hostname, ssh_status,
                       last_setup_at, last_setup_summary, last_seen_at, last_error,
                       notifications_json, created_at, updated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                       name = excluded.name,
                       host = excluded.host,
                       port = excluded.port,
                       username = excluded.username,
                       owner_username = COALESCE(excluded.owner_username, remote_hosts.owner_username),
                       host_key_fingerprint = excluded.host_key_fingerprint,
                       host_key_type = excluded.host_key_type,
                       host_key_b64 = excluded.host_key_b64,
                       os_info = excluded.os_info,
                       hostname = excluded.hostname,
                       ssh_status = excluded.ssh_status,
                       last_setup_at = excluded.last_setup_at,
                       last_setup_summary = excluded.last_setup_summary,
                       last_seen_at = excluded.last_seen_at,
                       last_error = excluded.last_error,
                       notifications_json = excluded.notifications_json,
                       updated_at = excluded.updated_at""",
                (
                    rec["id"],
                    rec["name"],
                    rec["host"],
                    int(rec.get("port") or 22),
                    rec["username"],
                    rec.get("ownerUsername"),
                    rec.get("hostKeyFingerprint"),
                    rec.get("hostKeyType"),
                    rec.get("hostKeyB64"),
                    rec.get("osInfo"),
                    rec.get("hostname"),
                    rec.get("sshStatus") or "pending",
                    rec.get("lastSetupAt"),
                    rec.get("lastSetupSummary"),
                    rec.get("lastSeenAt"),
                    rec.get("lastError"),
                    json.dumps(rec.get("notifications") or {}),
                    rec.get("createdAt") or now,
                    rec.get("updatedAt") or now,
                ),
            )
        return self.get_remote_host(rec["id"]) or rec

    def delete_remote_host(self, host_id: str) -> bool:
        with self._lock, self.conn:
            cur = self.conn.execute("DELETE FROM remote_hosts WHERE id = ?", (host_id,))
            return cur.rowcount > 0

    # ---- Persistent Telegram notification queue ----
    def _row_to_notification(self, row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "kind": row["kind"],
            "targetUser": row["target_user"],
            "targetChatId": row["target_chat_id"],
            "fallbackBroadcast": bool(row["fallback_broadcast"]),
            "text": row["text"],
            "force": bool(row["force"]),
            "cooldownKey": row["cooldown_key"],
            "attempts": int(row["attempts"] or 0),
            "maxAttempts": int(row["max_attempts"] or 3),
            "nextAttemptAt": float(row["next_attempt_at"] or 0.0),
            "lastError": row["last_error"],
            "status": row["status"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }

    def enqueue_notification(
        self,
        *,
        kind: str,
        text: str,
        target_user: str | None = None,
        target_chat_id: str | None = None,
        fallback_broadcast: bool = False,
        force: bool = False,
        cooldown_key: str | None = None,
        max_attempts: int = 3,
        next_attempt_at: float | None = None,
    ) -> dict[str, Any]:
        now = now_iso()
        notif_id = generate_id("ntf")
        due_ts = float(next_attempt_at) if next_attempt_at is not None else datetime.now(timezone.utc).timestamp()
        capped_attempts = max(1, min(10, int(max_attempts)))
        with self._lock, self.conn:
            self.conn.execute(
                """INSERT INTO notification_queue (
                       id, kind, target_user, target_chat_id, fallback_broadcast,
                       text, force, cooldown_key, attempts, max_attempts,
                       next_attempt_at, last_error, status, created_at, updated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, 'pending', ?, ?)""",
                (
                    notif_id,
                    kind,
                    target_user,
                    target_chat_id,
                    1 if fallback_broadcast else 0,
                    text,
                    1 if force else 0,
                    cooldown_key,
                    capped_attempts,
                    due_ts,
                    now,
                    now,
                ),
            )
            row = self.conn.execute(
                "SELECT * FROM notification_queue WHERE id = ?", (notif_id,)
            ).fetchone()
        return self._row_to_notification(row) if row else {
            "id": notif_id,
            "kind": kind,
            "targetUser": target_user,
            "targetChatId": target_chat_id,
            "fallbackBroadcast": fallback_broadcast,
            "text": text,
            "force": force,
            "cooldownKey": cooldown_key,
            "attempts": 0,
            "maxAttempts": capped_attempts,
            "nextAttemptAt": due_ts,
            "lastError": None,
            "status": "pending",
            "createdAt": now,
            "updatedAt": now,
        }

    def has_pending_notification_cooldown(self, cooldown_key: str) -> bool:
        if not cooldown_key:
            return False
        with self._lock:
            row = self.conn.execute(
                "SELECT 1 FROM notification_queue WHERE status = 'pending' AND cooldown_key = ? LIMIT 1",
                (cooldown_key,),
            ).fetchone()
        return row is not None

    def get_due_notifications(self, now_ts: float, limit: int = 10) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute(
                """SELECT * FROM notification_queue
                   WHERE status = 'pending' AND next_attempt_at <= ?
                   ORDER BY next_attempt_at ASC, created_at ASC
                   LIMIT ?""",
                (float(now_ts), max(1, int(limit))),
            ).fetchall()
        return [self._row_to_notification(r) for r in rows]

    def get_next_notification_due_time(self) -> float | None:
        with self._lock:
            row = self.conn.execute(
                """SELECT MIN(next_attempt_at) AS next_ts
                   FROM notification_queue
                   WHERE status = 'pending'"""
            ).fetchone()
        if row is None or row["next_ts"] is None:
            return None
        return float(row["next_ts"])

    def update_notification_state(
        self,
        notif_id: str,
        *,
        status: str,
        attempts: int,
        next_attempt_at: float,
        last_error: str | None = None,
    ) -> None:
        now = now_iso()
        with self._lock, self.conn:
            self.conn.execute(
                """UPDATE notification_queue
                   SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ?
                   WHERE id = ?""",
                (status, int(attempts), float(next_attempt_at), last_error, now, notif_id),
            )

    def get_notification_queue_stats(self) -> dict[str, int]:
        stats = {"pending": 0, "sent": 0, "discarded": 0}
        with self._lock:
            rows = self.conn.execute(
                "SELECT status, COUNT(*) AS cnt FROM notification_queue GROUP BY status"
            ).fetchall()
        for row in rows:
            st = str(row["status"])
            if st in stats:
                stats[st] = int(row["cnt"])
        return stats

    def prune_notification_queue(self, max_keep_done: int = 200) -> None:
        with self._lock, self.conn:
            self.conn.execute(
                """DELETE FROM notification_queue
                   WHERE status IN ('sent', 'discarded')
                     AND id NOT IN (
                       SELECT id FROM notification_queue
                       WHERE status IN ('sent', 'discarded')
                       ORDER BY updated_at DESC
                       LIMIT ?
                     )""",
                (max(10, int(max_keep_done)),),
            )

    def close(self) -> None:
        with self._lock:
            self.conn.close()
