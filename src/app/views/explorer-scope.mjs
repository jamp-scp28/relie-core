/**
 * Scope helpers for the TUI file explorer: resolving the active repository root
 * under the cursor and filtering large root lists.
 */

import { fuzzyScore } from '../input.mjs';

/**
 * Strip trailing path separators except for filesystem roots (`/` or `C:\`).
 * @param {string} p
 * @returns {string}
 */
function trimTrailingSep(p) {
  const s = String(p ?? '');
  if (s === '/' || /^[a-zA-Z]:[\\/]?$/.test(s)) return s;
  return s.replace(/[\\/]+$/, '') || s;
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
 * Normalize a root entry into `{ path, name }` while preserving extra fields
 * on object roots.
 * @param {string | { path?: string, name?: string }} root
 * @returns {{ path: string, name: string } | null}
 */
function normalizeRoot(root) {
  if (typeof root === 'string') {
    const clean = trimTrailingSep(root.trim());
    return clean ? { path: clean, name: basename(clean) } : null;
  }
  if (root && typeof root === 'object' && typeof root.path === 'string') {
    const clean = trimTrailingSep(root.path.trim());
    if (!clean) return null;
    const name = root.name ? String(root.name) : basename(clean);
    return root.path === clean && root.name === name ? root : { ...root, path: clean, name };
  }
  return null;
}

/**
 * Check whether `targetPath` is equal to or nested inside `rootPath`.
 * @param {string} rootPath
 * @param {string} targetPath
 * @returns {boolean}
 */
function isPathUnderRoot(rootPath, targetPath) {
  const cleanRoot = trimTrailingSep(rootPath);
  const cleanTarget = trimTrailingSep(targetPath);
  if (!cleanRoot || !cleanTarget) return false;
  if (cleanTarget === cleanRoot) return true;
  if (cleanRoot === '/' || /^[a-zA-Z]:[\\/]$/.test(cleanRoot)) {
    return cleanTarget.startsWith(cleanRoot);
  }
  return cleanTarget.startsWith(`${cleanRoot}/`) || cleanTarget.startsWith(`${cleanRoot}\\`);
}

/**
 * Find the best matching root in `roots` for a given `targetPath` (longest prefix wins).
 * @param {Array<{ path: string, name: string }>} roots
 * @param {string | undefined | null} targetPath
 * @returns {{ path: string, name: string } | null}
 */
function findRootForPath(roots, targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return null;
  const cleanTarget = trimTrailingSep(targetPath);
  let best = null;
  let bestLen = -1;
  for (const root of roots) {
    if (isPathUnderRoot(root.path, cleanTarget) && root.path.length > bestLen) {
      best = root;
      bestLen = root.path.length;
    }
  }
  return best;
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
 * Resolve the active repository root under the explorer cursor.
 *
 * Checks the visible tree item at `state.cursor` first (via `item.rootPath`,
 * then path prefix matching against `state.roots`), falls back to
 * `state.previewPath`, and finally to `state.roots[0]`.
 *
 * @param {object | null | undefined} state
 * @param {Array<{ path?: string, rootPath?: string }> | null | undefined} [items]
 * @returns {{ path: string, name: string } | null}
 */
export function activeRootForState(state, items = []) {
  const rawRoots = Array.isArray(state?.roots) ? state.roots : [];
  const roots = rawRoots.map(normalizeRoot).filter(Boolean);
  const visible = Array.isArray(items) ? items : [];

  if (visible.length > 0) {
    const idx = clampCursor(state?.cursor ?? 0, visible.length);
    const selected = visible[idx];
    if (selected) {
      if (selected.rootPath) {
        const cleanRootPath = trimTrailingSep(selected.rootPath);
        const matched = roots.find((r) => r.path === cleanRootPath);
        if (matched) return matched;
        if (roots.length === 0) {
          return { path: cleanRootPath, name: basename(cleanRootPath) };
        }
      }
      const byPath = findRootForPath(roots, selected.path);
      if (byPath) return byPath;
    }
  }

  const byPreview = findRootForPath(roots, state?.previewPath);
  if (byPreview) return byPreview;

  return roots[0] ?? null;
}

/**
 * Filter and rank a list of explorer roots against `query` using `fuzzyScore`.
 * Matches against both `name` and `path`, prioritizing name matches.
 *
 * @param {Array<string | { path?: string, name?: string }> | null | undefined} roots
 * @param {string | null | undefined} query
 * @returns {Array<{ path: string, name: string }>}
 */
export function filterRoots(roots, query) {
  if (!Array.isArray(roots) || roots.length === 0) return [];
  const normalized = roots.map(normalizeRoot).filter(Boolean);
  const q = String(query ?? '').trim();
  if (!q) return normalized;

  const scored = [];
  for (let i = 0; i < normalized.length; i++) {
    const root = normalized[i];
    const nameScore = fuzzyScore(q, root.name);
    const pathScore = fuzzyScore(q, root.path);
    if (nameScore < 0 && pathScore < 0) continue;

    // Weight name matches above path-only matches while preserving score ordering.
    const score = Math.max(nameScore >= 0 ? nameScore + 2000 : -1, pathScore);
    scored.push({ root, score, index: i });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.root.name.length !== b.root.name.length) {
      return a.root.name.length - b.root.name.length;
    }
    const cmp = a.root.name.localeCompare(b.root.name);
    return cmp !== 0 ? cmp : a.index - b.index;
  });

  return scored.map((entry) => entry.root);
}
