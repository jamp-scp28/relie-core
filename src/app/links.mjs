import nodeFs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;

// Matches markdown links: [label](target) with up to one level of balanced parens in target.
const MD_LINK_RE = /\[(?:[^\[\]]|\[[^\[\]]*\])*\]\((<[^>]+>|(?:[^()\s]|\([^()\s]*\))+(?:\s+(?:"[^"]*"|'[^']*'))?)\)/g;
const AUTOLINK_RE = /<([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^>\s]+)>/g;
const BARE_URL_RE = /\b(?:https?|file):\/\/[^\s<>'"]+/g;

// Path-like tokens:
// 1. Windows drive paths: C:\foo\bar or C:/foo/bar.js:42
// 2. Relative dot paths: ./foo/bar or ../foo/bar.mjs:10
// 3. Unix absolute paths: /foo/bar/baz.txt (not //...)
// 4. Relative slash paths with file extension: docs/x.md, src/a.mjs:42, test\a.test.mjs
const PATH_TOKEN_RE = /(?:^|(?<=[\s(\[{"'`=,:]))(?:[A-Za-z]:[\\/][^\s<>'"`()[\]{}]+|\.{1,2}[\\/][^\s<>'"`()[\]{}]+|\/(?!\/)[^\s<>'"`()[\]{}\/]+(?:\/[^\s<>'"`()[\]{}]+)+|(?:[A-Za-z0-9_.-]+[\\/])+[A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?::\d+)?)?)/g;

/** Split optional `:line[:col]` or `#L<line>` suffix from a file target. */
function splitFileLine(raw) {
  const colonMatch = /:(\d+)(?::\d+)?$/.exec(raw);
  if (colonMatch) {
    const target = raw.slice(0, colonMatch.index);
    if (target && !/^[A-Za-z]:$/.test(target)) {
      return { target, line: Number(colonMatch[1]) };
    }
  }
  const hashMatch = /#L(\d+)$/i.exec(raw);
  if (hashMatch) {
    const target = raw.slice(0, hashMatch.index);
    if (target) return { target, line: Number(hashMatch[1]) };
  }
  return { target: raw };
}

/** Trim trailing prose punctuation and unbalanced closing parens from a URL. */
function cleanUrl(raw) {
  let s = raw.replace(/[.,;:!?'"\]]+$/, '');
  while (s.endsWith(')')) {
    const opens = (s.match(/\(/g) || []).length;
    const closes = (s.match(/\)/g) || []).length;
    if (closes > opens) s = s.slice(0, -1).replace(/[.,;:!?'"\]]+$/, '');
    else break;
  }
  return s;
}

/** Trim trailing prose punctuation from a path-like token. */
function cleanPathToken(raw) {
  return raw.replace(/[.,;:!?)'"\]]+$/, '');
}

function makeItem(kind, rawTarget) {
  if (kind === 'url') return { kind: 'url', target: rawTarget };
  const { target, line } = splitFileLine(rawTarget);
  return line !== undefined ? { kind: 'file', target, line } : { kind: 'file', target };
}

function overlaps(spans, start, end) {
  for (const [s, e] of spans) {
    if (start < e && end > s) return true;
  }
  return false;
}

/**
 * Extracts ordered, unique URL and file links from text (markdown links,
 * autolinks, bare URLs, and path-like tokens such as `docs/x.md`,
 * `src/a.mjs:42`, `C:\...`). Pure, no I/O or spawning.
 */
export function extractLinks(text) {
  if (!text) return [];
  const src = String(text).replace(ANSI_SGR_RE, '');
  const spans = [];
  const found = [];

  const record = (start, end, item) => {
    spans.push([start, end]);
    found.push({ start, item });
  };

  // 1. Markdown links: [label](target)
  for (const m of src.matchAll(MD_LINK_RE)) {
    const start = m.index;
    const end = start + m[0].length;
    let inner = m[1].trim();
    if (inner.startsWith('<') && inner.endsWith('>')) {
      inner = inner.slice(1, -1).trim();
    } else {
      inner = inner.replace(/\s+(?:"[^"]*"|'[^']*')$/, '').trim();
    }
    if (!inner || inner.startsWith('#')) continue;
    const kind = URL_SCHEME_RE.test(inner) ? 'url' : 'file';
    record(start, end, makeItem(kind, inner));
  }

  // 2. Autolinks: <https://...>
  for (const m of src.matchAll(AUTOLINK_RE)) {
    const start = m.index;
    const end = start + m[0].length;
    if (overlaps(spans, start, end)) continue;
    record(start, end, makeItem('url', m[1]));
  }

  // 3. Bare URLs: https://..., http://..., file://...
  for (const m of src.matchAll(BARE_URL_RE)) {
    const cleaned = cleanUrl(m[0]);
    if (!cleaned) continue;
    const start = m.index;
    const end = start + cleaned.length;
    if (overlaps(spans, start, end)) continue;
    record(start, end, makeItem('url', cleaned));
  }

  // 4. Path-like tokens
  for (const m of src.matchAll(PATH_TOKEN_RE)) {
    const cleaned = cleanPathToken(m[0]);
    if (!cleaned || URL_SCHEME_RE.test(cleaned)) continue;
    const start = m.index;
    const end = start + cleaned.length;
    if (overlaps(spans, start, end)) continue;
    record(start, end, makeItem('file', cleaned));
  }

  found.sort((a, b) => a.start - b.start);

  const seen = new Set();
  const out = [];
  for (const { item } of found) {
    const key = `${item.kind}\0${item.target}\0${item.line ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function existsViaStat(fsImpl, candidate) {
  try {
    const st = fsImpl.statSync(candidate);
    if (!st) return false;
    if (typeof st.isFile === 'function' && typeof st.isDirectory === 'function') {
      return Boolean(st.isFile() || st.isDirectory());
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a file link target against `baseDirs` using `fs.statSync`.
 * Returns the resolved absolute path if found, or `null`.
 */
export function resolveFileLink(target, baseDirs = [], fs = nodeFs) {
  if (!target || typeof target !== 'string') return null;
  if (path.isAbsolute(target) || WIN_ABS_RE.test(target)) {
    const abs = WIN_ABS_RE.test(target) && !path.isAbsolute(target)
      ? path.win32.resolve(target)
      : path.resolve(target);
    return existsViaStat(fs, abs) ? abs : null;
  }
  const dirs = Array.isArray(baseDirs) ? baseDirs : baseDirs ? [baseDirs] : [];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.resolve(dir, target);
    if (existsViaStat(fs, candidate)) return candidate;
  }
  return null;
}

/**
 * Converts an absolute filesystem path into a `file://` URL string.
 */
export function toFileUrl(abs) {
  if (!abs || typeof abs !== 'string') return null;
  if (abs.startsWith('file://')) return abs;
  if (WIN_ABS_RE.test(abs) && process.platform !== 'win32') {
    const normalized = abs.replace(/\\/g, '/');
    return new URL(`file:///${encodeURI(normalized)}`).href;
  }
  return pathToFileURL(abs).href;
}

/**
 * Returns the OSC 52 terminal escape sequence that copies `text` to the
 * system clipboard without spawning any subprocess.
 */
export function osc52Copy(text) {
  const b64 = Buffer.from(String(text ?? ''), 'utf8').toString('base64');
  return `\x1b]52;c;${b64}\x07`;
}
