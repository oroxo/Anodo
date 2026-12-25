"""Explorador, editor y transmisor seguro de archivos con soporte de rutas absolutas y home del usuario."""

from __future__ import annotations

import os
import pwd
import secrets
import shutil
import stat
import tarfile
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

MAX_PREVIEW_BYTES = 256 * 1024
MAX_EDIT_BYTES = 1024 * 1024
MAX_UPLOAD_BYTES = 200 * 1024 * 1024
MAX_ARCHIVE_ENTRIES = 10_000
MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024  # 1 GB

ARCHIVE_EXTENSIONS: tuple[tuple[str, str], ...] = (
    (".tar.gz", "tar.gz"),
    (".tgz", "tar.gz"),
    (".tar.bz2", "tar.bz2"),
    (".tbz2", "tar.bz2"),
    (".tar.xz", "tar.xz"),
    (".txz", "tar.xz"),
    (".tar", "tar"),
    (".zip", "zip"),
)

COMPRESS_FORMATS: dict[str, str] = {
    "zip": ".zip",
    "tar": ".tar",
    "tar.gz": ".tar.gz",
    "tgz": ".tar.gz",
}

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


def detect_archive_format(name: str) -> str | None:
    low = (name or "").lower()
    for ext, fmt in ARCHIVE_EXTENSIONS:
        if low.endswith(ext):
            return fmt
    return None


def strip_archive_extension(name: str) -> str:
    low = (name or "").lower()
    for ext, _fmt in ARCHIVE_EXTENSIONS:
        if low.endswith(ext) and len(name) > len(ext):
            return name[: -len(ext)]
    return f"{name}_extracted"


def _detect_media_kind(name: str) -> str:
    ext = Path(name.lower()).suffix
    if ext in IMAGE_MIMES:
        return "image"
    if ext in VIDEO_MIMES:
        return "video"
    if detect_archive_format(name):
        return "archive"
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
                        "archiveFormat": detect_archive_format(entry.name) if not is_dir and media_kind == "archive" else None,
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

    def _validate_archive_member_path(self, raw_member: str) -> Path | None:
        normalized = (raw_member or "").replace("\\", "/")
        if not normalized or "\x00" in normalized:
            raise FileAccessError("El archivo comprimido contiene una ruta inválida.", 400)
        if normalized.startswith("/") or (len(normalized) >= 2 and normalized[1] == ":"):
            raise FileAccessError("El archivo comprimido contiene rutas absolutas no permitidas.", 400)
        parts: list[str] = []
        for part in normalized.split("/"):
            if part in ("", "."):
                continue
            if part == "..":
                raise FileAccessError("El archivo comprimido contiene rutas peligrosas ('..').", 400)
            parts.append(part)
        if not parts:
            return None
        return Path(*parts)

    def _safe_dest_path(
        self,
        dest_dir: Path,
        rel_member: Path,
        is_forbidden: Callable[[Path], bool] | None = None,
    ) -> Path:
        base_str = dest_dir.resolve().as_posix()
        base_prefix = "/" if base_str == "/" else base_str + os.sep
        candidate = Path(os.path.normpath(str(dest_dir / rel_member)))
        if not candidate.as_posix().startswith(base_prefix):
            raise FileAccessError("Intento de extracción fuera del directorio destino.", 400)
        self._assert_allowed(candidate, is_forbidden)
        if candidate.exists():
            real_cand = candidate.resolve()
            if not real_cand.as_posix().startswith(base_prefix):
                raise FileAccessError("Intento de extracción fuera del directorio destino.", 400)
            self._assert_allowed(real_cand, is_forbidden)
        return candidate

    def compress_entries(
        self,
        raw_paths: list[str],
        archive_format: str = "zip",
        archive_name: str = "",
        dest_dir_raw: str = "",
        is_forbidden: Callable[[Path], bool] | None = None,
        *,
        username: str | None = None,
    ) -> dict[str, Any]:
        if not isinstance(raw_paths, list) or len(raw_paths) == 0:
            raise FileAccessError("Selecciona al menos un archivo o carpeta para comprimir.", 400)
        fmt_key = (archive_format or "zip").strip().lower()
        if fmt_key not in COMPRESS_FORMATS:
            raise FileAccessError("Formato inválido. Usa zip, tar o tar.gz.", 400)
        ext = COMPRESS_FORMATS[fmt_key]
        canonical_fmt = "tar.gz" if fmt_key == "tgz" else fmt_key

        sources: list[Path] = []
        seen_src: set[str] = set()
        for rp in raw_paths:
            if not isinstance(rp, str) or not rp.strip():
                continue
            resolved = self._resolve_target(rp, username=username, is_forbidden=is_forbidden)
            if not resolved.exists():
                raise FileAccessError(f"No se encontró: {Path(rp).name}", 404)
            if resolved.as_posix() in _PROTECTED_SYSTEM_DIRS:
                raise FileAccessError("No se puede comprimir un directorio protegido del sistema.", 403)
            key = resolved.as_posix()
            if key not in seen_src:
                seen_src.add(key)
                sources.append(resolved)

        if not sources:
            raise FileAccessError("No hay rutas válidas para comprimir.", 400)

        if dest_dir_raw and dest_dir_raw.strip():
            dest_dir = self._resolve_target(
                dest_dir_raw,
                username=username,
                default_to_home=True,
                is_forbidden=is_forbidden,
            )
        else:
            dest_dir = sources[0].parent

        if not dest_dir.exists() or not dest_dir.is_dir():
            raise FileAccessError("La carpeta de destino no existe.", 404)

        raw_name = (archive_name or "").strip()
        if not raw_name:
            base_label = sources[0].name if len(sources) == 1 else (dest_dir.name or "archivo")
            raw_name = f"{base_label}{ext}"
        if "/" in raw_name or "\\" in raw_name or "\x00" in raw_name or raw_name in (".", ".."):
            raise FileAccessError("Nombre de archivo comprimido inválido.", 400)

        # Ensure matching extension
        low_name = raw_name.lower()
        if not low_name.endswith(ext):
            for known_ext, _ in ARCHIVE_EXTENSIONS:
                if low_name.endswith(known_ext):
                    raw_name = raw_name[: -len(known_ext)]
                    break
            raw_name = f"{raw_name}{ext}"

        if len(raw_name.encode("utf-8")) > 255:
            raise FileAccessError("El nombre del archivo comprimido es demasiado largo.", 400)

        output_path = Path(os.path.normpath(str(dest_dir / raw_name)))
        self._assert_allowed(output_path, is_forbidden)
        if output_path.exists() or output_path.is_symlink():
            raise FileAccessError("Ya existe un archivo o carpeta con ese nombre.", 409)

        tmp_path = dest_dir / f".anodo-archive-{secrets.token_hex(8)}.tmp"
        entry_count = 0
        total_bytes = 0

        def _iter_source_items(src: Path) -> list[tuple[Path, str]]:
            nonlocal entry_count, total_bytes
            items: list[tuple[Path, str]] = []
            if src.is_file() and not src.is_symlink():
                st = src.stat()
                entry_count += 1
                total_bytes += st.st_size
                if entry_count > MAX_ARCHIVE_ENTRIES:
                    raise FileAccessError(f"Supera el límite de {MAX_ARCHIVE_ENTRIES} elementos.", 400)
                if total_bytes > MAX_ARCHIVE_BYTES:
                    raise FileAccessError("Supera el tamaño máximo permitido para comprimir (1 GB).", 400)
                items.append((src, src.name))
                return items

            if src.is_dir() and not src.is_symlink():
                items.append((src, src.name))
                entry_count += 1
                for root, dirs, files in os.walk(src, followlinks=False):
                    root_path = Path(root)
                    dirs[:] = [
                        d
                        for d in sorted(dirs)
                        if not (root_path / d).is_symlink()
                        and not self._is_protected_internal(root_path / d)
                        and not (is_forbidden and is_forbidden(root_path / d))
                    ]
                    rel_root = root_path.relative_to(src.parent).as_posix()
                    if root_path != src:
                        entry_count += 1
                        if entry_count > MAX_ARCHIVE_ENTRIES:
                            raise FileAccessError(f"Supera el límite de {MAX_ARCHIVE_ENTRIES} elementos.", 400)
                        items.append((root_path, rel_root))
                    for fname in sorted(files):
                        fpath = root_path / fname
                        if (
                            fpath.is_symlink()
                            or self._is_protected_internal(fpath)
                            or (is_forbidden and is_forbidden(fpath))
                            or fpath == tmp_path
                        ):
                            continue
                        try:
                            st = fpath.lstat()
                            if not stat.S_ISREG(st.st_mode):
                                continue
                            entry_count += 1
                            total_bytes += st.st_size
                        except OSError:
                            continue
                        if entry_count > MAX_ARCHIVE_ENTRIES:
                            raise FileAccessError(f"Supera el límite de {MAX_ARCHIVE_ENTRIES} elementos.", 400)
                        if total_bytes > MAX_ARCHIVE_BYTES:
                            raise FileAccessError("Supera el tamaño máximo permitido para comprimir (1 GB).", 400)
                        items.append((fpath, fpath.relative_to(src.parent).as_posix()))
            return items

        all_items: list[tuple[Path, str]] = []
        used_arcnames: set[str] = set()
        for src in sources:
            for item_path, arcname in _iter_source_items(src):
                final_arc = arcname
                if final_arc in used_arcnames and item_path.is_file():
                    p = Path(arcname)
                    idx = 1
                    while final_arc in used_arcnames:
                        final_arc = str(p.with_name(f"{p.stem}_{idx}{p.suffix}"))
                        idx += 1
                used_arcnames.add(final_arc)
                all_items.append((item_path, final_arc))

        if not all_items:
            raise FileAccessError("No se encontraron archivos regulares para comprimir.", 400)

        try:
            if canonical_fmt == "zip":
                with zipfile.ZipFile(tmp_path, mode="w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
                    for item_path, arcname in all_items:
                        if item_path.is_dir():
                            zf.writestr(arcname.rstrip("/") + "/", b"")
                        else:
                            zf.write(item_path, arcname=arcname)
            else:
                mode = "w:gz" if canonical_fmt == "tar.gz" else "w"
                with tarfile.open(tmp_path, mode=mode) as tf:
                    for item_path, arcname in all_items:
                        tf.add(item_path, arcname=arcname, recursive=False)
            os.replace(str(tmp_path), str(output_path))
        except PermissionError:
            tmp_path.unlink(missing_ok=True)
            raise FileAccessError("Permiso denegado para crear el archivo comprimido aquí.", 403)
        except Exception as exc:
            tmp_path.unlink(missing_ok=True)
            if isinstance(exc, FileAccessError):
                raise
            raise FileAccessError(f"No se pudo comprimir: {exc}", 500)

        size_bytes = output_path.stat().st_size
        return {
            "name": output_path.name,
            "relativePath": self._format_path(output_path),
            "sizeBytes": size_bytes,
            "entryCount": len(all_items),
            "format": canonical_fmt,
            "destDir": self._format_path(dest_dir),
        }

    def extract_archive(
        self,
        archive_path_raw: str,
        *,
        create_subfolder: bool = False,
        dest_dir_raw: str = "",
        is_forbidden: Callable[[Path], bool] | None = None,
        username: str | None = None,
    ) -> dict[str, Any]:
        archive_path = self._resolve_target(archive_path_raw, username=username, is_forbidden=is_forbidden)
        if not archive_path.is_file():
            raise FileAccessError("El archivo comprimido no existe.", 404)
        fmt = detect_archive_format(archive_path.name)
        if not fmt:
            raise FileAccessError(
                "Formato no soportado. Admite .zip, .tar, .tar.gz, .tgz, .tar.bz2 y .tar.xz.",
                400,
            )

        if dest_dir_raw and dest_dir_raw.strip():
            base_dest = self._resolve_target(
                dest_dir_raw,
                username=username,
                default_to_home=True,
                is_forbidden=is_forbidden,
            )
        else:
            base_dest = archive_path.parent

        if not base_dest.exists() or not base_dest.is_dir():
            raise FileAccessError("La carpeta de destino no existe.", 404)

        if create_subfolder:
            stem = strip_archive_extension(archive_path.name)
            dest_dir = base_dest / stem
            counter = 1
            while dest_dir.exists() or dest_dir.is_symlink():
                dest_dir = base_dest / f"{stem} ({counter})"
                counter += 1
            self._assert_allowed(dest_dir, is_forbidden)
            try:
                dest_dir.mkdir(parents=True, exist_ok=False)
            except PermissionError:
                raise FileAccessError("Permiso denegado para crear carpeta de destino.", 403)
        else:
            dest_dir = base_dest

        extracted_count = 0
        total_bytes = 0

        try:
            if fmt == "zip":
                with zipfile.ZipFile(archive_path, mode="r") as zf:
                    infos = zf.infolist()
                    if len(infos) > MAX_ARCHIVE_ENTRIES:
                        raise FileAccessError(
                            f"El archivo supera el límite de {MAX_ARCHIVE_ENTRIES} entradas.", 400
                        )
                    for info in infos:
                        rel = self._validate_archive_member_path(info.filename)
                        if rel is None:
                            continue
                        unix_mode = info.external_attr >> 16
                        if stat.S_ISLNK(unix_mode):
                            raise FileAccessError(
                                "El archivo comprimido contiene enlaces simbólicos no permitidos.", 400
                            )
                        total_bytes += info.file_size
                        if total_bytes > MAX_ARCHIVE_BYTES:
                            raise FileAccessError(
                                "El contenido descomprimido supera el límite máximo (1 GB).", 400
                            )
                        target = self._safe_dest_path(dest_dir, rel, is_forbidden)
                        if info.is_dir():
                            target.mkdir(parents=True, exist_ok=True)
                        else:
                            target.parent.mkdir(parents=True, exist_ok=True)
                            with zf.open(info, "r") as src_f, open(target, "wb") as dst_f:
                                shutil.copyfileobj(src_f, dst_f)
                            extracted_count += 1
            else:
                with tarfile.open(archive_path, mode="r:*") as tf:
                    members = tf.getmembers()
                    if len(members) > MAX_ARCHIVE_ENTRIES:
                        raise FileAccessError(
                            f"El archivo supera el límite de {MAX_ARCHIVE_ENTRIES} entradas.", 400
                        )
                    for member in members:
                        rel = self._validate_archive_member_path(member.name)
                        if rel is None:
                            continue
                        if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                            raise FileAccessError(
                                "El archivo tar contiene enlaces o archivos especiales no permitidos.",
                                400,
                            )
                        total_bytes += member.size
                        if total_bytes > MAX_ARCHIVE_BYTES:
                            raise FileAccessError(
                                "El contenido descomprimido supera el límite máximo (1 GB).", 400
                            )
                        target = self._safe_dest_path(dest_dir, rel, is_forbidden)
                        if member.isdir():
                            target.mkdir(parents=True, exist_ok=True)
                        elif member.isfile():
                            target.parent.mkdir(parents=True, exist_ok=True)
                            src_f = tf.extractfile(member)
                            if src_f is not None:
                                with src_f, open(target, "wb") as dst_f:
                                    shutil.copyfileobj(src_f, dst_f)
                                extracted_count += 1
        except FileAccessError:
            raise
        except PermissionError:
            raise FileAccessError("Permiso denegado al descomprimir en esta carpeta.", 403)
        except (zipfile.BadZipFile, tarfile.TarError, EOFError, OSError) as exc:
            raise FileAccessError(f"Archivo comprimido corrupto o inválido: {exc}", 400)

        return {
            "destination": self._format_path(dest_dir),
            "extractedCount": extracted_count,
            "format": fmt,
        }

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
