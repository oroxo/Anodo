import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  FileEntry,
  FileListResponse,
  FileMediaKind,
  FilePreviewResponse,
} from '../src/shared/types.ts';

const MAX_PREVIEW_BYTES = 512 * 1024;
const MAX_EDIT_BYTES = 1024 * 1024;

export interface FileAccessOptions {
  isForbiddenPath?: (absPath: string) => boolean;
}

export class FileAccessError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 403) {
    super(message);
    this.name = 'FileAccessError';
    this.statusCode = statusCode;
  }
}

const IMAGE_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
};

const VIDEO_MIME_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.ogg': 'video/ogg',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
};

const EXTENSION_LANGUAGE_MAP: Record<string, string> = {
  '.ts': 'TypeScript',
  '.mts': 'TypeScript',
  '.cts': 'TypeScript',
  '.tsx': 'TSX',
  '.js': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.jsx': 'JSX',
  '.py': 'Python',
  '.pyw': 'Python',
  '.json': 'JSON',
  '.html': 'HTML',
  '.htm': 'HTML',
  '.css': 'CSS',
  '.scss': 'SCSS',
  '.less': 'CSS',
  '.sh': 'Bash',
  '.bash': 'Bash',
  '.zsh': 'Bash',
  '.sql': 'SQL',
  '.yaml': 'YAML',
  '.yml': 'YAML',
  '.toml': 'TOML',
  '.md': 'Markdown',
  '.markdown': 'Markdown',
  '.ini': 'INI',
  '.cfg': 'INI',
  '.conf': 'INI',
  '.service': 'Systemd',
  '.socket': 'Systemd',
  '.timer': 'Systemd',
  '.env': 'Env',
  '.example': 'Env',
  '.xml': 'XML',
  '.svg': 'XML',
  '.csv': 'CSV',
  '.go': 'Go',
  '.rs': 'Rust',
  '.c': 'C',
  '.h': 'C',
  '.cpp': 'C++',
  '.cc': 'C++',
  '.hpp': 'C++',
  '.java': 'Java',
  '.kt': 'Kotlin',
  '.php': 'PHP',
  '.rb': 'Ruby',
  '.lua': 'Lua',
  '.log': 'Logs',
  '.txt': 'Texto plano',
  '.gitignore': 'Config',
  '.dockerignore': 'Config',
};

export function detectLanguage(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower === 'dockerfile' || lower.startsWith('dockerfile.')) return 'Dockerfile';
  if (lower === 'makefile') return 'Makefile';
  if (lower.startsWith('.env')) return 'Env';
  if (lower === 'nginx.conf') return 'INI';
  const ext = path.extname(lower);
  if (ext && EXTENSION_LANGUAGE_MAP[ext]) return EXTENSION_LANGUAGE_MAP[ext];
  if (lower.endsWith('rc')) return 'Config';
  return 'Texto plano';
}

export function getMediaKind(name: string): FileMediaKind {
  const lower = name.toLowerCase();
  const ext = path.extname(lower);
  if (IMAGE_MIME_TYPES[ext]) return 'image';
  if (VIDEO_MIME_TYPES[ext]) return 'video';
  if (
    EXTENSION_LANGUAGE_MAP[ext] ||
    lower === 'dockerfile' ||
    lower === 'makefile' ||
    lower === 'readme' ||
    lower === 'license' ||
    lower.startsWith('.env') ||
    lower.endsWith('rc')
  ) {
    return 'text';
  }
  return 'other';
}

export function getMimeType(name: string): string {
  const ext = path.extname(name.toLowerCase());
  if (IMAGE_MIME_TYPES[ext]) return IMAGE_MIME_TYPES[ext];
  if (VIDEO_MIME_TYPES[ext]) return VIDEO_MIME_TYPES[ext];
  return 'application/octet-stream';
}

export class FileBrowserService {
  private baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
    if (!fs.existsSync(this.baseDir)) {
      fs.mkdirSync(this.baseDir, { recursive: true });
    }
  }

  getRootDir(): string {
    return this.baseDir;
  }

  private isProtectedInternalPath(absPath: string): boolean {
    const normalizedBase = path.resolve(this.baseDir);
    const rel = path.relative(normalizedBase, absPath);
    if (!rel || rel.startsWith('..')) return false;
    const parts = rel.split(path.sep);
    if (parts[0] === '.anodo') return true;
    const baseName = parts[parts.length - 1] || '';
    if ((baseName === '.env' || baseName.startsWith('.env.')) && baseName !== '.env.example') {
      return true;
    }
    return false;
  }

  private assertAllowed(absPath: string, accessOptions?: FileAccessOptions): void {
    if (this.isProtectedInternalPath(absPath)) {
      throw new FileAccessError(
        'Acceso denegado: archivo interno protegido de configuración o base de datos.',
        403
      );
    }
    if (accessOptions?.isForbiddenPath?.(absPath)) {
      throw new FileAccessError(
        'Acceso denegado: este baúl cifrado pertenece a otro usuario.',
        403
      );
    }
  }

  private resolveSafe(
    relativePath: string,
    verifyRealPath = true,
    accessOptions?: FileAccessOptions
  ): string {
    const cleanRel = (relativePath || '').replace(/\0/g, '').replace(/^\/+/, '');
    const normalizedBase = path.resolve(this.baseDir);
    const candidate = cleanRel ? path.resolve(normalizedBase, cleanRel) : normalizedBase;

    if (candidate !== normalizedBase && !candidate.startsWith(normalizedBase + path.sep)) {
      throw new FileAccessError('Acceso denegado: ruta fuera del directorio permitido.', 403);
    }

    this.assertAllowed(candidate, accessOptions);

    if (verifyRealPath && fs.existsSync(candidate)) {
      const realBase = fs.realpathSync(normalizedBase);
      const realTarget = fs.realpathSync(candidate);
      if (realTarget !== realBase && !realTarget.startsWith(realBase + path.sep)) {
        throw new FileAccessError(
          'Acceso denegado: enlace simbólico fuera del directorio permitido.',
          403
        );
      }
      this.assertAllowed(realTarget, accessOptions);
      return realTarget;
    }

    return candidate;
  }

  private isPreviewable(name: string, sizeBytes: number, mediaKind: FileMediaKind): boolean {
    if (mediaKind === 'image' || mediaKind === 'video') return true;
    if (sizeBytes > MAX_PREVIEW_BYTES * 2) return false;
    if (mediaKind === 'text') return true;
    const ext = path.extname(name.toLowerCase());
    return sizeBytes <= 64 * 1024 && ext === '';
  }

  listDirectory(relativePath = '', accessOptions?: FileAccessOptions): FileListResponse {
    const targetDir = this.resolveSafe(relativePath, true, accessOptions);
    const realBase = fs.realpathSync(this.baseDir);
    const stat = fs.statSync(targetDir);
    if (!stat.isDirectory()) {
      throw new Error('La ruta indicada no es un directorio.');
    }

    const rawEntries = fs.readdirSync(targetDir, { withFileTypes: true });
    const entries: FileEntry[] = [];

    for (const dirent of rawEntries) {
      const fullPath = path.join(targetDir, dirent.name);
      if (this.isProtectedInternalPath(fullPath) || accessOptions?.isForbiddenPath?.(fullPath)) {
        continue;
      }
      try {
        const st = fs.lstatSync(fullPath);
        const rel = path.relative(realBase, fullPath).split(path.sep).join('/');
        const isDir = dirent.isDirectory();
        const mediaKind: FileMediaKind = isDir ? 'other' : getMediaKind(dirent.name);
        const effectiveKind: FileMediaKind =
          !isDir && mediaKind === 'other' && st.size <= 64 * 1024 && path.extname(dirent.name) === ''
            ? 'text'
            : mediaKind;

        entries.push({
          name: dirent.name,
          relativePath: rel,
          isDir,
          sizeBytes: isDir ? 0 : st.size,
          modifiedAt: st.mtime.toISOString(),
          mode: (st.mode & 0o777).toString(8).padStart(3, '0'),
          previewable: !isDir && this.isPreviewable(dirent.name, st.size, mediaKind),
          mediaKind: effectiveKind,
          language: !isDir && effectiveKind === 'text' ? detectLanguage(dirent.name) : undefined,
          mimeType:
            !isDir && (effectiveKind === 'image' || effectiveKind === 'video')
              ? getMimeType(dirent.name)
              : undefined,
        });
      } catch {
        // Skip unreadable entries
      }
    }

    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name, 'es');
    });

    const currentRel = path.relative(realBase, targetDir).split(path.sep).join('/');
    let parentPath: string | null = null;
    if (currentRel) {
      const parent = path.posix.dirname(currentRel);
      parentPath = parent === '.' ? '' : parent;
    }

    return {
      rootLabel: path.basename(realBase) || '/',
      currentPath: currentRel,
      parentPath,
      entries,
    };
  }

  previewFile(relativePath: string, accessOptions?: FileAccessOptions): FilePreviewResponse {
    const fullPath = this.resolveSafe(relativePath, true, accessOptions);
    const realBase = fs.realpathSync(this.baseDir);
    const st = fs.statSync(fullPath);
    if (st.isDirectory()) {
      throw new Error('No se puede previsualizar un directorio.');
    }

    const readLen = Math.min(st.size, MAX_PREVIEW_BYTES);
    const fd = fs.openSync(fullPath, 'r');
    const buffer = Buffer.alloc(readLen);
    try {
      fs.readSync(fd, buffer, 0, readLen, 0);
    } finally {
      fs.closeSync(fd);
    }

    if (buffer.includes(0)) {
      throw new Error('El archivo parece binario. Descárgalo para inspeccionarlo.');
    }

    const name = path.basename(fullPath);
    const truncated = st.size > MAX_PREVIEW_BYTES;
    return {
      name,
      relativePath: path.relative(realBase, fullPath).split(path.sep).join('/'),
      sizeBytes: st.size,
      modifiedAt: st.mtime.toISOString(),
      truncated,
      content: buffer.toString('utf8'),
      language: detectLanguage(name),
      editable: !truncated && st.size <= MAX_EDIT_BYTES,
    };
  }

  saveFile(
    relativePath: string,
    content: string,
    accessOptions?: FileAccessOptions
  ): FilePreviewResponse {
    if (typeof content !== 'string') {
      throw new Error('Contenido de archivo inválido.');
    }
    if (content.includes('\0')) {
      throw new Error('El editor solo admite archivos de texto UTF-8 sin bytes binarios.');
    }
    const byteLength = Buffer.byteLength(content, 'utf8');
    if (byteLength > MAX_EDIT_BYTES) {
      throw new Error('El archivo supera el límite de edición de 1 MB.');
    }

    const fullPath = this.resolveSafe(relativePath, true, accessOptions);
    if (!fs.existsSync(fullPath)) {
      throw new Error('El archivo no existe.');
    }
    const st = fs.statSync(fullPath);
    if (st.isDirectory()) {
      throw new Error('No se puede guardar texto sobre un directorio.');
    }

    // Atomic replacement preserving existing file permissions
    const dir = path.dirname(fullPath);
    const tmpPath = path.join(dir, `.anodo-edit-${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: st.mode & 0o777 });
      fs.renameSync(tmpPath, fullPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }

    const updated = fs.statSync(fullPath);
    const realBase = fs.realpathSync(this.baseDir);
    const name = path.basename(fullPath);
    return {
      name,
      relativePath: path.relative(realBase, fullPath).split(path.sep).join('/'),
      sizeBytes: updated.size,
      modifiedAt: updated.mtime.toISOString(),
      truncated: updated.size > MAX_PREVIEW_BYTES,
      content,
      language: detectLanguage(name),
      editable: updated.size <= MAX_PREVIEW_BYTES,
    };
  }

  getMediaInfo(
    relativePath: string,
    accessOptions?: FileAccessOptions
  ): {
    fullPath: string;
    name: string;
    sizeBytes: number;
    mimeType: string;
    mediaKind: FileMediaKind;
  } {
    const fullPath = this.resolveSafe(relativePath, true, accessOptions);
    const st = fs.statSync(fullPath);
    if (st.isDirectory()) {
      throw new Error('La ruta indicada es un directorio.');
    }
    const name = path.basename(fullPath);
    const mediaKind = getMediaKind(name);
    if (mediaKind !== 'image' && mediaKind !== 'video') {
      throw new Error('Este archivo no es una imagen ni un video compatible.');
    }
    return {
      fullPath,
      name,
      sizeBytes: st.size,
      mimeType: getMimeType(name),
      mediaKind,
    };
  }

  getDownloadPath(
    relativePath: string,
    accessOptions?: FileAccessOptions
  ): { fullPath: string; name: string } {
    const fullPath = this.resolveSafe(relativePath, true, accessOptions);
    const st = fs.statSync(fullPath);
    if (st.isDirectory()) {
      throw new Error('No es posible descargar un directorio completo.');
    }
    return { fullPath, name: path.basename(fullPath) };
  }

  createDirectory(
    parentRelativePath: string,
    name: string,
    accessOptions?: FileAccessOptions
  ): void {
    const cleanName = name.trim();
    if (!cleanName || cleanName.includes('/') || cleanName.includes('\\') || cleanName === '.' || cleanName === '..') {
      throw new Error('Nombre de carpeta inválido.');
    }
    const parentFull = this.resolveSafe(parentRelativePath, true, accessOptions);
    const targetFull = this.resolveSafe(
      path.join(path.relative(fs.realpathSync(this.baseDir), parentFull), cleanName),
      false,
      accessOptions
    );
    if (fs.existsSync(targetFull)) {
      throw new Error('Ya existe un archivo o carpeta con ese nombre.');
    }
    fs.mkdirSync(targetFull, { recursive: false });
  }

  renameEntry(
    relativePath: string,
    newName: string,
    accessOptions?: FileAccessOptions
  ): { relativePath: string; name: string } {
    const cleanName = newName.trim();
    if (
      !cleanName ||
      cleanName.includes('/') ||
      cleanName.includes('\\') ||
      cleanName.includes('\0') ||
      cleanName === '.' ||
      cleanName === '..'
    ) {
      throw new Error('Nombre inválido.');
    }
    const sourceFull = this.resolveSafe(relativePath, true, accessOptions);
    const realBase = fs.realpathSync(this.baseDir);
    if (sourceFull === realBase) {
      throw new Error('No es posible renombrar el directorio raíz.');
    }
    const parentFull = path.dirname(sourceFull);
    const targetRel = path.relative(realBase, path.join(parentFull, cleanName));
    const targetFull = this.resolveSafe(targetRel, false, accessOptions);
    if (fs.existsSync(targetFull)) {
      throw new Error('Ya existe un archivo o carpeta con ese nombre.');
    }
    fs.renameSync(sourceFull, targetFull);
    return {
      relativePath: path.relative(realBase, targetFull).split(path.sep).join('/'),
      name: cleanName,
    };
  }

  deleteEntry(relativePath: string, accessOptions?: FileAccessOptions): void {
    const fullPath = this.resolveSafe(relativePath, true, accessOptions);
    const realBase = fs.realpathSync(this.baseDir);
    if (fullPath === realBase) {
      throw new Error('No es posible eliminar el directorio raíz.');
    }
    const st = fs.lstatSync(fullPath);
    if (st.isDirectory()) {
      fs.rmdirSync(fullPath);
    } else {
      fs.unlinkSync(fullPath);
    }
  }
}
