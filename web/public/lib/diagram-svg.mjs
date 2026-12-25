/**
 * Zero-dependency layered SVG renderer for review `flow` and `sequence` diagrams.
 *
 * Pure ESM: `layoutFlow`, `layoutSequence`, and `wrapLabel` require no DOM and can run anywhere.
 * `renderDiagramSvg(block, { inspect, doc })` emits an accessible `<svg>` element where every
 * node, edge, participant, and message carries `data-target-id`, plain-text labels wrapped to
 * at most 2 lines (never parsed as markdown), and the full untruncated text inside `<title>`.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const DEFAULT_MAX_LINES = 2;
const DEFAULT_FLOW_MAX_CHARS = 26;
const DEFAULT_EDGE_MAX_CHARS = 24;
const DEFAULT_PARTICIPANT_MAX_CHARS = 20;
const DEFAULT_MESSAGE_MAX_CHARS = 28;
const CHAR_WIDTH = 6.8;
const EDGE_CHAR_WIDTH = 5.8;

const clamp = (val, min, max) => Math.max(min, Math.min(max, val));
const round1 = (val) => Math.round(val * 10) / 10;
const cleanText = (val) => (typeof val === 'string' ? val.replace(/\s+/g, ' ').trim() : String(val ?? '').replace(/\s+/g, ' ').trim());

/**
 * Word-wrap plain text into at most `maxLines` lines of roughly `maxChars` characters.
 * Preserves literal characters (underscores, asterisks, backslashes, brackets); never parses markdown.
 * Appends an ellipsis (`…`) if content is truncated past `maxLines`.
 * @param {string} text
 * @param {number} [maxChars=26]
 * @param {number} [maxLines=2]
 * @returns {string[]}
 */
export function wrapLabel(text, maxChars = DEFAULT_FLOW_MAX_CHARS, maxLines = DEFAULT_MAX_LINES) {
  const full = cleanText(text);
  if (!full) return [''];
  const limit = Math.max(4, maxChars);
  const linesLimit = Math.max(1, maxLines);

  const chunks = [];
  let rest = full;
  while (rest.length > 0 && chunks.length < linesLimit) {
    if (rest.length <= limit) {
      chunks.push(rest);
      rest = '';
      break;
    }
    if (chunks.length === linesLimit - 1) {
      const cut = rest.slice(0, limit - 1);
      const space = cut.lastIndexOf(' ');
      const kept = space > limit * 0.55 ? cut.slice(0, space) : cut;
      chunks.push(`${kept.trimEnd()}…`);
      rest = '';
      break;
    }
    const window = rest.slice(0, limit + 1);
    const space = window.lastIndexOf(' ');
    if (space > 0) {
      chunks.push(rest.slice(0, space).trimEnd());
      rest = rest.slice(space + 1).trimStart();
    } else {
      chunks.push(rest.slice(0, limit));
      rest = rest.slice(limit);
    }
  }
  return chunks.length ? chunks : [''];
}

function measureBoxWidth(lines, minW, maxW, padX = 28, charW = CHAR_WIDTH) {
  const widest = lines.reduce((m, line) => Math.max(m, line.length), 0);
  return Math.round(clamp(widest * charW + padX, minW, maxW));
}

function measureBoxHeight(lines, singleH = 40, multiH = 54) {
  return lines.length > 1 ? multiH : singleH;
}

function dedupeNodes(rawNodes) {
  const nodes = [];
  const remap = new Map();
  const byLabel = new Map();
  const byId = new Set();
  let dedupedCount = 0;

  for (let i = 0; i < (rawNodes ?? []).length; i++) {
    const raw = rawNodes[i];
    const isObj = raw != null && typeof raw === 'object';
    const label = cleanText(isObj ? (raw.label ?? raw.text ?? raw.id ?? raw.target_id ?? '') : raw);
    const origId = isObj ? String(raw.target_id ?? raw.id ?? label) : label;
    if (!origId && !label) continue;

    if (byId.has(origId)) {
      dedupedCount++;
      continue;
    }
    if (label && byLabel.has(label)) {
      remap.set(origId, byLabel.get(label));
      dedupedCount++;
      continue;
    }
    byId.add(origId);
    if (label) byLabel.set(label, origId);
    remap.set(origId, origId);
    nodes.push({
      id: origId,
      target_id: origId,
      label: label || origId,
      raw: isObj ? raw : { target_id: origId, label: label || origId },
      inputIndex: i,
    });
  }
  return { nodes, remap, byLabel, dedupedCount };
}

function normalizeEdges(rawEdges, { nodes, remap, byLabel }, idPrefix) {
  const validIds = new Set(nodes.map((n) => n.id));
  const resolveEnd = (ref) => {
    if (ref == null) return null;
    const key = String(ref);
    if (remap.has(key)) return remap.get(key);
    if (byLabel.has(cleanText(key))) return byLabel.get(cleanText(key));
    return validIds.has(key) ? key : null;
  };

  const edges = [];
  const seen = new Set();
  for (let i = 0; i < (rawEdges ?? []).length; i++) {
    const raw = rawEdges[i];
    if (!raw || typeof raw !== 'object') continue;
    const from = resolveEnd(raw.from);
    const to = resolveEnd(raw.to);
    if (!from || !to) continue;
    const label = raw.label != null ? cleanText(raw.label) : '';
    const sig = `${from}\0${to}\0${label}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    const targetId = raw.target_id != null && String(raw.target_id).trim()
      ? String(raw.target_id).trim()
      : `${idPrefix}_e${edges.length + 1}`;
    edges.push({
      id: targetId,
      target_id: targetId,
      from,
      to,
      label,
      raw,
      inputIndex: i,
    });
  }
  return edges;
}

function connectedComponents(nodes, edges) {
  const adj = new Map(nodes.map((n) => [n.id, new Set()]));
  for (const e of edges) {
    if (e.from === e.to) continue;
    adj.get(e.from)?.add(e.to);
    adj.get(e.to)?.add(e.from);
  }
  const visited = new Set();
  const comps = [];
  for (const n of nodes) {
    if (visited.has(n.id)) continue;
    const compIds = [];
    const queue = [n.id];
    visited.add(n.id);
    while (queue.length) {
      const cur = queue.shift();
      compIds.push(cur);
      for (const next of adj.get(cur) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    const idSet = new Set(compIds);
    const compNodes = nodes.filter((item) => idSet.has(item.id));
    const compEdges = edges.filter((e) => idSet.has(e.from) && idSet.has(e.to));
    comps.push({ nodes: compNodes, edges: compEdges });
  }
  return comps;
}

function assignComponentLayers(compNodes, compEdges) {
  const outgoing = new Map(compNodes.map((n) => [n.id, []]));
  for (const e of compEdges) {
    if (e.from === e.to) continue;
    outgoing.get(e.from).push(e);
  }

  // Detect cycle back-edges via deterministic DFS (order preserved).
  const color = new Map(); // 0/undefined=unvisited, 1=visiting, 2=done
  const backEdges = new Set();
  function dfs(id) {
    color.set(id, 1);
    for (const e of outgoing.get(id) ?? []) {
      const st = color.get(e.to) ?? 0;
      if (st === 1) backEdges.add(e);
      else if (st === 0) dfs(e.to);
    }
    color.set(id, 2);
  }
  for (const n of compNodes) {
    if (!color.get(n.id)) dfs(n.id);
  }

  // Longest-path layering on the acyclic edge subset (Kahn topological walk).
  const indeg = new Map(compNodes.map((n) => [n.id, 0]));
  const dagOut = new Map(compNodes.map((n) => [n.id, []]));
  for (const e of compEdges) {
    if (e.from === e.to || backEdges.has(e)) continue;
    dagOut.get(e.from).push(e.to);
    indeg.set(e.to, indeg.get(e.to) + 1);
  }

  const layer = new Map(compNodes.map((n) => [n.id, 0]));
  const ready = compNodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  while (ready.length) {
    const u = ready.shift();
    const nextLayer = layer.get(u) + 1;
    for (const v of dagOut.get(u) ?? []) {
      if (nextLayer > layer.get(v)) layer.set(v, nextLayer);
      indeg.set(v, indeg.get(v) - 1);
      if (indeg.get(v) === 0) ready.push(v);
    }
  }

  // Group into columns and run a single barycenter sweep to reduce edge crossings.
  const maxLayer = Math.max(0, ...layer.values());
  const columns = Array.from({ length: maxLayer + 1 }, () => []);
  for (const n of compNodes) columns[layer.get(n.id)].push(n);

  const indexInCol = new Map();
  const refreshOrder = () => {
    for (const col of columns) col.forEach((n, idx) => indexInCol.set(n.id, idx));
  };
  refreshOrder();

  const parents = new Map(compNodes.map((n) => [n.id, []]));
  for (const e of compEdges) {
    if (e.from === e.to || backEdges.has(e)) continue;
    if (layer.get(e.from) < layer.get(e.to)) parents.get(e.to).push(e.from);
  }
  for (let c = 1; c < columns.length; c++) {
    columns[c].sort((a, b) => {
      const pa = parents.get(a.id);
      const pb = parents.get(b.id);
      const avgA = pa.length ? pa.reduce((s, id) => s + indexInCol.get(id), 0) / pa.length : indexInCol.get(a.id);
      const avgB = pb.length ? pb.reduce((s, id) => s + indexInCol.get(id), 0) / pb.length : indexInCol.get(b.id);
      return avgA - avgB || a.inputIndex - b.inputIndex;
    });
    refreshOrder();
  }

  return { layer, columns, maxLayer };
}

function rectHitsSegment(node, y) {
  return y >= node.y - 8 && y <= node.y + node.height + 8;
}

/**
 * Pure left-to-right layered flow layout with zero overlapping nodes.
 * Deduplicates nodes by `target_id` and trimmed `label`, remapping incident edges.
 * @param {Array<{target_id?: string, id?: string, label?: string} | string>} rawNodes
 * @param {Array<{target_id?: string, from: string, to: string, label?: string}>} [rawEdges]
 * @param {object} [opts]
 */
export function layoutFlow(rawNodes = [], rawEdges = [], opts = {}) {
  const padding = opts.padding ?? 24;
  const rowGap = opts.rowGap ?? 22;
  const componentGap = opts.componentGap ?? 30;
  const baseColGap = opts.colGap ?? 68;
  const maxChars = opts.maxChars ?? DEFAULT_FLOW_MAX_CHARS;
  const edgeMaxChars = opts.edgeMaxChars ?? DEFAULT_EDGE_MAX_CHARS;
  const idPrefix = opts.idPrefix ?? 'flow';

  const deduped = dedupeNodes(rawNodes);
  const edges = normalizeEdges(rawEdges, deduped, idPrefix);

  if (!deduped.nodes.length) {
    return { width: padding * 2, height: padding * 2, layers: 0, nodes: [], edges: [], dedupedCount: deduped.dedupedCount };
  }

  // Measure every node and edge label once.
  const nodeInfo = new Map();
  for (const n of deduped.nodes) {
    const lines = wrapLabel(n.label, maxChars, DEFAULT_MAX_LINES);
    const width = measureBoxWidth(lines, 112, 224, 28, CHAR_WIDTH);
    const height = measureBoxHeight(lines, 40, 56);
    nodeInfo.set(n.id, { ...n, lines, width, height, layer: 0, order: 0, x: 0, y: 0 });
  }
  const edgeLines = new Map();
  for (const e of edges) {
    edgeLines.set(e.id, e.label ? wrapLabel(e.label, edgeMaxChars, DEFAULT_MAX_LINES) : []);
  }

  const comps = connectedComponents(deduped.nodes, edges);
  const laidComps = comps.map((comp) => {
    const assigned = assignComponentLayers(comp.nodes, comp.edges);
    for (const [id, col] of assigned.layer) nodeInfo.get(id).layer = col;
    return { ...comp, ...assigned };
  });

  const totalLayers = Math.max(...laidComps.map((c) => c.maxLayer)) + 1;
  const colWidths = Array(totalLayers).fill(112);
  for (const info of nodeInfo.values()) {
    colWidths[info.layer] = Math.max(colWidths[info.layer], info.width);
  }

  // Expand horizontal gaps between adjacent columns to fit any direct edge labels.
  const colGaps = Array(Math.max(0, totalLayers - 1)).fill(baseColGap);
  for (const e of edges) {
    const fromL = nodeInfo.get(e.from).layer;
    const toL = nodeInfo.get(e.to).layer;
    const lines = edgeLines.get(e.id);
    if (!lines.length || toL <= fromL) continue;
    const widest = lines.reduce((m, s) => Math.max(m, s.length), 0);
    const needed = clamp(Math.round(widest * EDGE_CHAR_WIDTH + 30), baseColGap, 200);
    if (toL === fromL + 1) colGaps[fromL] = Math.max(colGaps[fromL], needed);
    else colGaps[fromL] = Math.max(colGaps[fromL], Math.min(needed, 120));
  }

  const colX = [];
  let cursorX = padding;
  for (let c = 0; c < totalLayers; c++) {
    colX.push(cursorX);
    cursorX += colWidths[c] + (c < colGaps.length ? colGaps[c] : 0);
  }

  // Place each component vertically as its own band so unrelated chains stay compact.
  let cursorY = padding;
  const compBounds = new Map();
  for (const comp of laidComps) {
    let compHeight = 0;
    const colHeights = comp.columns.map((col) => {
      if (!col.length) return 0;
      const sum = col.reduce((s, n) => s + nodeInfo.get(n.id).height, 0);
      return sum + rowGap * (col.length - 1);
    });
    compHeight = Math.max(...colHeights, 40);

    // Extra top clearance if this component contains a self-loop on a top node.
    const hasSelf = comp.edges.some((e) => e.from === e.to);
    if (hasSelf) cursorY += 18;

    for (let c = 0; c < comp.columns.length; c++) {
      const col = comp.columns[c];
      let y = cursorY + (compHeight - colHeights[c]) / 2;
      col.forEach((n, order) => {
        const info = nodeInfo.get(n.id);
        info.order = order;
        // Center narrower nodes inside their column slot.
        info.x = round1(colX[c] + (colWidths[c] - info.width) / 2);
        info.y = round1(y);
        info.cx = round1(info.x + info.width / 2);
        info.cy = round1(info.y + info.height / 2);
        y += info.height + rowGap;
      });
    }

    const bounds = { top: cursorY, bottom: cursorY + compHeight };
    for (const n of comp.nodes) compBounds.set(n.id, bounds);
    cursorY += compHeight + componentGap;
  }

  const outNodes = deduped.nodes.map((n) => {
    const info = nodeInfo.get(n.id);
    return {
      id: info.id,
      target_id: info.target_id,
      label: info.label,
      lines: info.lines,
      layer: info.layer,
      order: info.order,
      x: info.x,
      y: info.y,
      width: info.width,
      height: info.height,
      cx: info.cx,
      cy: info.cy,
      raw: info.raw,
    };
  });
  const finalNodeMap = new Map(outNodes.map((n) => [n.id, n]));

  // Fan out multiple outgoing / incoming ports so arrowheads never pile on one pixel.
  const outSlots = new Map();
  const inSlots = new Map();
  for (const e of edges) {
    if (e.from === e.to) continue;
    if (!outSlots.has(e.from)) outSlots.set(e.from, []);
    if (!inSlots.has(e.to)) inSlots.set(e.to, []);
    outSlots.get(e.from).push(e.id);
    inSlots.get(e.to).push(e.id);
  }
  const portY = (node, list, edgeId) => {
    const count = list?.length ?? 1;
    if (count <= 1) return node.cy;
    const idx = list.indexOf(edgeId);
    const span = Math.min(node.height - 14, (count - 1) * 10);
    return round1(node.cy - span / 2 + (idx / (count - 1)) * span);
  };

  let maxRight = cursorX + padding;
  let maxBottom = cursorY - componentGap + padding;

  const outEdges = edges.map((e) => {
    const a = finalNodeMap.get(e.from);
    const b = finalNodeMap.get(e.to);
    const lines = edgeLines.get(e.id);

    if (a.id === b.id) {
      const sx = round1(a.x + a.width - 18);
      const sy = a.y;
      const ex = round1(a.x + a.width);
      const ey = round1(a.y + 14);
      const top = round1(a.y - 26);
      const right = round1(a.x + a.width + 24);
      maxRight = Math.max(maxRight, right + padding);
      return {
        id: e.id, target_id: e.target_id, from: e.from, to: e.to, label: e.label, lines,
        kind: 'self',
        path: `M ${sx} ${sy} C ${sx} ${top} ${right} ${top} ${ex} ${ey}`,
        labelX: round1(right),
        labelY: round1(top + 2),
        raw: e.raw,
      };
    }

    if (b.layer > a.layer) {
      const x1 = round1(a.x + a.width);
      const y1 = portY(a, outSlots.get(a.id), e.id);
      const x2 = b.x;
      const y2 = portY(b, inSlots.get(b.id), e.id);
      const midY = (y1 + y2) / 2;

      // Dodge intermediate boxes if a skip-edge spans more than one column.
      const blockers = b.layer > a.layer + 1
        ? outNodes.filter((n) => n.layer > a.layer && n.layer < b.layer && rectHitsSegment(n, midY))
        : [];
      if (blockers.length) {
        const bounds = compBounds.get(a.id);
        const routeY = round1(Math.max(bounds.bottom, ...blockers.map((n) => n.y + n.height)) + 16);
        const mx = round1((x1 + x2) / 2);
        maxBottom = Math.max(maxBottom, routeY + (lines.length ? 24 : 12) + padding);
        return {
          id: e.id, target_id: e.target_id, from: e.from, to: e.to, label: e.label, lines,
          kind: 'forward',
          path: `M ${x1} ${y1} C ${round1(x1 + 32)} ${y1} ${round1(x1 + 24)} ${routeY} ${mx} ${routeY} S ${round1(x2 - 28)} ${y2} ${x2} ${y2}`,
          labelX: mx,
          labelY: round1(routeY - 6),
          raw: e.raw,
        };
      }

      const dx = Math.max(24, round1((x2 - x1) * 0.45));
      return {
        id: e.id, target_id: e.target_id, from: e.from, to: e.to, label: e.label, lines,
        kind: 'forward',
        path: `M ${x1} ${y1} C ${round1(x1 + dx)} ${y1} ${round1(x2 - dx)} ${y2} ${x2} ${y2}`,
        labelX: round1((x1 + x2) / 2),
        labelY: round1(midY - 8),
        raw: e.raw,
      };
    }

    if (b.layer < a.layer) {
      const bounds = compBounds.get(a.id);
      const x1 = round1(a.cx);
      const y1 = round1(a.y + a.height);
      const x2 = round1(b.cx);
      const y2 = round1(b.y + b.height);
      const arcY = round1(Math.max(bounds.bottom, y1, y2) + 22);
      maxBottom = Math.max(maxBottom, arcY + (lines.length ? 22 : 10) + padding);
      return {
        id: e.id, target_id: e.target_id, from: e.from, to: e.to, label: e.label, lines,
        kind: 'back',
        path: `M ${x1} ${y1} C ${x1} ${arcY} ${x2} ${arcY} ${x2} ${y2}`,
        labelX: round1((x1 + x2) / 2),
        labelY: round1(arcY - 4),
        raw: e.raw,
      };
    }

    // Same-layer edge: curve smoothly to the right of the column slot.
    const x1 = round1(a.x + a.width);
    const y1 = a.cy;
    const x2 = round1(b.x + b.width);
    const y2 = b.cy;
    const bulge = round1(Math.max(x1, x2) + 26);
    maxRight = Math.max(maxRight, bulge + (lines.length ? 60 : 12) + padding);
    return {
      id: e.id, target_id: e.target_id, from: e.from, to: e.to, label: e.label, lines,
      kind: 'same-layer',
      path: `M ${x1} ${y1} C ${bulge} ${y1} ${bulge} ${y2} ${x2} ${y2}`,
      labelX: round1(bulge + 4),
      labelY: round1((y1 + y2) / 2),
      raw: e.raw,
    };
  });

  // Ensure label centers are accounted for in overall bounds.
  for (const e of outEdges) {
    if (!e.lines.length) continue;
    const halfW = (e.lines.reduce((m, s) => Math.max(m, s.length), 0) * EDGE_CHAR_WIDTH) / 2 + 8;
    maxRight = Math.max(maxRight, e.labelX + halfW + padding);
    maxBottom = Math.max(maxBottom, e.labelY + e.lines.length * 12 + padding);
  }

  return {
    width: Math.ceil(maxRight),
    height: Math.ceil(Math.max(maxBottom, padding * 2)),
    layers: totalLayers,
    nodes: outNodes,
    edges: outEdges,
    dedupedCount: deduped.dedupedCount,
  };
}

/**
 * Pure sequence diagram layout with vertical lifelines and ordered horizontal messages.
 * Deduplicates participants by `target_id` and trimmed `label`.
 * @param {Array<{target_id?: string, id?: string, label?: string, name?: string} | string>} rawParticipants
 * @param {Array<{target_id?: string, id?: string, from: string, to: string, label?: string, text?: string}>} [rawMessages]
 * @param {object} [opts]
 */
export function layoutSequence(rawParticipants = [], rawMessages = [], opts = {}) {
  const padding = opts.padding ?? 24;
  const baseGap = opts.participantGap ?? 56;
  const msgGap = opts.messageGap ?? 44;
  const selfW = opts.selfLoopWidth ?? 44;
  const selfH = opts.selfLoopHeight ?? 28;
  const partMaxChars = opts.participantMaxChars ?? DEFAULT_PARTICIPANT_MAX_CHARS;
  const msgMaxChars = opts.messageMaxChars ?? DEFAULT_MESSAGE_MAX_CHARS;
  const idPrefix = opts.idPrefix ?? 'seq';

  // Build deduplicated participant list, auto-adding any participant referenced only in messages.
  const seeded = [...(rawParticipants ?? [])];
  const deduped = dedupeNodes(seeded.map((p) => (
    p != null && typeof p === 'object' ? { ...p, label: p.label ?? p.name ?? p.id ?? p.target_id } : p
  )));
  const ensureParticipant = (ref) => {
    const key = String(ref ?? '').trim();
    if (!key) return null;
    if (deduped.remap.has(key)) return deduped.remap.get(key);
    const cleaned = cleanText(key);
    if (deduped.byLabel.has(cleaned)) return deduped.byLabel.get(cleaned);
    const id = `${idPrefix}_p${deduped.nodes.length + 1}`;
    deduped.remap.set(key, id);
    deduped.byLabel.set(cleaned, id);
    deduped.nodes.push({
      id,
      target_id: id,
      label: cleaned,
      raw: { target_id: id, label: cleaned },
      inputIndex: deduped.nodes.length,
    });
    return id;
  };

  const messages = [];
  for (let i = 0; i < (rawMessages ?? []).length; i++) {
    const raw = rawMessages[i];
    if (!raw || typeof raw !== 'object') continue;
    const from = ensureParticipant(raw.from);
    const to = ensureParticipant(raw.to);
    if (!from || !to) continue;
    const label = cleanText(raw.label ?? raw.text ?? '');
    const targetId = raw.target_id != null && String(raw.target_id).trim()
      ? String(raw.target_id).trim()
      : `${idPrefix}_m${messages.length + 1}`;
    messages.push({
      id: targetId,
      target_id: targetId,
      from,
      to,
      label,
      lines: label ? wrapLabel(label, msgMaxChars, DEFAULT_MAX_LINES) : [],
      raw,
      inputIndex: i,
    });
  }

  if (!deduped.nodes.length) {
    return { width: padding * 2, height: padding * 2, participants: [], messages: [] };
  }

  const pInfo = deduped.nodes.map((p, index) => {
    const lines = wrapLabel(p.label, partMaxChars, DEFAULT_MAX_LINES);
    const width = measureBoxWidth(lines, 96, 180, 24, CHAR_WIDTH);
    const height = measureBoxHeight(lines, 38, 52);
    return { ...p, index, lines, width, height };
  });
  const pIndex = new Map(pInfo.map((p) => [p.id, p.index]));

  // Widen gaps between adjacent participants when a direct message carries a wide label.
  const gaps = Array(Math.max(0, pInfo.length - 1)).fill(baseGap);
  for (const m of messages) {
    const a = pIndex.get(m.from);
    const b = pIndex.get(m.to);
    if (a === b || !m.lines.length) continue;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    if (hi - lo === 1) {
      const widest = m.lines.reduce((mx, s) => Math.max(mx, s.length), 0);
      const centerDist = Math.round(clamp(widest * EDGE_CHAR_WIDTH + 32, 0, 240));
      const minGap = centerDist - (pInfo[lo].width + pInfo[hi].width) / 2;
      gaps[lo] = Math.max(gaps[lo], minGap);
    }
  }

  const maxBoxH = Math.max(...pInfo.map((p) => p.height));
  let x = padding;
  for (let i = 0; i < pInfo.length; i++) {
    pInfo[i].x = round1(x);
    pInfo[i].y = round1(padding + (maxBoxH - pInfo[i].height) / 2);
    pInfo[i].cx = round1(x + pInfo[i].width / 2);
    x += pInfo[i].width + (i < gaps.length ? gaps[i] : 0);
  }
  const pById = new Map(pInfo.map((p) => [p.id, p]));

  const lifelineY1 = round1(padding + maxBoxH);
  let y = lifelineY1 + 36;
  let maxRight = x + padding;

  const outMessages = messages.map((m) => {
    const fromP = pById.get(m.from);
    const toP = pById.get(m.to);
    const isSelf = fromP.id === toP.id;
    const extraLine = m.lines.length > 1 ? 12 : 0;

    if (isSelf) {
      const my = round1(y + extraLine);
      const ey = round1(my + selfH);
      const rx = round1(fromP.cx + selfW);
      const labelW = m.lines.reduce((mx, s) => Math.max(mx, s.length), 0) * EDGE_CHAR_WIDTH;
      maxRight = Math.max(maxRight, rx + labelW + 16 + padding);
      y = ey + Math.round(msgGap * 0.65);
      return {
        id: m.id, target_id: m.target_id, from: m.from, to: m.to,
        fromX: fromP.cx, toX: fromP.cx, y: my,
        label: m.label, lines: m.lines,
        isSelf: true, direction: 'self',
        path: `M ${fromP.cx} ${my} L ${rx} ${my} L ${rx} ${ey} L ${fromP.cx} ${ey}`,
        labelX: round1(rx + 6),
        labelY: round1(my + selfH / 2),
        raw: m.raw,
      };
    }

    const my = round1(y + extraLine);
    const direction = toP.cx > fromP.cx ? 'right' : 'left';
    y = my + msgGap;
    return {
      id: m.id, target_id: m.target_id, from: m.from, to: m.to,
      fromX: fromP.cx, toX: toP.cx, y: my,
      label: m.label, lines: m.lines,
      isSelf: false, direction,
      path: `M ${fromP.cx} ${my} L ${toP.cx} ${my}`,
      labelX: round1((fromP.cx + toP.cx) / 2),
      labelY: round1(my - 8),
      raw: m.raw,
    };
  });

  const lifelineY2 = round1(outMessages.length ? y - msgGap * 0.35 : lifelineY1 + 48);
  const participants = pInfo.map((p) => ({
    id: p.id,
    target_id: p.target_id,
    label: p.label,
    lines: p.lines,
    index: p.index,
    x: p.x,
    y: p.y,
    width: p.width,
    height: p.height,
    cx: p.cx,
    lifelineY1,
    lifelineY2,
    raw: p.raw,
  }));

  return {
    width: Math.ceil(maxRight),
    height: Math.ceil(lifelineY2 + padding),
    participants,
    messages: outMessages,
  };
}

function createSvgHelper(doc) {
  return function svgEl(tag, attrs, ...children) {
    const el = typeof doc.createElementNS === 'function'
      ? doc.createElementNS(SVG_NS, tag)
      : doc.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k.startsWith('on') && typeof v === 'function') {
          el.addEventListener?.(k.slice(2).toLowerCase(), v);
          continue;
        }
        el.setAttribute(k, v === true ? '' : String(v));
        if (k === 'data-target-id' && el.dataset) {
          el.dataset.targetId = String(v);
        }
      }
    }
    for (const child of children.flat()) {
      if (child == null || child === false) continue;
      el.appendChild(typeof child === 'string' || typeof child === 'number'
        ? doc.createTextNode(String(child))
        : child);
    }
    return el;
  };
}

function renderWrappedText(svgEl, lines, x, y, attrs = {}) {
  const lineH = attrs.lineHeight ?? 14;
  const startY = lines.length > 1 ? y - ((lines.length - 1) * lineH) / 2 : y;
  const base = {
    x: round1(x),
    y: round1(startY),
    'text-anchor': attrs.anchor ?? 'middle',
    'dominant-baseline': 'central',
    class: attrs.class,
    fill: attrs.fill ?? 'currentColor',
    'font-size': attrs.fontSize ?? 12,
  };
  return svgEl('text', base, lines.map((line, i) => svgEl('tspan', {
    x: round1(x),
    dy: i === 0 ? 0 : lineH,
  }, line)));
}

function attachTarget(group, target, fullText, inspect) {
  if (target?.target_id) {
    group.setAttribute('data-target-id', target.target_id);
    if (group.dataset) group.dataset.targetId = target.target_id;
  }
  if (typeof inspect === 'function' && target?.target_id) {
    const activate = (event) => {
      event?.stopPropagation?.();
      inspect({ ...target, label: fullText }, group);
    };
    group.setAttribute('role', 'button');
    group.setAttribute('tabindex', '0');
    group.setAttribute('aria-label', `Comment: ${fullText}`);
    group.setAttribute('data-commentable', 'true');
    group.addEventListener?.('click', activate);
    group.addEventListener?.('keydown', (event) => {
      if (event?.key === 'Enter' || event?.key === ' ') {
        event.preventDefault?.();
        activate(event);
      }
    });
  }
}

function renderFlowSvg(block, { inspect, doc }) {
  const svgEl = createSvgHelper(doc);
  const blockId = block.target_id ?? 'flow';
  const layout = layoutFlow(block.nodes ?? [], block.edges ?? [], { idPrefix: blockId });
  const markerId = `diagram-arrow-${blockId.replace(/[^\w-]/g, '_')}`;
  const labelById = new Map(layout.nodes.map((n) => [n.id, n.label]));

  const defs = svgEl('defs', null,
    svgEl('marker', {
      id: markerId, viewBox: '0 0 10 10', refX: 9, refY: 5,
      markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse',
    }, svgEl('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: 'var(--color-muted, #64748b)' })));

  const edgeEls = layout.edges.map((e) => {
    const fullText = e.label || `${labelById.get(e.from) ?? e.from} → ${labelById.get(e.to) ?? e.to}`;
    const children = [
      svgEl('title', null, fullText),
      svgEl('path', {
        d: e.path, fill: 'none', stroke: 'var(--color-muted, #64748b)',
        'stroke-width': 1.5, 'marker-end': `url(#${markerId})`,
        class: 'diagram-edge-path',
      }),
      // Wider invisible hit stroke makes thin arrows easy to click/comment on.
      svgEl('path', {
        d: e.path, fill: 'none', stroke: 'transparent', 'stroke-width': 12,
        class: 'diagram-edge-hit',
      }),
    ];
    if (e.lines.length) {
      children.push(renderWrappedText(svgEl, e.lines, e.labelX, e.labelY, {
        class: 'diagram-edge-label',
        fontSize: 10.5,
        lineHeight: 12,
        fill: 'var(--color-muted, #475569)',
      }));
    }
    const g = svgEl('g', {
      class: `diagram-edge${inspect ? ' is-interactive' : ''}`,
      'data-target-id': e.target_id,
      'data-from': e.from,
      'data-to': e.to,
    }, children);
    attachTarget(g, { ...e.raw, target_id: e.target_id }, fullText, inspect);
    return g;
  });

  const nodeEls = layout.nodes.map((n) => {
    const g = svgEl('g', {
      class: `diagram-node${inspect ? ' is-interactive' : ''}`,
      'data-target-id': n.target_id,
    },
    svgEl('title', null, n.label),
    svgEl('rect', {
      x: n.x, y: n.y, width: n.width, height: n.height, rx: 6, ry: 6,
      fill: 'var(--color-paper, #ffffff)',
      stroke: 'var(--color-line, #cbd5e1)',
      'stroke-width': 1.25,
      class: 'diagram-node-box',
    }),
    renderWrappedText(svgEl, n.lines, n.cx, n.cy, {
      class: 'diagram-node-label',
      fontSize: 12,
      lineHeight: 14,
      fill: 'var(--color-ink, #0f172a)',
    }));
    attachTarget(g, { ...n.raw, target_id: n.target_id }, n.label, inspect);
    return g;
  });

  const root = svgEl('svg', {
    xmlns: SVG_NS,
    class: 'diagram-svg diagram-svg--flow',
    viewBox: `0 0 ${layout.width} ${layout.height}`,
    width: '100%',
    role: 'img',
    'aria-label': block.title ?? 'Flow diagram',
    'data-target-id': block.target_id,
  }, defs, svgEl('g', { class: 'diagram-edges' }, edgeEls), svgEl('g', { class: 'diagram-nodes' }, nodeEls));

  return root;
}

function renderSequenceSvg(block, { inspect, doc }) {
  const svgEl = createSvgHelper(doc);
  const blockId = block.target_id ?? 'seq';
  const layout = layoutSequence(block.participants ?? [], block.messages ?? [], { idPrefix: blockId });
  const markerId = `diagram-arrow-${blockId.replace(/[^\w-]/g, '_')}`;
  const labelById = new Map(layout.participants.map((p) => [p.id, p.label]));

  const defs = svgEl('defs', null,
    svgEl('marker', {
      id: markerId, viewBox: '0 0 10 10', refX: 9, refY: 5,
      markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse',
    }, svgEl('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: 'var(--color-muted, #64748b)' })));

  const lifelineEls = layout.participants.map((p) => svgEl('line', {
    x1: p.cx, y1: p.lifelineY1, x2: p.cx, y2: p.lifelineY2,
    stroke: 'var(--color-line, #cbd5e1)',
    'stroke-width': 1.25,
    'stroke-dasharray': '4 4',
    class: 'diagram-lifeline',
  }));

  const participantEls = layout.participants.map((p) => {
    const g = svgEl('g', {
      class: `diagram-participant${inspect ? ' is-interactive' : ''}`,
      'data-target-id': p.target_id,
    },
    svgEl('title', null, p.label),
    svgEl('rect', {
      x: p.x, y: p.y, width: p.width, height: p.height, rx: 6, ry: 6,
      fill: 'var(--color-sheet, #f8fafc)',
      stroke: 'var(--color-line, #cbd5e1)',
      'stroke-width': 1.25,
      class: 'diagram-participant-box',
    }),
    renderWrappedText(svgEl, p.lines, p.cx, p.y + p.height / 2, {
      class: 'diagram-participant-label',
      fontSize: 12,
      lineHeight: 14,
      fill: 'var(--color-ink, #0f172a)',
    }));
    attachTarget(g, { ...p.raw, target_id: p.target_id }, p.label, inspect);
    return g;
  });

  const messageEls = layout.messages.map((m) => {
    const fullText = m.label || `${labelById.get(m.from) ?? m.from} → ${labelById.get(m.to) ?? m.to}`;
    const children = [
      svgEl('title', null, fullText),
      svgEl('path', {
        d: m.path, fill: 'none', stroke: 'var(--color-muted, #64748b)',
        'stroke-width': 1.5, 'marker-end': `url(#${markerId})`,
        class: 'diagram-message-path',
      }),
      svgEl('path', {
        d: m.path, fill: 'none', stroke: 'transparent', 'stroke-width': 12,
        class: 'diagram-message-hit',
      }),
    ];
    if (m.lines.length) {
      children.push(renderWrappedText(svgEl, m.lines, m.labelX, m.labelY, {
        anchor: m.isSelf ? 'start' : 'middle',
        class: 'diagram-message-label',
        fontSize: 11,
        lineHeight: 12.5,
        fill: 'var(--color-ink, #0f172a)',
      }));
    }
    const g = svgEl('g', {
      class: `diagram-message${inspect ? ' is-interactive' : ''}`,
      'data-target-id': m.target_id,
      'data-from': m.from,
      'data-to': m.to,
    }, children);
    attachTarget(g, { ...m.raw, target_id: m.target_id }, fullText, inspect);
    return g;
  });

  return svgEl('svg', {
    xmlns: SVG_NS,
    class: 'diagram-svg diagram-svg--sequence',
    viewBox: `0 0 ${layout.width} ${layout.height}`,
    width: '100%',
    role: 'img',
    'aria-label': block.title ?? 'Sequence diagram',
    'data-target-id': block.target_id,
  },
  defs,
  svgEl('g', { class: 'diagram-lifelines' }, lifelineEls),
  svgEl('g', { class: 'diagram-participants' }, participantEls),
  svgEl('g', { class: 'diagram-messages' }, messageEls));
}

/**
 * Render a `flow` or `sequence` review block as an interactive SVG element.
 * @param {object} block
 * @param {{ inspect?: (target: object, el: Element) => void, doc?: Document }} [opts]
 * @returns {Element}
 */
export function renderDiagramSvg(block, { inspect, doc = globalThis.document } = {}) {
  if (!block || typeof block !== 'object') {
    throw new TypeError('renderDiagramSvg requires a diagram block');
  }
  if (!doc) {
    throw new Error('renderDiagramSvg requires a document');
  }
  if (block.kind === 'flow') return renderFlowSvg(block, { inspect, doc });
  if (block.kind === 'sequence') return renderSequenceSvg(block, { inspect, doc });
  throw new TypeError(`Unsupported diagram kind: ${block.kind}`);
}
