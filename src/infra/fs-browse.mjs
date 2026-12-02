import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

const DEFAULT_MAX_BYTES = 262144;
const DEFAULT_WALK_LIMIT = 5000;
const DEFAULT_SEARCH_LIMIT = 200;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

function normalizeRoots(roots) {
  const list = Array.isArray(roots) ? roots : roots ? [roots] : [];
  const resolved = [];
  for (const r of list) {
    if (typeof r !== 'string' || !r) continue;
    try {
      resolved.push(realpathSync(r));
    } catch {
      // Ignore roots that do not exist or cannot be resolved
    }
  }
  return resolved;
}

function resolveReal(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath) return null;
  try {
    return realpathSync(targetPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') return null;
    try {
      // Broken symlink: lstat succeeds while realpath fails with ENOENT
      lstatSync(targetPath);
      return null;
    } catch {
      // Non-existent path: resolve nearest existing ancestor
    }
    const parent = dirname(targetPath);
    if (parent === targetPath) return null;
    const resolvedParent = resolveReal(parent);
    return resolvedParent ? join(resolvedParent, basename(targetPath)) : null;
  }
}

function isWithinRoot(realRoot, realPath) {
  const rel = relative(realRoot, realPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Returns true if `p` (after resolving symlinks/real paths) is inside any of `roots`.
 */
export function isInside(roots, p) {
  const realRoots = normalizeRoots(roots);
  if (realRoots.length === 0) return false;
  const realPath = resolveReal(p);
  if (!realPath) return false;
  return realRoots.some((root) => isWithinRoot(root, realPath));
}

/**
 * Lists directory entries inside `dir` (must be inside `roots`), folders first.
 */
export function listDir(roots, dir, { showHidden = false } = {}) {
  const realRoots = normalizeRoots(roots);
  if (realRoots.length === 0 || typeof dir !== 'string' || !dir) return [];

  let realDir;
  try {
    realDir = realpathSync(dir);
  } catch {
    return [];
  }

  if (!realRoots.some((root) => isWithinRoot(root, realDir))) return [];

  let entries;
  try {
    entries = readdirSync(realDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const items = [];
  for (const entry of entries) {
    if (!showHidden && entry.name.startsWith('.')) continue;

    const fullPath = join(realDir, entry.name);
    let realEntry;
    try {
      realEntry = realpathSync(fullPath);
    } catch {
      continue;
    }

    if (!realRoots.some((root) => isWithinRoot(root, realEntry))) continue;

    let stat;
    try {
      stat = statSync(realEntry);
    } catch {
      continue;
    }

    const isDir = stat.isDirectory();
    items.push({
      name: entry.name,
      path: fullPath,
      isDir,
      size: isDir ? 0 : stat.size,
    });
  }

  items.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  return items;
}

/**
 * Reads a file preview up to `maxBytes`, classifying text, binary (NUL byte), too-large, or error.
 */
export function readPreview(p, { maxBytes = DEFAULT_MAX_BYTES, roots } = {}) {
  if (typeof p !== 'string' || !p) {
    return { kind: 'error', lines: [] };
  }
  if (roots !== undefined && !isInside(roots, p)) {
    return { kind: 'error', lines: [] };
  }

  let stat;
  try {
    stat = statSync(p);
  } catch {
    return { kind: 'error', lines: [] };
  }

  if (!stat.isFile()) {
    return { kind: 'error', lines: [] };
  }
  if (stat.size > maxBytes) {
    return { kind: 'too-large', lines: [] };
  }

  let buf;
  try {
    buf = readFileSync(p);
  } catch {
    return { kind: 'error', lines: [] };
  }

  if (buf.includes(0)) {
    return { kind: 'binary', lines: [] };
  }

  const text = buf.toString('utf8');
  return {
    kind: 'text',
    lines: text === '' ? [] : text.split(/\r?\n/),
  };
}

/**
 * Walks files under `roots` up to `limit`, skipping `.git` and `node_modules` and external symlinks.
 */
export function walkFiles(roots, { limit = DEFAULT_WALK_LIMIT } = {}) {
  const realRoots = normalizeRoots(roots);
  if (realRoots.length === 0 || limit <= 0) return [];

  const results = [];
  const visitedDirs = new Set();

  function walk(dir) {
    if (results.length >= limit) return;

    let realDir;
    try {
      realDir = realpathSync(dir);
    } catch {
      return;
    }

    if (visitedDirs.has(realDir)) return;
    if (!realRoots.some((root) => isWithinRoot(root, realDir))) return;
    visitedDirs.add(realDir);

    let entries;
    try {
      entries = readdirSync(realDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    for (const entry of entries) {
      if (results.length >= limit) return;

      const fullPath = join(realDir, entry.name);
      let realEntry;
      try {
        realEntry = realpathSync(fullPath);
      } catch {
        continue;
      }

      if (!realRoots.some((root) => isWithinRoot(root, realEntry))) continue;

      let stat;
      try {
        stat = statSync(realEntry);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(realEntry);
      } else if (stat.isFile()) {
        results.push(fullPath);
      }
    }
  }

  for (const root of realRoots) {
    if (results.length >= limit) break;
    walk(root);
  }

  return results;
}

/**
 * Searches text files under `roots` for `q`, returning up to `limit` line matches.
 */
export function searchText(roots, q, { limit = DEFAULT_SEARCH_LIMIT, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (typeof q !== 'string' || q === '' || limit <= 0) return [];

  const needle = q.toLowerCase();
  const files = walkFiles(roots);
  const matches = [];

  for (const filePath of files) {
    if (matches.length >= limit) break;

    const preview = readPreview(filePath, { maxBytes });
    if (preview.kind !== 'text') continue;

    for (let i = 0; i < preview.lines.length; i++) {
      if (matches.length >= limit) break;
      const lineText = preview.lines[i];
      if (lineText.toLowerCase().includes(needle)) {
        matches.push({
          path: filePath,
          line: i + 1,
          text: lineText,
        });
      }
    }
  }

  return matches;
}
