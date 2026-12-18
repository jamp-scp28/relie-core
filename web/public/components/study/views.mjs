/**
 * The study's screens as SVG strings, generalised to real data (any number of loop stages,
 * branches, choices and goals). Layout follows Relie-Study.html; coordinates are in the
 * 1600 × 840 viewBox. Every function takes the kit `K` (svg.mjs) and the view-model `vm`
 * built by cockpit.mjs. Interactions are `data-do` strings handled by cockpit.mjs `act()`.
 */
import { pad } from './svg.mjs';
import { STATE_LABEL, isWaiting, mapSummary } from '../../lib/study-model.mjs';

const linspace = (a, b, k) => (k === 1 ? [(a + b) / 2] : Array.from({ length: k }, (_, i) => a + ((b - a) * i) / (k - 1)));

// ---------------------------------------------------------------- top bar
/** Goal eyebrow + title (opens the goal index). Action buttons are HTML, see cockpit.mjs `renderToolbar`. */
export function topBar(K, vm) {
  const { P } = K;
  const g = vm.goal;
  const eyebrow = g ? `${String(g.project || 'No project').toUpperCase()}   /   GOAL #${g.id}${g.autopilot ? '   /   AUTOPILOT' : ''}` : 'RELIE CORE';
  const full = g ? g.title : 'Pick a goal';
  const title = K.fit(full, 780, 39, 700, -1.65);
  const w = Math.min(780, K.measure(title, 39, 700, -1.65)) + 22;
  const s = K.button('index', g ? `Find a goal (Ctrl P). Current: ${g.title}` : 'Find a goal (Ctrl P)', 40, 12, w + 40, 67, K.mono(48, 28, K.fit(eyebrow, 760, 13, 400, 0.6, true), 13, P.muted) + K.t(46, 69, title, 39, P.ink, 700, 'start', -1.65) + K.p(`M${54 + w} 49l7 7 7-7`, P.muted, 1.5));
  return K.grp('goal_header', s);
}

// ---------------------------------------------------------------- map (main session + branches)
const MAX_BRANCHES = 8;

/** Branches drawn on the map: waiting and running first when there are too many, "+N more" last. */
export function visibleBranches(branches) {
  if (branches.length <= MAX_BRANCHES) return branches;
  const rank = (b) => (isWaiting(b.state) ? 0 : b.state === 'running' ? 1 : 2);
  const kept = branches.map((b, i) => ({ b, i })).sort((a, z) => rank(a.b) - rank(z.b) || a.i - z.i).slice(0, MAX_BRANCHES - 1).sort((a, z) => a.i - z.i).map((x) => x.b);
  return [...kept, { key: 'more', more: true, name: `${branches.length - kept.length} more`, state: 'queued', desc: 'Show every branch', kind: '' }];
}

export function mapView(K, vm) {
  const { P } = K;
  const CX = 800;
  const CY = 358;
  const items = visibleBranches(vm.map.branches);
  const nl = Math.floor(items.length / 2);
  const sides = [[items.slice(0, nl), -1], [items.slice(nl), 1]];
  let edges = '';
  let nodes = '';
  for (const [list, side] of sides) {
    const k = list.length;
    if (!k) continue;
    const ys = linspace(k <= 3 ? 246 : 232, k <= 3 ? 514 : 540, k);
    const spacing = k > 1 ? ys[1] - ys[0] : 200;
    const hitH = Math.min(113, spacing - 4);
    list.forEach((b, i) => {
      const Y = ys[i];
      const norm = k === 1 ? 0 : (2 * i) / (k - 1) - 1;
      const left = side < 0;
      const X = left ? 446 - 35 * (1 - Math.abs(norm)) : 1156 + 58 * (1 - Math.abs(norm));
      const st = b.state;
      const att = isWaiting(st);
      const col = K.stateColor(st);
      const tx = X + (left ? -103 : att ? 71 : 58);
      const ty = Y - 7;
      const anch = left ? 'end' : 'start';
      const sx = CX + side * (100 - Math.abs(Y - CY) * 0.06);
      const sy = CY + (Y - CY) * 0.45;
      if (st === 'queued') edges += K.p(`M${sx} ${sy} C${sx + side * 123} ${sy} ${X - side * 150} ${Y} ${X - side * 12} ${Y}`, P.muted, 1.35, 0.83, 'stroke-dasharray="2 7"');
      else edges += K.cable(sx, sy, X, Y, att || st === 'paused' ? col : P.ice, att ? 1 : st === 'running' ? 0.96 : 0.62, k > 3 ? 26 : 36, att || st === 'running', 0);
      let viz = b.more ? K.circ(X, Y, 9, P.bg, P.muted, 1.6) + K.p(`M${X - 4} ${Y}h8M${X} ${Y - 4}v8`, P.muted, 1.4) : K.symbol(X, Y, st, att ? 1.07 : 0.96);
      if (left) viz += K.p(`M${X - 20} ${Y}h-39l-17 ${ty - Y - 7}h-16`, P.muted, 1.2) + (st === 'running' || st === 'done' ? Array.from({ length: 10 }, (_, j) => { const h = [1, 3, 6, 10, 3, 8, 5, 2, 4, 1][j]; return K.line(X - 23 - j * 3.65, Y - h, X - 23 - j * 3.65, Y + h, P.ink, 1.3); }).join('') : '');
      else if (!att) viz += K.p(`M${X + 20} ${Y} l13 ${ty - Y - 7}h13`, P.muted, 1.2);
      else viz += K.p(`M${X + 38} ${Y}h9l10 -12h5`, col);
      const maxW = left ? tx - 40 : 1585 - tx;
      const size = att ? 24 : b.name.length > 18 ? 21 : 23;
      const name = K.fit(b.name, maxW, size, att ? 700 : 400, -0.55);
      const descSize = att ? 19 : 17;
      const desc = K.fit(b.desc, maxW - 30, descSize, 400, -0.16);
      // Batch tasks carry their wave, so the batch structure reads on the map itself.
      if (b.wave) viz += K.mono(tx, ty - 27, `WAVE ${pad(b.wave)}`, 12, att || st === 'running' ? col : P.dim, anch, 0.8);
      viz += K.t(tx, ty, name, size, P.ink, att ? 700 : 400, anch, -0.55) + K.t(tx, ty + 29, desc, descSize, att || st === 'running' ? col : P.muted, 400, anch, -0.16);
      const dw = K.measure(desc, descSize, 400, -0.16);
      if (st === 'done') viz += K.check(left ? tx + 14 : tx - 13, ty + 23, P.check, 0.65);
      if (att) viz += K.arrow(left ? tx + 18 : tx + dw + 22, ty + 23, col);
      const x0 = left ? 35 : X - 48;
      nodes += K.button(b.more ? 'main' : `node:${b.key}`, b.more ? 'Show every branch' : `Open ${b.name}`, x0, Y - hitH / 2, left ? X + 30 - x0 : 1580 - x0, hitH, viz, K.circ(X, Y, att ? 47 : 27, 'none', col, 1.2, 0.75));
    });
  }

  const empty = !vm.map.main && !vm.map.branches.length;
  let label;
  if (!vm.goal) label = K.t(CX, 556, 'Pick a goal', 36, P.ink, 700, 'middle', -1.45) + K.t(CX, 589, 'Choose one below, or press Ctrl K to start one.', 20, P.sub, 400, 'middle', -0.25);
  else if (empty) label = K.t(CX, 556, 'No sessions yet', 36, P.ink, 700, 'middle', -1.45);
  else label = K.t(CX, 556, 'Main session', 36, P.ink, 700, 'middle', -1.45);
  let core = K.button(empty ? 'new' : 'main', empty ? 'Start a session for this goal' : `Inspect the main session${vm.map.main ? `: ${vm.map.main.title}` : ''}`, 633, 184, 334, 380, K.core(CX, CY, 0.99, empty) + label, K.glow(CX, 356, 215, 'ice', 0.13) + K.line(742, 603, 858, 603, P.ice));
  if (vm.goal) {
    const waitingVisible = items.some((b) => isWaiting(b.state));
    const dec = vm.decisions[0];
    if (empty) {
      core += K.button('new', 'Start a session', 690, 566, 220, 36, K.t(CX - 10, 589, 'Start a session', 20, P.ice, 700, 'middle') + K.arrow(CX + 82, 584, P.ice, false, 0.9));
    } else if (dec && !waitingVisible) {
      const tone = dec.kind === 'failed' || dec.kind === 'blocked' ? 'blocked' : 'review';
      const col = K.stateColor(tone);
      const text = K.fit(dec.title, 460, 20, 700, -0.25);
      const w = K.measure(text, 20, 700, -0.25);
      core += K.button('review', `Decide: ${dec.title}`, CX - w / 2 - 40, 566, w + 80, 36, K.diamond(CX - w / 2 - 18, 583, 5, col, col) + K.t(CX - w / 2, 589, text, 20, col, 700, 'start', -0.25) + K.arrow(CX + w / 2 + 24, 584, col));
    } else {
      core += K.t(CX, 589, mapSummary(vm.map), 20, P.sub, 400, 'middle', -0.25);
    }
  }
  return K.grp('spatial_map', K.grp('session_links', edges) + core + K.grp('session_targets', nodes));
}

// ---------------------------------------------------------------- shared bits for the inner views
const back = (K, x = 1516, y = 199, label = 'Back to map') => K.button('home', label, x - 156, y - 26, 181, 50, K.t(x - 20, y + 6, label, 17, K.P.muted, 400, 'end') + K.closeMark(x, y, K.P.ink));

function textButton(K, d, name, x, y, label, col, w = 700) {
  const lw = K.measure(label, 20, w);
  return { s: K.button(d, name, x - 2, y, lw + 50, 48, K.t(x, y + 31, label, 20, col, w) + K.arrow(x + lw + 22, y + 25, col, false)), w: lw + 50 };
}

// ---------------------------------------------------------------- review lens
export function lensView(K, vm) {
  const { P } = K;
  const dec = vm.decision;
  const tone = dec.kind === 'failed' || dec.kind === 'blocked' ? 'blocked' : 'review';
  const col = K.stateColor(tone);
  let s = back(K, 1519, 183);
  const total = vm.decisions.length;
  if (total > 1) {
    s += K.button('dec-prev', 'Previous decision', 1180, 160, 40, 46, K.p('M1206 176l-8 7 8 7', P.muted, 1.8));
    s += K.mono(1240, 189, `${vm.decisionIdx + 1} / ${total}`, 15, P.ink, 'middle');
    s += K.button('dec-next', 'Next decision', 1262, 160, 40, 46, K.p('M1276 176l8 7-8 7', P.muted, 1.8));
  }
  s += K.button('main', 'Inspect the main session', 108, 253, 306, 282, K.core(266, 375, 0.7) + K.t(266, 516, 'Main session', 25, P.ink, 700, 'middle', -0.7) + K.t(266, 543, K.fit(mapSummary(vm.map), 300, 17), 17, P.muted, 400, 'middle'), K.glow(265, 376, 140, 'ice', 0.16));
  s += K.cable(339, 384, 584, 383, col, 1, 26, true) + K.symbol(584, 383, tone);
  s += K.mono(673, 207, K.fit(dec.eyebrow, total > 1 ? 480 : 640, 15, 400, 0.6, true), 15, col);
  let titleLines = K.wrap(dec.title, 800, 40, 700, 1, -1.4);
  let tSize = 40;
  if (K.measure(dec.title, 40, 700, -1.4) > 800) { tSize = 32; titleLines = K.wrap(dec.title, 800, 32, 700, 2, -1); }
  titleLines.forEach((ln, i) => { s += K.t(670, 257 + i * 38, ln, tSize, P.ink, 700, 'start', tSize > 35 ? -1.4 : -1); });
  let y = 257 + (titleLines.length - 1) * 38 + 36;
  const ctx = K.wrap(dec.context, 800, 20, 400, 2, -0.28);
  ctx.forEach((ln, i) => { s += K.t(673, y + i * 27, ln, 20, P.muted, 400, 'start', -0.28); });
  y += (ctx.length - 1) * 27;
  const n = dec.choices.length;
  const spacing = n >= 3 ? 66 : 82;
  let top = Math.max(353, y + 58);
  top = Math.min(top, 544 - 46 - (n - 1) * spacing);
  dec.choices.forEach((c, i) => {
    const cy = top + i * spacing;
    const on = i === vm.choice;
    const cc = on ? col : P.dim;
    s += K.p(`M620 383C655 383 644 ${cy} 691 ${cy}`, cc, on ? 2 : 1, 0.9);
    s += K.button(`opt${i}`, c.title, 684, cy - 27, 796, spacing - 6, K.circ(703, cy, 11, P.bg, cc, 1.6) + (on ? K.circ(703, cy, 6, cc) : '') + K.t(736, cy + 6, c.title, n >= 3 ? 22 : 24, on ? P.ink : P.soft, 700, 'start', -0.5) + K.t(736, cy + 32, K.fit(c.desc, 740, 17), 17, P.muted), K.circ(703, cy, 17, 'none', cc, 1.25, 0.7));
  });
  const rl = top + (n - 1) * spacing + 46;
  const choice = dec.choices[vm.choice] ?? dec.choices[0];
  const action = dec.primary?.[choice?.id] ?? 'Confirm';
  s += K.line(673, rl, 1480, rl, P.rule) + K.mono(674, rl + 36, 'ON RESUME', 13, col) + K.t(674, rl + 67, K.fit(dec.onResume, 460, 19), 19, P.ink);
  s += K.button('approve', action, 1179, rl + 17, 301, 68, `<path d="M1180 ${rl + 20}H1479V${rl + 65}L1464 ${rl + 81}H1180Z" fill="${col}"/>` + K.t(1205, rl + 58, K.fit(action, 220, 21, 700), 21, P.bg, 700, 'start', -0.5) + K.arrow(1447, rl + 51, P.bg, false, 1.25), K.rect(1175, rl + 15, 309, 71, 'none', `stroke="${P.ink}"`));
  return K.grp('review_path', s);
}

// ---------------------------------------------------------------- batch / branch list
export const LIST_PAGE = 5;

export function batchView(K, vm) {
  const { P } = K;
  const { map } = vm;
  const g = vm.goal;
  let s = back(K, 1518, 193);
  const phase = vm.phase >= 0 ? vm.track.stages[vm.phase] : null;
  s += K.core(205, 375, 0.6) + K.t(205, 503, map.batch ? `Batch ${map.batch.id}` : map.plan ? 'Batch plan' : 'Main session', 26, P.ink, 700, 'middle', -0.6);
  s += K.t(205, 531, map.batch ? `${map.done} of ${map.total} done` : map.plan ? `${map.total} tasks` : `${map.sessionCount} session${map.sessionCount === 1 ? '' : 's'}`, 18, P.muted, 400, 'middle');
  s += K.mono(432, 209, `GOAL #${g.id}   /   ${String(g.project || 'No project').toUpperCase()}`, 14, P.ice);
  const heading = phase ? `Stage ${pad(vm.phase + 1)}   /   ${phase.title}` : map.batch ? map.batch.title || `Batch ${map.batch.id}` : map.plan ? map.plan.title || 'Batch plan' : 'All sessions';
  s += K.t(430, 251, K.fit(heading, 760, 37, 700, -1.4), 37, P.ink, 700, 'start', -1.4);
  const note = isWaiting(vm.state) ? 'The loop is waiting for your decision.' : vm.state === 'done' ? 'Everything here is complete.' : vm.state === 'paused' ? 'This loop is paused.' : vm.state === 'queued' ? 'Nothing is running right now.' : 'The main session is coordinating this work.';
  s += K.t(432, 284, note, 19, P.muted);
  if (phase) s += K.button('main', 'Show every branch', 1220, 252, 270, 43, K.t(1460, 280, 'Show all', 18, P.ice, 400, 'end') + K.arrow(1481, 275, P.ice));
  else if (map.batch) s += K.button(`batch:${map.batch.id}`, 'Open the batch panel', 1220, 252, 270, 43, K.t(1460, 280, 'Open batch panel', 18, P.ice, 400, 'end') + K.arrow(1481, 275, P.ice));
  else if (map.plan) s += K.button('review', 'Review the plan', 1220, 252, 270, 43, K.t(1460, 280, 'Review plan', 18, P.amber, 400, 'end') + K.arrow(1481, 275, P.amber));
  const rows = vm.listRows;
  if (!rows.length) s += K.t(432, 360, phase ? 'Nothing recorded for this stage yet.' : 'No branches yet.', 22, P.muted);
  const off = Math.min(vm.listOffset, Math.max(0, rows.length - LIST_PAGE));
  rows.slice(off, off + LIST_PAGE).forEach((b, j) => {
    const y = 341 + j * 58;
    const st = b.state;
    const c = K.stateColor(st);
    const q = st === 'queued';
    s += K.p(`M282 370C357 370 335 ${y} 439 ${y}`, q ? P.dim : c, 1.2, q ? 0.8 : 0.6, q ? 'stroke-dasharray="3 5"' : '');
    const tag = b.wave ? `WAVE ${pad(b.wave)}` : b.kind === 'Plan task' ? 'PLAN' : b.kind === 'Main' ? 'MAIN' : 'SIDE';
    s += K.button(`node:${b.key}`, `View ${b.name}`, 422, y - 27, 1068, 52, K.symbol(448, y, st, 0.55) + K.mono(491, y + 5, tag, 14, P.muted) + K.t(646, y + 7, K.fit(b.name, 370, 22, 400, -0.4), 22, P.ink, 400, 'start', -0.4) + K.t(1040, y + 6, b.kind, 17, P.muted) + K.t(1206, y + 6, K.fit(isWaiting(st) ? b.desc : STATE_LABEL[st], 220, 18), 18, c) + K.arrow(1459, y, c), K.line(492, y + 23, 1470, y + 23, c, 1, 0.7));
  });
  if (rows.length > LIST_PAGE) {
    const end = Math.min(rows.length, off + LIST_PAGE);
    s += K.mono(1470, 627, `${off + 1}–${end} OF ${rows.length}`, 13, P.muted, 'end');
    if (off > 0) s += K.button('list-prev', 'Previous branches', 1210, 600, 44, 40, K.p('M1224 626l8-8 8 8', P.ink, 1.6));
    if (end < rows.length) s += K.button('list-next', 'More branches', 1256, 600, 44, 40, K.p('M1270 616l8 8 8-8', P.ink, 1.6));
  }
  return K.grp('batch_inspector', s);
}

// ---------------------------------------------------------------- one branch (session / task)
export function detailView(K, vm) {
  const { P } = K;
  const b = vm.branch;
  const st = b.state;
  const col = K.stateColor(st);
  let s = back(K, 1518, 193) + K.core(209, 376, 0.58) + K.t(209, 493, 'Main session', 23, P.ink, 700, 'middle', -0.6) + K.cable(285, 376, 484, 376, col, 0.83, 28, st === 'running') + K.symbol(484, 376, st, 1.2);
  const eyebrow = [b.batchId != null ? `BATCH ${b.batchId}` : null, b.wave ? `WAVE ${pad(b.wave)}` : null, String(b.kind || 'session').toUpperCase(), b.model ? String(b.model).toUpperCase() : null].filter(Boolean).join('   /   ');
  s += K.mono(592, 246, K.fit(eyebrow, 760, 15, 400, 0.6, true), 15, col);
  let size = 44;
  let lines = [b.name];
  if (K.measure(b.name, 44, 700, -1.4) > 860) { size = 34; lines = K.wrap(b.name, 860, 34, 700, 2, -1); }
  lines.forEach((ln, i) => { s += K.t(590, 302 + i * 40, ln, size, P.ink, 700, 'start', size > 40 ? -1.4 : -1); });
  const yd = 353 + (lines.length - 1) * 40;
  s += K.t(592, yd, K.fit(b.desc, 860, 21), 21, col) + K.line(592, yd + 26, 1440, yd + 26, P.line);
  const event = st === 'done' ? (b.batchId != null ? 'Output returned to the main session.' : 'Finished its last turn.')
    : st === 'running' ? (b.batchId != null ? 'The main session is waiting for this result.' : 'Working now.')
    : st === 'review' ? 'Waiting for your decision.'
    : st === 'blocked' ? 'Stopped with an error.'
    : st === 'paused' ? 'Paused.'
    : b.wave > 1 ? `Waiting for wave ${b.wave - 1} to finish.` : b.kind === 'Plan task' ? 'Starts when the plan is launched.' : 'Waiting to start.';
  s += K.t(592, yd + 74, event, 23, P.ink);
  const context = b.error || b.last || (b.branchName ? `Branch ${b.branchName}` : '');
  if (context) s += K.t(592, yd + 110, K.fit(String(context).replace(/\s+/g, ' '), 860, 19), 19, P.muted);
  const yb = yd + 141;
  let x = 592;
  const add = (d, name, label, c) => { const r = textButton(K, d, name, x, yb, label, c); s += r.s; x += r.w + 30; };
  if (isWaiting(st) && vm.decisions.some((d) => d.branchKey === b.key)) add('review', 'Open the decision', 'Decide', K.stateColor(st));
  if (b.sessionId) add(`open:${b.sessionId}`, 'Open the chat for this session', 'Open chat', P.ice);
  if (b.sessionId && st === 'running') add(`stop:${b.sessionId}`, 'Stop this session', 'Stop', P.coral);
  if (b.batchId != null) add(`batch:${b.batchId}`, 'Open the batch panel', 'Open batch', P.ink);
  if (b.planId != null) add('review', 'Review the plan', 'Review plan', P.amber);
  add('main', 'See every branch', vm.map.total ? `View all ${vm.map.total}` : 'View all', P.ink);
  return K.grp('task_detail', s);
}

// ---------------------------------------------------------------- all goals
export const INDEX_VISIBLE = 7;

export function indexView(K, vm) {
  const { P } = K;
  const { rows, cursor } = vm.index;
  let s = K.t(48, 68, 'All goals', 34, P.ink, 700, 'start', -1.2) + back(K, 1520, 57);
  s += K.circ(63, 171, 11, 'none', P.ice, 2) + K.line(71, 179, 81, 189, P.ice, 2) + K.line(49, 213, 1548, 213, P.dim) + K.t(1548, 179, `${rows.length} goal${rows.length === 1 ? '' : 's'}`, 20, P.muted, 400, 'end');
  s += K.mono(126, 253, 'GOAL', 13) + K.mono(592, 253, 'PROJECT', 13) + K.mono(825, 253, 'SESSIONS', 13) + K.mono(1273, 253, 'STATE', 13);
  if (!rows.length) s += K.t(800, 436, 'No matching goals', 31, P.ink, 700, 'middle', -0.9) + K.button('clear', 'Clear search', 693, 461, 214, 48, K.t(800, 492, 'Clear search', 19, P.ice, 400, 'middle'));
  const start = Math.max(0, Math.min(cursor - 3, rows.length - INDEX_VISIBLE));
  rows.slice(start, start + INDEX_VISIBLE).forEach((r, j) => {
    const gi = start + j;
    const y = 299 + j * 70;
    const on = gi === cursor;
    const col = K.stateColor(r.state);
    const marks = r.marks.slice(-8);
    const k = marks.length;
    const step = k > 1 ? Math.min(70, 290 / (k - 1)) : 0;
    const scale = step && step < 50 ? 0.42 : 1;
    const ms = marks.map((m, i) => {
      const x = 832 + i * step;
      return (i ? K.line(x - step + 10 * scale, y, x - 10 * scale, y, m === 'queued' ? P.dim : K.stateColor(m), 1.4, 1, m === 'queued' ? 'stroke-dasharray="3 5"' : '') : '') + K.symbol(x, y, m, (m === 'done' ? 0.49 : 0.57) * scale);
    }).join('');
    const title = K.fit(r.goal.title, 440, 23, on ? 700 : 400, -0.55);
    const row = K.mono(55, y + 5, `#${r.goal.id}`, 15, on ? P.ice : P.muted) + K.t(126, y + 8, title, 23, on ? P.ice : P.ink, on ? 700 : 400, 'start', -0.55) + K.t(592, y + 7, K.fit(r.goal.project || '—', 210, 19), 19, P.muted) + (k ? ms : K.t(832, y + 6, 'None yet', 17, P.dim)) + K.t(1160, y + 6, k ? `${r.done}/${r.total}` : '', 17, P.muted) + K.t(1273, y + 7, r.label, 20, col) + (on ? K.arrow(1518, y, P.ice, false, 1.3) : '');
    s += K.line(49, y + 35, 1547, y + 35, on ? P.ice : P.line, 1, on ? 0.8 : 1) + K.button(`go:${r.goal.id}`, r.goal.title, 48, y - 34, 1498, 68, row, K.rect(48, y - 34, 1498, 68, P.hover));
  });
  const shown = Math.min(rows.length, INDEX_VISIBLE);
  s += K.t(52, 811, 'Up / down to select       Enter to open       Esc to return', 17, P.muted);
  s += K.t(1548, 811, rows.length > shown ? `${start + 1}–${start + shown} of ${rows.length}` : 'Find a goal by name, project, state or #id', 17, P.muted, 400, 'end');
  return K.grp('all_goals', s);
}

// ---------------------------------------------------------------- loop range (bottom)
const stageTone = (vm, st, i, allDone) => {
  if (st.state === 'done') return 'done';
  if (i === vm.track.step && !allDone) {
    if (isWaiting(vm.state)) return vm.state;
    if (vm.state === 'paused') return 'paused';
    return isWaiting(st.state) ? st.state : vm.state === 'queued' ? 'queued' : 'running';
  }
  return st.state;
};

function stageMark(K, x, y, tone, col) {
  if (tone === 'done') return K.circ(x, y, 9, K.P.bg, col, 1.4) + K.check(x + 0.5, y + 0.5, col, 0.55);
  if (tone === 'blocked') return K.circ(x, y, 9, K.P.bg, col, 1.4) + K.p(`M${x - 4} ${y - 4}l8 8m0-8l-8 8`, col, 1.8);
  if (tone === 'review') return K.diamond(x, y, 6, col, col);
  if (tone === 'paused') return K.circ(x, y, 9, K.P.bg, col, 1.4) + K.p(`M${x - 2.5} ${y - 4}v8M${x + 2.5} ${y - 4}v8`, col, 1.8);
  if (tone === 'running') return K.circ(x, y, 9, 'none', col, 1.3, 0.9, 'stroke-dasharray="4 3" class="spin"') + K.circ(x, y, 3.5, col);
  return K.circ(x, y, 5, K.P.bg, col, 1.3);
}

/**
 * The loop as a mountain range: one peak per step (or per batch wave when there is no loop).
 * Height and colour carry the state: done = settled green, active = tallest and lit, blocked /
 * review = raised warning, paused = violet, queued = low and faint. A rail underneath fills with
 * progress. Each peak opens that stage's work (`stage<i>`).
 */
export function loopRange(K, vm) {
  const { P } = K;
  const { stages, step, name } = vm.track;
  let s = '';
  if (!stages.length) {
    s += `<g opacity=".5">${K.landscape(800, 739, 1500, 22, false, 0, P.peak)}</g>`;
    s += K.t(800, 784, vm.goal ? 'No loop attached' : '', 21, P.soft, 400, 'middle', -0.5);
    if (vm.goal) s += K.button('attach-loop', 'Attach a loop to this goal', 700, 790, 200, 34, K.t(790, 810, 'Attach a loop', 15, P.ice, 700, 'middle') + K.arrow(862, 805, P.ice, true, 0.75));
    return K.grp('loop_range', s);
  }
  const N = stages.length;
  const gap = Math.min(220, 1480 / N);
  const X = (i) => 800 + (i - (N - 1) / 2) * gap;
  const allDone = stages.every((st) => st.state === 'done');
  const doneCount = stages.filter((st) => st.state === 'done').length;
  const head = `LOOP   /   ${String(name ?? '').toUpperCase()}`;
  s += K.mono(48, 652, K.fit(head, 700, 13, 400, 0.6, true), 13, P.muted) + K.mono(1552, 652, allDone ? 'COMPLETE' : `${doneCount} OF ${N} DONE`, 13, allDone ? P.done : P.muted, 'end');
  // peaks: draw inactive first so the active one sits on top
  const order = stages.map((st, i) => i).sort((a, b) => (a === step && !allDone ? 1 : 0) - (b === step && !allDone ? 1 : 0));
  let peaks = '';
  let labels = '';
  for (const i of order) {
    const st = stages[i];
    const tone = stageTone(vm, st, i, allDone);
    const active = i === step && !allDone;
    const col = tone === 'queued' ? P.peak : K.stateColor(tone);
    const height = active ? 105 : tone === 'done' ? 60 + (i % 2) * 6 : isWaiting(tone) ? 80 : tone === 'paused' ? 66 : 34 + (i % 3) * 5;
    const width = active ? Math.min(545, gap * 2.6) : Math.min(429, gap * 2.1);
    const cx = X(i);
    const wave = K.landscape(cx, 739, width, height, active, i % 7, col);
    peaks += K.button(`stage${i}`, `Inspect ${st.title}: ${STATE_LABEL[tone] ?? tone}`, cx - gap / 2 + 4, 660, gap - 8, 160,
      `<g class="peak"${tone === 'queued' ? ' opacity=".55"' : ''}>${wave}</g>` + (active ? K.line(cx, 739 - height + 6, cx, 728, col, 1, 0.7) : ''),
      K.glow(cx, 738, 82, K.glowId(tone), 0.2) + K.line(cx - 32, 828, cx + 32, 828, P.ice, 1.8));
    const size = active ? 22 : 20;
    labels += stageMark(K, cx, 748, tone, col);
    labels += K.t(cx, 784, K.fit(st.title, gap - 14, size, active ? 700 : 400, -0.5), size, active || tone === 'done' ? P.ink : P.soft, active ? 700 : 400, 'middle', -0.5);
    const sub = `${pad(i + 1)}   /   ${active && tone === 'running' ? 'Running now' : STATE_LABEL[tone] ?? tone}`;
    labels += K.t(cx, 808, K.fit(sub, gap - 14, 14.5), 14.5, tone === 'queued' ? P.muted : col, 400, 'middle');
  }
  // progress rail
  const x0 = X(0);
  const x1 = X(N - 1);
  const xp = allDone ? x1 : X(step);
  s += K.line(x0, 822, x1, 822, P.line, 2) + (N > 1 ? K.line(x0, 822, xp, 822, allDone ? P.done : P.ice, 2) : '');
  stages.forEach((st, i) => { const tone = stageTone(vm, st, i, allDone); s += K.circ(X(i), 822, 3, tone === 'queued' ? P.bg : tone === 'done' ? P.done : K.stateColor(tone), tone === 'queued' ? P.dim : 'none', 1.2); });
  return K.grp('loop_range', s + peaks + `<g pointer-events="none">${labels}</g>`);
}

/** Compact variant for short screens: numbered steps on a line. */
export function numberedStages(K, vm) {
  const { P } = K;
  const { stages, step } = vm.track;
  if (!stages.length) return K.grp('loop_steps', K.line(42, 711, 1558, 711, P.rule) + K.t(42, 690, vm.goal ? 'No loop attached' : '', 19, P.muted));
  const allDone = stages.every((st) => st.state === 'done');
  const slot = 1516 / Math.max(stages.length, 4);
  let s = K.line(42, 711, 1558, 711, P.rule);
  stages.forEach((st, i) => {
    const x0 = 42 + i * slot;
    const w = slot - 7;
    const tone = stageTone(vm, st, i, allDone);
    const active = i === step && !allDone;
    const c = tone === 'queued' ? P.muted : K.stateColor(tone);
    const visual = K.mono(x0 + 9, 687, pad(i + 1), 14, active ? P.ice : P.muted) + K.t(x0 + 41, 688, K.fit(st.title, w - 76, 21, active ? 700 : 400, -0.55), 21, active ? P.ink : P.soft, active ? 700 : 400, 'start', -0.55)
      + stageMark(K, x0 + w - 21, 682, tone, c) + K.line(x0, 711, x0 + w - 3, 711, tone === 'queued' ? P.rule : c, active ? 3 : 2)
      + K.t(x0 + 10, 738, STATE_LABEL[tone] ?? tone, 15.5, c);
    s += K.button(`stage${i}`, `Inspect ${st.title}`, x0, 650, w, 96, visual, K.line(x0, 711, x0 + w - 3, 711, P.ice, 1.5));
  });
  return K.grp('loop_steps', s);
}

// ---------------------------------------------------------------- frame
export function renderFrame(K, vm) {
  const h = vm.view !== 'index' && vm.compact ? 769 : 840;
  let body;
  if (vm.view === 'index') body = indexView(K, vm);
  else {
    const inner = vm.view === 'review' && vm.decision ? lensView(K, vm) : vm.view === 'batch' ? batchView(K, vm) : vm.view === 'detail' && vm.branch ? detailView(K, vm) : mapView(K, vm);
    // The ruler is gone (the loop lives in the bottom range), so the inner view moves up into its band.
    body = topBar(K, vm) + `<g transform="translate(0 -44)">${inner}</g>` + (vm.compact ? numberedStages(K, vm) : loopRange(K, vm));
  }
  return { height: h, svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 ${h}" role="img" aria-label="Relie">${K.defs}${K.bg(h)}${body}</svg>` };
}
