/**
 * File-system indexing and content search helpers for the explorer view.
 * Accepts an injectable `fs` object for deterministic unit testing.
 */

import path from 'node:path';
import nodeFs from 'node:fs';

export const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.hg',
  '.svn',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.pytest_cache',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
  'target',
  'coverage',
]);

/**
 * Normalize a directory entry into a Dirent-compatible object.
 * @param {object|string} entry
 * @param {object} fs
 * @param {string} dirPath
 * @returns {{ name: string, isDirectory: () => boolean, isFile: () => boolean, isSymbolicLink: () => boolean }}
 */
function normalizeDirEntry(entry, fs, dirPath) {
  if (typeof entry === 'string') {
    let isDir = false;
    let isFile = true;
    let isSymlink = false;
    try {
      const stat = fs.lstatSync?.(path.join(dirPath, entry)) ?? fs.statSync?.(path.join(dirPath, entry));
      if (stat) {
        isSymlink = Boolean(stat.isSymbolicLink?.());
        isDir = Boolean(stat.isDirectory?.());
        isFile = Boolean(stat.isFile?.());
      }
    } catch {
      // Keep default file classification if stat fails.
    }
    return {
      name: entry,
      isDirectory: () => isDir,
      isFile: () => isFile,
      isSymbolicLink: () => isSymlink,
    };
  }

  const name = String(entry?.name ?? '');
  const isSymlink =
    typeof entry?.isSymbolicLink === 'function'
      ? Boolean(entry.isSymbolicLink())
      : Boolean(entry?.isSymbolicLink);
  const isDir =
    typeof entry?.isDirectory === 'function'
      ? Boolean(entry.isDirectory())
      : entry?.type === 'dir' || entry?.isDirectory === true;
  const isFile =
    typeof entry?.isFile === 'function'
      ? Boolean(entry.isFile())
      : entry?.type === 'file' || (!isDir && !isSymlink && entry?.isFile !== false);

  return {
    name,
    isDirectory: () => isDir,
    isFile: () => isFile,
    isSymbolicLink: () => isSymlink,
  };
}

/**
 * Read a directory's entries with optional Map/object caching.
 * Returns normalized Dirent-like objects sorted deterministically by name.
 * @param {object} fs
 * @param {string} dirPath
 * @param {Map<string, Array>|Record<string, Array>} [cache]
 * @returns {Array<{ name: string, isDirectory: () => boolean, isFile: () => boolean, isSymbolicLink: () => boolean }>}
 */
export function readDirCached(fs, dirPath, cache) {
  const fileSystem = fs ?? nodeFs;

  if (cache instanceof Map && cache.has(dirPath)) {
    return cache.get(dirPath);
  }
  if (cache && !(cache instanceof Map) && Object.hasOwn(cache, dirPath)) {
    return cache[dirPath];
  }

  let entries = [];
  try {
    const raw = fileSystem.readdirSync(dirPath, { withFileTypes: true });
    if (Array.isArray(raw)) {
      entries = raw
        .map((entry) => normalizeDirEntry(entry, fileSystem, dirPath))
        .filter((entry) => entry.name.length > 0)
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    }
  } catch {
    entries = [];
  }

  if (cache instanceof Map) {
    cache.set(dirPath, entries);
  } else if (cache && typeof cache === 'object') {
    cache[dirPath] = entries;
  }

  return entries;
}

/**
 * Collect file and directory entries across multiple roots using breadth-first
 * traversal balanced round-robin across roots.
 * @param {Array<string|{ path?: string, root?: string }>} roots
 * @param {object} [fs]
 * @param {{ maxEntries?: number, maxPerRoot?: number }} [options]
 * @returns {Array<{ name: string, path: string, relativePath: string, root: string, isDirectory: boolean, isFile: boolean, depth: number }>}
 */
export function collectBalancedEntries(roots, fs, options = {}) {
  if (!Array.isArray(roots) || roots.length === 0) {
    return [];
  }

  const { maxEntries = 500, maxPerRoot = Infinity } = options ?? {};
  if (maxEntries <= 0 || maxPerRoot <= 0) {
    return [];
  }

  const fileSystem = fs ?? nodeFs;
  const cache = new Map();

  const states = roots
    .map((root) => (typeof root === 'string' ? root : root?.path ?? root?.root ?? ''))
    .filter((rootPath) => typeof rootPath === 'string' && rootPath.length > 0)
    .map((rootPath) => ({
      rootPath,
      dirQueue: [{ dir: rootPath, depth: 0 }],
      pending: [],
      count: 0,
      done: false,
    }));

  const results = [];

  while (results.length < maxEntries) {
    let progressed = false;

    for (const state of states) {
      if (results.length >= maxEntries) {
        break;
      }
      if (state.done || state.count >= maxPerRoot) {
        state.done = true;
        continue;
      }

      while (state.pending.length === 0 && state.dirQueue.length > 0) {
        const { dir, depth } = state.dirQueue.shift();
        const children = readDirCached(fileSystem, dir, cache);

        for (const child of children) {
          const isDir = child.isDirectory();
          if (isDir && SKIP_DIRS.has(child.name)) {
            continue;
          }

          const fullPath = path.join(dir, child.name);
          const relativePath = path.relative(state.rootPath, fullPath);

          state.pending.push({
            name: child.name,
            path: fullPath,
            relativePath,
            root: state.rootPath,
            isDirectory: isDir,
            isFile: child.isFile(),
            depth,
          });

          if (isDir) {
            state.dirQueue.push({ dir: fullPath, depth: depth + 1 });
          }
        }
      }

      if (state.pending.length > 0) {
        results.push(state.pending.shift());
        state.count += 1;
        progressed = true;

        if (state.count >= maxPerRoot || (state.pending.length === 0 && state.dirQueue.length === 0)) {
          state.done = true;
        }
      } else {
        state.done = true;
      }
    }

    if (!progressed) {
      break;
    }
  }

  return results;
}

/**
 * Search text content across indexed file entries.
 * Skips directories, unreadable files, binary files, and files exceeding `maxFileBytes`.
 * @param {Array<object|string>} entries
 * @param {string} query
 * @param {object} [fs]
 * @param {{ maxResults?: number, maxFileBytes?: number }} [options]
 * @returns {Array<{ entry: object|string, path: string, relativePath: string, root: string|undefined, line: number, column: number, text: string, lineText: string }>}
 */
export function searchContentEntries(entries, query, fs, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return [];
  }
  if (typeof query !== 'string' || query.length === 0) {
    return [];
  }

  const { maxResults = 50, maxFileBytes = 256 * 1024 } = options ?? {};
  if (maxResults <= 0 || maxFileBytes <= 0) {
    return [];
  }

  const fileSystem = fs ?? nodeFs;
  const needle = query.toLowerCase();
  const results = [];

  for (const entry of entries) {
    if (results.length >= maxResults) {
      break;
    }

    const filePath = typeof entry === 'string' ? entry : entry?.path;
    if (typeof filePath !== 'string' || filePath.length === 0) {
      continue;
    }

    const isDirEntry =
      typeof entry?.isDirectory === 'function' ? entry.isDirectory() : entry?.isDirectory === true;
    const isFileEntry =
      typeof entry?.isFile === 'function' ? entry.isFile() : entry?.isFile !== false;

    if (isDirEntry || !isFileEntry) {
      continue;
    }

    try {
      if (typeof fileSystem.statSync === 'function') {
        const stat = fileSystem.statSync(filePath);
        if (stat?.isDirectory?.()) {
          continue;
        }
        if (typeof stat?.size === 'number' && stat.size > maxFileBytes) {
          continue;
        }
      }

      const raw = fileSystem.readFileSync(filePath, 'utf8');
      let text;
      if (Buffer.isBuffer(raw)) {
        if (raw.length > maxFileBytes || raw.includes(0)) {
          continue;
        }
        text = raw.toString('utf8');
      } else {
        text = String(raw ?? '');
        if (Buffer.byteLength(text, 'utf8') > maxFileBytes || text.includes('\0')) {
          continue;
        }
      }

      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const lineText = lines[i];
        const col = lineText.toLowerCase().indexOf(needle);
        if (col !== -1) {
          results.push({
            entry,
            path: filePath,
            relativePath: entry?.relativePath ?? filePath,
            root: entry?.root,
            line: i + 1,
            column: col + 1,
            text: lineText.trim(),
            lineText,
          });
          if (results.length >= maxResults) {
            break;
          }
        }
      }
    } catch {
      // Skip unreadable or vanished files.
    }
  }

  return results;
}
