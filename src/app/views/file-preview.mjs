/**
 * Cached file preview renderer for TUI views.
 * Reads each file at most once per (path, mtimeMs, size) and caches
 * width-dependent markdown/raw line layouts in an LRU cache.
 */

import nodeFs from 'node:fs';
import nodePath from 'node:path';
import { renderMarkdown } from '../markdown.mjs';
import { wrap } from '../term/width.mjs';

const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  yellow: '\x1b[33m',
};

export const MAX_PREVIEW_BYTES = 1024 * 1024;
export const MAX_LARGE_LINES = 5000;

const MARKDOWN_EXTS = new Set(['.md', '.markdown']);

/**
 * Create an LRU cache for file preview entries.
 * @param {{ max?: number }} [options]
 */
export function createPreviewCache({ max = 16 } = {}) {
  const limit = Number.isFinite(Number(max)) ? Math.max(0, Math.floor(Number(max))) : 16;
  const entries = new Map();

  return {
    get max() {
      return limit;
    },
    get size() {
      return entries.size;
    },
    has(key) {
      return entries.has(key);
    },
    get(key) {
      if (!entries.has(key)) return undefined;
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key, value) {
      if (limit <= 0) return this;
      if (entries.has(key)) {
        entries.delete(key);
      } else if (entries.size >= limit) {
        const oldestKey = entries.keys().next().value;
        entries.delete(oldestKey);
      }
      entries.set(key, value);
      return this;
    },
    delete(key) {
      return entries.delete(key);
    },
    clear() {
      entries.clear();
    },
  };
}

function buildRawLines(rawLines, width, { isLarge = false, actualSize = 0 } = {}) {
  const numWidth = Math.max(1, String(rawLines.length).length);
  const contentWidth = Math.max(1, width - numWidth - 3);
  const out = [];

  if (isLarge) {
    const mb = (actualSize / MAX_PREVIEW_BYTES).toFixed(2);
    const notice = `${ANSI.yellow}Notice: file >1MB (${mb} MB) — showing raw first ${MAX_LARGE_LINES} lines${ANSI.reset}`;
    out.push(...wrap(notice, width));
  }

  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = String(i + 1).padStart(numWidth, ' ');
    const wrapped = wrap(rawLines[i], contentWidth);
    for (let j = 0; j < wrapped.length; j++) {
      const prefix =
        j === 0 ? `${ANSI.dim}${lineNo} │ ${ANSI.reset}` : `${' '.repeat(numWidth)}   `;
      out.push(`${prefix}${wrapped[j]}`);
    }
  }

  return out;
}

function loadPreviewEntry(filePath, fs, cache) {
  let stat = null;
  if (typeof fs.statSync === 'function') {
    stat = fs.statSync(filePath);
    if (stat?.isDirectory?.()) {
      throw new Error('is a directory');
    }
  }

  const mtimeMs = Number.isFinite(stat?.mtimeMs) ? stat.mtimeMs : 0;
  const size = Number.isFinite(stat?.size) ? stat.size : 0;

  const cached = cache?.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached;
  }

  const content = String(fs.readFileSync(filePath, 'utf8') ?? '');
  const actualSize = Number.isFinite(stat?.size) ? stat.size : Buffer.byteLength(content, 'utf8');
  const isLarge = actualSize > MAX_PREVIEW_BYTES;
  const splitLines = content.split(/\r?\n/);
  const rawLines = isLarge ? splitLines.slice(0, MAX_LARGE_LINES) : splitLines;

  const entry = {
    mtimeMs,
    size,
    actualSize,
    isLarge,
    content: isLarge ? null : content,
    rawLines,
    renderedByWidth: new Map(),
    rawByWidth: new Map(),
  };

  cache?.set(filePath, entry);
  return entry;
}

/**
 * Render a file preview slice `{ lines, total }` for the given viewport and mode.
 *
 * @param {string} filePath
 * @param {{
 *   width?: number,
 *   height?: number,
 *   scroll?: number,
 *   mode?: 'auto' | 'raw' | 'rendered',
 *   fs?: object,
 *   cache?: ReturnType<typeof createPreviewCache> | Map | null,
 * }} [options]
 * @returns {{ lines: string[], total: number }}
 */
export function renderFilePreview(
  filePath,
  {
    width = 80,
    height = 24,
    scroll = 0,
    mode = 'auto',
    fs = nodeFs,
    cache = null,
  } = {},
) {
  const w = Math.max(1, Math.floor(Number(width) || 80));
  const h = Number.isFinite(Number(height)) ? Math.max(0, Math.floor(Number(height))) : 24;

  if (!filePath) {
    const msg = `${ANSI.dim}(no file selected)${ANSI.reset}`;
    return { lines: h > 0 ? [msg] : [], total: 1 };
  }

  if (!fs || typeof fs.readFileSync !== 'function') {
    const msg = `${ANSI.yellow}Preview unavailable (no fs)${ANSI.reset}`;
    return { lines: h > 0 ? [msg] : [], total: 1 };
  }

  let entry;
  try {
    entry = loadPreviewEntry(filePath, fs, cache);
  } catch (err) {
    const msg = `${ANSI.yellow}Cannot read ${filePath}: ${err?.message ?? err}${ANSI.reset}`;
    const wrapped = wrap(msg, w);
    return { lines: wrapped.slice(0, h), total: wrapped.length };
  }

  const ext = nodePath.extname(String(filePath)).toLowerCase();
  const isMarkdown = MARKDOWN_EXTS.has(ext);
  const useMarkdown = !entry.isLarge && isMarkdown && mode !== 'raw';

  let allLines;
  if (useMarkdown) {
    allLines = entry.renderedByWidth.get(w);
    if (!allLines) {
      allLines = renderMarkdown(entry.content, w).split('\n');
      entry.renderedByWidth.set(w, allLines);
    }
  } else {
    allLines = entry.rawByWidth.get(w);
    if (!allLines) {
      allLines = buildRawLines(entry.rawLines, w, {
        isLarge: entry.isLarge,
        actualSize: entry.actualSize,
      });
      entry.rawByWidth.set(w, allLines);
    }
  }

  const total = allLines.length;
  const maxScroll = Math.max(0, total - h);
  const clampedScroll = Math.max(0, Math.min(Math.floor(Number(scroll) || 0), maxScroll));

  return {
    lines: allLines.slice(clampedScroll, clampedScroll + h),
    total,
  };
}

export default renderFilePreview;
