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


_PROTECTED_SYSTEM_DIRS = {
    "/",
    "/bin",
    "/boot",
    "/dev",
    "/etc",
    "/home",
    "/lib",
    "/lib32",
    "/lib64",
    "/opt",
    "/proc",
    "/root",
    "/run",
    "/sbin",
    "/srv",
    "/sys",
    "/tmp",
    "/usr",
    "/var",
}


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
            with open("/proc/mounts", "r", encoding="utf-8", errors="replace") as f:
                for line in f:
                    parts = line.split()
                    if len(parts) >= 2 and parts[1].replace("\\040", " ") == target:
                        return True
        except OSError:
            pass
        return False

    @staticmethod
    def _is_same_or_inside(target: Path, base: Path) -> bool:
        t = str(target.resolve())
        b = str(base.resolve())
        return t == b or t.startswith(b + os.sep)

    def _is_protected_internal(self, abs_path: Path) -> bool:
        try:
            rel = abs_path.resolve().relative_to(self.file_browser_root)
        except ValueError:
            return False
        parts = rel.parts
        if not parts:
            return False
        if parts[0] == ".anodo":
            return True
        name = parts[-1]
        return (name == ".env" or name.startswith(".env.")) and name != ".env.example"

    def _validate_custom_dir(self, raw_path: str, username: str, label: str) -> Path:
        clean = (raw_path or "").strip()
        if not clean or "\x00" in clean or not os.path.isabs(clean):
            raise ValueError(f"La ruta de {label} debe ser una ruta absoluta válida.")
        resolved = Path(clean).resolve()
        if str(resolved) in _PROTECTED_SYSTEM_DIRS:
            raise ValueError(f"No puedes usar la carpeta de sistema '{resolved}' como {label}.")
        if self._is_protected_internal(resolved):
            raise ValueError(f"La ruta de {label} apunta a un archivo o carpeta interna protegida.")
        if self.is_path_forbidden_for_user(resolved, username):
            raise VaultOwnershipError("Acceso denegado: este baúl cifrado pertenece a otro usuario.")
        return resolved

    def _has_encfs_xml(self, cipher_dir: Path) -> bool:
        return (cipher_dir / ".encfs6.xml").exists() or (cipher_dir / "encfs6.xml").exists()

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
            "hasEncfsXml": self._has_encfs_xml(cipher),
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

    def _run_encfs_mount(
        self, cipher_dir: str, mount_dir: str, password: str, is_new: bool
    ) -> tuple[bool, str]:
        args = (
            [self.encfs_path, "--standard", "--stdinpass", cipher_dir, mount_dir]
            if is_new
            else [self.encfs_path, "--stdinpass", cipher_dir, mount_dir]
        )
        try:
            proc = subprocess.run(
                args,
                input=f"{password}\n",
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=15,
                shell=False,
                check=False,
            )
            ok = proc.returncode == 0 and self._is_mounted(mount_dir)
            err = (proc.stderr or proc.stdout or "").strip()[:220]
            return ok, err
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            return False, str(exc)[:220]

    def register_vault(
        self, payload: dict[str, Any], actor: str, actor_role: str
    ) -> dict[str, Any]:
        name = str(payload.get("name") or "").strip()[:60]
        slug = str(payload.get("slug") or "").strip().lower()
        description = str(payload.get("description") or "").strip()[:200]
        mode = "existing" if payload.get("mode") == "existing" else "create"
        create_dirs = payload.get("createDirs") is not False
        raw_cipher = str(payload.get("cipherDir") or "").strip()
        raw_mount = str(payload.get("mountDir") or "").strip()
        passphrase = str(payload.get("passphrase") or payload.get("password") or "")

        if not name or not is_valid_slug(slug):
            raise ValueError("Nombre o identificador (slug) de baúl inválido.")
        for v in self.store.list_vaults():
            if v["slug"] == slug:
                raise ValueError("Ya existe un baúl con ese identificador.")

        if raw_cipher:
            cipher_dir = self._validate_custom_dir(raw_cipher, actor, "datos cifrados")
        else:
            cipher_dir = (self.vault_base_dir / f"{slug}.enc").resolve()

        if raw_mount:
            mount_dir = self._validate_custom_dir(raw_mount, actor, "punto de montaje")
        elif raw_cipher:
            mount_dir = self._validate_custom_dir(
                str(cipher_dir.parent / slug), actor, "punto de montaje"
            )
        else:
            mount_dir = (self.vault_base_dir / slug).resolve()

        if self._is_same_or_inside(cipher_dir, mount_dir) or self._is_same_or_inside(
            mount_dir, cipher_dir
        ):
            raise ValueError(
                "La carpeta cifrada y el punto de montaje deben ser carpetas separadas (no una dentro de la otra)."
            )

        has_config = self._has_encfs_xml(cipher_dir)
        if mode == "existing":
            if not cipher_dir.is_dir():
                raise ValueError("La carpeta cifrada seleccionada no existe en el servidor.")
            if create_dirs:
                mount_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        else:
            if has_config:
                raise ValueError(
                    'Esa carpeta ya contiene un baúl EncFS (.encfs6.xml). Usa la opción "Vincular existente".'
                )
            if passphrase and len(passphrase) < 4:
                raise ValueError("La contraseña inicial debe tener al menos 4 caracteres.")
            if create_dirs:
                cipher_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
                mount_dir.mkdir(parents=True, exist_ok=True, mode=0o700)

        initialized_now = False
        last_opened_at: str | None = None
        message = (
            f'Baúl cifrado "{name}" vinculado correctamente.'
            if mode == "existing"
            else f'Baúl cifrado "{name}" creado correctamente.'
        )

        if mode == "create" and passphrase:
            if not self.encfs_path:
                message = (
                    f'Baúl "{name}" registrado. Como encfs no está instalado aquí, '
                    "se inicializará al abrirlo en tu servidor Linux."
                )
            else:
                ok, err = self._run_encfs_mount(str(cipher_dir), str(mount_dir), passphrase, True)
                if not ok:
                    raise RuntimeError(
                        f"No se pudo inicializar encfs: {err}"
                        if err
                        else "No se pudo inicializar el baúl cifrado con encfs (verifica FUSE)."
                    )
                initialized_now = True
                last_opened_at = now_iso()
                message = f'Baúl cifrado "{name}" creado, inicializado y abierto correctamente.'

        rec = {
            "id": generate_id("vlt"),
            "name": name,
            "slug": slug,
            "description": description,
            "ownerUsername": actor,
            "cipherDir": str(cipher_dir),
            "mountDir": str(mount_dir),
            "lastOpenedAt": last_opened_at,
            "lastClosedAt": None,
            "createdAt": now_iso(),
        }
        self.store.upsert_vault(rec)
        action_label = (
            f"Baúl cifrado vinculado: {name}"
            if mode == "existing"
            else (
                f"Baúl cifrado creado e inicializado: {name}"
                if initialized_now
                else f"Baúl cifrado registrado: {name}"
            )
        )
        evt = self.store.add_event(
            "info",
            "baul",
            actor,
            actor_role,
            action_label,
            f"Propietario exclusivo: {actor}.",
        )
        self.on_event(evt)
        return {
            "vault": self._public_view(rec),
            "initializedNow": initialized_now,
            "message": message,
        }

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

        Path(v["cipherDir"]).mkdir(parents=True, exist_ok=True, mode=0o700)
        Path(v["mountDir"]).mkdir(parents=True, exist_ok=True, mode=0o700)
        is_new = not self._has_encfs_xml(Path(v["cipherDir"]))
        ok, err = self._run_encfs_mount(v["cipherDir"], v["mountDir"], password, is_new)
        if not ok:
            raise RuntimeError(
                f"Error de encfs: {err}"
                if err
                else "No se pudo abrir el baúl cifrado. Verifica la contraseña o FUSE."
            )
        v["lastOpenedAt"] = now_iso()
        self.store.upsert_vault(v)
        evt = self.store.add_event(
            "info",
            "baul",
            actor,
            actor_role,
            f"Baúl abierto: {v['name']}",
            "Montaje EncFS activo." + (" (baúl inicializado)" if is_new else ""),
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
        try:
            proc = subprocess.run(
                [self.fusermount_path, "-u", v["mountDir"]],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
                shell=False,
                check=False,
            )
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            raise RuntimeError(f"Error desmontando el baúl: {str(exc)[:160]}")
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
