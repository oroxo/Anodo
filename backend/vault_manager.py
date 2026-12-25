"""Gestor de baúles cifrados EncFS con propiedad exclusiva por usuario."""

from __future__ import annotations

import os
import subprocess
from pathlib import Path
from typing import Any, Callable

from .db import SQLiteStore, now_iso
from .security import generate_id, is_valid_slug


class VaultOwnershipError(Exception):
    pass


class VaultManager:
    def __init__(
        self,
        store: SQLiteStore,
        vault_base_dir: str | Path,
        file_browser_root: str | Path,
        on_event: Callable[[dict[str, Any]], None],
    ) -> None:
        self.store = store
        self.vault_base_dir = Path(vault_base_dir).resolve()
        self.file_browser_root = Path(file_browser_root).resolve()
        self.on_event = on_event
        self.encfs_path: str | None = None
        self.fusermount_path: str | None = None
        self.vault_base_dir.mkdir(parents=True, exist_ok=True)

    def set_capabilities(self, encfs_path: str | None, fusermount_path: str | None) -> None:
        self.encfs_path = encfs_path
        self.fusermount_path = fusermount_path

    def _is_mounted(self, mount_dir: str) -> bool:
        target = str(Path(mount_dir).resolve())
        try:
            with open("/proc/mounts", "r", encoding="utf-8") as f:
                for line in f:
                    parts = line.split()
                    if len(parts) >= 2 and parts[1] == target:
                        return True
        except OSError:
            pass
        return False

    def is_path_forbidden_for_user(self, abs_path: Path, username: str) -> bool:
        target = str(abs_path.resolve())
        for v in self.store.list_vaults():
            if v["ownerUsername"] == username:
                continue
            for protected in (v["cipherDir"], v["mountDir"]):
                base = str(Path(protected).resolve())
                if target == base or target.startswith(base + os.sep):
                    return True
        return False

    def _public_view(self, v: dict[str, Any]) -> dict[str, Any]:
        cipher = Path(v["cipherDir"])
        mount = Path(v["mountDir"])
        rel_mount: str | None = None
        try:
            rel_mount = mount.resolve().relative_to(self.file_browser_root).as_posix()
        except ValueError:
            rel_mount = None
        return {
            **v,
            "relativeMountPath": rel_mount,
            "mounted": self._is_mounted(v["mountDir"]),
            "cipherExists": cipher.exists(),
            "mountExists": mount.exists(),
            "hasEncfsXml": (cipher / ".encfs6.xml").exists(),
        }

    def list_vaults(self, username: str) -> list[dict[str, Any]]:
        return [
            self._public_view(v)
            for v in self.store.list_vaults()
            if v["ownerUsername"] == username
        ]

    def _find_owned(self, vault_id: str, username: str) -> dict[str, Any] | None:
        for v in self.store.list_vaults():
            if v["id"] == vault_id:
                if v["ownerUsername"] != username:
                    raise VaultOwnershipError(
                        "Acceso denegado: este baúl cifrado pertenece a otro usuario."
                    )
                return v
        return None

    def register_vault(
        self, payload: dict[str, Any], actor: str, actor_role: str
    ) -> dict[str, Any]:
        name = str(payload.get("name") or "").strip()[:60]
        slug = str(payload.get("slug") or "").strip().lower()
        description = str(payload.get("description") or "").strip()[:200]
        if not name or not is_valid_slug(slug):
            raise ValueError("Nombre o identificador (slug) de baúl inválido.")
        for v in self.store.list_vaults():
            if v["slug"] == slug:
                raise ValueError("Ya existe un baúl con ese identificador.")

        cipher_dir = self.vault_base_dir / f".{slug}_cipher"
        mount_dir = self.vault_base_dir / slug
        cipher_dir.mkdir(parents=True, exist_ok=True)
        mount_dir.mkdir(parents=True, exist_ok=True)

        rec = {
            "id": generate_id("vlt"),
            "name": name,
            "slug": slug,
            "description": description,
            "ownerUsername": actor,
            "cipherDir": str(cipher_dir),
            "mountDir": str(mount_dir),
            "lastOpenedAt": None,
            "lastClosedAt": None,
            "createdAt": now_iso(),
        }
        self.store.upsert_vault(rec)
        evt = self.store.add_event(
            "info",
            "baul",
            actor,
            actor_role,
            f"Baúl cifrado registrado: {name}",
            f"Propietario exclusivo: {actor}.",
        )
        self.on_event(evt)
        return self._public_view(rec)

    def open_vault(
        self, vault_id: str, password: str, actor: str, actor_role: str
    ) -> dict[str, Any]:
        v = self._find_owned(vault_id, actor)
        if not v:
            raise LookupError("Baúl cifrado no encontrado.")
        if not self.encfs_path:
            raise RuntimeError("encfs no está instalado en este equipo.")
        if not password:
            raise ValueError("Debes introducir la contraseña del baúl cifrado.")
        if self._is_mounted(v["mountDir"]):
            return self._public_view(v)

        proc = subprocess.run(
            [self.encfs_path, "--stdinpass", "--standard", v["cipherDir"], v["mountDir"]],
            input=f"{password}\n",
            capture_output=True,
            text=True,
            timeout=15,
            shell=False,
            check=False,
        )
        if proc.returncode != 0 or not self._is_mounted(v["mountDir"]):
            raise RuntimeError("No se pudo abrir el baúl cifrado. Verifica la contraseña o FUSE.")
        v["lastOpenedAt"] = now_iso()
        self.store.upsert_vault(v)
        evt = self.store.add_event(
            "info", "baul", actor, actor_role, f"Baúl abierto: {v['name']}", "Montaje EncFS activo."
        )
        self.on_event(evt)
        return self._public_view(v)

    def close_vault(self, vault_id: str, actor: str, actor_role: str) -> dict[str, Any]:
        v = self._find_owned(vault_id, actor)
        if not v:
            raise LookupError("Baúl cifrado no encontrado.")
        if not self._is_mounted(v["mountDir"]):
            return self._public_view(v)
        if not self.fusermount_path:
            raise RuntimeError("fusermount no está disponible en este equipo.")
        proc = subprocess.run(
            [self.fusermount_path, "-u", v["mountDir"]],
            capture_output=True,
            text=True,
            timeout=10,
            shell=False,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError("No se pudo desmontar el baúl cifrado (¿hay archivos en uso?).")
        v["lastClosedAt"] = now_iso()
        self.store.upsert_vault(v)
        evt = self.store.add_event(
            "info", "baul", actor, actor_role, f"Baúl cerrado: {v['name']}", "Montaje EncFS cerrado."
        )
        self.on_event(evt)
        return self._public_view(v)

    def delete_vault(self, vault_id: str, actor: str, actor_role: str) -> bool:
        v = self._find_owned(vault_id, actor)
        if not v:
            return False
        if self._is_mounted(v["mountDir"]) and self.fusermount_path:
            subprocess.run(
                [self.fusermount_path, "-u", v["mountDir"]],
                capture_output=True,
                timeout=10,
                shell=False,
                check=False,
            )
        self.store.delete_vault(vault_id)
        evt = self.store.add_event(
            "warning",
            "baul",
            actor,
            actor_role,
            f"Registro de baúl eliminado: {v['name']}",
            "Los datos cifrados en disco no fueron borrados.",
        )
        self.on_event(evt)
        return True
