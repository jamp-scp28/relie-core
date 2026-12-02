import { padEnd, truncate } from './width.mjs';

/**
 * Normalize a pane descriptor into `{ lines: string[], width: number }`.
 * @param {{ lines?: string[] | string, width?: number }} pane
 * @returns {{ lines: string[], width: number }}
 */
function normalizePane(pane) {
  const rawLines = pane?.lines;
  const lines = Array.isArray(rawLines)
    ? rawLines
    : typeof rawLines === 'string'
      ? rawLines.split(/\r?\n/)
      : [];
  const width = Math.max(0, Math.floor(pane?.width ?? 0));
  return { lines, width };
}

/**
 * Horizontally split panes side-by-side into joined rows of uniform height.
 * Each pane cell is truncated and padded to `pane.width` using `width.mjs`.
 *
 * @param {Array<{ lines: string[] | string, width: number }>} panes
 * @param {{ height?: number, sep?: string }} [options]
 * @returns {string[]}
 */
export function hsplit(panes = [], options = {}) {
  const normalized = panes.map(normalizePane);
  const sep = options?.sep ?? '│';
  const rawHeight = options?.height;
  const height =
    rawHeight !== undefined && rawHeight !== null
      ? Math.max(0, Math.floor(rawHeight))
      : normalized.reduce((max, p) => Math.max(max, p.lines.length), 0);

  if (height === 0) return [];
  if (normalized.length === 0) {
    return Array.from({ length: height }, () => '');
  }

  const rows = [];
  for (let i = 0; i < height; i++) {
    const cells = normalized.map((pane) => {
      const line = pane.lines[i] ?? '';
      return padEnd(truncate(line, pane.width), pane.width);
    });
    rows.push(cells.join(sep));
  }
  return rows;
}
