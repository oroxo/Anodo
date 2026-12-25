"""Explorador, editor y transmisor seguro de archivos con soporte de rutas absolutas y home del usuario."""

from __future__ import annotations

import os
import pwd
import shutil
import stat
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

MAX_PREVIEW_BYTES = 256 * 1024
MAX_EDIT_BYTES = 1024 * 1024
MAX_UPLOAD_BYTES = 200 * 1024 * 1024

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

LANGUAGE_MAP: dict[str, str] = {
    ".ts": "typescript",
    ".tsx": "typescript",
    ".js": "javascript",
    ".jsx": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".py": "python",
    ".json": "json",
    ".html": "html",
    ".htm": "html",
    ".css": "css",
    ".scss": "css",
    ".sh": "bash",
    ".bash": "bash",
    ".zsh": "bash",
    ".yml": "yaml",
    ".yaml": "yaml",
    ".toml": "toml",
    ".ini": "ini",
    ".cfg": "ini",
    ".conf": "ini",
    ".sql": "sql",
    ".md": "markdown",
    ".xml": "xml",
    ".svg": "xml",
    ".rs": "rust",
    ".go": "go",
    ".c": "c",
    ".h": "c",
    ".cpp": "cpp",
    ".hpp": "cpp",
    ".java": "java",
    ".php": "php",
    ".rb": "ruby",
    ".txt": "text",
    ".log": "text",
}

IMAGE_MIMES: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
    ".avif": "image/avif",
}

VIDEO_MIMES: dict[str, str] = {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".ogg": "video/ogg",
    ".ogv": "video/ogg",
    ".mov": "video/quicktime",
    ".m4v": "video/mp4",
    ".mkv": "video/x-matroska",
}


class FileAccessError(Exception):
    def __init__(self, message: str, status_code: int = 403) -> None:
        super().__init__(message)
        self.status_code = status_code


def _detect_media_kind(name: str) -> str:
    ext = Path(name.lower()).suffix
    if ext in IMAGE_MIMES:
        return "image"
    if ext in VIDEO_MIMES:
        return "video"
    if ext in LANGUAGE_MAP or name.lower() in ("dockerfile", "makefile", ".env.example", ".gitignore"):
        return "text"
    return "other"


def _detect_language(name: str) -> str:
    low = name.lower()
    if low in ("dockerfile", "makefile"):
        return "bash"
    return LANGUAGE_MAP.get(Path(low).suffix, "text")


def _get_mime(name: str) -> str:
    ext = Path(name.lower()).suffix
    return IMAGE_MIMES.get(ext) or VIDEO_MIMES.get(ext) or "application/octet-stream"


def get_user_home_dir(username: str | None, fallback_dir: Path) -> Path:
    if username:
        try:
            home = Path(pwd.getpwnam(username).pw_dir)
            if home.is_dir() and os.access(home, os.R_OK | os.X_OK):
                return home.resolve()
        except (KeyError, OSError):
            pass
    return fallback_dir.resolve()


class FileBrowserService:
    def __init__(self, base_dir: str | Path) -> None:
        self.base_dir = Path(base_dir).resolve()
        self.base_dir.mkdir(parents=True, exist_ok=True)

    def get_home_dir(self, username: str | None) -> str:
        return get_user_home_dir(username, self.base_dir).as_posix()

    def _is_protected_internal(self, abs_path: Path) -> bool:
        try:
            rel = abs_path.relative_to(self.base_dir)
        except ValueError:
            return False
        parts = rel.parts
        if not parts:
            return False
        if parts[0] == ".anodo":
            return True
        name = parts[-1]
        if (name == ".env" or name.startswith(".env.")) and name != ".env.example":
            return True
        return False

    def _assert_allowed(
        self, abs_path: Path, is_forbidden: Callable[[Path], bool] | None = None
    ) -> None:
        if self._is_protected_internal(abs_path):
            raise FileAccessError(
                "Acceso denegado: archivo interno protegido de configuración o base de datos.",
                403,
            )
        if is_forbidden and is_forbidden(abs_path):
            raise FileAccessError(
                "Acceso denegado: este baúl cifrado pertenece a otro usuario.",
                403,
            )

    def _resolve_target(
        self,
        raw_path: str,
        *,
        username: str | None = None,
        default_to_home: bool = False,
        verify_real: bool = True,
        is_forbidden: Callable[[Path], bool] | None = None,
    ) -> Path:
        if "\x00" in (raw_path or ""):
            raise FileAccessError("Ruta inválida.", 400)
        clean = (raw_path or "").strip()
        home_dir = get_user_home_dir(username, self.base_dir)

        if not clean:
            candidate = home_dir if default_to_home else self.base_dir
        elif clean == "~":
            candidate = home_dir
        elif clean.startswith("~/"):
            candidate = Path(os.path.normpath(str(home_dir / clean[2:])))
        elif clean.startswith("/"):
            candidate = Path(os.path.normpath(clean))
        else:
            # Backward-compatible relative path resolved inside base_dir
            candidate = (self.base_dir / clean).resolve()
            if candidate != self.base_dir and not str(candidate).startswith(str(self.base_dir) + os.sep):
                raise FileAccessError("Acceso denegado: ruta fuera del directorio permitido.", 403)

        self._assert_allowed(candidate, is_forbidden)

        if verify_real and candidate.exists():
            real_target = candidate.resolve()
            self._assert_allowed(real_target, is_forbidden)
            return real_target
        return candidate

    def _format_path(self, target: Path) -> str:
        return target.as_posix()

    def list_directory(
        self,
        target_path: str = "",
        is_forbidden: Callable[[Path], bool] | None = None,
        *,
        username: str | None = None,
        default_to_home: bool = False,
    ) -> dict[str, Any]:
        target_dir = self._resolve_target(
            target_path,
            username=username,
            default_to_home=default_to_home,
            is_forbidden=is_forbidden,
        )
        if not target_dir.exists():
            raise FileAccessError("La carpeta indicada no existe.", 404)
        if not target_dir.is_dir():
            raise FileAccessError("La ruta indicada no es un directorio.", 400)

        entries: list[dict[str, Any]] = []
        try:
            iterator = list(target_dir.iterdir())
        except PermissionError:
            raise FileAccessError("Permiso denegado para leer este directorio.", 403)
        except OSError as exc:
            raise FileAccessError(f"No se pudo leer el directorio: {exc}", 400)

        for entry in iterator:
            if self._is_protected_internal(entry) or (is_forbidden and is_forbidden(entry)):
                continue
            try:
                st = entry.lstat()
                is_dir = stat.S_ISDIR(st.st_mode)
                # Follow symlink metadata for directories so symlinks to folders open cleanly
                if stat.S_ISLNK(st.st_mode):
                    try:
                        tgt_st = entry.stat()
                        is_dir = stat.S_ISDIR(tgt_st.st_mode)
                    except OSError:
                        pass
                full_str = self._format_path(entry)
                media_kind = "other" if is_dir else _detect_media_kind(entry.name)
                if not is_dir and media_kind == "other" and st.st_size <= 64 * 1024 and entry.suffix == "":
                    media_kind = "text"
                previewable = not is_dir and (
                    media_kind in ("image", "video")
                    or (media_kind == "text" and st.st_size <= MAX_PREVIEW_BYTES * 2)
                )
                entries.append(
                    {
                        "name": entry.name,
                        "relativePath": full_str,
                        "isDir": is_dir,
                        "sizeBytes": 0 if is_dir else st.st_size,
                        "modifiedAt": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc)
                        .isoformat()
                        .replace("+00:00", "Z"),
                        "mode": f"{stat.S_IMODE(st.st_mode):03o}",
                        "previewable": previewable,
                        "mediaKind": media_kind,
                        "language": _detect_language(entry.name) if not is_dir and media_kind == "text" else None,
                        "mimeType": _get_mime(entry.name) if not is_dir and media_kind in ("image", "video") else None,
                    }
                )
            except OSError:
                continue

        entries.sort(key=lambda e: (not e["isDir"], e["name"].lower()))
        cur_str = self._format_path(target_dir)
        parent_path: str | None = None
        if cur_str != "/":
            parent_path = target_dir.parent.as_posix()

        home_dir = self.get_home_dir(username)
        return {
            "rootLabel": "/",
            "currentPath": cur_str,
            "absolutePath": cur_str,
            "homeDir": home_dir,
            "parentPath": parent_path,
            "entries": entries,
        }

    def preview_file(
        self,
        target_path: str,
        is_forbidden: Callable[[Path], bool] | None = None,
        *,
        username: str | None = None,
    ) -> dict[str, Any]:
        full = self._resolve_target(target_path, username=username, is_forbidden=is_forbidden)
        if not full.is_file():
            raise FileAccessError("No se puede previsualizar un directorio o ruta inexistente.", 400)
        try:
            st = full.stat()
            with open(full, "rb") as f:
                buf = f.read(MAX_PREVIEW_BYTES)
        except PermissionError:
            raise FileAccessError("Permiso denegado para leer este archivo.", 403)
        if b"\x00" in buf:
            raise FileAccessError("El archivo parece binario. Descárgalo para inspeccionarlo.", 400)
        truncated = st.st_size > MAX_PREVIEW_BYTES
        return {
            "name": full.name,
            "relativePath": self._format_path(full),
            "sizeBytes": st.st_size,
            "modifiedAt": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc)
            .isoformat()
            .replace("+00:00", "Z"),
            "truncated": truncated,
            "content": buf.decode("utf-8", errors="replace"),
            "language": _detect_language(full.name),
            "editable": not truncated and st.st_size <= MAX_EDIT_BYTES,
        }

    def save_file(
        self,
        target_path: str,
        content: str,
        is_forbidden: Callable[[Path], bool] | None = None,
        *,
        username: str | None = None,
    ) -> dict[str, Any]:
        if len(content.encode("utf-8")) > MAX_EDIT_BYTES:
            raise FileAccessError("El archivo supera el límite máximo editable (1 MB).", 400)
        full = self._resolve_target(target_path, username=username, is_forbidden=is_forbidden)
        if full == Path("/") or full.is_dir():
            raise FileAccessError("Ruta inválida para guardar archivo.", 400)
        try:
            full.parent.mkdir(parents=True, exist_ok=True)
            full.write_text(content, encoding="utf-8")
        except PermissionError:
            raise FileAccessError("Permiso denegado para guardar este archivo.", 403)
        return self.preview_file(self._format_path(full), is_forbidden=is_forbidden, username=username)

    def get_media_info(
        self,
        target_path: str,
        is_forbidden: Callable[[Path], bool] | None = None,
        *,
        username: str | None = None,
    ) -> dict[str, Any]:
        full = self._resolve_target(target_path, username=username, is_forbidden=is_forbidden)
        if not full.is_file():
            raise FileAccessError("Archivo multimedia no encontrado.", 404)
        kind = _detect_media_kind(full.name)
        if kind not in ("image", "video"):
            raise FileAccessError("Tipo de archivo no multimedia.", 400)
        return {
            "fullPath": full,
            "name": full.name,
            "mimeType": _get_mime(full.name),
            "sizeBytes": full.stat().st_size,
            "mediaKind": kind,
        }

    def get_download_path(
        self,
        target_path: str,
        is_forbidden: Callable[[Path], bool] | None = None,
        *,
        username: str | None = None,
    ) -> tuple[Path, str]:
        full = self._resolve_target(target_path, username=username, is_forbidden=is_forbidden)
        if not full.is_file():
            raise FileAccessError("Archivo no encontrado.", 404)
        return full, full.name

    def create_directory(
        self,
        parent_path: str,
        name: str,
        is_forbidden: Callable[[Path], bool] | None = None,
        *,
        username: str | None = None,
    ) -> None:
        clean = name.strip()
        if not clean or "/" in clean or "\\" in clean or "\x00" in clean or clean in (".", ".."):
            raise FileAccessError("Nombre de carpeta inválido.", 400)
        parent = self._resolve_target(
            parent_path,
            username=username,
            default_to_home=True,
            is_forbidden=is_forbidden,
        )
        target = parent / clean
        self._assert_allowed(target, is_forbidden)
        try:
            target.mkdir(exist_ok=False)
        except PermissionError:
            raise FileAccessError("Permiso denegado para crear carpeta aquí.", 403)

    def prepare_upload_target(
        self,
        dir_path: str,
        raw_name: str,
        is_forbidden: Callable[[Path], bool] | None = None,
        *,
        username: str | None = None,
    ) -> tuple[Path, Path, Path, str, int]:
        import secrets

        clean = (raw_name or "").strip()
        if (
            not clean
            or "/" in clean
            or "\\" in clean
            or "\x00" in clean
            or clean in (".", "..")
            or len(clean.encode("utf-8")) > 255
        ):
            raise FileAccessError("Nombre de archivo inválido.", 400)

        target_dir = self._resolve_target(
            dir_path,
            username=username,
            default_to_home=True,
            is_forbidden=is_forbidden,
        )
        if not target_dir.exists() or not target_dir.is_dir():
            raise FileAccessError("La carpeta de destino no existe.", 404)

        target_full = Path(os.path.normpath(str(target_dir / clean)))
        base_prefix = "/" if target_dir.as_posix() == "/" else target_dir.as_posix() + os.sep
        if not target_full.as_posix().startswith(base_prefix):
            raise FileAccessError("Acceso denegado: destino fuera de la carpeta.", 403)
        self._assert_allowed(target_full, is_forbidden)

        mode = 0o644
        if target_full.exists() or target_full.is_symlink():
            lst = target_full.lstat()
            if stat.S_ISLNK(lst.st_mode):
                raise FileAccessError("No se puede sobrescribir un enlace simbólico.", 400)
            if stat.S_ISDIR(lst.st_mode):
                raise FileAccessError("Ya existe una carpeta con ese nombre.", 409)
            mode = stat.S_IMODE(lst.st_mode)

        tmp_path = target_dir / f".anodo-upload-{secrets.token_hex(8)}.tmp"
        return target_dir, target_full, tmp_path, clean, mode

    def delete_entry(
        self,
        target_path: str,
        is_forbidden: Callable[[Path], bool] | None = None,
        *,
        username: str | None = None,
    ) -> None:
        if not target_path or not target_path.strip():
            raise FileAccessError("No se puede eliminar la raíz.", 400)
        full = self._resolve_target(target_path, username=username, is_forbidden=is_forbidden)
        if full.as_posix() in _PROTECTED_SYSTEM_DIRS or full == self.base_dir:
            raise FileAccessError("No se puede eliminar un directorio protegido del sistema.", 403)
        try:
            if full.is_dir() and not full.is_symlink():
                shutil.rmtree(full)
            else:
                full.unlink()
        except PermissionError:
            raise FileAccessError("Permiso denegado para eliminar este elemento.", 403)

    def rename_entry(
        self,
        target_path: str,
        new_name: str,
        is_forbidden: Callable[[Path], bool] | None = None,
        *,
        username: str | None = None,
    ) -> dict[str, Any]:
        clean = new_name.strip()
        if not clean or "/" in clean or "\\" in clean or "\x00" in clean or clean in (".", ".."):
            raise FileAccessError("Nombre inválido.", 400)
        src = self._resolve_target(target_path, username=username, is_forbidden=is_forbidden)
        if src.as_posix() in _PROTECTED_SYSTEM_DIRS or src == self.base_dir:
            raise FileAccessError("No se puede renombrar un directorio protegido del sistema.", 403)
        dst = src.parent / clean
        self._assert_allowed(dst, is_forbidden)
        if dst.exists():
            raise FileAccessError("Ya existe un archivo o carpeta con ese nombre.", 409)
        try:
            src.rename(dst)
        except PermissionError:
            raise FileAccessError("Permiso denegado para renombrar este elemento.", 403)
        st = dst.lstat()
        is_dir = stat.S_ISDIR(st.st_mode)
        return {
            "name": dst.name,
            "relativePath": self._format_path(dst),
            "isDir": is_dir,
            "sizeBytes": 0 if is_dir else st.st_size,
            "modifiedAt": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc)
            .isoformat()
            .replace("+00:00", "Z"),
            "mode": f"{stat.S_IMODE(st.st_mode):03o}",
            "previewable": not is_dir and _detect_media_kind(dst.name) in ("text", "image", "video"),
            "mediaKind": "other" if is_dir else _detect_media_kind(dst.name),
        }
