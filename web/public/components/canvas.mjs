/**
 * Branch canvas: the trunk session on the left, one outbound arc per branch labeled with its job,
 * and a return arc once the branch finished, carrying its status and metadata back to the parent.
 * Pure SVG built with createElementNS; no dependencies.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const ROW_H = 64;
const TOP = 44;
const TRUNK_X = 56;
const DEPTH_X = 240;
const LABEL_MAX = 54;

const STATUS_GLYPH = { running: '◌', done: '✓', failed: '✗', pruned: '–' };

function s(tag, attrs = {}, ...kids) {
  const el = globalThis.document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, String(v));
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.appendChild(typeof kid === 'object' ? kid : globalThis.document.createTextNode(String(kid)));
  }
  return el;
}

function clip(text, max = LABEL_MAX) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Flattens the branch tree into rows `{branch, depth, parentRow}` in display order. */
export function flattenBranches(branches, depth = 1, parentRow = -1, out = []) {
  for (const branch of branches ?? []) {
    const row = out.length;
    out.push({ branch, depth, parentRow });
    flattenBranches(branch.children, depth + 1, row, out);
  }
  return out;
}

function returnMeta(branch) {
  const r = branch.returned ?? {};
  const parts = [`${STATUS_GLYPH[branch.status] ?? ''} ${branch.status}`];
  if (r.model || r.engine) parts.push(r.model || r.engine);
  if (r.branch) parts.push(r.branch);
  if (r.summary) parts.push(clip(r.summary, 70));
  return parts.join(' · ');
}

/**
 * Renders the canvas SVG for `tree` (`{trunk, branches}` from `/api/tree/:id`).
 * @param {{tree: any, selectedId?: string|null, onSelect?: (branch: any) => void}} opts
 */
export function renderCanvas({ tree, selectedId = null, onSelect = () => {} }) {
  const rows = flattenBranches(tree?.branches ?? []);
  const maxDepth = rows.reduce((m, r) => Math.max(m, r.depth), 1);
  const height = Math.max(160, TOP + Math.max(rows.length, 1) * ROW_H + 24);
  const width = TRUNK_X + maxDepth * DEPTH_X + 560;
  const trunkY = TOP + ((Math.max(rows.length, 1) - 1) * ROW_H) / 2;

  const pos = (row) => ({ x: TRUNK_X + rows[row].depth * DEPTH_X, y: TOP + row * ROW_H });
  const parentPos = (row) => (rows[row].parentRow < 0 ? { x: TRUNK_X, y: trunkY } : pos(rows[row].parentRow));

  const defs = s(
    'defs',
    {},
    ...['out', 'running', 'done', 'failed', 'pruned'].map((k) =>
      s(
        'marker',
        { id: `arrow-${k}`, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' },
        s('path', { d: 'M0,0 L10,5 L0,10 z', class: `arrowhead arrowhead-${k}` }),
      ),
    ),
  );

  const arcs = [];
  const nodes = [];
  rows.forEach(({ branch }, row) => {
    const p = parentPos(row);
    const c = pos(row);
    const midX = (p.x + c.x) / 2;
    const finished = branch.status !== 'running';
    const selected = branch.id === selectedId;
    const select = () => onSelect(branch);

    // Outbound: parent -> branch, labeled with the job.
    arcs.push(
      s('path', {
        d: `M${p.x + 12},${p.y} C${midX},${p.y} ${midX},${c.y - 6} ${c.x - 12},${c.y - 6}`,
        class: `arc arc-out ${branch.status === 'running' ? 'is-running' : ''}`,
        'marker-end': 'url(#arrow-out)',
      }),
    );
    // Return: branch -> parent, only once it came back.
    if (finished) {
      arcs.push(
        s('path', {
          d: `M${c.x - 12},${c.y + 6} C${midX},${c.y + 6} ${midX},${p.y + 4} ${p.x + 12},${p.y + 4}`,
          class: `arc arc-back arc-${branch.status}`,
          'marker-end': `url(#arrow-${branch.status})`,
        }),
      );
    }

    nodes.push(
      s(
        'g',
        { class: `branch status-${branch.status} ${selected ? 'is-selected' : ''}`, tabindex: 0, onClick: select },
        s('rect', { x: c.x - 4, y: c.y - 24, width: 520, height: 48, rx: 8, class: 'branch-hit' }),
        s('circle', { cx: c.x, cy: c.y, r: 9, class: 'branch-dot' }),
        s('text', { x: c.x + 18, y: c.y - 4, class: 'branch-label' }, `→ ${clip(branch.label)}`),
        s('text', { x: c.x + 18, y: c.y + 14, class: 'branch-meta' }, finished ? `↩ ${returnMeta(branch)}` : `${branch.kind === 'task' ? 'task' : 'session'} · running…`),
      ),
    );
  });

  const trunk = s(
    'g',
    { class: 'trunk-node' },
    s('circle', { cx: TRUNK_X, cy: trunkY, r: 14, class: 'trunk-dot' }),
    s('text', { x: TRUNK_X, y: trunkY + 34, class: 'trunk-label', 'text-anchor': 'middle' }, 'trunk'),
  );

  const empty = rows.length === 0
    ? s('text', { x: TRUNK_X + 40, y: trunkY + 5, class: 'branch-meta' }, 'No branches yet. Ask the trunk to launch a batch or spawn a sub-session.')
    : null;

  return s('svg', { class: 'tree-svg', width, height, viewBox: `0 0 ${width} ${height}` }, defs, ...arcs, trunk, ...nodes, empty);
}
