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
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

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

const PROTECTED_SYSTEM_DIRS = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/home',
  '/lib',
  '/lib32',
  '/lib64',
  '/opt',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/srv',
  '/sys',
  '/tmp',
  '/usr',
  '/var',
]);

export function getUserHomeDir(username: string | undefined, fallbackDir: string): string {
  if (username) {
    try {
      const raw = fs.readFileSync('/etc/passwd', 'utf8');
      for (const line of raw.split('\n')) {
        if (!line || line.startsWith('#')) continue;
        const parts = line.split(':');
        if (parts.length >= 6 && parts[0] === username && parts[5]) {
          const home = path.resolve(parts[5]);
          if (fs.existsSync(home) && fs.statSync(home).isDirectory()) {
            fs.accessSync(home, fs.constants.R_OK | fs.constants.X_OK);
            return fs.realpathSync(home);
          }
          break;
        }
      }
    } catch {
      // fall back to baseDir
    }
  }
  return path.resolve(fallbackDir);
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

  getHomeDir(username?: string): string {
    return getUserHomeDir(username, this.baseDir);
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
    rawPath: string,
    verifyRealPath = true,
    accessOptions?: FileAccessOptions,
    options?: { username?: string; defaultToHome?: boolean }
  ): string {
    if (rawPath && rawPath.includes('\0')) {
      throw new FileAccessError('Ruta inválida.', 400);
    }
    const clean = (rawPath || '').trim();
    const homeDir = getUserHomeDir(options?.username, this.baseDir);
    const normalizedBase = path.resolve(this.baseDir);

    let candidate: string;
    if (!clean) {
      candidate = options?.defaultToHome ? homeDir : normalizedBase;
    } else if (clean === '~') {
      candidate = homeDir;
    } else if (clean.startsWith('~/')) {
      candidate = path.resolve(homeDir, clean.slice(2));
    } else if (clean.startsWith('/')) {
      candidate = path.resolve(clean);
    } else {
      // Backward-compatible relative path resolved inside baseDir
      candidate = path.resolve(normalizedBase, clean);
      if (candidate !== normalizedBase && !candidate.startsWith(normalizedBase + path.sep)) {
        throw new FileAccessError('Acceso denegado: ruta fuera del directorio permitido.', 403);
      }
    }

    this.assertAllowed(candidate, accessOptions);

    if (verifyRealPath && fs.existsSync(candidate)) {
      const realTarget = fs.realpathSync(candidate);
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

  listDirectory(
    targetPath = '',
    accessOptions?: FileAccessOptions,
    options?: { username?: string; defaultToHome?: boolean }
  ): FileListResponse {
    const targetDir = this.resolveSafe(targetPath, true, accessOptions, options);
    if (!fs.existsSync(targetDir)) {
      throw new FileAccessError('La carpeta indicada no existe.', 404);
    }
    const stat = fs.statSync(targetDir);
    if (!stat.isDirectory()) {
      throw new FileAccessError('La ruta indicada no es un directorio.', 400);
    }

    let rawEntries: fs.Dirent[];
    try {
      rawEntries = fs.readdirSync(targetDir, { withFileTypes: true });
    } catch {
      throw new FileAccessError('Permiso denegado para leer este directorio.', 403);
    }

    const entries: FileEntry[] = [];

    for (const dirent of rawEntries) {
      const fullPath = path.join(targetDir, dirent.name);
      if (this.isProtectedInternalPath(fullPath) || accessOptions?.isForbiddenPath?.(fullPath)) {
        continue;
      }
      try {
        const st = fs.lstatSync(fullPath);
        let isDir = dirent.isDirectory();
        if (dirent.isSymbolicLink()) {
          try {
            isDir = fs.statSync(fullPath).isDirectory();
          } catch {
            // keep false
          }
        }
        const mediaKind: FileMediaKind = isDir ? 'other' : getMediaKind(dirent.name);
        const effectiveKind: FileMediaKind =
          !isDir && mediaKind === 'other' && st.size <= 64 * 1024 && path.extname(dirent.name) === ''
            ? 'text'
            : mediaKind;

        entries.push({
          name: dirent.name,
          relativePath: fullPath.split(path.sep).join('/'),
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

    const currentStr = targetDir.split(path.sep).join('/');
    const parentPath = currentStr === '/' ? null : path.posix.dirname(currentStr);
    const homeDir = this.getHomeDir(options?.username).split(path.sep).join('/');

    return {
      rootLabel: '/',
      currentPath: currentStr,
      absolutePath: currentStr,
      homeDir,
      parentPath,
      entries,
    };
  }

  previewFile(
    targetPath: string,
    accessOptions?: FileAccessOptions,
    username?: string
  ): FilePreviewResponse {
    const fullPath = this.resolveSafe(targetPath, true, accessOptions, { username });
    const st = fs.statSync(fullPath);
    if (st.isDirectory()) {
      throw new FileAccessError('No se puede previsualizar un directorio.', 400);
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
      throw new FileAccessError('El archivo parece binario. Descárgalo para inspeccionarlo.', 400);
    }

    const name = path.basename(fullPath);
    const truncated = st.size > MAX_PREVIEW_BYTES;
    return {
      name,
      relativePath: fullPath.split(path.sep).join('/'),
      sizeBytes: st.size,
      modifiedAt: st.mtime.toISOString(),
      truncated,
      content: buffer.toString('utf8'),
      language: detectLanguage(name),
      editable: !truncated && st.size <= MAX_EDIT_BYTES,
    };
  }

  saveFile(
    targetPath: string,
    content: string,
    accessOptions?: FileAccessOptions,
    username?: string
  ): FilePreviewResponse {
    if (typeof content !== 'string') {
      throw new FileAccessError('Contenido de archivo inválido.', 400);
    }
    if (content.includes('\0')) {
      throw new FileAccessError('El editor solo admite archivos de texto UTF-8 sin bytes binarios.', 400);
    }
    const byteLength = Buffer.byteLength(content, 'utf8');
    if (byteLength > MAX_EDIT_BYTES) {
      throw new FileAccessError('El archivo supera el límite de edición de 1 MB.', 400);
    }

    const fullPath = this.resolveSafe(targetPath, true, accessOptions, { username });
    if (!fs.existsSync(fullPath)) {
      throw new FileAccessError('El archivo no existe.', 404);
    }
    const st = fs.statSync(fullPath);
    if (st.isDirectory()) {
      throw new FileAccessError('No se puede guardar texto sobre un directorio.', 400);
    }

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
    const name = path.basename(fullPath);
    return {
      name,
      relativePath: fullPath.split(path.sep).join('/'),
      sizeBytes: updated.size,
      modifiedAt: updated.mtime.toISOString(),
      truncated: updated.size > MAX_PREVIEW_BYTES,
      content,
      language: detectLanguage(name),
      editable: updated.size <= MAX_PREVIEW_BYTES,
    };
  }

  getMediaInfo(
    targetPath: string,
    accessOptions?: FileAccessOptions,
    username?: string
  ): {
    fullPath: string;
    name: string;
    sizeBytes: number;
    mimeType: string;
    mediaKind: FileMediaKind;
  } {
    const fullPath = this.resolveSafe(targetPath, true, accessOptions, { username });
    const st = fs.statSync(fullPath);
    if (st.isDirectory()) {
      throw new FileAccessError('La ruta indicada es un directorio.', 400);
    }
    const name = path.basename(fullPath);
    const mediaKind = getMediaKind(name);
    if (mediaKind !== 'image' && mediaKind !== 'video') {
      throw new FileAccessError('Este archivo no es una imagen ni un video compatible.', 400);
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
    targetPath: string,
    accessOptions?: FileAccessOptions,
    username?: string
  ): { fullPath: string; name: string } {
    const fullPath = this.resolveSafe(targetPath, true, accessOptions, { username });
    const st = fs.statSync(fullPath);
    if (st.isDirectory()) {
      throw new FileAccessError('No es posible descargar un directorio completo.', 400);
    }
    return { fullPath, name: path.basename(fullPath) };
  }

  createDirectory(
    parentPath: string,
    name: string,
    accessOptions?: FileAccessOptions,
    username?: string
  ): void {
    const cleanName = name.trim();
    if (!cleanName || cleanName.includes('/') || cleanName.includes('\\') || cleanName === '.' || cleanName === '..') {
      throw new FileAccessError('Nombre de carpeta inválido.', 400);
    }
    const parentFull = this.resolveSafe(parentPath, true, accessOptions, {
      username,
      defaultToHome: true,
    });
    const targetFull = path.join(parentFull, cleanName);
    this.assertAllowed(targetFull, accessOptions);
    if (fs.existsSync(targetFull)) {
      throw new FileAccessError('Ya existe un archivo o carpeta con ese nombre.', 409);
    }
    fs.mkdirSync(targetFull, { recursive: false });
  }

  prepareUploadTarget(
    dirPath: string,
    rawName: string,
    accessOptions?: FileAccessOptions,
    username?: string
  ): { targetDir: string; targetFull: string; tmpPath: string; fileName: string; mode: number } {
    const cleanName = path.basename(rawName || '').trim();
    if (
      !rawName ||
      !cleanName ||
      rawName.trim() !== cleanName ||
      cleanName.includes('/') ||
      cleanName.includes('\\') ||
      cleanName.includes('\0') ||
      cleanName === '.' ||
      cleanName === '..' ||
      Buffer.byteLength(cleanName, 'utf8') > 255
    ) {
      throw new FileAccessError('Nombre de archivo inválido.', 400);
    }

    const targetDir = this.resolveSafe(dirPath, true, accessOptions, {
      username,
      defaultToHome: true,
    });
    if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
      throw new FileAccessError('La carpeta de destino no existe.', 404);
    }

    const targetFull = path.resolve(targetDir, cleanName);
    if (!targetFull.startsWith(targetDir === '/' ? '/' : targetDir + path.sep)) {
      throw new FileAccessError('Acceso denegado: destino fuera de la carpeta.', 403);
    }
    this.assertAllowed(targetFull, accessOptions);

    let mode = 0o644;
    try {
      const lst = fs.lstatSync(targetFull);
      if (lst.isSymbolicLink()) {
        throw new FileAccessError('No se puede sobrescribir un enlace simbólico.', 400);
      }
      if (lst.isDirectory()) {
        throw new FileAccessError('Ya existe una carpeta con ese nombre.', 409);
      }
      mode = lst.mode & 0o777;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }

    const tmpPath = path.join(targetDir, `.anodo-upload-${crypto.randomBytes(8).toString('hex')}.tmp`);
    return { targetDir, targetFull, tmpPath, fileName: cleanName, mode };
  }

  renameEntry(
    targetPath: string,
    newName: string,
    accessOptions?: FileAccessOptions,
    username?: string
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
      throw new FileAccessError('Nombre inválido.', 400);
    }
    const sourceFull = this.resolveSafe(targetPath, true, accessOptions, { username });
    const sourcePosix = sourceFull.split(path.sep).join('/');
    if (PROTECTED_SYSTEM_DIRS.has(sourcePosix) || sourceFull === path.resolve(this.baseDir)) {
      throw new FileAccessError('No es posible renombrar un directorio protegido del sistema.', 403);
    }
    const targetFull = path.join(path.dirname(sourceFull), cleanName);
    this.assertAllowed(targetFull, accessOptions);
    if (fs.existsSync(targetFull)) {
      throw new FileAccessError('Ya existe un archivo o carpeta con ese nombre.', 409);
    }
    fs.renameSync(sourceFull, targetFull);
    return {
      relativePath: targetFull.split(path.sep).join('/'),
      name: cleanName,
    };
  }

  deleteEntry(
    targetPath: string,
    accessOptions?: FileAccessOptions,
    username?: string
  ): void {
    const fullPath = this.resolveSafe(targetPath, true, accessOptions, { username });
    const posix = fullPath.split(path.sep).join('/');
    if (PROTECTED_SYSTEM_DIRS.has(posix) || fullPath === path.resolve(this.baseDir)) {
      throw new FileAccessError('No es posible eliminar un directorio protegido del sistema.', 403);
    }
    const st = fs.lstatSync(fullPath);
    if (st.isDirectory()) {
      fs.rmdirSync(fullPath);
    } else {
      fs.unlinkSync(fullPath);
    }
  }
}
