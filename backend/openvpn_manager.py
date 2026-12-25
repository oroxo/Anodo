"""Gestión del servicio OpenVPN, certificados EasyRSA, perfiles .ovpn y monitoreo de accesos."""

from __future__ import annotations

import os
import subprocess
from pathlib import Path
from typing import Any, Callable

from .db import SQLiteStore, now_iso
from .security import is_valid_systemd_unit, is_valid_vpn_username, resolve_confined_path

CANDIDATE_STATUS_LOGS = (
    "/var/log/openvpn/openvpn-status.log",
    "/var/log/openvpn-status.log",
    "/run/openvpn-server/status-server.log",
    "/run/openvpn/server.status",
    "/etc/openvpn/openvpn-status.log",
)

CANDIDATE_EASYRSA_DIRS = (
    "/etc/openvpn/easy-rsa",
    "/etc/openvpn/server/easy-rsa",
    "/usr/share/easy-rsa",
)


def parse_status_log_text(raw: str) -> list[dict[str, Any]]:
    clients: list[dict[str, Any]] = []
    lines = raw.splitlines()
    if any(l.startswith("CLIENT_LIST") for l in lines):
        for line in lines:
            if not line.startswith("CLIENT_LIST"):
                continue
            sep = "\t" if "\t" in line else ","
            parts = line.split(sep)
            cn = (parts[1] if len(parts) > 1 else "").strip()
            if not cn or cn == "Common Name":
                continue
            clients.append(
                {
                    "commonName": cn,
                    "realAddress": (parts[2] if len(parts) > 2 else "").strip(),
                    "virtualAddress": (parts[3] if len(parts) > 3 else "").strip(),
                    "bytesReceived": int(parts[5]) if len(parts) > 5 and parts[5].isdigit() else 0,
                    "bytesSent": int(parts[6]) if len(parts) > 6 and parts[6].isdigit() else 0,
                    "connectedSince": (parts[7] if len(parts) > 7 else "").strip(),
                }
            )
        return clients

    section = "none"
    routing_map: dict[str, str] = {}
    raw_clients: list[dict[str, Any]] = []
    for line in lines:
        trimmed = line.strip()
        if trimmed.startswith("OpenVPN CLIENT LIST"):
            section = "clients"
            continue
        if trimmed.startswith("ROUTING TABLE"):
            section = "routing"
            continue
        if trimmed.startswith("GLOBAL STATS") or trimmed == "END":
            section = "none"
            continue
        if section == "clients":
            if trimmed.startswith(("Common Name", "Updated,")):
                continue
            parts = trimmed.split(",")
            if len(parts) >= 5 and parts[0].strip():
                raw_clients.append(
                    {
                        "commonName": parts[0].strip(),
                        "realAddress": parts[1].strip(),
                        "virtualAddress": "",
                        "bytesReceived": int(parts[2]) if parts[2].isdigit() else 0,
                        "bytesSent": int(parts[3]) if parts[3].isdigit() else 0,
                        "connectedSince": parts[4].strip(),
                    }
                )
        elif section == "routing":
            if trimmed.startswith("Virtual Address"):
                continue
            parts = trimmed.split(",")
            if len(parts) >= 2 and parts[0].strip() and parts[1].strip():
                routing_map[parts[1].strip()] = parts[0].strip()

    for c in raw_clients:
        c["virtualAddress"] = routing_map.get(c["commonName"], "")
    return raw_clients


class OpenVpnManager:
    def __init__(self, store: SQLiteStore, on_event: Callable[[dict[str, Any]], None]) -> None:
        self.store = store
        self.on_event = on_event
        self.openvpn_available = False
        self.easyrsa_available = False
        self.systemctl_available = False

        env_log = os.environ.get("OPENVPN_STATUS_LOG", "").strip()
        self.status_log_path = env_log or next(
            (p for p in CANDIDATE_STATUS_LOGS if os.path.exists(p)), CANDIDATE_STATUS_LOGS[0]
        )
        env_rsa = os.environ.get("OPENVPN_EASYRSA_DIR", "").strip()
        self.easyrsa_dir = env_rsa or next(
            (p for p in CANDIDATE_EASYRSA_DIRS if os.path.exists(p)), CANDIDATE_EASYRSA_DIRS[0]
        )
        env_unit = os.environ.get("OPENVPN_SERVICE", "").strip()
        self.service_unit = (
            env_unit if env_unit and is_valid_systemd_unit(env_unit) else "openvpn-server@server"
        )
        self.clients_dir = os.environ.get("OPENVPN_CLIENTS_DIR", "").strip() or "/etc/openvpn/client"
        self._prev_active: dict[str, dict[str, Any]] = {}
        self._initialized = False

    def set_capabilities(
        self, openvpn_available: bool, easyrsa_available: bool, systemctl_available: bool
    ) -> None:
        self.openvpn_available = openvpn_available
        self.easyrsa_available = easyrsa_available
        self.systemctl_available = systemctl_available

    def _get_service_state(self) -> str:
        if not self.systemctl_available:
            return "unavailable"
        try:
            proc = subprocess.run(
                ["systemctl", "is-active", self.service_unit],
                capture_output=True,
                text=True,
                timeout=3,
                shell=False,
                check=False,
            )
            val = proc.stdout.strip().lower()
            if val == "active":
                return "active"
            if val == "failed":
                return "failed"
            if val in ("inactive", "dead"):
                return "inactive"
            return "degraded" if val else "unavailable"
        except (OSError, subprocess.SubprocessError):
            return "unavailable"

    def _profile_path(self, username: str) -> Path | None:
        if not is_valid_vpn_username(username):
            return None
        for d in (self.clients_dir, os.path.join(self.easyrsa_dir, "clients")):
            candidate = resolve_confined_path(d, f"{username}.ovpn")
            if candidate and candidate.is_file():
                return candidate
        return None

    def get_client_profile_download(self, username: str) -> tuple[Path, str]:
        if not is_valid_vpn_username(username):
            raise ValueError("Nombre de usuario VPN inválido.")
        found = self._profile_path(username)
        if not found:
            raise FileNotFoundError("No se encontró el perfil .ovpn para este usuario.")
        return found, f"{username}.ovpn"

    def _parse_status_log(self) -> tuple[bool, list[dict[str, Any]]]:
        p = Path(self.status_log_path)
        if not p.exists():
            return False, []
        try:
            raw = p.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return False, []
        return True, parse_status_log_text(raw)

    def poll_connections(self) -> None:
        readable, clients = self._parse_status_log()
        if not readable:
            return
        current = {c["commonName"]: c for c in clients}
        if not self._initialized:
            self._prev_active = current
            self._initialized = True
            return

        users_map = {u["username"]: u for u in self.store.list_vpn_users()}
        for cn, client in current.items():
            if cn not in self._prev_active:
                self.store.add_vpn_access_log(
                    cn,
                    "connected",
                    client["realAddress"],
                    client["virtualAddress"],
                    client["bytesReceived"],
                    client["bytesSent"],
                    f"Conectado desde {client['realAddress'] or 'desconocido'}",
                )
                if cn in users_map:
                    users_map[cn]["lastConnectedAt"] = now_iso()
                    self.store.upsert_vpn_user(users_map[cn])
                evt = self.store.add_event(
                    "info",
                    "openvpn",
                    cn,
                    "Cliente VPN",
                    f"Acceso OpenVPN: {cn}",
                    f"IP real {client['realAddress']} · IP virtual {client['virtualAddress']}",
                )
                self.on_event(evt)

        for cn, prev in self._prev_active.items():
            if cn not in current:
                self.store.add_vpn_access_log(
                    cn,
                    "disconnected",
                    prev["realAddress"],
                    prev["virtualAddress"],
                    prev["bytesReceived"],
                    prev["bytesSent"],
                    "Sesión VPN finalizada",
                )
                evt = self.store.add_event(
                    "info",
                    "openvpn",
                    cn,
                    "Cliente VPN",
                    f"Desconexión OpenVPN: {cn}",
                    f"RX {prev['bytesReceived']} B · TX {prev['bytesSent']} B",
                )
                self.on_event(evt)

        self._prev_active = current

    def _read_easyrsa_index(self) -> list[dict[str, Any]]:
        index_path = Path(self.easyrsa_dir) / "pki" / "index.txt"
        if not index_path.exists():
            return []
        out: list[dict[str, Any]] = []
        try:
            for line in index_path.read_text(encoding="utf-8", errors="replace").splitlines():
                parts = line.split("\t")
                if len(parts) < 6:
                    continue
                flag = parts[0].strip()
                subject = parts[5]
                cn = ""
                for token in subject.split("/"):
                    if token.startswith("CN="):
                        cn = token[3:].strip()
                        break
                if not cn or cn in ("server", "changeme") or not is_valid_vpn_username(cn):
                    continue
                out.append(
                    {
                        "username": cn,
                        "email": "",
                        "notes": "",
                        "status": "revoked" if flag == "R" else "active",
                        "createdAt": now_iso(),
                        "revokedAt": now_iso() if flag == "R" else None,
                        "lastConnectedAt": None,
                        "hasProfile": self._profile_path(cn) is not None,
                        "certSource": "easyrsa",
                    }
                )
        except OSError:
            pass
        return out

    def get_status(self) -> dict[str, Any]:
        readable, active = self._parse_status_log()
        merged: dict[str, dict[str, Any]] = {}
        for u in self.store.list_vpn_users():
            u["hasProfile"] = self._profile_path(u["username"]) is not None
            merged[u["username"]] = u
        for cert_user in self._read_easyrsa_index():
            if cert_user["username"] in merged:
                existing = merged[cert_user["username"]]
                existing["certSource"] = "easyrsa"
                existing["status"] = cert_user["status"]
                existing["hasProfile"] = cert_user["hasProfile"]
            else:
                merged[cert_user["username"]] = cert_user

        return {
            "serviceState": self._get_service_state(),
            "serviceUnit": self.service_unit,
            "openvpnAvailable": self.openvpn_available,
            "easyrsaAvailable": self.easyrsa_available,
            "systemctlAvailable": self.systemctl_available,
            "statusLogPath": self.status_log_path,
            "statusLogReadable": readable,
            "easyrsaDir": self.easyrsa_dir,
            "activeClients": active,
            "users": sorted(merged.values(), key=lambda u: u["username"].lower()),
            "accessLog": self.store.list_vpn_access_log(),
        }

    def control_service(self, action: str, actor: str, actor_role: str) -> dict[str, Any]:
        if action not in ("start", "stop", "restart"):
            raise ValueError("Acción OpenVPN no permitida.")
        if not self.systemctl_available:
            raise RuntimeError("systemctl no está disponible en este entorno.")
        proc = subprocess.run(
            ["systemctl", action, self.service_unit],
            capture_output=True,
            text=True,
            timeout=15,
            shell=False,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"No se pudo ejecutar '{action}' en {self.service_unit}.")
        evt = self.store.add_event(
            "info",
            "openvpn",
            actor,
            actor_role,
            f"OpenVPN: {action}",
            f"Unidad {self.service_unit}.",
        )
        self.on_event(evt)
        return self.get_status()

    def create_user(
        self, username: str, email: str, notes: str, actor: str, actor_role: str
    ) -> dict[str, Any]:
        clean_user = username.strip()
        if not is_valid_vpn_username(clean_user):
            raise ValueError(
                "Usuario VPN inválido (usa solo letras, números, punto, guión o guión bajo)."
            )
        cert_source = "registro"
        if self.easyrsa_available and Path(self.easyrsa_dir).exists():
            proc = subprocess.run(
                ["easyrsa", "--batch", "build-client-full", clean_user, "nopass"],
                cwd=self.easyrsa_dir,
                capture_output=True,
                text=True,
                timeout=30,
                shell=False,
                check=False,
            )
            if proc.returncode != 0:
                raise RuntimeError("EasyRSA no pudo generar el certificado para este usuario.")
            cert_source = "easyrsa"

        rec = {
            "username": clean_user,
            "email": email.strip()[:120],
            "notes": notes.strip()[:240],
            "status": "active",
            "createdAt": now_iso(),
            "revokedAt": None,
            "lastConnectedAt": None,
            "hasProfile": self._profile_path(clean_user) is not None,
            "certSource": cert_source,
        }
        self.store.upsert_vpn_user(rec)
        self.store.add_vpn_access_log(
            clean_user, "created", detail=f"Creado por {actor} ({cert_source})"
        )
        evt = self.store.add_event(
            "info",
            "openvpn",
            actor,
            actor_role,
            f"Usuario VPN creado: {clean_user}",
            f"Origen: {cert_source}.",
        )
        self.on_event(evt)
        return self.get_status()

    def revoke_user(self, username: str, actor: str, actor_role: str) -> dict[str, Any]:
        if not is_valid_vpn_username(username):
            raise ValueError("Nombre de usuario VPN inválido.")
        if self.easyrsa_available and Path(self.easyrsa_dir).exists():
            subprocess.run(
                ["easyrsa", "--batch", "revoke", username],
                cwd=self.easyrsa_dir,
                capture_output=True,
                text=True,
                timeout=30,
                shell=False,
                check=False,
            )
            subprocess.run(
                ["easyrsa", "gen-crl"],
                cwd=self.easyrsa_dir,
                capture_output=True,
                text=True,
                timeout=30,
                shell=False,
                check=False,
            )

        existing = next(
            (u for u in self.store.list_vpn_users() if u["username"] == username), None
        )
        rec = existing or {
            "username": username,
            "email": "",
            "notes": "",
            "createdAt": now_iso(),
            "lastConnectedAt": None,
            "hasProfile": self._profile_path(username) is not None,
            "certSource": "easyrsa" if self.easyrsa_available else "registro",
        }
        rec["status"] = "revoked"
        rec["revokedAt"] = now_iso()
        self.store.upsert_vpn_user(rec)
        self.store.add_vpn_access_log(username, "revoked", detail=f"Revocado por {actor}")
        evt = self.store.add_event(
            "warning", "openvpn", actor, actor_role, f"Usuario VPN revocado: {username}", ""
        )
        self.on_event(evt)
        return self.get_status()

    def delete_user_record(self, username: str, actor: str, actor_role: str) -> bool:
        if not is_valid_vpn_username(username):
            raise ValueError("Nombre de usuario VPN inválido.")
        deleted = self.store.delete_vpn_user(username)
        if deleted:
            evt = self.store.add_event(
                "warning",
                "openvpn",
                actor,
                actor_role,
                f"Registro VPN eliminado: {username}",
                "Eliminado del registro local de Ánodo.",
            )
            self.on_event(evt)
        return deleted
