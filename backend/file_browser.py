"""Explorador, editor y transmisor seguro de archivos con confinamiento estricto."""

from __future__ import annotations

import os
import shutil
import stat
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

MAX_PREVIEW_BYTES = 256 * 1024
MAX_EDIT_BYTES = 1024 * 1024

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
    if low == "dockerfile":
        return "bash"
    if low == "makefile":
        return "bash"
    return LANGUAGE_MAP.get(Path(low).suffix, "text")


def _get_mime(name: str) -> str:
    ext = Path(name.lower()).suffix
    return IMAGE_MIMES.get(ext) or VIDEO_MIMES.get(ext) or "application/octet-stream"


class FileBrowserService:
    def __init__(self, base_dir: str | Path) -> None:
        self.base_dir = Path(base_dir).resolve()
        self.base_dir.mkdir(parents=True, exist_ok=True)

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

    def _resolve_safe(
        self,
        relative_path: str,
        *,
        verify_real: bool = True,
        is_forbidden: Callable[[Path], bool] | None = None,
    ) -> Path:
        clean = (relative_path or "").replace("\x00", "").lstrip("/")
        candidate = (self.base_dir / clean).resolve() if clean else self.base_dir
        if candidate != self.base_dir and not str(candidate).startswith(str(self.base_dir) + os.sep):
            raise FileAccessError("Acceso denegado: ruta fuera del directorio permitido.", 403)
        self._assert_allowed(candidate, is_forbidden)
        if verify_real and candidate.exists():
            real_base = self.base_dir.resolve()
            real_target = candidate.resolve()
            if real_target != real_base and not str(real_target).startswith(str(real_base) + os.sep):
                raise FileAccessError(
                    "Acceso denegado: enlace simbólico fuera del directorio permitido.", 403
                )
            self._assert_allowed(real_target, is_forbidden)
            return real_target
        return candidate

    def list_directory(
        self, relative_path: str = "", is_forbidden: Callable[[Path], bool] | None = None
    ) -> dict[str, Any]:
        target_dir = self._resolve_safe(relative_path, is_forbidden=is_forbidden)
        if not target_dir.is_dir():
            raise FileAccessError("La ruta indicada no es un directorio.", 400)
        entries: list[dict[str, Any]] = []
        for entry in target_dir.iterdir():
            if self._is_protected_internal(entry) or (is_forbidden and is_forbidden(entry)):
                continue
            try:
                st = entry.lstat()
                is_dir = stat.S_ISDIR(st.st_mode)
                rel = entry.relative_to(self.base_dir).as_posix()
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
                        "relativePath": rel,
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
        cur_rel = "" if target_dir == self.base_dir else target_dir.relative_to(self.base_dir).as_posix()
        parent_path: str | None = None
        if cur_rel:
            parent = str(Path(cur_rel).parent)
            parent_path = "" if parent == "." else parent.replace("\\", "/")

        return {
            "rootLabel": self.base_dir.name or "/",
            "currentPath": cur_rel,
            "parentPath": parent_path,
            "entries": entries,
        }

    def preview_file(
        self, relative_path: str, is_forbidden: Callable[[Path], bool] | None = None
    ) -> dict[str, Any]:
        full = self._resolve_safe(relative_path, is_forbidden=is_forbidden)
        if not full.is_file():
            raise FileAccessError("No se puede previsualizar un directorio o ruta inexistente.", 400)
        st = full.stat()
        with open(full, "rb") as f:
            buf = f.read(MAX_PREVIEW_BYTES)
        if b"\x00" in buf:
            raise FileAccessError("El archivo parece binario. Descárgalo para inspeccionarlo.", 400)
        truncated = st.st_size > MAX_PREVIEW_BYTES
        return {
            "name": full.name,
            "relativePath": full.relative_to(self.base_dir).as_posix(),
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
        self, relative_path: str, content: str, is_forbidden: Callable[[Path], bool] | None = None
    ) -> dict[str, Any]:
        if len(content.encode("utf-8")) > MAX_EDIT_BYTES:
            raise FileAccessError("El archivo supera el límite máximo editable (1 MB).", 400)
        full = self._resolve_safe(relative_path, is_forbidden=is_forbidden)
        if full == self.base_dir or full.is_dir():
            raise FileAccessError("Ruta inválida para guardar archivo.", 400)
        full.parent.mkdir(parents=True, exist_ok=True)
        full.write_text(content, encoding="utf-8")
        return self.preview_file(relative_path, is_forbidden=is_forbidden)

    def get_media_info(
        self, relative_path: str, is_forbidden: Callable[[Path], bool] | None = None
    ) -> dict[str, Any]:
        full = self._resolve_safe(relative_path, is_forbidden=is_forbidden)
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
        self, relative_path: str, is_forbidden: Callable[[Path], bool] | None = None
    ) -> tuple[Path, str]:
        full = self._resolve_safe(relative_path, is_forbidden=is_forbidden)
        if not full.is_file():
            raise FileAccessError("Archivo no encontrado.", 404)
        return full, full.name

    def create_directory(
        self, parent_path: str, name: str, is_forbidden: Callable[[Path], bool] | None = None
    ) -> None:
        clean = name.strip()
        if not clean or "/" in clean or "\\" in clean or "\x00" in clean or clean in (".", ".."):
            raise FileAccessError("Nombre de carpeta inválido.", 400)
        parent = self._resolve_safe(parent_path, is_forbidden=is_forbidden)
        target = parent / clean
        self._assert_allowed(target, is_forbidden)
        target.mkdir(exist_ok=False)

    def delete_entry(
        self, relative_path: str, is_forbidden: Callable[[Path], bool] | None = None
    ) -> None:
        if not relative_path:
            raise FileAccessError("No se puede eliminar la raíz.", 400)
        full = self._resolve_safe(relative_path, is_forbidden=is_forbidden)
        if full == self.base_dir:
            raise FileAccessError("No se puede eliminar la raíz.", 400)
        if full.is_dir() and not full.is_symlink():
            shutil.rmtree(full)
        else:
            full.unlink()

    def rename_entry(
        self,
        relative_path: str,
        new_name: str,
        is_forbidden: Callable[[Path], bool] | None = None,
    ) -> dict[str, Any]:
        clean = new_name.strip()
        if not clean or "/" in clean or "\\" in clean or "\x00" in clean or clean in (".", ".."):
            raise FileAccessError("Nombre inválido.", 400)
        src = self._resolve_safe(relative_path, is_forbidden=is_forbidden)
        if src == self.base_dir:
            raise FileAccessError("No se puede renombrar la raíz.", 400)
        dst = src.parent / clean
        self._assert_allowed(dst, is_forbidden)
        if dst.exists():
            raise FileAccessError("Ya existe un archivo o carpeta con ese nombre.", 409)
        src.rename(dst)
        st = dst.lstat()
        is_dir = stat.S_ISDIR(st.st_mode)
        return {
            "name": dst.name,
            "relativePath": dst.relative_to(self.base_dir).as_posix(),
            "isDir": is_dir,
            "sizeBytes": 0 if is_dir else st.st_size,
            "modifiedAt": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc)
            .isoformat()
            .replace("+00:00", "Z"),
            "mode": f"{stat.S_IMODE(st.st_mode):03o}",
            "previewable": not is_dir and _detect_media_kind(dst.name) in ("text", "image", "video"),
            "mediaKind": "other" if is_dir else _detect_media_kind(dst.name),
        }
