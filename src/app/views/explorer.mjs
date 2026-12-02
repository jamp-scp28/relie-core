/**
 * Pure TUI file explorer view with tree navigation, file preview, `/` fuzzy find,
 * and `?` content search. All filesystem access goes through the injected `fs`.
 */

import { decodeExtendedKey, fuzzyScore, isEscapeKey } from '../input.mjs';
import { hsplit } from '../term/layout.mjs';
import { padEnd, truncate, wrap } from '../term/width.mjs';
import { collectBalancedEntries, readDirCached, searchContentEntries } from './explorer-index.mjs';
import { activeRootForState, filterRoots } from './explorer-scope.mjs';

const ANSI = Object.freeze({
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  inverse: '\x1b[7m',
});

const MAX_WALK_ENTRIES = 2000;
const MAX_SEARCH_RESULTS = 200;
const MAX_FUZZY_RESULTS = 200;

/**
 * Determine the path separator used by `p`.
 * @param {string} p
 * @returns {'/' | '\\'}
 */
function pathSep(p) {
  const s = String(p ?? '');
  return s.includes('\\') && !s.includes('/') ? '\\' : '/';
}

/**
 * Strip trailing separators except for filesystem roots (`/` or `C:\`).
 * @param {string} p
 * @returns {string}
 */
function trimTrailingSep(p) {
  const s = String(p ?? '');
  if (s === '/' || /^[a-zA-Z]:[\\/]?$/.test(s)) return s;
  return s.replace(/[\\/]+$/, '') || s;
}

/**
 * Join a directory path and child name using the directory's separator style.
 * @param {string} dir
 * @param {string} name
 * @returns {string}
 */
function joinPath(dir, name) {
  const cleanDir = trimTrailingSep(dir);
  const sep = pathSep(cleanDir);
  if (cleanDir.endsWith('/') || cleanDir.endsWith('\\')) {
    return `${cleanDir}${name}`;
  }
  return `${cleanDir}${sep}${name}`;
}

/**
 * Return the final segment of a path.
 * @param {string} p
 * @returns {string}
 */
function basename(p) {
  const clean = trimTrailingSep(p);
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : clean;
}

/**
 * Return the parent directory of `p`, or null if `p` is a root.
 * @param {string} p
 * @returns {string | null}
 */
function dirname(p) {
  const clean = trimTrailingSep(p);
  if (!clean || clean === '/' || /^[a-zA-Z]:[\\/]?$/.test(clean)) return null;
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  if (idx < 0) return null;
  if (idx === 0) return clean.startsWith('/') ? '/' : null;
  const parent = clean.slice(0, idx);
  if (/^[a-zA-Z]:$/.test(parent)) return `${parent}${pathSep(clean)}`;
  return parent;
}

/**
 * Compute path relative to `root`, or fallback to `basename(root)` / `p`.
 * @param {string} root
 * @param {string} p
 * @returns {string}
 */
function relativePath(root, p) {
  const cleanRoot = trimTrailingSep(root);
  const cleanP = trimTrailingSep(p);
  if (cleanP === cleanRoot) return basename(cleanRoot);
  const sep = pathSep(cleanRoot);
  const prefix = cleanRoot.endsWith(sep) ? cleanRoot : `${cleanRoot}${sep}`;
  if (cleanP.startsWith(prefix)) {
    return cleanP.slice(prefix.length);
  }
  return cleanP;
}

/**
 * Normalize a root entry into `{ path, name }`.
 * @param {string | { path?: string, name?: string }} root
 * @returns {{ path: string, name: string } | null}
 */
function normalizeRoot(root) {
  if (typeof root === 'string') {
    const clean = trimTrailingSep(root);
    return clean ? { path: clean, name: basename(clean) } : null;
  }
  if (root && typeof root === 'object' && root.path) {
    const clean = trimTrailingSep(root.path);
    return { path: clean, name: String(root.name || basename(clean)) };
  }
  return null;
}

/**
 * Read and sort directory entries (directories first, then files, alphabetically).
 * Uses `readDirCached` from `explorer-index.mjs` so directory reads can be cached in `state.dirCache`.
 * @param {object | undefined} fs
 * @param {string} dirPath
 * @param {Map<string, Array> | Record<string, Array>} [dirCache]
 * @returns {Array<{ name: string, path: string, isDir: boolean }>}
 */
function readDirEntries(fs, dirPath, dirCache) {
  if (!fs || typeof fs.readdirSync !== 'function') return [];
  const cached = readDirCached(fs, dirPath, dirCache);
  const entries = cached.map((item) => ({
    name: item.name,
    path: joinPath(dirPath, item.name),
    isDir: Boolean(item.isDirectory?.()),
  }));

  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

/**
 * Build the flattened list of currently visible tree nodes.
 * @param {object} state
 * @param {object | undefined} fs
 * @returns {Array<{ path: string, name: string, isDir: boolean, depth: number, parentPath: string | null, rootPath: string }>}
 */
export function buildVisibleTree(state, fs) {
  const roots = Array.isArray(state?.roots) ? state.roots : [];
  const expanded = state?.expanded instanceof Set ? state.expanded : new Set(state?.expanded ?? []);
  const dirCache = state?.dirCache;
  const nodes = [];

  const walk = (dirPath, depth, parentPath, rootPath) => {
    for (const entry of readDirEntries(fs, dirPath, dirCache)) {
      nodes.push({
        path: entry.path,
        name: entry.name,
        isDir: entry.isDir,
        depth,
        parentPath,
        rootPath,
      });
      if (entry.isDir && expanded.has(entry.path)) {
        walk(entry.path, depth + 1, entry.path, rootPath);
      }
    }
  };

  for (const root of roots) {
    nodes.push({
      path: root.path,
      name: root.name,
      isDir: true,
      depth: 0,
      parentPath: null,
      rootPath: root.path,
    });
    if (expanded.has(root.path)) {
      walk(root.path, 1, root.path, root.path);
    }
  }

  return nodes;
}

/**
 * Normalize an entry from `collectBalancedEntries` so paths match the root's separator style
 * and include `relPath`, `isDir`, and `rootPath` expected by the explorer view.
 * @param {object} entry
 * @returns {object}
 */
function normalizeIndexEntry(entry) {
  const rootPath = entry.root;
  const useForward = pathSep(rootPath) === '/';
  const normalizedPath = useForward ? entry.path.replace(/\\/g, '/') : entry.path;
  const normalizedRel = useForward ? entry.relativePath.replace(/\\/g, '/') : entry.relativePath;
  return {
    ...entry,
    path: normalizedPath,
    relativePath: normalizedRel,
    relPath: normalizedRel,
    isDir: Boolean(entry.isDirectory),
    rootPath,
  };
}

/**
 * Wrap `fs` for `collectBalancedEntries` so POSIX-style root paths (`/repo`)
 * still resolve when `node:path` joins with backslashes on Windows.
 * @param {object} fs
 * @param {Array<{ path: string }>} roots
 * @returns {object}
 */
function wrapFsForIndex(fs, roots) {
  if (!fs) return fs;
  const hasPosixRoot = Array.isArray(roots) && roots.some((r) => pathSep(r?.path) === '/');
  if (!hasPosixRoot) return fs;
  const norm = (p) => (typeof p === 'string' && p.startsWith('\\') ? p.replace(/\\/g, '/') : p);
  return {
    ...fs,
    readdirSync: fs.readdirSync ? (p, opts) => fs.readdirSync(norm(p), opts) : undefined,
    statSync: fs.statSync ? (p) => fs.statSync(norm(p)) : undefined,
    lstatSync: fs.lstatSync ? (p) => fs.lstatSync(norm(p)) : undefined,
    readFileSync: fs.readFileSync ? (p, enc) => fs.readFileSync(norm(p), enc) : undefined,
  };
}

/**
 * Build a balanced fuzzy/search index across all roots using `collectBalancedEntries`.
 * @param {Array<{ path: string, name: string }>} roots
 * @param {object | undefined} fs
 * @returns {Array<object>}
 */
function buildFuzzyIndex(roots, fs) {
  if (!fs || typeof fs.readdirSync !== 'function') return [];
  return collectBalancedEntries(roots, wrapFsForIndex(fs, roots), { maxEntries: MAX_WALK_ENTRIES }).map(
    normalizeIndexEntry
  );
}

/**
 * Compute fuzzy-matched entries for `query` using `fuzzyScore` and `state.fuzzyIndex`.
 * Also includes matching root repositories via `filterRoots`.
 * @param {object} state
 * @param {string} query
 * @param {object | undefined} fs
 * @returns {Array<{ path: string, name: string, relPath: string, isDir: boolean, rootPath: string, score: number }>}
 */
function computeFuzzyMatches(state, query, fs) {
  const entries = Array.isArray(state?.fuzzyIndex)
    ? state.fuzzyIndex
    : buildFuzzyIndex(state?.roots ?? [], fs);
  const q = String(query ?? '').trim();
  if (!q) {
    return entries.slice(0, MAX_FUZZY_RESULTS).map((e) => ({ ...e, score: 1 }));
  }

  const scored = [];
  const seenPaths = new Set();

  for (const root of filterRoots(state?.roots ?? [], q)) {
    const score = Math.max(fuzzyScore(q, root.name), fuzzyScore(q, root.path));
    if (score >= 0) {
      seenPaths.add(root.path);
      scored.push({
        path: root.path,
        name: root.name,
        relPath: root.name,
        isDir: true,
        rootPath: root.path,
        score,
      });
    }
  }

  for (const entry of entries) {
    if (seenPaths.has(entry.path)) continue;
    const score = Math.max(fuzzyScore(q, entry.name), fuzzyScore(q, entry.relPath));
    if (score >= 0) {
      seenPaths.add(entry.path);
      scored.push({ ...entry, score });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.relPath.length !== b.relPath.length) return a.relPath.length - b.relPath.length;
    return a.relPath.localeCompare(b.relPath);
  });

  return scored.slice(0, MAX_FUZZY_RESULTS);
}

/**
 * Search file contents across indexed entries using `searchContentEntries`.
 * @param {object} state
 * @param {string} query
 * @param {object | undefined} fs
 * @returns {Array<{ path: string, relPath: string, rootPath: string, line: number, text: string }>}
 */
function searchContent(state, query, fs) {
  const q = String(query ?? '');
  if (!q || !fs || typeof fs.readFileSync !== 'function') return [];
  const entries = Array.isArray(state?.fuzzyIndex)
    ? state.fuzzyIndex
    : buildFuzzyIndex(state?.roots ?? [], fs);
  return searchContentEntries(entries, q, fs, { maxResults: MAX_SEARCH_RESULTS }).map((hit) => ({
    path: hit.path,
    relPath: hit.relativePath ?? hit.entry?.relPath ?? hit.path,
    rootPath: hit.root ?? hit.entry?.rootPath,
    line: hit.line,
    text: hit.text,
  }));
}

/**
 * Return a new Set containing `expanded` plus all ancestor directories of `targetPath` up to `rootPath`.
 * @param {Set<string>} expanded
 * @param {string} targetPath
 * @param {string} rootPath
 * @returns {Set<string>}
 */
function expandAncestors(expanded, targetPath, rootPath) {
  const next = new Set(expanded);
  const cleanRoot = trimTrailingSep(rootPath);
  next.add(cleanRoot);

  let cur = dirname(targetPath);
  let guard = 0;
  while (cur && guard < 100) {
    guard += 1;
    const cleanCur = trimTrailingSep(cur);
    next.add(cleanCur);
    if (cleanCur === cleanRoot) break;
    cur = dirname(cleanCur);
  }
  return next;
}

/**
 * Clamp `cursor` to valid bounds `[0, Math.max(0, count - 1)]`.
 * @param {number} cursor
 * @param {number} count
 * @returns {number}
 */
function clampCursor(cursor, count) {
  if (count <= 0) return 0;
  const n = Number.isInteger(cursor) ? cursor : 0;
  return Math.max(0, Math.min(n, count - 1));
}

/**
 * Create initial pure state for the file explorer view.
 * @param {{ roots?: Array<string | { path: string, name?: string }> }} [options]
 * @returns {object}
 */
export function explorerState({ roots = [] } = {}) {
  const normalizedRoots = (Array.isArray(roots) ? roots : [roots])
    .map(normalizeRoot)
    .filter(Boolean);

  return {
    roots: normalizedRoots,
    expanded: new Set(normalizedRoots.map((r) => r.path)),
    cursor: 0,
    treeScroll: 0,
    previewPath: null,
    previewScroll: 0,
    focus: 'tree',
    mode: 'tree',
    query: '',
    fuzzyCursor: 0,
    searchCursor: 0,
    searchResults: [],
    dirCache: new Map(),
    fuzzyIndex: null,
  };
}

/**
 * Normalize `(str, key)` using `decodeExtendedKey` so both readline objects and raw strings work.
 * @param {string | undefined} str
 * @param {object | string | undefined} key
 * @returns {{ raw: string, name: string, ctrl: boolean, meta: boolean, shift: boolean, isEscape: boolean }}
 */
function normalizeKeyInput(str, key) {
  const [decStr, decKey] = decodeExtendedKey(str, key);
  const isObj = decKey && typeof decKey === 'object';
  const seq = isObj && typeof decKey.sequence === 'string' ? decKey.sequence : '';
  const raw =
    typeof decStr === 'string' && decStr.length > 0
      ? decStr
      : seq.length === 1
        ? seq
        : typeof decKey === 'string' && decKey.length === 1
          ? decKey
          : '';
  const keyName = isObj && decKey.name ? String(decKey.name).toLowerCase() : '';
  const name = keyName || (raw === ' ' ? 'space' : raw.toLowerCase());

  return {
    raw,
    name,
    ctrl: Boolean(isObj && decKey.ctrl),
    meta: Boolean(isObj && decKey.meta),
    shift: Boolean(isObj && decKey.shift),
    isEscape: isEscapeKey(decStr, decKey),
  };
}

/**
 * Handle keypresses in `/` fuzzy find mode.
 */
function handleFuzzyKey(state, k, fs) {
  if (k.isEscape) {
    return { state: { ...state, mode: 'tree', query: '', fuzzyCursor: 0 } };
  }

  const matches = computeFuzzyMatches(state, state.query, fs);

  if (k.name === 'up' || (k.ctrl && k.name === 'p')) {
    const nextCur = clampCursor(state.fuzzyCursor - 1, matches.length);
    return { state: { ...state, fuzzyCursor: nextCur } };
  }
  if (k.name === 'down' || (k.ctrl && k.name === 'n')) {
    const nextCur = clampCursor(state.fuzzyCursor + 1, matches.length);
    return { state: { ...state, fuzzyCursor: nextCur } };
  }
  if (k.name === 'backspace') {
    const nextQuery = state.query.slice(0, -1);
    return { state: { ...state, query: nextQuery, fuzzyCursor: 0 } };
  }
  if (k.name === 'return' || k.name === 'enter') {
    const match = matches[clampCursor(state.fuzzyCursor, matches.length)];
    if (!match) {
      return { state: { ...state, mode: 'tree', query: '', fuzzyCursor: 0 } };
    }
    const nextExpanded = expandAncestors(state.expanded, match.path, match.rootPath);
    const nextState = {
      ...state,
      expanded: nextExpanded,
      mode: 'tree',
      query: '',
      fuzzyCursor: 0,
    };
    const items = buildVisibleTree(nextState, fs);
    const idx = items.findIndex((it) => it.path === match.path);
    return {
      state: {
        ...nextState,
        cursor: idx >= 0 ? idx : 0,
        previewPath: match.isDir ? state.previewPath : match.path,
        previewScroll: match.isDir ? state.previewScroll : 0,
      },
    };
  }
  if (k.raw.length === 1 && !k.ctrl && !k.meta && k.raw >= ' ') {
    return { state: { ...state, query: state.query + k.raw, fuzzyCursor: 0 } };
  }
  return { state };
}

/**
 * Handle keypresses in `?` content search mode.
 */
function handleSearchKey(state, k, fs) {
  if (k.isEscape) {
    return { state: { ...state, mode: 'tree', query: '', searchCursor: 0, searchResults: [] } };
  }

  const results = Array.isArray(state.searchResults) ? state.searchResults : [];

  if (k.name === 'up' || (k.ctrl && k.name === 'p')) {
    const nextCur = clampCursor(state.searchCursor - 1, results.length);
    return { state: { ...state, searchCursor: nextCur } };
  }
  if (k.name === 'down' || (k.ctrl && k.name === 'n')) {
    const nextCur = clampCursor(state.searchCursor + 1, results.length);
    return { state: { ...state, searchCursor: nextCur } };
  }
  if (k.name === 'backspace') {
    const nextQuery = state.query.slice(0, -1);
    const nextResults = nextQuery ? searchContent(state, nextQuery, fs) : [];
    return { state: { ...state, query: nextQuery, searchCursor: 0, searchResults: nextResults } };
  }
  if (k.name === 'return' || k.name === 'enter') {
    const hit = results[clampCursor(state.searchCursor, results.length)];
    if (!hit) {
      return { state: { ...state, mode: 'tree', query: '', searchCursor: 0, searchResults: [] } };
    }
    const nextExpanded = expandAncestors(state.expanded, hit.path, hit.rootPath);
    const nextState = {
      ...state,
      expanded: nextExpanded,
      mode: 'tree',
      query: '',
      searchCursor: 0,
      searchResults: [],
      previewPath: hit.path,
      previewScroll: Math.max(0, hit.line - 1),
    };
    const items = buildVisibleTree(nextState, fs);
    const idx = items.findIndex((it) => it.path === hit.path);
    return { state: { ...nextState, cursor: idx >= 0 ? idx : 0 } };
  }
  if (k.raw.length === 1 && !k.ctrl && !k.meta && k.raw >= ' ') {
    const nextQuery = state.query + k.raw;
    const nextResults = searchContent(state, nextQuery, fs);
    return { state: { ...state, query: nextQuery, searchCursor: 0, searchResults: nextResults } };
  }
  return { state };
}

/**
 * Pure key handler for the explorer view.
 * Returns `{ state, action? }` where `action` may be:
 * - `{ type: 'open-editor', path }`
 * - `{ type: 'new-session', path }`
 * - `{ type: 'close' }`
 *
 * @param {object} state
 * @param {string | undefined} str
 * @param {object | string | undefined} key
 * @param {{ fs?: object }} [options]
 * @returns {{ state: object, action?: object }}
 */
export function explorerKey(state, str, key, { fs } = {}) {
  const k = normalizeKeyInput(str, key);

  if (state?.mode === 'fuzzy') {
    return handleFuzzyKey(state, k, fs);
  }
  if (state?.mode === 'search') {
    return handleSearchKey(state, k, fs);
  }

  if (k.isEscape || k.raw === 'q') {
    return { state, action: { type: 'close' } };
  }

  if (k.raw === '/') {
    const fuzzyIndex = Array.isArray(state.fuzzyIndex)
      ? state.fuzzyIndex
      : buildFuzzyIndex(state.roots, fs);
    return { state: { ...state, mode: 'fuzzy', query: '', fuzzyCursor: 0, fuzzyIndex } };
  }
  if (k.raw === '?') {
    return { state: { ...state, mode: 'search', query: '', searchCursor: 0, searchResults: [] } };
  }
  if (k.raw === 'r') {
    return { state: { ...state, dirCache: new Map(), fuzzyIndex: null } };
  }

  if (k.name === 'tab') {
    return { state: { ...state, focus: state.focus === 'preview' ? 'tree' : 'preview' } };
  }

  if (k.name === 'pagedown' || (k.ctrl && k.name === 'd')) {
    return { state: { ...state, previewScroll: Math.max(0, (state.previewScroll ?? 0) + 10) } };
  }
  if (k.name === 'pageup' || (k.ctrl && k.name === 'u')) {
    return { state: { ...state, previewScroll: Math.max(0, (state.previewScroll ?? 0) - 10) } };
  }

  const items = buildVisibleTree(state, fs);
  const cursor = clampCursor(state?.cursor ?? 0, items.length);
  const selected = items[cursor] ?? null;

  if (k.raw === 'j' || k.name === 'down') {
    if (state.focus === 'preview') {
      return { state: { ...state, previewScroll: (state.previewScroll ?? 0) + 1 } };
    }
    return { state: { ...state, cursor: clampCursor(cursor + 1, items.length) } };
  }
  if (k.raw === 'k' || k.name === 'up') {
    if (state.focus === 'preview') {
      return { state: { ...state, previewScroll: Math.max(0, (state.previewScroll ?? 0) - 1) } };
    }
    return { state: { ...state, cursor: clampCursor(cursor - 1, items.length) } };
  }
  if (k.raw === 'g' || k.name === 'home') {
    return { state: { ...state, cursor: 0 } };
  }
  if (k.raw === 'G' || k.name === 'end') {
    return { state: { ...state, cursor: Math.max(0, items.length - 1) } };
  }

  if (k.raw === 'l' || k.name === 'right') {
    if (selected?.isDir) {
      const expanded = new Set(state.expanded);
      if (!expanded.has(selected.path)) {
        expanded.add(selected.path);
        return { state: { ...state, expanded, cursor } };
      }
      if (items[cursor + 1]?.parentPath === selected.path) {
        return { state: { ...state, cursor: cursor + 1 } };
      }
    }
    return { state };
  }

  if (k.raw === 'h' || k.name === 'left') {
    const expanded = new Set(state.expanded);
    if (selected?.isDir && expanded.has(selected.path)) {
      expanded.delete(selected.path);
      return { state: { ...state, expanded, cursor } };
    }
    if (selected?.parentPath) {
      const parentIdx = items.findIndex((it) => it.path === selected.parentPath);
      if (parentIdx >= 0) {
        return { state: { ...state, cursor: parentIdx } };
      }
    }
    return { state };
  }

  if (k.name === 'return' || k.name === 'enter') {
    if (!selected) return { state };
    if (selected.isDir) {
      const expanded = new Set(state.expanded);
      if (expanded.has(selected.path)) {
        expanded.delete(selected.path);
      } else {
        expanded.add(selected.path);
      }
      return { state: { ...state, expanded, cursor } };
    }
    return { state: { ...state, previewPath: selected.path, previewScroll: 0 } };
  }

  if (k.raw === 'e' || k.raw === 'o') {
    const targetPath = selected?.path ?? state.previewPath;
    if (!targetPath) return { state };
    return { state, action: { type: 'open-editor', path: targetPath } };
  }

  if (k.raw === 'n') {
    const targetPath = selected?.path ?? activeRootForState(state, items)?.path;
    if (!targetPath) return { state };
    return { state, action: { type: 'new-session', path: targetPath } };
  }

  return { state };
}

/**
 * Slice a list of lines so `selectedIdx` stays visible within `height` rows.
 * @param {string[]} lines
 * @param {number} selectedIdx
 * @param {number} height
 * @returns {string[]}
 */
function scrollWindow(lines, selectedIdx, height) {
  if (lines.length <= height) return lines;
  const safeSel = Math.max(0, Math.min(selectedIdx, lines.length - 1));
  const start = Math.max(0, Math.min(safeSel - Math.floor(height / 2), lines.length - height));
  return lines.slice(start, start + height);
}

/**
 * Build left-pane lines for the current mode (`tree`, `fuzzy`, or `search`).
 */
function renderLeftPane(state, fs, bodyHeight) {
  if (state.mode === 'fuzzy') {
    const matches = computeFuzzyMatches(state, state.query, fs);
    if (matches.length === 0) {
      return [`${ANSI.dim}(no fuzzy matches)${ANSI.reset}`];
    }
    const sel = clampCursor(state.fuzzyCursor, matches.length);
    const lines = matches.map((m, idx) => {
      const marker = idx === sel ? '>' : ' ';
      const suffix = m.isDir ? '/' : '';
      const label = `${marker} ${m.relPath}${suffix}`;
      return idx === sel ? `${ANSI.inverse}${label}${ANSI.reset}` : label;
    });
    return scrollWindow(lines, sel, bodyHeight);
  }

  if (state.mode === 'search') {
    const results = Array.isArray(state.searchResults) ? state.searchResults : [];
    if (!state.query) {
      return [`${ANSI.dim}(type to search file contents)${ANSI.reset}`];
    }
    if (results.length === 0) {
      return [`${ANSI.dim}(no search results)${ANSI.reset}`];
    }
    const sel = clampCursor(state.searchCursor, results.length);
    const lines = results.map((hit, idx) => {
      const marker = idx === sel ? '>' : ' ';
      const label = `${marker} ${hit.relPath}:${hit.line}: ${hit.text}`;
      return idx === sel ? `${ANSI.inverse}${label}${ANSI.reset}` : label;
    });
    return scrollWindow(lines, sel, bodyHeight);
  }

  const items = buildVisibleTree(state, fs);
  if (items.length === 0) {
    return [`${ANSI.dim}(no roots)${ANSI.reset}`];
  }
  const expanded = state.expanded instanceof Set ? state.expanded : new Set(state.expanded ?? []);
  const sel = clampCursor(state.cursor, items.length);
  const lines = items.map((item, idx) => {
    const indent = '  '.repeat(item.depth);
    const icon = item.isDir ? (expanded.has(item.path) ? '▾ ' : '▸ ') : '  ';
    const marker = idx === sel ? '>' : ' ';
    const name = item.isDir ? `${ANSI.cyan}${item.name}/${ANSI.reset}` : item.name;
    const row = `${marker}${indent}${icon}${name}`;
    return idx === sel ? `${ANSI.bold}${row}${ANSI.reset}` : row;
  });
  return scrollWindow(lines, sel, bodyHeight);
}

/**
 * Build right-pane preview lines for `state.previewPath`.
 */
function renderPreviewPane(state, fs, rightWidth, bodyHeight) {
  if (!state.previewPath) {
    return [`${ANSI.dim}(select a file and press Enter to preview)${ANSI.reset}`];
  }
  if (!fs || typeof fs.readFileSync !== 'function') {
    return [`${ANSI.yellow}Preview unavailable (no fs)${ANSI.reset}`];
  }

  let content;
  try {
    content = fs.readFileSync(state.previewPath, 'utf8');
  } catch (err) {
    return [`${ANSI.yellow}Cannot read ${state.previewPath}: ${err?.message ?? err}${ANSI.reset}`];
  }

  const rawLines = String(content ?? '').split(/\r?\n/);
  const header = `${ANSI.bold}${ANSI.green}${state.previewPath}${ANSI.reset} ${ANSI.dim}(${rawLines.length} lines)${ANSI.reset}`;
  const numWidth = String(rawLines.length).length;
  const contentWidth = Math.max(1, rightWidth - numWidth - 3);

  const wrappedBody = [];
  const scroll = Math.max(0, state.previewScroll ?? 0);
  const visibleSlice = rawLines.slice(scroll, scroll + Math.max(1, bodyHeight - 1));

  for (let i = 0; i < visibleSlice.length; i++) {
    const lineNo = String(scroll + i + 1).padStart(numWidth, ' ');
    const wrapped = wrap(visibleSlice[i], contentWidth);
    for (let j = 0; j < wrapped.length; j++) {
      const prefix = j === 0 ? `${ANSI.dim}${lineNo} │ ${ANSI.reset}` : `${' '.repeat(numWidth)}   `;
      wrappedBody.push(`${prefix}${wrapped[j]}`);
    }
  }

  return [header, ...wrappedBody].slice(0, bodyHeight);
}

/**
 * Render the explorer view as a multi-line string fitted to `{ width, height }`.
 * Uses `term/layout.mjs` `hsplit` for `tree | preview` and `term/width.mjs` helpers.
 *
 * @param {object} state
 * @param {{ width?: number, height?: number, fs?: object }} [options]
 * @returns {string}
 */
export function renderExplorer(state, { width = 80, height = 24, fs } = {}) {
  const totalWidth = Math.max(10, Math.floor(width || 80));
  const totalHeight = Math.max(3, Math.floor(height || 24));
  const bodyHeight = Math.max(1, totalHeight - 2);

  const leftWidth = Math.max(4, Math.min(totalWidth - 5, Math.floor((totalWidth - 1) * 0.35)));
  const rightWidth = Math.max(1, totalWidth - 1 - leftWidth);

  const modeBadge =
    state.mode === 'fuzzy'
      ? ` ${ANSI.yellow}[FUZZY]${ANSI.reset}`
      : state.mode === 'search'
        ? ` ${ANSI.yellow}[SEARCH]${ANSI.reset}`
        : '';
  const activeRoot =
    state.roots?.length > 3 ? activeRootForState(state, buildVisibleTree(state, fs)) : null;
  const rootLabel = activeRoot
    ? `${activeRoot.name} (${state.roots.length} roots)`
    : state.roots?.map((r) => r.name).join(', ') || '(empty)';
  const header = padEnd(
    truncate(`${ANSI.bold}Explorer${ANSI.reset} ${ANSI.dim}${rootLabel}${ANSI.reset}${modeBadge}`, totalWidth),
    totalWidth
  );

  const leftLines = renderLeftPane(state, fs, bodyHeight);
  const rightLines = renderPreviewPane(state, fs, rightWidth, bodyHeight);
  const bodyRows = hsplit(
    [
      { lines: leftLines, width: leftWidth },
      { lines: rightLines, width: rightWidth },
    ],
    { height: bodyHeight, sep: '│' }
  );

  let footerText;
  if (state.mode === 'fuzzy') {
    const count = computeFuzzyMatches(state, state.query, fs).length;
    footerText = `/ ${state.query}  (${count} matches)  Enter jump · Esc cancel`;
  } else if (state.mode === 'search') {
    const count = Array.isArray(state.searchResults) ? state.searchResults.length : 0;
    footerText = `? ${state.query}  (${count} hits)  Enter jump · Esc cancel`;
  } else {
    footerText = 'j/k move · h/l fold · Enter preview · / fuzzy · ? search · r refresh · e edit · n session · q close';
  }
  const footer = padEnd(truncate(`${ANSI.dim}${footerText}${ANSI.reset}`, totalWidth), totalWidth);

  return [header, ...bodyRows, footer].join('\n');
}
