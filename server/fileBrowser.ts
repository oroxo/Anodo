import { execFileSync } from 'node:child_process';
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
const MAX_ARCHIVE_ENTRIES = 10_000;
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;

const ARCHIVE_EXTENSIONS: Array<[string, string]> = [
  ['.tar.gz', 'tar.gz'],
  ['.tgz', 'tar.gz'],
  ['.tar.bz2', 'tar.bz2'],
  ['.tbz2', 'tar.bz2'],
  ['.tar.xz', 'tar.xz'],
  ['.txz', 'tar.xz'],
  ['.tar', 'tar'],
  ['.zip', 'zip'],
];

const COMPRESS_FORMATS: Record<string, { ext: string; canonical: 'zip' | 'tar' | 'tar.gz' }> = {
  zip: { ext: '.zip', canonical: 'zip' },
  tar: { ext: '.tar', canonical: 'tar' },
  'tar.gz': { ext: '.tar.gz', canonical: 'tar.gz' },
  tgz: { ext: '.tar.gz', canonical: 'tar.gz' },
};

export function detectArchiveFormat(filename: string): string | undefined {
  const lower = (filename || '').toLowerCase();
  for (const [ext, fmt] of ARCHIVE_EXTENSIONS) {
    if (lower.endsWith(ext)) return fmt;
  }
  return undefined;
}

export function stripArchiveExtension(filename: string): string {
  const lower = (filename || '').toLowerCase();
  for (const [ext] of ARCHIVE_EXTENSIONS) {
    if (lower.endsWith(ext) && filename.length > ext.length) {
      return filename.slice(0, -ext.length);
    }
  }
  return `${filename}_extracted`;
}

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
  if (detectArchiveFormat(lower)) return 'archive';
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
          archiveFormat: !isDir && effectiveKind === 'archive' ? detectArchiveFormat(dirent.name) : undefined,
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

  private runPythonArchiveHelper(payload: Record<string, unknown>, pyScript: string): Record<string, unknown> {
    try {
      const stdout = execFileSync('python3', ['-c', pyScript], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
        timeout: 180_000,
      });
      return JSON.parse(stdout) as Record<string, unknown>;
    } catch (err) {
      const execErr = err as { stderr?: string; stdout?: string; message?: string };
      const raw = (execErr.stderr || execErr.stdout || '').trim();
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { error?: string; status?: number };
          if (parsed.error) {
            throw new FileAccessError(parsed.error, parsed.status || 400);
          }
        } catch (parseErr) {
          if (parseErr instanceof FileAccessError) throw parseErr;
        }
      }
      throw new FileAccessError(
        raw || execErr.message || 'No se pudo procesar el archivo comprimido.',
        400
      );
    }
  }

  compressEntries(
    rawPaths: string[],
    format = 'zip',
    archiveName = '',
    destDirRaw = '',
    accessOptions?: FileAccessOptions,
    username?: string
  ): {
    name: string;
    relativePath: string;
    sizeBytes: number;
    entryCount: number;
    format: string;
    destDir: string;
  } {
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
      throw new FileAccessError('Selecciona al menos un archivo o carpeta para comprimir.', 400);
    }
    const fmtCfg = COMPRESS_FORMATS[(format || 'zip').trim().toLowerCase()];
    if (!fmtCfg) {
      throw new FileAccessError('Formato inválido. Usa zip, tar o tar.gz.', 400);
    }

    const sources: string[] = [];
    const seen = new Set<string>();
    for (const rp of rawPaths) {
      if (typeof rp !== 'string' || !rp.trim()) continue;
      const resolved = this.resolveSafe(rp, true, accessOptions, { username });
      if (!fs.existsSync(resolved)) {
        throw new FileAccessError(`No se encontró: ${path.basename(rp)}`, 404);
      }
      const posix = resolved.split(path.sep).join('/');
      if (PROTECTED_SYSTEM_DIRS.has(posix)) {
        throw new FileAccessError('No se puede comprimir un directorio protegido del sistema.', 403);
      }
      if (!seen.has(resolved)) {
        seen.add(resolved);
        sources.push(resolved);
      }
    }
    if (sources.length === 0) {
      throw new FileAccessError('No hay rutas válidas para comprimir.', 400);
    }

    const destDir = destDirRaw.trim()
      ? this.resolveSafe(destDirRaw, true, accessOptions, { username, defaultToHome: true })
      : path.dirname(sources[0]);
    if (!fs.existsSync(destDir) || !fs.statSync(destDir).isDirectory()) {
      throw new FileAccessError('La carpeta de destino no existe.', 404);
    }

    let name = archiveName.trim();
    if (!name) {
      const base = sources.length === 1 ? path.basename(sources[0]) : path.basename(destDir) || 'archivo';
      name = `${base}${fmtCfg.ext}`;
    }
    if (name.includes('/') || name.includes('\\') || name.includes('\0') || name === '.' || name === '..') {
      throw new FileAccessError('Nombre de archivo comprimido inválido.', 400);
    }
    const low = name.toLowerCase();
    if (!low.endsWith(fmtCfg.ext)) {
      for (const [ext] of ARCHIVE_EXTENSIONS) {
        if (low.endsWith(ext)) {
          name = name.slice(0, -ext.length);
          break;
        }
      }
      name = `${name}${fmtCfg.ext}`;
    }
    if (Buffer.byteLength(name, 'utf8') > 255) {
      throw new FileAccessError('El nombre del archivo comprimido es demasiado largo.', 400);
    }

    const outputPath = path.resolve(destDir, name);
    this.assertAllowed(outputPath, accessOptions);
    if (fs.existsSync(outputPath)) {
      throw new FileAccessError('Ya existe un archivo o carpeta con ese nombre.', 409);
    }

    const tmpPath = path.join(destDir, `.anodo-archive-${crypto.randomBytes(8).toString('hex')}.tmp`);
    const script = [
      'import json, os, stat, sys, tarfile, zipfile',
      'from pathlib import Path',
      'p = json.load(sys.stdin)',
      'base_dir = Path(p["baseDir"]).resolve()',
      'sources = [Path(s) for s in p["sources"]]',
      'fmt = p["format"]',
      'out_path = Path(p["outputPath"])',
      'tmp_path = Path(p["tmpPath"])',
      'max_entries = int(p["maxEntries"])',
      'max_bytes = int(p["maxBytes"])',
      'def protected(path_obj):',
      '    try:',
      '        rel = path_obj.relative_to(base_dir)',
      '    except ValueError:',
      '        return False',
      '    parts = rel.parts',
      '    if not parts: return False',
      '    if parts[0] == ".anodo": return True',
      '    n = parts[-1]',
      '    return (n == ".env" or n.startswith(".env.")) and n != ".env.example"',
      'count = 0; total = 0; items = []; used = set()',
      'def add_item(fp, arc):',
      '    if arc in used and fp.is_file():',
      '        q = Path(arc); i = 1',
      '        while arc in used:',
      '            arc = str(q.with_name(f"{q.stem}_{i}{q.suffix}")); i += 1',
      '    used.add(arc); items.append((fp, arc))',
      'for src in sources:',
      '    if src.is_file() and not src.is_symlink():',
      '        st = src.stat(); count += 1; total += st.st_size',
      '        if count > max_entries or total > max_bytes:',
      '            print(json.dumps({"error":"Límite de compresión excedido.","status":400}), file=sys.stderr); sys.exit(1)',
      '        add_item(src, src.name)',
      '    elif src.is_dir() and not src.is_symlink():',
      '        add_item(src, src.name); count += 1',
      '        for root, dirs, files in os.walk(src, followlinks=False):',
      '            rp = Path(root)',
      '            dirs[:] = [d for d in sorted(dirs) if not (rp/d).is_symlink() and not protected(rp/d)]',
      '            if rp != src:',
      '                count += 1',
      '                if count > max_entries:',
      '                    print(json.dumps({"error":"Límite de entradas excedido.","status":400}), file=sys.stderr); sys.exit(1)',
      '                add_item(rp, rp.relative_to(src.parent).as_posix())',
      '            for fn in sorted(files):',
      '                fp = rp/fn',
      '                if fp.is_symlink() or protected(fp) or fp == tmp_path: continue',
      '                st = fp.lstat()',
      '                if not stat.S_ISREG(st.st_mode): continue',
      '                count += 1; total += st.st_size',
      '                if count > max_entries or total > max_bytes:',
      '                    print(json.dumps({"error":"Límite de compresión excedido.","status":400}), file=sys.stderr); sys.exit(1)',
      '                add_item(fp, fp.relative_to(src.parent).as_posix())',
      'if not items:',
      '    print(json.dumps({"error":"No se encontraron archivos para comprimir.","status":400}), file=sys.stderr); sys.exit(1)',
      'try:',
      '    if fmt == "zip":',
      '        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:',
      '            for fp, arc in items:',
      '                if fp.is_dir(): zf.writestr(arc.rstrip("/") + "/", b"")',
      '                else: zf.write(fp, arcname=arc)',
      '    else:',
      '        mode = "w:gz" if fmt == "tar.gz" else "w"',
      '        with tarfile.open(tmp_path, mode) as tf:',
      '            for fp, arc in items:',
      '                tf.add(fp, arcname=arc, recursive=False)',
      '    os.replace(str(tmp_path), str(out_path))',
      'except Exception as e:',
      '    tmp_path.unlink(missing_ok=True)',
      '    print(json.dumps({"error":f"Error al comprimir: {e}","status":500}), file=sys.stderr); sys.exit(1)',
      'print(json.dumps({"sizeBytes": out_path.stat().st_size, "entryCount": len(items)}))',
    ].join('\n');

    const out = this.runPythonArchiveHelper(
      {
        baseDir: this.baseDir,
        sources,
        format: fmtCfg.canonical,
        outputPath,
        tmpPath,
        maxEntries: MAX_ARCHIVE_ENTRIES,
        maxBytes: MAX_ARCHIVE_BYTES,
      },
      script
    );

    return {
      name,
      relativePath: outputPath.split(path.sep).join('/'),
      sizeBytes: Number(out.sizeBytes || 0),
      entryCount: Number(out.entryCount || 0),
      format: fmtCfg.canonical,
      destDir: destDir.split(path.sep).join('/'),
    };
  }

  extractArchive(
    archivePathRaw: string,
    createSubfolder = false,
    destDirRaw = '',
    accessOptions?: FileAccessOptions,
    username?: string
  ): { destination: string; extractedCount: number; format: string } {
    const archivePath = this.resolveSafe(archivePathRaw, true, accessOptions, { username });
    if (!fs.existsSync(archivePath) || !fs.statSync(archivePath).isFile()) {
      throw new FileAccessError('El archivo comprimido no existe.', 404);
    }
    const fmt = detectArchiveFormat(path.basename(archivePath));
    if (!fmt) {
      throw new FileAccessError(
        'Formato no soportado. Admite .zip, .tar, .tar.gz, .tgz, .tar.bz2 y .tar.xz.',
        400
      );
    }

    const baseDest = destDirRaw.trim()
      ? this.resolveSafe(destDirRaw, true, accessOptions, { username, defaultToHome: true })
      : path.dirname(archivePath);
    if (!fs.existsSync(baseDest) || !fs.statSync(baseDest).isDirectory()) {
      throw new FileAccessError('La carpeta de destino no existe.', 404);
    }

    let destDir = baseDest;
    if (createSubfolder) {
      const stem = stripArchiveExtension(path.basename(archivePath));
      destDir = path.join(baseDest, stem);
      let idx = 1;
      while (fs.existsSync(destDir)) {
        destDir = path.join(baseDest, `${stem} (${idx})`);
        idx += 1;
      }
      this.assertAllowed(destDir, accessOptions);
      fs.mkdirSync(destDir, { recursive: true });
    }

    const script = [
      'import json, os, shutil, stat, sys, tarfile, zipfile',
      'from pathlib import Path',
      'p = json.load(sys.stdin)',
      'archive_path = Path(p["archivePath"])',
      'dest_dir = Path(p["destDir"]).resolve()',
      'base_dir = Path(p["baseDir"]).resolve()',
      'fmt = p["format"]',
      'max_entries = int(p["maxEntries"])',
      'max_bytes = int(p["maxBytes"])',
      'prefix = "/" if dest_dir.as_posix() == "/" else dest_dir.as_posix() + os.sep',
      'def fail(msg, code=400):',
      '    print(json.dumps({"error": msg, "status": code}), file=sys.stderr); sys.exit(1)',
      'def protected(path_obj):',
      '    try:',
      '        rel = path_obj.relative_to(base_dir)',
      '    except ValueError:',
      '        return False',
      '    parts = rel.parts',
      '    if not parts: return False',
      '    if parts[0] == ".anodo": return True',
      '    n = parts[-1]',
      '    return (n == ".env" or n.startswith(".env.")) and n != ".env.example"',
      'def clean_rel(raw):',
      '    norm = (raw or "").replace("\\\\", "/")',
      '    if not norm or "\\x00" in norm: fail("Ruta inválida en el archivo.")',
      '    if norm.startswith("/") or (len(norm) >= 2 and norm[1] == ":"): fail("Rutas absolutas no permitidas.")',
      '    parts = []',
      '    for part in norm.split("/"):',
      '        if part in ("", "."): continue',
      '        if part == "..": fail("Ruta peligrosa (..) detectada.")',
      '        parts.append(part)',
      '    return Path(*parts) if parts else None',
      'def safe_target(rel):',
      '    cand = Path(os.path.normpath(str(dest_dir / rel)))',
      '    if not cand.as_posix().startswith(prefix): fail("Intento de extracción fuera del destino.")',
      '    if protected(cand): fail("No se puede sobrescribir un archivo protegido.", 403)',
      '    if cand.exists():',
      '        rc = cand.resolve()',
      '        if not rc.as_posix().startswith(prefix): fail("Intento de extracción fuera del destino.")',
      '        if protected(rc): fail("No se puede sobrescribir un archivo protegido.", 403)',
      '    return cand',
      'extracted = 0; total = 0',
      'try:',
      '    if fmt == "zip":',
      '        with zipfile.ZipFile(archive_path, "r") as zf:',
      '            infos = zf.infolist()',
      '            if len(infos) > max_entries: fail("Demasiadas entradas en el archivo.")',
      '            for info in infos:',
      '                rel = clean_rel(info.filename)',
      '                if rel is None: continue',
      '                if stat.S_ISLNK(info.external_attr >> 16): fail("Enlaces simbólicos no permitidos.")',
      '                total += info.file_size',
      '                if total > max_bytes: fail("El contenido descomprimido excede el límite (1 GB).")',
      '                tgt = safe_target(rel)',
      '                if info.is_dir(): tgt.mkdir(parents=True, exist_ok=True)',
      '                else:',
      '                    tgt.parent.mkdir(parents=True, exist_ok=True)',
      '                    with zf.open(info, "r") as sf, open(tgt, "wb") as df:',
      '                        shutil.copyfileobj(sf, df)',
      '                    extracted += 1',
      '    else:',
      '        with tarfile.open(archive_path, "r:*") as tf:',
      '            members = tf.getmembers()',
      '            if len(members) > max_entries: fail("Demasiadas entradas en el archivo.")',
      '            for m in members:',
      '                rel = clean_rel(m.name)',
      '                if rel is None: continue',
      '                if m.issym() or m.islnk() or m.isdev() or m.isfifo(): fail("Enlaces o archivos especiales no permitidos.")',
      '                total += m.size',
      '                if total > max_bytes: fail("El contenido descomprimido excede el límite (1 GB).")',
      '                tgt = safe_target(rel)',
      '                if m.isdir(): tgt.mkdir(parents=True, exist_ok=True)',
      '                elif m.isfile():',
      '                    tgt.parent.mkdir(parents=True, exist_ok=True)',
      '                    sf = tf.extractfile(m)',
      '                    if sf is not None:',
      '                        with sf, open(tgt, "wb") as df:',
      '                            shutil.copyfileobj(sf, df)',
      '                        extracted += 1',
      'except (zipfile.BadZipFile, tarfile.TarError, EOFError, OSError) as e:',
      '    fail(f"Archivo comprimido corrupto o inválido: {e}")',
      'print(json.dumps({"extractedCount": extracted}))',
    ].join('\n');

    const out = this.runPythonArchiveHelper(
      {
        archivePath,
        destDir,
        baseDir: this.baseDir,
        format: fmt,
        maxEntries: MAX_ARCHIVE_ENTRIES,
        maxBytes: MAX_ARCHIVE_BYTES,
      },
      script
    );

    return {
      destination: destDir.split(path.sep).join('/'),
      extractedCount: Number(out.extractedCount || 0),
      format: fmt,
    };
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
