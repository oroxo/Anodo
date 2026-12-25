import React from 'react';

type TokenKind =
  | 'plain'
  | 'keyword'
  | 'string'
  | 'comment'
  | 'number'
  | 'key'
  | 'tag'
  | 'type'
  | 'heading';

const TOKEN_CLASSES: Record<TokenKind, string> = {
  plain: 'text-[#CBD5E1]',
  keyword: 'text-[#5EEAD4] font-medium',
  string: 'text-[#A7F3D0]',
  comment: 'text-[#64748B] italic',
  number: 'text-[#FCD34D]',
  key: 'text-[#93C5FD]',
  tag: 'text-[#FDA4AF]',
  type: 'text-[#C4B5FD]',
  heading: 'text-[#5EEAD4] font-semibold',
};

const JS_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from',
  'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new',
  'null', 'of', 'private', 'protected', 'public', 'readonly', 'return', 'static', 'super',
  'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'var', 'void',
  'while', 'yield', 'as',
]);

const PY_KEYWORDS = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
  'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import',
  'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return',
  'True', 'try', 'while', 'with', 'yield', 'match', 'case',
]);

const SH_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'do', 'done', 'case', 'esac',
  'function', 'return', 'exit', 'export', 'local', 'readonly', 'source', 'echo', 'set',
  'unset', 'sudo', 'apt', 'apt-get', 'systemctl', 'true', 'false', 'in',
]);

const SQL_KEYWORDS = new Set([
  'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set', 'delete',
  'create', 'table', 'alter', 'drop', 'index', 'join', 'left', 'right', 'inner', 'outer',
  'on', 'as', 'and', 'or', 'not', 'null', 'is', 'order', 'by', 'group', 'having', 'limit',
  'offset', 'distinct', 'union', 'primary', 'key', 'foreign', 'references', 'asc', 'desc',
]);

const SYSTEMS_KEYWORDS = new Set([
  'func', 'package', 'import', 'return', 'var', 'const', 'type', 'struct', 'interface',
  'map', 'chan', 'go', 'defer', 'fn', 'let', 'mut', 'pub', 'use', 'mod', 'impl', 'match',
  'trait', 'enum', 'if', 'else', 'for', 'while', 'loop', 'break', 'continue', 'true',
  'false', 'null', 'nullptr', 'void', 'int', 'float', 'double', 'char', 'bool', 'string',
  'class', 'public', 'private', 'protected', 'static', 'final', 'new', 'try', 'catch',
  'throw', 'def', 'end', 'do', 'require', 'include', 'echo', 'function', 'php', 'self',
]);

function getKeywordsForLanguage(language: string): Set<string> | null {
  switch (language) {
    case 'TypeScript':
    case 'TSX':
    case 'JavaScript':
    case 'JSX':
      return JS_KEYWORDS;
    case 'Python':
      return PY_KEYWORDS;
    case 'Bash':
    case 'Dockerfile':
    case 'Makefile':
      return SH_KEYWORDS;
    case 'SQL':
      return SQL_KEYWORDS;
    case 'Go':
    case 'Rust':
    case 'C':
    case 'C++':
    case 'Java':
    case 'Kotlin':
    case 'PHP':
    case 'Ruby':
    case 'Lua':
      return SYSTEMS_KEYWORDS;
    default:
      return null;
  }
}

function usesHashComment(language: string): boolean {
  return (
    language === 'Python' ||
    language === 'Bash' ||
    language === 'YAML' ||
    language === 'TOML' ||
    language === 'INI' ||
    language === 'Systemd' ||
    language === 'Env' ||
    language === 'Dockerfile' ||
    language === 'Makefile' ||
    language === 'Config' ||
    language === 'Ruby'
  );
}

function usesSlashComment(language: string): boolean {
  return (
    language === 'TypeScript' ||
    language === 'TSX' ||
    language === 'JavaScript' ||
    language === 'JSX' ||
    language === 'CSS' ||
    language === 'SCSS' ||
    language === 'Go' ||
    language === 'Rust' ||
    language === 'C' ||
    language === 'C++' ||
    language === 'Java' ||
    language === 'Kotlin' ||
    language === 'PHP' ||
    language === 'JSON'
  );
}

interface Token {
  kind: TokenKind;
  text: string;
}

function tokenizeLine(line: string, language: string): Token[] {
  if (!line) return [{ kind: 'plain', text: '' }];

  if (language === 'Markdown') {
    if (/^\s*#{1,6}\s/.test(line)) {
      return [{ kind: 'heading', text: line }];
    }
    const parts = line.split(/(`[^`]+`)/g);
    return parts.filter(Boolean).map((part) => ({
      kind: part.startsWith('`') && part.endsWith('`') ? 'string' : 'plain',
      text: part,
    }));
  }

  if (language === 'JSON') {
    const tokens: Token[] = [];
    const regex = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(line)) !== null) {
      if (match.index > last) {
        tokens.push({ kind: 'plain', text: line.slice(last, match.index) });
      }
      if (match[1] !== undefined) {
        if (match[2]) {
          tokens.push({ kind: 'key', text: match[1] });
          tokens.push({ kind: 'plain', text: match[2] });
        } else {
          tokens.push({ kind: 'string', text: match[1] });
        }
      } else if (match[3] !== undefined) {
        tokens.push({ kind: 'keyword', text: match[3] });
      } else {
        tokens.push({ kind: 'number', text: match[0] });
      }
      last = regex.lastIndex;
    }
    if (last < line.length) {
      tokens.push({ kind: 'plain', text: line.slice(last) });
    }
    return tokens;
  }

  if (language === 'HTML' || language === 'XML' || language === 'TSX' || language === 'JSX') {
    if (line.trimStart().startsWith('<!--')) {
      return [{ kind: 'comment', text: line }];
    }
  }

  if (language === 'Env' || language === 'INI' || language === 'Systemd' || language === 'YAML' || language === 'TOML') {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('#') || (language === 'INI' && trimmed.startsWith(';'))) {
      return [{ kind: 'comment', text: line }];
    }
    if ((language === 'INI' || language === 'Systemd' || language === 'TOML') && /^\[[^\]]+\]\s*$/.test(trimmed)) {
      return [{ kind: 'heading', text: line }];
    }
    const kvMatch = line.match(/^(\s*[A-Za-z0-9_.-]+)(\s*[:=]\s*)(.*)$/);
    if (kvMatch) {
      const value = kvMatch[3];
      let valKind: TokenKind = 'string';
      if (/^(true|false|yes|no|null)$/i.test(value.trim())) valKind = 'keyword';
      else if (/^-?\d+(\.\d+)?$/.test(value.trim())) valKind = 'number';
      return [
        { kind: 'key', text: kvMatch[1] },
        { kind: 'plain', text: kvMatch[2] },
        { kind: valKind, text: value },
      ];
    }
  }

  const keywords = getKeywordsForLanguage(language);
  const hashComment = usesHashComment(language);
  const slashComment = usesSlashComment(language);
  const sqlComment = language === 'SQL';

  const tokens: Token[] = [];
  let i = 0;

  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];

    // Line comments
    if (slashComment && ch === '/' && next === '/') {
      tokens.push({ kind: 'comment', text: line.slice(i) });
      break;
    }
    if (sqlComment && ch === '-' && next === '-') {
      tokens.push({ kind: 'comment', text: line.slice(i) });
      break;
    }
    if (hashComment && ch === '#') {
      tokens.push({ kind: 'comment', text: line.slice(i) });
      break;
    }

    // Inline block comment on same line
    if (slashComment && ch === '/' && next === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end !== -1) {
        tokens.push({ kind: 'comment', text: line.slice(i, end + 2) });
        i = end + 2;
        continue;
      }
      tokens.push({ kind: 'comment', text: line.slice(i) });
      break;
    }

    // Strings
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      tokens.push({ kind: 'string', text: line.slice(i, j) });
      i = j;
      continue;
    }

    // HTML/XML tags
    if ((language === 'HTML' || language === 'XML' || language === 'TSX' || language === 'JSX') && ch === '<') {
      const tagMatch = line.slice(i).match(/^<\/?[A-Za-z][A-Za-z0-9_.:-]*\/?>?/);
      if (tagMatch) {
        tokens.push({ kind: 'tag', text: tagMatch[0] });
        i += tagMatch[0].length;
        continue;
      }
    }

    // Numbers
    if (/\d/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]))) {
      let j = i + 1;
      while (j < line.length && /[0-9._xXa-fA-F]/.test(line[j])) j += 1;
      tokens.push({ kind: 'number', text: line.slice(i, j) });
      i = j;
      continue;
    }

    // Identifiers & keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$-]/.test(line[j])) {
        if (line[j] === '-' && language !== 'CSS' && language !== 'SCSS') break;
        j += 1;
      }
      const word = line.slice(i, j);
      if (language === 'CSS' || language === 'SCSS') {
        if (line[j] === ':') {
          tokens.push({ kind: 'key', text: word });
        } else {
          tokens.push({ kind: 'plain', text: word });
        }
      } else if (keywords) {
        const check = language === 'SQL' ? word.toLowerCase() : word;
        if (keywords.has(check)) {
          tokens.push({ kind: 'keyword', text: word });
        } else if (/^[A-Z][A-Za-z0-9]+$/.test(word)) {
          tokens.push({ kind: 'type', text: word });
        } else {
          tokens.push({ kind: 'plain', text: word });
        }
      } else {
        tokens.push({ kind: 'plain', text: word });
      }
      i = j;
      continue;
    }

    // Plain character batch
    tokens.push({ kind: 'plain', text: ch });
    i += 1;
  }

  return tokens;
}

/**
 * Pure-React syntax highlighter (no dangerouslySetInnerHTML).
 */
export function renderHighlightedCode(content: string, language: string): React.ReactNode {
  const lines = content.split('\n');
  const gutterDigits = Math.max(2, String(lines.length).length);

  return (
    <div className="font-mono text-xs leading-6 min-w-max">
      {lines.map((line, idx) => {
        const tokens = tokenizeLine(line, language);
        return (
          <div key={idx} className="flex hover:bg-slate-800/30">
            <span
              className="select-none text-right pr-4 pl-3 text-[#475569] tabular-nums shrink-0 border-r border-slate-800/60"
              style={{ width: `${gutterDigits + 2.5}ch` }}
            >
              {idx + 1}
            </span>
            <span className="pl-4 pr-4 whitespace-pre">
              {tokens.map((tok, tIdx) => (
                <span key={tIdx} className={TOKEN_CLASSES[tok.kind]}>
                  {tok.text}
                </span>
              ))}
              {line.length === 0 ? ' ' : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}
