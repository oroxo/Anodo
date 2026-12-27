"""Gestor de baúles cifrados (gocryptfs y EncFS) con clave maestra de doble ranura,
recuperación mediante key file, cierre automático a los 10 minutos y copias semanales
inmutables (últimas 3 copias, solo restauración).
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import signal
import stat
import subprocess
import tarfile
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .db import SQLiteStore, now_iso
from .security import generate_id, is_valid_slug
from .vault_crypto import (
    MIN_VAULT_PASSWORD_LEN,
    attach_keyfile_backup,
    create_envelope,
    decode_keyfile_upload,
    encode_keyfile_download,
    generate_master_key,
    keyfile_fingerprint,
    rewrap_keyfile_slot,
    rewrap_password_slot,
    unseal_keyfile_with_master_key,
    unwrap_with_keyfile,
    unwrap_with_password,
)

DEFAULT_AUTO_LOCK_MINUTES = 10
MAX_AUTO_LOCK_MINUTES = 1440
WEEKLY_BACKUP_INTERVAL_SEC = 7 * 24 * 60 * 60
MAX_VAULT_BACKUPS = 3
MAX_FAILED_ATTEMPTS = 5
LOCKOUT_SECONDS = 60
BACKUP_CHUNK_BYTES = 256 * 1024
BACKUP_YIELD_EVERY_BYTES = 4 * 1024 * 1024


def _normalize_auto_lock_minutes(raw: Any, default: int = DEFAULT_AUTO_LOCK_MINUTES) -> int:
    if raw is None or raw == "":
        return default
    if isinstance(raw, bool):
        return default if raw else 0
    try:
        val = int(round(float(raw)))
    except (TypeError, ValueError):
        return default
    if val <= 0:
        return 0
    return max(1, min(MAX_AUTO_LOCK_MINUTES, val))


class _HashingWriter:
    """Envuelve un archivo abierto para calcular SHA-256 mientras se escribe sin releer el disco."""

    def __init__(self, fh: Any) -> None:
        self._fh = fh
        self._hasher = hashlib.sha256()
        self.bytes_written = 0

    def write(self, data: bytes) -> int:
        if data:
            self._hasher.update(data)
            self.bytes_written += len(data)
        return self._fh.write(data)

    def tell(self) -> int:
        return self.bytes_written

    def writable(self) -> bool:
        return True

    def flush(self) -> None:
        self._fh.flush()

    def hexdigest(self) -> str:
        return self._hasher.hexdigest()


class _ProgressReader:
    """Lee un archivo en bloques grandes para tarfile, actualizando progreso y cediendo CPU."""

    def __init__(
        self,
        fh: Any,
        on_chunk: Callable[[int], None],
        chunk_bytes: int = BACKUP_CHUNK_BYTES,
    ) -> None:
        self._fh = fh
        self._on_chunk = on_chunk
        self._chunk_bytes = chunk_bytes
        self._since_yield = 0

    def read(self, size: int = -1) -> bytes:
        to_read = self._chunk_bytes if (size is None or size < 0 or size > self._chunk_bytes) else size
        data = self._fh.read(to_read)
        if data:
            n = len(data)
            self._on_chunk(n)
            self._since_yield += n
            if self._since_yield >= BACKUP_YIELD_EVERY_BYTES:
                self._since_yield = 0
                time.sleep(0.002)
        return data


class VaultOwnershipError(Exception):
    pass


class VaultBusyError(RuntimeError):
    """El punto de montaje del baúl sigue ocupado por uno o más procesos."""

    def __init__(
        self,
        message: str,
        *,
        vault_id: str,
        vault_name: str,
        blockers: list[dict[str, Any]],
        can_kill_external: bool,
        released_anodo_count: int = 0,
        permission_denied: bool = False,
    ) -> None:
        super().__init__(message)
        self.vault_id = vault_id
        self.vault_name = vault_name
        self.blockers = blockers
        self.can_kill_external = can_kill_external
        self.released_anodo_count = released_anodo_count
        self.permission_denied = permission_denied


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


def _parse_iso_epoch(raw: str | None) -> float | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        return None


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _dir_stats(root: Path, skip_names: set[str] | None = None) -> tuple[int, int]:
    """Cuenta archivos regulares y bytes totales (excluyendo metadatos internos indicados)."""
    count = 0
    total_bytes = 0
    skip = skip_names or set()
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = Path(dirpath).relative_to(root)
        if str(rel_dir) == ".":
            filenames = [fn for fn in filenames if fn not in skip]
        for fn in filenames:
            fp = Path(dirpath) / fn
            try:
                st = fp.lstat()
                if stat.S_ISREG(st.st_mode):
                    count += 1
                    total_bytes += st.st_size
            except OSError:
                continue
        _ = dirnames
    return count, total_bytes


def _copy_tree_preserving(src: Path, dst: Path, skip_root_files: set[str] | None = None) -> None:
    skip = skip_root_files or set()
    dst.mkdir(parents=True, exist_ok=True)
    for dirpath, dirnames, filenames in os.walk(src):
        rel = Path(dirpath).relative_to(src)
        target_dir = dst / rel
        target_dir.mkdir(parents=True, exist_ok=True)
        for d in dirnames:
            src_d = Path(dirpath) / d
            if src_d.is_symlink():
                link_target = os.readlink(src_d)
                tgt_link = target_dir / d
                if tgt_link.exists() or tgt_link.is_symlink():
                    tgt_link.unlink()
                os.symlink(link_target, tgt_link)
        for fn in filenames:
            if str(rel) == "." and fn in skip:
                continue
            src_f = Path(dirpath) / fn
            tgt_f = target_dir / fn
            if src_f.is_symlink():
                link_target = os.readlink(src_f)
                if tgt_f.exists() or tgt_f.is_symlink():
                    tgt_f.unlink()
                os.symlink(link_target, tgt_f)
            elif src_f.is_file():
                shutil.copy2(src_f, tgt_f)


def _safe_extract_tar(archive_path: Path, dest_dir: Path) -> None:
    """Extrae un archivo tar/tar.gz validando rutas contra path traversal y symlinks peligrosos."""
    dest_resolved = dest_dir.resolve()
    with tarfile.open(archive_path, "r:*") as tf:
        for member in tf.getmembers():
            if member.isdev() or member.isfifo() or member.ischr() or member.isblk():
                continue
            rel = member.name.lstrip("/")
            if member.name.startswith("/") or ".." in Path(rel).parts:
                raise RuntimeError("La copia de seguridad contiene una ruta insegura.")
            target = (dest_resolved / rel).resolve()
            if target != dest_resolved and not str(target).startswith(str(dest_resolved) + os.sep):
                raise RuntimeError("La copia de seguridad intenta escribir fuera del destino.")
            if member.issym() or member.islnk():
                link_target = member.linkname or ""
                if os.path.isabs(link_target) or ".." in Path(link_target).parts:
                    raise RuntimeError("La copia de seguridad contiene un enlace simbólico inseguro.")
            tf.extract(member, path=dest_resolved)


class VaultManager:
    def __init__(
        self,
        store: SQLiteStore,
        vault_base_dir: str | Path,
        file_browser_root: str | Path,
        on_event: Callable[[dict[str, Any]], None],
        on_vault_opened: Callable[[dict[str, Any], str, str], None] | None = None,
        on_vault_security_event: Callable[[dict[str, Any], str, str, str], None] | None = None,
    ) -> None:
        self.store = store
        self.vault_base_dir = Path(vault_base_dir).resolve()
        self.file_browser_root = Path(file_browser_root).resolve()
        self.on_event = on_event
        self.on_vault_opened = on_vault_opened
        self.on_vault_security_event = on_vault_security_event
        self.encfs_path: str | None = None
        self.gocryptfs_path: str | None = None
        self.fusermount_path: str | None = None

        self.key_meta_dir = (self.store.state_dir / "vault_keys").resolve()
        self.backups_root = (self.vault_base_dir / ".backups").resolve()

        self.vault_base_dir.mkdir(parents=True, exist_ok=True)
        self.key_meta_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.backups_root.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            os.chmod(self.key_meta_dir, 0o700)
            os.chmod(self.backups_root, 0o700)
        except OSError:
            pass

        self._lock = threading.RLock()
        self._last_activity: dict[str, float] = {}
        self._session_keyfiles: dict[str, bytes] = {}
        self._failed_attempts: dict[str, list[float]] = {}
        self._backup_running: set[str] = set()
        self._backup_progress: dict[str, dict[str, Any]] = {}
        self._open_handles: dict[str, dict[str, Any]] = {}

    def set_capabilities(
        self,
        encfs_path: str | None,
        fusermount_path: str | None,
        gocryptfs_path: str | None = None,
    ) -> None:
        self.encfs_path = encfs_path
        self.fusermount_path = fusermount_path
        self.gocryptfs_path = gocryptfs_path

    def set_open_notifier(self, cb: Callable[[dict[str, Any], str, str], None]) -> None:
        self.on_vault_opened = cb

    def _envelope_path(self, vault_id: str) -> Path:
        return (self.key_meta_dir / f"{vault_id}.json").resolve()

    def _load_envelope(self, vault_id: str) -> dict[str, Any] | None:
        p = self._envelope_path(vault_id)
        if not p.is_file():
            return None
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    def _save_envelope(self, vault_id: str, envelope: dict[str, Any]) -> None:
        p = self._envelope_path(vault_id)
        tmp = p.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(envelope, indent=2), encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, p)
        try:
            os.chmod(p, 0o600)
        except OSError:
            pass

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
        resolved = abs_path.resolve()
        if self._is_same_or_inside(resolved, self.backups_root):
            return True
        if self._is_same_or_inside(resolved, self.key_meta_dir):
            return True
        try:
            rel = resolved.relative_to(self.file_browser_root)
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

    def _has_gocryptfs_conf(self, cipher_dir: Path) -> bool:
        return (cipher_dir / "gocryptfs.conf").exists()

    def _is_initialized(self, cipher_dir: Path, engine: str) -> bool:
        if engine == "gocryptfs":
            return self._has_gocryptfs_conf(cipher_dir)
        return self._has_encfs_xml(cipher_dir)

    def _check_rate_limit(self, vault_id: str) -> None:
        now = time.time()
        with self._lock:
            attempts = [t for t in self._failed_attempts.get(vault_id, []) if now - t < LOCKOUT_SECONDS]
            self._failed_attempts[vault_id] = attempts
            if len(attempts) >= MAX_FAILED_ATTEMPTS:
                wait_sec = max(1, int(LOCKOUT_SECONDS - (now - attempts[0])))
                raise ValueError(
                    f"Demasiados intentos fallidos. Espera {wait_sec}s antes de volver a intentar."
                )

    def _record_failed_attempt(self, vault_id: str) -> None:
        now = time.time()
        with self._lock:
            attempts = [t for t in self._failed_attempts.get(vault_id, []) if now - t < LOCKOUT_SECONDS]
            attempts.append(now)
            self._failed_attempts[vault_id] = attempts

    def _clear_failed_attempts(self, vault_id: str) -> None:
        with self._lock:
            self._failed_attempts.pop(vault_id, None)

    def is_path_forbidden_for_user(self, abs_path: Path, username: str) -> bool:
        resolved = abs_path.resolve()
        # Las copias de seguridad inmutables y los metadatos de llaves jamás se exponen en el explorador
        if self._is_same_or_inside(resolved, self.backups_root):
            return True
        if self._is_same_or_inside(resolved, self.key_meta_dir):
            return True
        target = str(resolved)
        for v in self.store.list_vaults():
            if v["ownerUsername"] == username:
                continue
            for protected in (v["cipherDir"], v["mountDir"]):
                base = str(Path(protected).resolve())
                if target == base or target.startswith(base + os.sep):
                    return True
        return False

    def touch_path(self, abs_path: Path, username: str) -> None:
        """Actualiza la marca de actividad cuando el titular accede a archivos dentro de un baúl montado."""
        resolved = abs_path.resolve()
        now_mono = time.monotonic()
        now_str = now_iso()
        for v in self.store.list_vaults():
            if v["ownerUsername"] != username:
                continue
            mount_path = Path(v["mountDir"]).resolve()
            if self._is_same_or_inside(resolved, mount_path) and self._is_mounted(v["mountDir"]):
                prev_iso = v.get("lastAccessedAt")
                with self._lock:
                    self._last_activity[v["id"]] = now_mono
                prev_epoch = _parse_iso_epoch(prev_iso)
                if prev_epoch is None or (time.time() - prev_epoch) >= 20:
                    v["lastAccessedAt"] = now_str
                    self.store.upsert_vault(v)

    def _public_backup(self, b: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": b["id"],
            "vaultId": b["vaultId"],
            "engine": b["engine"],
            "keyMode": b["keyMode"],
            "keyfileFingerprint": b.get("keyfileFingerprint"),
            "sizeBytes": b["sizeBytes"],
            "sha256": b["sha256"],
            "reason": b["reason"],
            "createdAt": b["createdAt"],
            "exists": Path(b["archivePath"]).is_file(),
        }

    def _public_view(self, v: dict[str, Any]) -> dict[str, Any]:
        cipher = Path(v["cipherDir"])
        mount = Path(v["mountDir"])
        engine = v.get("engine") or "encfs"
        if self._has_gocryptfs_conf(cipher):
            engine = "gocryptfs"
        key_mode = v.get("keyMode") or "legacy"
        has_env = self._envelope_path(v["id"]).is_file()
        if has_env:
            key_mode = "envelope"
        raw_lock = v.get("autoLockMinutes")
        auto_lock_min = _normalize_auto_lock_minutes(raw_lock, DEFAULT_AUTO_LOCK_MINUTES)
        mounted = self._is_mounted(v["mountDir"])
        idle_remaining: int | None = None
        if mounted and auto_lock_min > 0:
            with self._lock:
                last_mono = self._last_activity.get(v["id"])
            if last_mono is None:
                # Si se montó antes de reiniciar el proceso, usar la última marca conocida
                last_epoch = _parse_iso_epoch(v.get("lastAccessedAt") or v.get("lastOpenedAt"))
                if last_epoch is not None:
                    elapsed = max(0.0, time.time() - last_epoch)
                else:
                    elapsed = 0.0
            else:
                elapsed = max(0.0, time.monotonic() - last_mono)
            idle_remaining = max(0, int(auto_lock_min * 60 - elapsed))

        rel_mount: str | None = None
        try:
            rel_mount = mount.resolve().relative_to(self.file_browser_root).as_posix()
        except ValueError:
            rel_mount = None

        backups = self.store.list_vault_backups(v["id"])
        has_encfs_xml = self._has_encfs_xml(cipher)
        has_gocryptfs_conf = self._has_gocryptfs_conf(cipher)
        initialized = has_gocryptfs_conf if engine == "gocryptfs" else has_encfs_xml
        with self._lock:
            prog = self._backup_progress.get(v["id"])
            progress_copy = dict(prog) if prog and prog.get("active") else None
            has_session_kf = mounted and (v["id"] in self._session_keyfiles)
        keyfile_backup_available = False
        if has_env:
            env_data = self._load_envelope(v["id"])
            keyfile_backup_available = bool(env_data and isinstance(env_data.get("keyfileBackup"), dict))
        return {
            **v,
            "engine": engine,
            "keyMode": key_mode,
            "autoLockMinutes": auto_lock_min,
            "idleSecondsRemaining": idle_remaining,
            "relativeMountPath": rel_mount,
            "mounted": mounted,
            "cipherExists": cipher.exists(),
            "mountExists": mount.exists(),
            "hasEncfsXml": has_encfs_xml,
            "hasGocryptfsConf": has_gocryptfs_conf,
            "initialized": initialized,
            "hasKeyfileRecovery": key_mode == "envelope" and has_env,
            "hasKeyfileDownload": has_session_kf,
            "keyfileBackupAvailable": keyfile_backup_available,
            "backupCount": len(backups),
            "lastBackupAt": backups[0]["createdAt"] if backups else v.get("lastBackupAt"),
            "backupProgress": progress_copy,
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

    # ---- Motor de montaje (gocryptfs / encfs) ----
    def _run_encfs_mount(
        self,
        cipher_dir: str,
        mount_dir: str,
        password: str,
        is_new: bool,
        auto_lock_minutes: int = DEFAULT_AUTO_LOCK_MINUTES,
    ) -> tuple[bool, str]:
        if not self.encfs_path:
            return False, "encfs no está instalado en este equipo."
        args = [self.encfs_path]
        if is_new:
            args.append("--standard")
        args.append("--stdinpass")
        if auto_lock_minutes > 0:
            args.append(f"--idle={max(1, int(auto_lock_minutes))}")
        args.extend([cipher_dir, mount_dir])
        try:
            proc = subprocess.run(
                args,
                input=f"{password}\n",
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=20,
                shell=False,
                check=False,
            )
            ok = proc.returncode == 0 and self._is_mounted(mount_dir)
            err = (proc.stderr or proc.stdout or "").strip()[:220]
            return ok, err
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            return False, str(exc)[:220]

    def _run_gocryptfs_init(self, cipher_dir: str, master_key: str) -> tuple[bool, str]:
        if not self.gocryptfs_path:
            return False, "gocryptfs no está instalado en este equipo."
        args = [self.gocryptfs_path, "-init", "-q", cipher_dir]
        try:
            proc = subprocess.run(
                args,
                input=f"{master_key}\n",
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=20,
                shell=False,
                check=False,
            )
            ok = proc.returncode == 0 and self._has_gocryptfs_conf(Path(cipher_dir))
            err = (proc.stderr or proc.stdout or "").strip()[:220]
            return ok, err
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            return False, str(exc)[:220]

    def _run_gocryptfs_mount(
        self,
        cipher_dir: str,
        mount_dir: str,
        master_key: str,
        auto_lock_minutes: int = DEFAULT_AUTO_LOCK_MINUTES,
    ) -> tuple[bool, str]:
        if not self.gocryptfs_path:
            return False, "gocryptfs no está instalado en este equipo."
        args = [self.gocryptfs_path, "-q"]
        if auto_lock_minutes > 0:
            args.extend(["-idle", f"{max(1, int(auto_lock_minutes))}m"])
        args.extend([cipher_dir, mount_dir])
        try:
            proc = subprocess.run(
                args,
                input=f"{master_key}\n",
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=20,
                shell=False,
                check=False,
            )
            ok = proc.returncode == 0 and self._is_mounted(mount_dir)
            err = (proc.stderr or proc.stdout or "").strip()[:220]
            return ok, err
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            return False, str(exc)[:220]

    def _unmount_dir(self, mount_dir: str) -> tuple[bool, str]:
        if not self._is_mounted(mount_dir):
            return True, ""
        if not self.fusermount_path:
            return False, "fusermount no está disponible en este equipo."
        try:
            proc = subprocess.run(
                [self.fusermount_path, "-u", mount_dir],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=12,
                shell=False,
                check=False,
            )
            if proc.returncode == 0 and not self._is_mounted(mount_dir):
                return True, ""
            return False, (proc.stderr or proc.stdout or "").strip()[:180]
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            return False, str(exc)[:180]

    # ---- Seguimiento y liberación de archivos abiertos por Ánodo ----
    def register_open_handle(
        self,
        abs_path: str | Path,
        *,
        kind: str,
        cancel_event: threading.Event,
        io_lock: threading.Lock,
        file_obj: Any,
    ) -> str:
        resolved = str(Path(abs_path).resolve())
        handle_id = generate_id("hdl")
        with self._lock:
            self._open_handles[handle_id] = {
                "id": handle_id,
                "path": resolved,
                "kind": kind,
                "cancelEvent": cancel_event,
                "ioLock": io_lock,
                "fileObj": file_obj,
                "openedAt": now_iso(),
            }
        return handle_id

    def unregister_open_handle(self, handle_id: str | None) -> None:
        if not handle_id:
            return
        with self._lock:
            self._open_handles.pop(handle_id, None)

    def _handles_under(self, mount_dir: str) -> list[dict[str, Any]]:
        base = Path(mount_dir).resolve()
        matched: list[dict[str, Any]] = []
        with self._lock:
            for item in self._open_handles.values():
                if self._is_same_or_inside(Path(item["path"]), base):
                    matched.append(item)
        return matched

    def release_handles_under(self, mount_dir: str) -> int:
        targets = self._handles_under(mount_dir)
        released = 0
        for item in targets:
            cancel_event: threading.Event = item["cancelEvent"]
            io_lock: threading.Lock = item["ioLock"]
            file_obj = item["fileObj"]
            cancel_event.set()
            with io_lock:
                try:
                    if hasattr(file_obj, "closed") and not file_obj.closed:
                        file_obj.close()
                    elif not hasattr(file_obj, "closed"):
                        file_obj.close()
                except (OSError, ValueError):
                    pass
            with self._lock:
                self._open_handles.pop(item["id"], None)
            released += 1
        return released

    @staticmethod
    def _strip_deleted_suffix(raw_path: str) -> str:
        return raw_path[:-10] if raw_path.endswith(" (deleted)") else raw_path

    @staticmethod
    def _path_matches_mount(candidate: str, target: str, prefix: str) -> bool:
        if not candidate or not candidate.startswith("/"):
            return False
        clean = VaultManager._strip_deleted_suffix(candidate)
        return clean == target or clean.startswith(prefix)

    @staticmethod
    def _is_fuse_daemon_for_mount(comm: str, cmdline_parts: list[str], exe_path: str, target: str) -> bool:
        exe_name = os.path.basename(exe_path).lower() if exe_path else ""
        proc_name = (comm or "").lower()
        fuse_names = {"gocryptfs", "encfs", "fusermount", "fusermount3", "encfsctl"}
        if exe_name not in fuse_names and proc_name not in fuse_names:
            return False
        for part in cmdline_parts:
            if not part or part.startswith("-"):
                continue
            try:
                if str(Path(part).resolve()) == target:
                    return True
            except OSError:
                if part.rstrip("/") == target.rstrip("/"):
                    return True
        return False

    @staticmethod
    def _pid_alive(pid: int) -> bool:
        if pid <= 0:
            return False
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True

    def find_mount_blockers(self, mount_dir: str) -> list[dict[str, Any]]:
        """Detecta procesos que mantienen archivos, cwd o mmap abiertos dentro de mount_dir."""
        target = str(Path(mount_dir).resolve())
        prefix = target.rstrip("/") + os.sep
        self_pid = os.getpid()
        parent_pid = os.getppid()
        blockers_by_pid: dict[int, dict[str, Any]] = {}

        # 1. Incluir handles rastreados en memoria por Ánodo (streams, descargas, subidas)
        tracked = self._handles_under(mount_dir)
        if tracked:
            tracked_paths: list[str] = []
            seen_tp: set[str] = set()
            for item in tracked:
                p = item["path"]
                if p not in seen_tp:
                    seen_tp.add(p)
                    tracked_paths.append(p)
            blockers_by_pid[self_pid] = {
                "pid": self_pid,
                "name": "Ánodo",
                "command": "Ánodo (stream/descarga/subida interna)",
                "paths": tracked_paths[:8],
                "isAnodo": True,
                "canKill": False,
            }

        # 2. Inspeccionar /proc en Linux (sin shell y sin dependencias externas)
        proc_root = Path("/proc")
        if proc_root.is_dir():
            try:
                pid_entries = [p for p in proc_root.iterdir() if p.name.isdigit()]
            except OSError:
                pid_entries = []
            for pdir in pid_entries:
                try:
                    pid = int(pdir.name)
                except ValueError:
                    continue
                if pid <= 1:
                    continue

                comm = ""
                cmdline_parts: list[str] = []
                exe_path = ""
                try:
                    comm = (pdir / "comm").read_text(encoding="utf-8", errors="replace").strip()
                except OSError:
                    pass
                try:
                    raw_cmd = (pdir / "cmdline").read_bytes()
                    cmdline_parts = [
                        seg.decode("utf-8", errors="replace")
                        for seg in raw_cmd.split(b"\x00")
                        if seg
                    ]
                except OSError:
                    pass
                try:
                    exe_path = os.readlink(pdir / "exe")
                except OSError:
                    pass

                if self._is_fuse_daemon_for_mount(comm, cmdline_parts, exe_path, target):
                    continue

                matched_paths: list[str] = []
                seen_paths: set[str] = set()

                def _add_path(raw: str) -> None:
                    if self._path_matches_mount(raw, target, prefix):
                        clean = self._strip_deleted_suffix(raw)
                        if clean not in seen_paths and len(matched_paths) < 8:
                            seen_paths.add(clean)
                            matched_paths.append(clean)

                for special in ("cwd", "root"):
                    try:
                        _add_path(os.readlink(pdir / special))
                    except OSError:
                        pass

                fd_dir = pdir / "fd"
                try:
                    with os.scandir(fd_dir) as it:
                        for fd_entry in it:
                            try:
                                _add_path(os.readlink(fd_entry.path))
                            except OSError:
                                continue
                except OSError:
                    pass

                try:
                    with open(pdir / "maps", "r", encoding="utf-8", errors="replace") as mf:
                        for line in mf:
                            parts = line.strip().split(None, 5)
                            if len(parts) == 6:
                                _add_path(parts[5])
                except OSError:
                    pass

                if not matched_paths:
                    continue

                is_anodo = pid == self_pid
                if is_anodo:
                    existing = blockers_by_pid.get(self_pid)
                    if existing:
                        combined = list(dict.fromkeys([*existing["paths"], *matched_paths]))
                        existing["paths"] = combined[:8]
                    else:
                        blockers_by_pid[self_pid] = {
                            "pid": self_pid,
                            "name": "Ánodo",
                            "command": "Ánodo (archivo abierto por el panel)",
                            "paths": matched_paths,
                            "isAnodo": True,
                            "canKill": False,
                        }
                else:
                    cmd_str = " ".join(cmdline_parts).strip()[:220]
                    name = (
                        comm
                        or (os.path.basename(exe_path) if exe_path else "")
                        or (os.path.basename(cmdline_parts[0]) if cmdline_parts else "")
                        or f"PID {pid}"
                    )[:64]
                    blockers_by_pid[pid] = {
                        "pid": pid,
                        "name": name,
                        "command": cmd_str or name,
                        "paths": matched_paths,
                        "isAnodo": False,
                        "canKill": pid != parent_pid,
                    }

        # 3. Respaldo opcional con fuser si /proc no pudo listar procesos de otro UID
        if not blockers_by_pid:
            fuser_bin = shutil.which("fuser")
            if fuser_bin:
                try:
                    proc = subprocess.run(
                        [fuser_bin, "-m", target],
                        capture_output=True,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                        timeout=4,
                        shell=False,
                        check=False,
                    )
                    tokens = (proc.stdout + " " + proc.stderr).replace(":", " ").split()
                    for tok in tokens:
                        digits = tok.rstrip("cemrf")
                        if not digits.isdigit():
                            continue
                        pid = int(digits)
                        if pid <= 1 or pid in blockers_by_pid:
                            continue
                        is_anodo = pid == self_pid
                        blockers_by_pid[pid] = {
                            "pid": pid,
                            "name": "Ánodo" if is_anodo else f"Proceso externo ({pid})",
                            "command": "Ánodo" if is_anodo else f"PID {pid} (detalle restringido)",
                            "paths": [target],
                            "isAnodo": is_anodo,
                            "canKill": (not is_anodo) and (pid != parent_pid),
                        }
                except (OSError, subprocess.SubprocessError):
                    pass

        return sorted(
            blockers_by_pid.values(),
            key=lambda b: (0 if b["isAnodo"] else 1, b["name"].lower(), b["pid"]),
        )

    @staticmethod
    def _format_blockers_message(
        vault_name: str, blockers: list[dict[str, Any]], err: str
    ) -> str:
        if not blockers:
            return f'No se pudo desmontar el baúl "{vault_name}" ({err or "recurso ocupado"}).'
        labels: list[str] = []
        for b in blockers[:5]:
            if b["isAnodo"]:
                if b.get("paths"):
                    first_name = os.path.basename(b["paths"][0]) or b["paths"][0]
                    extra = f" +{len(b['paths']) - 1}" if len(b["paths"]) > 1 else ""
                    labels.append(f"Ánodo ({first_name}{extra})")
                else:
                    labels.append("Ánodo")
            else:
                labels.append(f"{b['name']} (PID {b['pid']})")
        if len(blockers) > 5:
            labels.append(f"y {len(blockers) - 5} más")
        return f'El baúl "{vault_name}" está ocupado por: {", ".join(labels)}.'

    def _retry_unmount_briefly(
        self, mount_dir: str, delays: tuple[float, ...] = (0.12, 0.16, 0.22, 0.3)
    ) -> tuple[bool, str]:
        ok, err = self._unmount_dir(mount_dir)
        if ok:
            return True, ""
        for delay in delays:
            time.sleep(delay)
            ok, err = self._unmount_dir(mount_dir)
            if ok:
                return True, ""
        return False, err

    def _terminate_verified_blockers(
        self, mount_dir: str, requested_pids: set[int]
    ) -> tuple[list[dict[str, Any]], bool]:
        """Envía SIGTERM (y SIGKILL si persiste) únicamente a PIDs verificados que ocupan mount_dir."""
        current = self.find_mount_blockers(mount_dir)
        targets = [
            b
            for b in current
            if (not b["isAnodo"]) and b["canKill"] and int(b["pid"]) in requested_pids
        ]
        killed: list[dict[str, Any]] = []
        permission_denied = False
        active_pids: list[int] = []

        for b in targets:
            pid = int(b["pid"])
            try:
                os.kill(pid, signal.SIGTERM)
                killed.append({"pid": pid, "name": b["name"], "signal": "SIGTERM"})
                active_pids.append(pid)
            except ProcessLookupError:
                killed.append({"pid": pid, "name": b["name"], "signal": "EXITED"})
            except PermissionError:
                permission_denied = True

        if not active_pids:
            return killed, permission_denied

        # Esperar hasta ~1.0s para que cierren de forma ordenada antes de escalar a SIGKILL
        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline:
            still_alive = [p for p in active_pids if self._pid_alive(p)]
            if not still_alive:
                break
            time.sleep(0.1)

        remaining = [p for p in active_pids if self._pid_alive(p)]
        if remaining:
            recheck_pids = {
                int(b["pid"])
                for b in self.find_mount_blockers(mount_dir)
                if (not b["isAnodo"]) and b["canKill"]
            }
            for pid in remaining:
                if pid not in recheck_pids:
                    continue
                try:
                    os.kill(pid, signal.SIGKILL)
                    for item in killed:
                        if item["pid"] == pid:
                            item["signal"] = "SIGKILL"
                            break
                except ProcessLookupError:
                    pass
                except PermissionError:
                    permission_denied = True

        return killed, permission_denied

    def _notify_opened(self, vault: dict[str, Any], method: str, actor: str) -> None:
        if self.on_vault_opened:
            try:
                self.on_vault_opened(vault, method, actor)
            except Exception:
                pass

    def _notify_security(self, vault: dict[str, Any], title: str, detail: str, actor: str) -> None:
        if self.on_vault_security_event:
            try:
                self.on_vault_security_event(vault, title, detail, actor)
            except Exception:
                pass

    # ---- Registro / creación ----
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
        req_engine = str(payload.get("engine") or "").strip().lower()
        auto_lock_minutes = _normalize_auto_lock_minutes(
            payload.get("autoLockMinutes"), DEFAULT_AUTO_LOCK_MINUTES
        )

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

        has_encfs = self._has_encfs_xml(cipher_dir)
        has_gc = self._has_gocryptfs_conf(cipher_dir)
        vault_id = generate_id("vlt")
        now_ts = now_iso()
        keyfile_download: dict[str, str] | None = None
        initialized_now = False
        last_opened_at: str | None = None
        key_mode = "legacy"
        keyfile_fp: str | None = None
        keyfile_created: str | None = None

        if mode == "existing":
            if not cipher_dir.is_dir():
                raise ValueError("La carpeta cifrada seleccionada no existe en el servidor.")
            if has_gc:
                engine = "gocryptfs"
            elif has_encfs:
                engine = "encfs"
            else:
                engine = req_engine if req_engine in ("gocryptfs", "encfs") else (
                    "gocryptfs" if self.gocryptfs_path else "encfs"
                )
            if create_dirs:
                mount_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            message = f'Baúl cifrado "{name}" vinculado correctamente ({engine}).'
        else:
            if has_encfs or has_gc:
                raise ValueError(
                    'Esa carpeta ya contiene un baúl cifrado existente. Usa la opción "Vincular existente".'
                )
            if len(passphrase) < MIN_VAULT_PASSWORD_LEN:
                raise ValueError(
                    f"La contraseña del nuevo baúl debe tener al menos {MIN_VAULT_PASSWORD_LEN} caracteres."
                )
            if req_engine in ("gocryptfs", "encfs"):
                engine = req_engine
            else:
                engine = "gocryptfs" if self.gocryptfs_path else "encfs"

            if create_dirs:
                cipher_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
                mount_dir.mkdir(parents=True, exist_ok=True, mode=0o700)

            master_key = generate_master_key()
            envelope, raw_kf = create_envelope(master_key, passphrase)
            key_mode = "envelope"
            keyfile_fp = str(envelope["keyfileFingerprint"])
            keyfile_created = now_ts

            if engine == "gocryptfs":
                if not self.gocryptfs_path:
                    raise RuntimeError(
                        "gocryptfs no está instalado en este equipo. Instala gocryptfs o selecciona EncFS."
                    )
                ok, err = self._run_gocryptfs_init(str(cipher_dir), master_key)
                if not ok:
                    raise RuntimeError(
                        f"No se pudo inicializar gocryptfs: {err}"
                        if err
                        else "No se pudo inicializar el baúl con gocryptfs."
                    )
                self._save_envelope(vault_id, envelope)
                ok_m, err_m = self._run_gocryptfs_mount(
                    str(cipher_dir), str(mount_dir), master_key, auto_lock_minutes
                )
                if ok_m:
                    initialized_now = True
                    last_opened_at = now_ts
                    with self._lock:
                        self._last_activity[vault_id] = time.monotonic()
                        self._session_keyfiles[vault_id] = raw_kf
                    message = (
                        f'Baúl "{name}" creado con gocryptfs y doble ranura. '
                        "Descarga y guarda tu archivo key file de respaldo."
                    )
                else:
                    initialized_now = True
                    message = (
                        f'Baúl "{name}" inicializado con gocryptfs. '
                        f"Descarga tu key file. ({err_m or 'listo para abrir'})"
                    )
            else:
                self._save_envelope(vault_id, envelope)
                if not self.encfs_path:
                    message = (
                        f'Baúl "{name}" creado con clave maestra y key file. '
                        "Como encfs no está instalado aquí, podrás inicializarlo en tu servidor Linux."
                    )
                else:
                    ok, err = self._run_encfs_mount(
                        str(cipher_dir), str(mount_dir), master_key, True, auto_lock_minutes
                    )
                    if not ok:
                        try:
                            self._envelope_path(vault_id).unlink(missing_ok=True)
                        except OSError:
                            pass
                        raise RuntimeError(
                            f"No se pudo inicializar encfs: {err}"
                            if err
                            else "No se pudo inicializar el baúl cifrado con encfs (verifica FUSE)."
                        )
                    initialized_now = True
                    last_opened_at = now_ts
                    with self._lock:
                        self._last_activity[vault_id] = time.monotonic()
                        self._session_keyfiles[vault_id] = raw_kf
                    message = (
                        f'Baúl "{name}" creado con EncFS y clave maestra de doble ranura. '
                        "Descarga y guarda tu key file de respaldo."
                    )

            keyfile_download = {
                "filename": f"{slug}-{keyfile_fp.lower()}.anodokey",
                "fingerprint": keyfile_fp,
                "content": encode_keyfile_download(name, slug, keyfile_fp, raw_kf, now_ts),
            }

        rec = {
            "id": vault_id,
            "name": name,
            "slug": slug,
            "description": description,
            "ownerUsername": actor,
            "cipherDir": str(cipher_dir),
            "mountDir": str(mount_dir),
            "engine": engine,
            "keyMode": key_mode,
            "keyfileFingerprint": keyfile_fp,
            "keyfileCreatedAt": keyfile_created,
            "autoLockMinutes": auto_lock_minutes,
            "lastAccessedAt": last_opened_at,
            "lastBackupAt": None,
            "lastOpenedAt": last_opened_at,
            "lastClosedAt": None,
            "createdAt": now_ts,
        }
        self.store.upsert_vault(rec)
        action_label = (
            f"Baúl cifrado vinculado ({engine}): {name}"
            if mode == "existing"
            else f"Baúl cifrado creado ({engine} · {key_mode}): {name}"
        )
        evt = self.store.add_event(
            "info",
            "baul",
            actor,
            actor_role,
            action_label,
            f"Propietario: {actor}. Cierre automático: {DEFAULT_AUTO_LOCK_MINUTES} min.",
        )
        self.on_event(evt)
        return {
            "vault": self._public_view(rec),
            "initializedNow": initialized_now,
            "keyfileDownload": keyfile_download,
            "message": message,
        }

    # ---- Apertura (contraseña o key file) ----
    def open_vault(
        self,
        vault_id: str,
        password: str,
        actor: str,
        actor_role: str,
        keyfile_content: str | bytes | None = None,
    ) -> dict[str, Any]:
        v = self._find_owned(vault_id, actor)
        if not v:
            raise LookupError("Baúl cifrado no encontrado.")
        self._check_rate_limit(vault_id)

        cipher_dir = Path(v["cipherDir"])
        mount_dir = Path(v["mountDir"])
        engine = "gocryptfs" if self._has_gocryptfs_conf(cipher_dir) else (v.get("engine") or "encfs")
        if engine == "gocryptfs" and not self.gocryptfs_path:
            raise RuntimeError("gocryptfs no está instalado en este equipo.")
        if engine == "encfs" and not self.encfs_path:
            raise RuntimeError("encfs no está instalado en este equipo.")

        if self._is_mounted(v["mountDir"]):
            with self._lock:
                self._last_activity[vault_id] = time.monotonic()
            return self._public_view(v)

        envelope = self._load_envelope(vault_id)
        unlock_method = "contraseña"
        session_kf: bytes | None = None
        if envelope:
            try:
                if keyfile_content:
                    kf_bytes = decode_keyfile_upload(keyfile_content)
                    mount_secret = unwrap_with_keyfile(envelope, kf_bytes)
                    unlock_method = "key file de respaldo"
                    session_kf = kf_bytes
                    if not isinstance(envelope.get("keyfileBackup"), dict):
                        try:
                            upgraded_env = attach_keyfile_backup(envelope, mount_secret, kf_bytes)
                            self._save_envelope(vault_id, upgraded_env)
                        except (OSError, ValueError):
                            pass
                else:
                    if not password:
                        raise ValueError("Debes introducir la contraseña o subir tu key file.")
                    mount_secret = unwrap_with_password(envelope, password)
                    if isinstance(envelope.get("keyfileBackup"), dict):
                        try:
                            session_kf = unseal_keyfile_with_master_key(
                                envelope["keyfileBackup"], mount_secret
                            )
                        except ValueError:
                            session_kf = None
            except ValueError as exc:
                self._record_failed_attempt(vault_id)
                evt = self.store.add_event(
                    "warning",
                    "baul",
                    actor,
                    actor_role,
                    f"Intento fallido al abrir baúl: {v['name']}",
                    f"Motivo: {exc}",
                )
                self.on_event(evt)
                self._notify_security(
                    v,
                    "Intento fallido al abrir baúl",
                    f"Intento con credencial inválida por {actor}.",
                    actor,
                )
                raise ValueError("Credencial incorrecta. Verifica tu contraseña o key file.") from exc
        else:
            if keyfile_content:
                raise ValueError(
                    "Este baúl heredado (EncFS legado) aún no tiene key file. Conviértelo al modelo seguro."
                )
            if not password:
                raise ValueError("Debes introducir la contraseña del baúl cifrado.")
            mount_secret = password

        cipher_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        mount_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        auto_lock_min = _normalize_auto_lock_minutes(
            v.get("autoLockMinutes"), DEFAULT_AUTO_LOCK_MINUTES
        )

        if engine == "gocryptfs":
            if not self._has_gocryptfs_conf(cipher_dir):
                ok_i, err_i = self._run_gocryptfs_init(str(cipher_dir), mount_secret)
                if not ok_i:
                    raise RuntimeError(f"Error inicializando gocryptfs: {err_i}")
            ok, err = self._run_gocryptfs_mount(str(cipher_dir), str(mount_dir), mount_secret, auto_lock_min)
        else:
            is_new = not self._has_encfs_xml(cipher_dir)
            ok, err = self._run_encfs_mount(str(cipher_dir), str(mount_dir), mount_secret, is_new, auto_lock_min)

        if not ok:
            self._record_failed_attempt(vault_id)
            raise RuntimeError(
                f"Error de {engine}: {err}"
                if err
                else f"No se pudo abrir el baúl cifrado con {engine}. Verifica la credencial o FUSE."
            )

        self._clear_failed_attempts(vault_id)
        now_ts = now_iso()
        v["engine"] = engine
        v["lastOpenedAt"] = now_ts
        v["lastAccessedAt"] = now_ts
        self.store.upsert_vault(v)
        with self._lock:
            self._last_activity[vault_id] = time.monotonic()
            if session_kf is not None:
                self._session_keyfiles[vault_id] = session_kf
            else:
                self._session_keyfiles.pop(vault_id, None)

        lock_label = f"{auto_lock_min} min" if auto_lock_min > 0 else "desactivado"
        evt = self.store.add_event(
            "info",
            "baul",
            actor,
            actor_role,
            f"Baúl cifrado abierto ({engine}): {v['name']}",
            f"Método: {unlock_method}. Cierre automático: {lock_label}.",
        )
        self.on_event(evt)
        self._notify_opened(v, unlock_method, actor)
        return self._public_view(v)

    def update_vault_settings(
        self, vault_id: str, payload: dict[str, Any], actor: str, actor_role: str
    ) -> dict[str, Any]:
        v = self._find_owned(vault_id, actor)
        if not v:
            raise LookupError("Baúl cifrado no encontrado.")
        if "autoLockMinutes" not in payload:
            raise ValueError("Debes indicar autoLockMinutes (0 para desactivar o 1–1440 minutos).")
        raw = payload.get("autoLockMinutes")
        if raw is None or isinstance(raw, bool):
            raise ValueError("Valor inválido para el cierre automático.")
        try:
            minutes = int(raw)
        except (TypeError, ValueError) as exc:
            raise ValueError("El tiempo de cierre automático debe ser un número entero.") from exc
        if minutes < 0 or minutes > MAX_AUTO_LOCK_MINUTES:
            raise ValueError(
                f"El tiempo de cierre automático debe ser 0 (desactivado) o entre 1 y {MAX_AUTO_LOCK_MINUTES} minutos."
            )
        v["autoLockMinutes"] = minutes
        self.store.upsert_vault(v)
        if minutes > 0 and self._is_mounted(v["mountDir"]):
            with self._lock:
                self._last_activity.setdefault(vault_id, time.monotonic())
        label = f"{minutes} min sin acceso" if minutes > 0 else "desactivado"
        evt = self.store.add_event(
            "info",
            "baul",
            actor,
            actor_role,
            f"Cierre automático actualizado ({v['name']}): {label}",
            "El monitoreo de inactividad aplica el nuevo valor de inmediato."
            if not self._is_mounted(v["mountDir"])
            else "El cambio se aplica en el monitor de inactividad; el parámetro nativo del motor se actualiza en la próxima apertura.",
        )
        self.on_event(evt)
        return self._public_view(v)

    # ---- Descarga / regeneración de key file y cambio/restablecimiento de contraseña ----
    def download_keyfile(self, vault_id: str, actor: str, actor_role: str) -> dict[str, Any]:
        v = self._find_owned(vault_id, actor)
        if not v:
            raise LookupError("Baúl cifrado no encontrado.")
        if not self._is_mounted(v["mountDir"]):
            raise ValueError("El baúl debe estar abierto para volver a descargar su key file.")
        envelope = self._load_envelope(vault_id)
        if not envelope:
            raise ValueError("Este baúl heredado no tiene key file configurado.")
        with self._lock:
            raw_kf = self._session_keyfiles.get(vault_id)
        if raw_kf is None:
            raise ValueError(
                "No hay copia en memoria del key file para esta sesión. "
                "Usa 'Regenerar key file' con tu contraseña para crear uno nuevo descargable."
            )
        fp = str(envelope.get("keyfileFingerprint") or keyfile_fingerprint(raw_kf))
        created_at = str(v.get("keyfileCreatedAt") or now_iso())
        filename = f"{v['slug']}-{fp.lower()}.anodokey"
        content = encode_keyfile_download(v["name"], v["slug"], fp, raw_kf, created_at)
        evt = self.store.add_event(
            "info",
            "baul",
            actor,
            actor_role,
            f"Key file descargado: {v['name']}",
            f"Huella: {fp} (baúl abierto).",
        )
        self.on_event(evt)
        return {
            "filename": filename,
            "fingerprint": fp,
            "content": content,
        }

    def regenerate_keyfile(
        self,
        vault_id: str,
        current_password: str,
        actor: str,
        actor_role: str,
    ) -> dict[str, Any]:
        v = self._find_owned(vault_id, actor)
        if not v:
            raise LookupError("Baúl cifrado no encontrado.")
        self._check_rate_limit(vault_id)

        envelope = self._load_envelope(vault_id)
        if not envelope:
            raise ValueError("Este baúl heredado no usa key file. Conviértelo primero al modelo seguro.")
        if not current_password:
            raise ValueError("Debes confirmar la contraseña actual del baúl para regenerar el key file.")

        try:
            master_key = unwrap_with_password(envelope, current_password)
        except ValueError as exc:
            self._record_failed_attempt(vault_id)
            raise ValueError("La contraseña actual no es correcta.") from exc

        updated_env, raw_kf = rewrap_keyfile_slot(envelope, master_key)
        self._save_envelope(vault_id, updated_env)
        self._clear_failed_attempts(vault_id)

        now_ts = now_iso()
        fp = str(updated_env["keyfileFingerprint"])
        v["keyfileFingerprint"] = fp
        v["keyfileCreatedAt"] = now_ts
        self.store.upsert_vault(v)

        if self._is_mounted(v["mountDir"]):
            with self._lock:
                self._session_keyfiles[vault_id] = raw_kf

        keyfile_download = {
            "filename": f"{v['slug']}-{fp.lower()}.anodokey",
            "fingerprint": fp,
            "content": encode_keyfile_download(v["name"], v["slug"], fp, raw_kf, now_ts),
        }
        evt = self.store.add_event(
            "warning",
            "baul",
            actor,
            actor_role,
            f"Key file regenerado: {v['name']}",
            f"Nueva huella: {fp}. El key file anterior quedó invalidado.",
        )
        self.on_event(evt)
        self._notify_security(
            v,
            "Key file regenerado",
            f"Se creó un nuevo key file (huella {fp}) por {actor}. El anterior quedó invalidado.",
            actor,
        )
        return {
            "vault": self._public_view(v),
            "keyfileDownload": keyfile_download,
            "message": f'Nuevo key file generado para "{v["name"]}". El archivo anterior ya no es válido.',
        }

    def reset_password(
        self,
        vault_id: str,
        new_password: str,
        actor: str,
        actor_role: str,
        *,
        current_password: str | None = None,
        keyfile_content: str | bytes | None = None,
        require_open: bool = False,
    ) -> dict[str, Any]:
        v = self._find_owned(vault_id, actor)
        if not v:
            raise LookupError("Baúl cifrado no encontrado.")
        if require_open and not self._is_mounted(v["mountDir"]):
            raise ValueError("El baúl debe estar abierto para cambiar la contraseña desde este menú.")
        self._check_rate_limit(vault_id)

        envelope = self._load_envelope(vault_id)
        if not envelope:
            raise ValueError("Este baúl no usa clave maestra con doble ranura. Conviértelo primero.")
        if len(new_password or "") < MIN_VAULT_PASSWORD_LEN:
            raise ValueError(
                f"La nueva contraseña debe tener al menos {MIN_VAULT_PASSWORD_LEN} caracteres."
            )

        has_kf = bool(keyfile_content and (str(keyfile_content).strip() if isinstance(keyfile_content, str) else keyfile_content))
        has_pw = bool(current_password)
        if not has_kf and not has_pw:
            raise ValueError("Debes proporcionar la contraseña actual o tu key file de respaldo.")

        method_label = "key file"
        try:
            if has_kf:
                kf_bytes = decode_keyfile_upload(keyfile_content or "")
                master_key = unwrap_with_keyfile(envelope, kf_bytes)
                method_label = "key file de respaldo"
            else:
                master_key = unwrap_with_password(envelope, current_password or "")
                method_label = "contraseña actual"
        except ValueError as exc:
            self._record_failed_attempt(vault_id)
            if has_kf:
                raise ValueError("El key file proporcionado no es válido para este baúl.") from exc
            raise ValueError("La contraseña actual no es correcta.") from exc

        updated_env = rewrap_password_slot(envelope, master_key, new_password)
        self._save_envelope(vault_id, updated_env)
        self._clear_failed_attempts(vault_id)

        action_verb = "cambiada" if require_open else "restablecida"
        evt = self.store.add_event(
            "warning",
            "baul",
            actor,
            actor_role,
            f"Contraseña {action_verb} ({method_label}): {v['name']}",
            "La clave maestra y el key file de respaldo se conservan sin cambios.",
        )
        self.on_event(evt)
        self._notify_security(
            v,
            f"Contraseña de baúl {action_verb}",
            f"Método: {method_label}. Realizado por: {actor}.",
            actor,
        )
        return self._public_view(v)

    def reset_password_with_keyfile(
        self,
        vault_id: str,
        keyfile_content: str | bytes,
        new_password: str,
        actor: str,
        actor_role: str,
    ) -> dict[str, Any]:
        return self.reset_password(
            vault_id,
            new_password,
            actor,
            actor_role,
            keyfile_content=keyfile_content,
        )

    # ---- Conversión de baúl legado EncFS al modelo seguro (gocryptfs o encfs-envelope) ----
    def convert_vault(
        self,
        vault_id: str,
        current_password: str,
        new_password: str,
        target_engine: str,
        actor: str,
        actor_role: str,
    ) -> dict[str, Any]:
        v = self._find_owned(vault_id, actor)
        if not v:
            raise LookupError("Baúl cifrado no encontrado.")
        self._check_rate_limit(vault_id)

        if len(new_password or "") < MIN_VAULT_PASSWORD_LEN:
            raise ValueError(
                f"La nueva contraseña debe tener al menos {MIN_VAULT_PASSWORD_LEN} caracteres."
            )

        cipher_dir = Path(v["cipherDir"]).resolve()
        mount_dir = Path(v["mountDir"]).resolve()
        if not cipher_dir.is_dir():
            raise ValueError("La carpeta cifrada del baúl no existe en disco.")

        desired = (target_engine or "").strip().lower()
        if desired not in ("gocryptfs", "encfs"):
            desired = "gocryptfs" if self.gocryptfs_path else "encfs"

        if desired == "gocryptfs" and not self.gocryptfs_path:
            raise RuntimeError(
                "gocryptfs no está instalado en este equipo. Instala gocryptfs o elige convertir a EncFS con doble ranura."
            )
        if not self.encfs_path:
            raise RuntimeError("encfs no está instalado en este equipo para leer el baúl origen.")
        if not self.fusermount_path:
            raise RuntimeError("fusermount no está disponible en este equipo.")

        # Si ya tiene envolvente y usa gocryptfs, no es necesario reconvertir
        if self._has_gocryptfs_conf(cipher_dir) and self._envelope_path(vault_id).is_file():
            raise ValueError("Este baúl ya utiliza el modelo seguro (gocryptfs + key file).")

        # Desmontar primero si estaba abierto para hacer una copia de seguridad consistente
        if self._is_mounted(str(mount_dir)):
            ok_u, err_u = self._unmount_dir(str(mount_dir))
            if not ok_u:
                raise RuntimeError(
                    f"Cierra los archivos abiertos en el baúl antes de convertirlo ({err_u})."
                )
            with self._lock:
                self._session_keyfiles.pop(vault_id, None)

        # Paso 1: copia de seguridad inmutable previa a la conversión
        self.create_backup(vault_id, reason="pre_convert", actor=actor, actor_role=actor_role)

        # Paso 2: obtener secreto para leer el origen
        existing_env = self._load_envelope(vault_id)
        if existing_env:
            try:
                src_secret = unwrap_with_password(existing_env, current_password)
            except ValueError as exc:
                self._record_failed_attempt(vault_id)
                raise ValueError("La contraseña actual no es correcta.") from exc
        else:
            if not current_password:
                raise ValueError("Debes indicar la contraseña actual del baúl EncFS.")
            src_secret = current_password

        src_engine = "gocryptfs" if self._has_gocryptfs_conf(cipher_dir) else "encfs"
        new_master_key = generate_master_key()
        new_envelope, raw_kf = create_envelope(new_master_key, new_password)
        keyfile_fp = str(new_envelope["keyfileFingerprint"])
        now_ts = now_iso()

        stamp = str(int(time.time()))
        staging_cipher = cipher_dir.parent / f"{cipher_dir.name}.converting-{stamp}"
        src_tmp_mount = Path(tempfile.mkdtemp(prefix="anodo-src-"))
        dst_tmp_mount = Path(tempfile.mkdtemp(prefix="anodo-dst-"))
        legacy_backup_dir = cipher_dir.parent / f"{cipher_dir.name}.legacy-{stamp}"

        try:
            staging_cipher.mkdir(parents=True, exist_ok=True, mode=0o700)

            # Montar baúl origen temporalmente
            if src_engine == "gocryptfs":
                ok_src, err_src = self._run_gocryptfs_mount(str(cipher_dir), str(src_tmp_mount), src_secret, 10)
            else:
                ok_src, err_src = self._run_encfs_mount(str(cipher_dir), str(src_tmp_mount), src_secret, False, 10)
            if not ok_src:
                self._record_failed_attempt(vault_id)
                raise RuntimeError(
                    f"No se pudo abrir el baúl origen con la contraseña actual: {err_src}"
                )

            # Inicializar y montar destino con la nueva clave maestra
            if desired == "gocryptfs":
                ok_init, err_init = self._run_gocryptfs_init(str(staging_cipher), new_master_key)
                if not ok_init:
                    raise RuntimeError(f"Error inicializando gocryptfs: {err_init}")
                ok_dst, err_dst = self._run_gocryptfs_mount(str(staging_cipher), str(dst_tmp_mount), new_master_key, 10)
            else:
                ok_dst, err_dst = self._run_encfs_mount(str(staging_cipher), str(dst_tmp_mount), new_master_key, True, 10)
            if not ok_dst:
                raise RuntimeError(f"Error montando el nuevo baúl cifrado: {err_dst}")

            # Copiar todos los archivos descifrados y verificar integridad (cantidad y bytes)
            src_count, src_bytes = _dir_stats(src_tmp_mount)
            _copy_tree_preserving(src_tmp_mount, dst_tmp_mount)
            dst_count, dst_bytes = _dir_stats(dst_tmp_mount)
            if src_count != dst_count or src_bytes != dst_bytes:
                raise RuntimeError(
                    f"La verificación de archivos no coincidió (origen: {src_count} / {src_bytes}B, "
                    f"destino: {dst_count} / {dst_bytes}B). Se canceló la conversión sin tocar tus datos."
                )

            # Desmontar ambos antes del intercambio atómico
            self._unmount_dir(str(dst_tmp_mount))
            self._unmount_dir(str(src_tmp_mount))

            # Intercambio seguro: conservar la carpeta original en .legacy-<ts> como red adicional
            os.rename(cipher_dir, legacy_backup_dir)
            try:
                os.rename(staging_cipher, cipher_dir)
            except OSError:
                os.rename(legacy_backup_dir, cipher_dir)
                raise

            self._save_envelope(vault_id, new_envelope)
            self._clear_failed_attempts(vault_id)

            v["engine"] = desired
            v["keyMode"] = "envelope"
            v["keyfileFingerprint"] = keyfile_fp
            v["keyfileCreatedAt"] = now_ts
            v["autoLockMinutes"] = max(1, int(v.get("autoLockMinutes") or DEFAULT_AUTO_LOCK_MINUTES))
            v["lastClosedAt"] = now_ts
            self.store.upsert_vault(v)

            keyfile_download = {
                "filename": f"{v['slug']}-{keyfile_fp.lower()}.anodokey",
                "fingerprint": keyfile_fp,
                "content": encode_keyfile_download(v["name"], v["slug"], keyfile_fp, raw_kf, now_ts),
            }
            evt = self.store.add_event(
                "info",
                "baul",
                actor,
                actor_role,
                f"Baúl convertido a {desired} + key file: {v['name']}",
                f"Archivos verificados: {dst_count} ({dst_bytes} bytes). Copia previa inmutable creada.",
            )
            self.on_event(evt)
            return {
                "vault": self._public_view(v),
                "keyfileDownload": keyfile_download,
                "verifiedFiles": dst_count,
                "verifiedBytes": dst_bytes,
                "message": (
                    f'Baúl "{v["name"]}" convertido a {desired} con doble ranura '
                    f"({dst_count} archivos verificados). Descarga y guarda tu key file."
                ),
            }
        except Exception:
            self._unmount_dir(str(dst_tmp_mount))
            self._unmount_dir(str(src_tmp_mount))
            if staging_cipher.exists():
                shutil.rmtree(staging_cipher, ignore_errors=True)
            raise
        finally:
            self._unmount_dir(str(dst_tmp_mount))
            self._unmount_dir(str(src_tmp_mount))
            shutil.rmtree(src_tmp_mount, ignore_errors=True)
            shutil.rmtree(dst_tmp_mount, ignore_errors=True)

    # ---- Cierre manual y automático (10 min de inactividad) ----
    def close_vault_detailed(
        self,
        vault_id: str,
        actor: str,
        actor_role: str,
        auto_reason: str | None = None,
        force_kill_pids: list[int] | None = None,
    ) -> dict[str, Any]:
        v = self._find_owned(vault_id, actor)
        if not v:
            raise LookupError("Baúl cifrado no encontrado.")
        mount_dir = v["mountDir"]
        if not self._is_mounted(mount_dir):
            self.release_handles_under(mount_dir)
            with self._lock:
                self._last_activity.pop(vault_id, None)
                self._session_keyfiles.pop(vault_id, None)
            return {
                "vault": self._public_view(v),
                "releasedAnodoCount": 0,
                "killedProcesses": [],
            }

        released_count = 0
        killed_procs: list[dict[str, Any]] = []
        permission_denied = False

        ok, err = self._unmount_dir(mount_dir)

        if not ok:
            # 1) Si Ánodo tiene archivos abiertos (stream de video, descarga, subida), liberarlos automáticamente
            blockers = self.find_mount_blockers(mount_dir)
            has_anodo = any(b["isAnodo"] for b in blockers) or bool(self._handles_under(mount_dir))
            if has_anodo:
                released_count = self.release_handles_under(mount_dir)
                if released_count > 0:
                    ok, err = self._retry_unmount_briefly(mount_dir)

        if not ok and force_kill_pids:
            # 2) Solo si el usuario confirmó matar procesos externos verificados
            safe_pids = {
                int(p)
                for p in force_kill_pids
                if isinstance(p, int) and not isinstance(p, bool) and p > 1
            }
            if safe_pids:
                killed_procs, permission_denied = self._terminate_verified_blockers(
                    mount_dir, safe_pids
                )
                if killed_procs:
                    ok, err = self._retry_unmount_briefly(mount_dir)

        if not ok:
            remaining = self.find_mount_blockers(mount_dir)
            external_killable = [b for b in remaining if (not b["isAnodo"]) and b["canKill"]]
            lower_err = (err or "").lower()
            is_busy = bool(remaining) or ("busy" in lower_err) or ("ocupado" in lower_err)
            if is_busy:
                msg = self._format_blockers_message(v["name"], remaining, err)
                if permission_denied:
                    msg += " Permisos insuficientes para finalizar uno o más procesos."
                raise VaultBusyError(
                    msg,
                    vault_id=vault_id,
                    vault_name=v["name"],
                    blockers=remaining,
                    can_kill_external=bool(external_killable),
                    released_anodo_count=released_count,
                    permission_denied=permission_denied,
                )
            raise RuntimeError(
                f"No se pudo desmontar el baúl cifrado ({err or 'error al ejecutar fusermount'})."
            )

        with self._lock:
            self._last_activity.pop(vault_id, None)
            self._session_keyfiles.pop(vault_id, None)
        v["lastClosedAt"] = now_iso()
        self.store.upsert_vault(v)

        if released_count > 0:
            evt = self.store.add_event(
                "info",
                "baul",
                actor,
                actor_role,
                f"Ánodo liberó archivos en uso: {v['name']}",
                f"Se liberaron {released_count} archivo(s) interno(s) (stream/descarga/subida) para desmontar el baúl.",
            )
            self.on_event(evt)

        if killed_procs:
            killed_summary = ", ".join(
                f"{p['name']} (PID {p['pid']}, {p['signal']})" for p in killed_procs
            )
            evt = self.store.add_event(
                "warning",
                "baul",
                actor,
                actor_role,
                f"Procesos cerrados para desmontar baúl: {v['name']}",
                f"Procesos finalizados por solicitud de {actor}: {killed_summary}.",
            )
            self.on_event(evt)

        if auto_reason:
            evt = self.store.add_event(
                "info",
                "baul",
                actor,
                actor_role,
                f"Baúl cerrado automáticamente: {v['name']}",
                auto_reason,
            )
            self.on_event(evt)

        return {
            "vault": self._public_view(v),
            "releasedAnodoCount": released_count,
            "killedProcesses": killed_procs,
        }

    def close_vault(
        self,
        vault_id: str,
        actor: str,
        actor_role: str,
        auto_reason: str | None = None,
        force_kill_pids: list[int] | None = None,
    ) -> dict[str, Any]:
        return self.close_vault_detailed(
            vault_id,
            actor,
            actor_role,
            auto_reason=auto_reason,
            force_kill_pids=force_kill_pids,
        )["vault"]

    def enforce_idle_locks(self) -> list[str]:
        """Cierra cualquier baúl montado con cierre automático activo que supere su tiempo límite."""
        closed: list[str] = []
        now_mono = time.monotonic()
        now_wall = time.time()
        for v in self.store.list_vaults():
            if not self._is_mounted(v["mountDir"]):
                with self._lock:
                    self._last_activity.pop(v["id"], None)
                    self._session_keyfiles.pop(v["id"], None)
                continue
            auto_lock_min = _normalize_auto_lock_minutes(
                v.get("autoLockMinutes"), DEFAULT_AUTO_LOCK_MINUTES
            )
            if auto_lock_min <= 0:
                continue
            limit_sec = auto_lock_min * 60
            with self._lock:
                last_mono = self._last_activity.get(v["id"])
            if last_mono is not None:
                idle_sec = now_mono - last_mono
            else:
                last_epoch = _parse_iso_epoch(v.get("lastAccessedAt") or v.get("lastOpenedAt"))
                if last_epoch is None:
                    with self._lock:
                        self._last_activity[v["id"]] = now_mono
                    continue
                idle_sec = now_wall - last_epoch
            if idle_sec >= limit_sec:
                ok, _ = self._unmount_dir(v["mountDir"])
                if not ok and self._handles_under(v["mountDir"]):
                    self.release_handles_under(v["mountDir"])
                    ok, _ = self._retry_unmount_briefly(v["mountDir"])
                if ok:
                    with self._lock:
                        self._last_activity.pop(v["id"], None)
                        self._session_keyfiles.pop(v["id"], None)
                    v["lastClosedAt"] = now_iso()
                    self.store.upsert_vault(v)
                    mins = max(1, int(limit_sec // 60))
                    evt = self.store.add_event(
                        "info",
                        "baul",
                        v["ownerUsername"],
                        "Sistema",
                        f"Baúl cerrado por inactividad ({mins} min): {v['name']}",
                        "No se registró acceso a los archivos del baúl durante el periodo límite.",
                    )
                    self.on_event(evt)
                    closed.append(v["id"])
        return closed

    # ---- Copias de seguridad semanales inmutables (últimas 3, solo restaurar) ----
    def list_backups(self, vault_id: str, username: str) -> list[dict[str, Any]]:
        v = self._find_owned(vault_id, username)
        if not v:
            raise LookupError("Baúl cifrado no encontrado.")
        return [self._public_backup(b) for b in self.store.list_vault_backups(vault_id)]

    def _prune_old_backups(self, vault_id: str) -> None:
        all_rows = self.store.list_vault_backups(vault_id)
        if len(all_rows) <= MAX_VAULT_BACKUPS:
            return
        for old in all_rows[MAX_VAULT_BACKUPS:]:
            archive_path = Path(old["archivePath"])
            bdir = archive_path.parent
            try:
                if archive_path.exists():
                    os.chmod(archive_path, 0o600)
                    archive_path.unlink(missing_ok=True)
                if bdir.is_dir() and self._is_same_or_inside(bdir, self.backups_root):
                    for child in bdir.iterdir():
                        try:
                            os.chmod(child, 0o600)
                        except OSError:
                            pass
                    shutil.rmtree(bdir, ignore_errors=True)
            except OSError:
                pass
            self.store.delete_vault_backup_row(old["id"])

    def _set_backup_progress(self, vault_id: str, **fields: Any) -> dict[str, Any]:
        with self._lock:
            current = dict(self._backup_progress.get(vault_id) or {"vaultId": vault_id})
            current.update(fields)
            current["updatedAt"] = now_iso()
            self._backup_progress[vault_id] = current
            return dict(current)

    def get_backup_progress(self, vault_id: str, username: str) -> dict[str, Any] | None:
        v = self._find_owned(vault_id, username)
        if not v:
            raise LookupError("Baúl cifrado no encontrado.")
        with self._lock:
            prog = self._backup_progress.get(vault_id)
            return dict(prog) if prog else None

    def start_backup_async(
        self,
        vault_id: str,
        reason: str = "manual",
        actor: str | None = None,
        actor_role: str | None = None,
    ) -> dict[str, Any]:
        if actor:
            v = self._find_owned(vault_id, actor)
            if not v:
                raise LookupError("Baúl cifrado no encontrado.")
        with self._lock:
            if vault_id in self._backup_running:
                raise RuntimeError("Ya hay una copia de seguridad en curso para este baúl.")
        initial = self._set_backup_progress(
            vault_id,
            active=True,
            phase="scanning",
            percent=0,
            processedFiles=0,
            totalFiles=0,
            processedBytes=0,
            totalBytes=0,
            currentFile="",
            error=None,
            backupId=None,
            startedAt=now_iso(),
        )

        def _worker() -> None:
            try:
                self.create_backup(vault_id, reason=reason, actor=actor, actor_role=actor_role)
            except Exception as exc:
                self._set_backup_progress(
                    vault_id,
                    active=False,
                    phase="error",
                    error=str(exc)[:240],
                )

        threading.Thread(target=_worker, daemon=True).start()
        return initial

    def _scan_cipher_entries(self, cipher_dir: Path) -> tuple[list[tuple[Path, str, int]], int]:
        """Escanea archivos/directorios dentro de cipher_dir para estimar el progreso exacto."""
        entries: list[tuple[Path, str, int]] = []
        total_bytes = 0
        stack = [cipher_dir]
        while stack:
            current = stack.pop()
            try:
                with os.scandir(current) as it:
                    children = sorted(it, key=lambda e: e.name)
            except OSError:
                continue
            for child in children:
                p = Path(child.path)
                rel = p.relative_to(cipher_dir).as_posix()
                arcname = f"cipher/{rel}"
                try:
                    if child.is_symlink():
                        entries.append((p, arcname, 0))
                    elif child.is_dir(follow_symlinks=False):
                        entries.append((p, arcname, 0))
                        stack.append(p)
                    elif child.is_file(follow_symlinks=False):
                        sz = int(child.stat(follow_symlinks=False).st_size)
                        entries.append((p, arcname, sz))
                        total_bytes += sz
                except OSError:
                    continue
        return entries, total_bytes

    def create_backup(
        self,
        vault_id: str,
        reason: str = "manual",
        actor: str | None = None,
        actor_role: str | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            if vault_id in self._backup_running:
                raise RuntimeError("Ya hay una copia de seguridad en curso para este baúl.")
            self._backup_running.add(vault_id)
        started_at = now_iso()
        try:
            target_vault = None
            for v in self.store.list_vaults():
                if v["id"] == vault_id:
                    target_vault = v
                    break
            if not target_vault:
                raise LookupError("Baúl cifrado no encontrado.")
            if actor and target_vault["ownerUsername"] != actor:
                raise VaultOwnershipError("Acceso denegado: este baúl cifrado pertenece a otro usuario.")

            cipher_dir = Path(target_vault["cipherDir"]).resolve()
            if not cipher_dir.is_dir():
                raise ValueError("La carpeta cifrada del baúl no existe.")

            backup_id = generate_id("vbk")
            created_at = now_iso()
            self._set_backup_progress(
                vault_id,
                active=True,
                phase="scanning",
                percent=2,
                processedFiles=0,
                totalFiles=0,
                processedBytes=0,
                totalBytes=0,
                currentFile="",
                error=None,
                backupId=backup_id,
                startedAt=started_at,
            )

            backup_dir = (self.backups_root / vault_id / backup_id).resolve()
            backup_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            # Sin compresión gzip: los datos cifrados tienen alta entropía, por lo que
            # gzip solo quema CPU sin ahorrar espacio. .tar mantiene el CPU muy bajo.
            archive_path = backup_dir / "backup.tar"

            engine = "gocryptfs" if self._has_gocryptfs_conf(cipher_dir) else (target_vault.get("engine") or "encfs")
            env_path = self._envelope_path(vault_id)
            key_mode = "envelope" if env_path.is_file() else (target_vault.get("keyMode") or "legacy")

            meta = {
                "backupId": backup_id,
                "vaultId": vault_id,
                "slug": target_vault["slug"],
                "engine": engine,
                "keyMode": key_mode,
                "keyfileFingerprint": target_vault.get("keyfileFingerprint"),
                "reason": reason,
                "format": "tar",
                "createdAt": created_at,
            }
            meta_file = backup_dir / "meta.json"
            meta_file.write_text(json.dumps(meta, indent=2), encoding="utf-8")

            entries, total_bytes = self._scan_cipher_entries(cipher_dir)
            total_files = len(entries)
            processed_files = 0
            processed_bytes = 0
            last_progress_emit = 0.0

            def _emit_progress(cur_file: str, force: bool = False) -> None:
                nonlocal last_progress_emit
                now_m = time.monotonic()
                if not force and (now_m - last_progress_emit) < 0.2:
                    return
                last_progress_emit = now_m
                if total_bytes > 0:
                    ratio = processed_bytes / total_bytes
                elif total_files > 0:
                    ratio = processed_files / total_files
                else:
                    ratio = 1.0
                pct = max(5, min(95, int(5 + ratio * 90)))
                self._set_backup_progress(
                    vault_id,
                    active=True,
                    phase="archiving",
                    percent=pct,
                    processedFiles=processed_files,
                    totalFiles=total_files,
                    processedBytes=processed_bytes,
                    totalBytes=total_bytes,
                    currentFile=cur_file,
                )

            def _on_chunk(n: int) -> None:
                nonlocal processed_bytes
                processed_bytes += n
                _emit_progress(current_name)

            current_name = ""
            _emit_progress("", force=True)

            try:
                with open(archive_path, "wb", buffering=BACKUP_CHUNK_BYTES) as raw_fh:
                    hash_writer = _HashingWriter(raw_fh)
                    with tarfile.open(fileobj=hash_writer, mode="w") as tf:
                        # Carpeta raíz cipher/
                        root_ti = tf.gettarinfo(str(cipher_dir), arcname="cipher")
                        root_ti.size = 0
                        tf.addfile(root_ti)

                        for p, arcname, _expected_sz in entries:
                            current_name = arcname.removeprefix("cipher/")
                            try:
                                st = os.lstat(p)
                            except OSError:
                                processed_files += 1
                                continue
                            ti = tarfile.TarInfo(name=arcname)
                            ti.mtime = int(st.st_mtime)
                            ti.mode = stat.S_IMODE(st.st_mode)
                            ti.uid = st.st_uid
                            ti.gid = st.st_gid
                            if stat.S_ISLNK(st.st_mode):
                                ti.type = tarfile.SYMTYPE
                                ti.linkname = os.readlink(p)
                                tf.addfile(ti)
                            elif stat.S_ISDIR(st.st_mode):
                                ti.type = tarfile.DIRTYPE
                                tf.addfile(ti)
                            elif stat.S_ISREG(st.st_mode):
                                ti.type = tarfile.REGTYPE
                                ti.size = st.st_size
                                with open(p, "rb", buffering=BACKUP_CHUNK_BYTES) as src_fh:
                                    reader = _ProgressReader(src_fh, _on_chunk)
                                    tf.addfile(ti, reader)
                            processed_files += 1
                            _emit_progress(current_name)

                        if env_path.is_file():
                            tf.add(env_path, arcname="envelope.json")
                        tf.add(meta_file, arcname="meta.json")
                    hash_writer.flush()
                    digest = hash_writer.hexdigest()
                    size_bytes = hash_writer.bytes_written
            except Exception:
                try:
                    if archive_path.exists():
                        os.chmod(archive_path, 0o600)
                        archive_path.unlink(missing_ok=True)
                    shutil.rmtree(backup_dir, ignore_errors=True)
                except OSError:
                    pass
                raise

            self._set_backup_progress(
                vault_id,
                active=True,
                phase="finalizing",
                percent=98,
                processedFiles=processed_files,
                totalFiles=total_files,
                processedBytes=processed_bytes,
                totalBytes=total_bytes,
                currentFile="",
            )

            # Marcar solo lectura para reforzar inmutabilidad
            try:
                os.chmod(archive_path, 0o400)
                os.chmod(meta_file, 0o400)
            except OSError:
                pass

            rec = {
                "id": backup_id,
                "vaultId": vault_id,
                "ownerUsername": target_vault["ownerUsername"],
                "engine": engine,
                "keyMode": key_mode,
                "keyfileFingerprint": target_vault.get("keyfileFingerprint"),
                "archivePath": str(archive_path),
                "sizeBytes": size_bytes,
                "sha256": digest,
                "reason": reason,
                "createdAt": created_at,
            }
            self.store.add_vault_backup(rec)
            target_vault["lastBackupAt"] = created_at
            self.store.upsert_vault(target_vault)
            self._prune_old_backups(vault_id)

            evt = self.store.add_event(
                "info",
                "baul",
                actor or target_vault["ownerUsername"],
                actor_role or "Sistema",
                f"Copia de seguridad inmutable creada ({reason}): {target_vault['name']}",
                f"Tamaño: {size_bytes} bytes · SHA-256: {digest[:16]}… (retención máxima: {MAX_VAULT_BACKUPS}).",
            )
            self.on_event(evt)
            self._set_backup_progress(
                vault_id,
                active=False,
                phase="done",
                percent=100,
                processedFiles=processed_files,
                totalFiles=total_files,
                processedBytes=total_bytes or processed_bytes,
                totalBytes=total_bytes or processed_bytes,
                currentFile="",
                error=None,
                backupId=backup_id,
            )
            return self._public_backup(rec)
        except Exception as exc:
            self._set_backup_progress(
                vault_id,
                active=False,
                phase="error",
                error=str(exc)[:240],
            )
            raise
        finally:
            with self._lock:
                self._backup_running.discard(vault_id)

    def run_scheduled_backups(self) -> int:
        """Ejecuta copias semanales automáticas para cada baúl cuya última copia tenga >= 7 días."""
        created = 0
        now_ts = time.time()
        for v in self.store.list_vaults():
            cipher_dir = Path(v["cipherDir"])
            if not cipher_dir.is_dir():
                continue
            if not (self._has_encfs_xml(cipher_dir) or self._has_gocryptfs_conf(cipher_dir)):
                continue
            backups = self.store.list_vault_backups(v["id"])
            last_epoch = _parse_iso_epoch(backups[0]["createdAt"]) if backups else None
            if last_epoch is None or (now_ts - last_epoch) >= WEEKLY_BACKUP_INTERVAL_SEC:
                try:
                    self.create_backup(v["id"], reason="weekly")
                    created += 1
                except Exception:
                    continue
        return created

    def restore_backup(
        self, vault_id: str, backup_id: str, actor: str, actor_role: str
    ) -> dict[str, Any]:
        v = self._find_owned(vault_id, actor)
        if not v:
            raise LookupError("Baúl cifrado no encontrado.")
        b = self.store.get_vault_backup(backup_id)
        if not b or b["vaultId"] != vault_id or b["ownerUsername"] != actor:
            raise LookupError("Copia de seguridad no encontrada.")

        archive_path = Path(b["archivePath"]).resolve()
        if not archive_path.is_file() or not self._is_same_or_inside(archive_path, self.backups_root):
            raise RuntimeError("El archivo de copia de seguridad no está disponible en disco.")

        # Verificar integridad SHA-256 antes de tocar los datos activos
        actual_sha = _sha256_file(archive_path)
        if actual_sha != b["sha256"]:
            raise RuntimeError("Error de integridad: el checksum SHA-256 de la copia no coincide.")

        cipher_dir = Path(v["cipherDir"]).resolve()
        if self._is_mounted(v["mountDir"]):
            ok_u, err_u = self._unmount_dir(v["mountDir"])
            if not ok_u:
                raise RuntimeError(f"Cierra el baúl antes de restaurarlo ({err_u}).")
            with self._lock:
                self._session_keyfiles.pop(vault_id, None)

        tmp_extract = Path(tempfile.mkdtemp(prefix="anodo-restore-"))
        stamp = str(int(time.time()))
        rollback_dir = cipher_dir.parent / f"{cipher_dir.name}.pre-restore-{stamp}"
        try:
            _safe_extract_tar(archive_path, tmp_extract)
            extracted_cipher = tmp_extract / "cipher"
            if not extracted_cipher.is_dir():
                raise RuntimeError("La copia de seguridad está dañada (falta carpeta 'cipher').")

            cipher_dir.parent.mkdir(parents=True, exist_ok=True)
            had_old = cipher_dir.exists()
            if had_old:
                os.rename(cipher_dir, rollback_dir)
            try:
                shutil.move(str(extracted_cipher), str(cipher_dir))
                try:
                    os.chmod(cipher_dir, 0o700)
                except OSError:
                    pass
            except OSError:
                if had_old and rollback_dir.exists() and not cipher_dir.exists():
                    os.rename(rollback_dir, cipher_dir)
                raise

            extracted_env = tmp_extract / "envelope.json"
            if extracted_env.is_file():
                try:
                    env_data = json.loads(extracted_env.read_text(encoding="utf-8"))
                    self._save_envelope(vault_id, env_data)
                    v["keyMode"] = "envelope"
                    v["keyfileFingerprint"] = env_data.get("keyfileFingerprint")
                except ValueError:
                    pass
            elif b["keyMode"] == "legacy":
                v["keyMode"] = "legacy"
                v["keyfileFingerprint"] = None

            if rollback_dir.exists():
                shutil.rmtree(rollback_dir, ignore_errors=True)

            v["engine"] = b["engine"]
            v["lastClosedAt"] = now_iso()
            self.store.upsert_vault(v)

            evt = self.store.add_event(
                "warning",
                "baul",
                actor,
                actor_role,
                f"Baúl restaurado desde copia inmutable: {v['name']}",
                f"Copia restaurada: {b['id']} ({b['createdAt']}). SHA-256 verificado.",
            )
            self.on_event(evt)
            return self._public_view(v)
        finally:
            shutil.rmtree(tmp_extract, ignore_errors=True)

    # ---- Eliminar registro (NO borra datos cifrados ni copias inmutables) ----
    def delete_vault(self, vault_id: str, actor: str, actor_role: str) -> bool:
        v = self._find_owned(vault_id, actor)
        if not v:
            return False
        if self._is_mounted(v["mountDir"]):
            self._unmount_dir(v["mountDir"])
        with self._lock:
            self._last_activity.pop(vault_id, None)
            self._session_keyfiles.pop(vault_id, None)
        self.store.delete_vault(vault_id)
        evt = self.store.add_event(
            "warning",
            "baul",
            actor,
            actor_role,
            f"Registro de baúl eliminado: {v['name']}",
            "Los datos cifrados y las copias de seguridad inmutables se conservan en disco.",
        )
        self.on_event(evt)
        return True
