/**
 * The study's screens as SVG strings, generalised to real data (any number of loop stages,
 * branches, choices and goals). Layout follows Relie-Study.html; coordinates are in the
 * 1600 × 840 viewBox. Every function takes the kit `K` (svg.mjs) and the view-model `vm`
 * built by cockpit.mjs. Interactions are `data-do` strings handled by cockpit.mjs `act()`.
 */
import { pad } from './svg.mjs';
import { STATE_LABEL, isWaiting, mapSummary } from '../../lib/study-model.mjs';
import { sessionDisplayTitle } from '../../lib/goals.mjs';

const linspace = (a, b, k) => (k === 1 ? [(a + b) / 2] : Array.from({ length: k }, (_, i) => a + ((b - a) * i) / (k - 1)));

// ---------------------------------------------------------------- map (main session + branches)
const MAX_BRANCHES = 8;

/** Reserve a slot for the latest activity even on a crowded map, then keep urgent work visible. */
export function visibleBranches(branches) {
  if (branches.length <= MAX_BRANCHES) return branches;
  const rank = (b) => (b.latest ? -1 : isWaiting(b.state) ? 0 : b.state === 'running' ? 1 : 2);
  const kept = branches.map((b, i) => ({ b, i })).sort((a, z) => rank(a.b) - rank(z.b) || a.i - z.i).slice(0, MAX_BRANCHES - 1).sort((a, z) => a.i - z.i).map((x) => x.b);
  return [...kept, { key: 'more', more: true, name: `${branches.length - kept.length} more`, state: 'queued', desc: 'Show every branch', kind: '' }];
}

function latestMark(K, x, y) {
  return K.rect(x - 46, y - 15, 92, 30, K.P.bg, 'rx="15"') +
    K.rect(x - 46, y - 15, 92, 30, K.P.ice, 'rx="15" opacity=".13"') +
    K.mono(x, y + 5, 'LATEST', 16, K.P.ice, 'middle');
}

export function mapView(K, vm) {
  const { P } = K;
  const items = visibleBranches(vm.map.targets);
  const single = items.length === 1 && (items[0].agents || items[0].kind === 'Batch');
  const CX = single ? 534 : 800;
  const CY = 358;
  const nl = items.length === 1 ? 0 : Math.ceil(items.length / 2);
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
      const X = single ? 984 : left ? 446 - 35 * (1 - Math.abs(norm)) : 1156 + 58 * (1 - Math.abs(norm));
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
      if (b.latest) viz += latestMark(K, X - side * 108, Y + (CY - Y) * 0.15);
      const suffix = b.latest ? ' · Latest activity ' + b.age : '';
      if (b.agents || b.kind === 'Batch') {
        const x = left ? 40 : tx;
        const target = 'group:' + b.batchId;
        const y = Y - (single ? 34 : 9);
        const size = single ? 34 : 24;
        const eyebrow = (b.agents ? 'SESSION' : 'BATCH ' + b.batchId) + '   /   ' + b.desc.toUpperCase();
        viz += K.mono(x, y - size - 6, K.fit(eyebrow, maxW, single ? 19 : 15, 400, 0.6, true), single ? 19 : 15, col);
        viz += K.t(x, y, K.fit(b.name, maxW - 30, size, 700, -0.6), size, P.ink, 700, 'start', -0.6);
        const w = single ? 78 : 46;
        const limit = Math.floor((maxW - 88) / w);
        const overflow = b.waves.length > limit;
        const shown = b.waves.slice(0, overflow ? limit - 1 : limit);
        const lineY = y + (single ? 57 : 34);
        if (b.waves.length) viz += K.mono(x, lineY + 5, b.agents ? 'AGENTS' : 'WAVES', single ? 19 : 15, P.muted);
        if (single && !b.agents && b.parent && b.parent.id !== vm.map.main?.id) {
          viz += K.t(x, lineY + 62, K.fit('From ' + sessionDisplayTitle(b.parent, { goal: vm.goal }), maxW, 20), 20, P.sub);
        }
        const x0 = left ? 34 : X - 45;
        nodes += K.button(target, (b.agents ? 'Open agents' : 'Open batch ' + b.batchId) + ' · ' + b.name + suffix, x0, y - size - 28,
          left ? X + 40 - x0 : 1580 - x0, size + 41, viz, K.circ(X, Y, att ? 47 : 28, 'none', col));
        shown.forEach((wave, index) => {
          const cx = x + 80 + index * w;
          const c = K.stateColor(wave.state);
          const label = b.agents ? 'Agent ' + wave.wave + ' ' + wave.rows[0].name : 'Batch ' + b.batchId + ', wave ' + wave.wave + ', ' + STATE_LABEL[wave.state] + ', ' + wave.rows.length + ' tasks';
          nodes += K.button(target + ':' + wave.wave, label, cx, lineY - 18, w, 40,
            K.line(cx + 3, lineY + 16, cx + w - 3, lineY + 16, c, wave.state === 'running' ? 4 : 2) +
            K.mono(cx + w / 2, lineY + 5, pad(wave.wave), single ? 23 : 18, c, 'middle'));
        });
        if (overflow) {
          const cx = x + 80 + shown.length * w;
          nodes += K.button(target, b.agents ? 'See all agents' : 'See all waves', cx, lineY - 18, w, 40,
            K.mono(cx + w / 2, lineY + 5, '+' + (b.waves.length - shown.length), 16, P.muted, 'middle'));
        }
        return;
      }
      const size = att ? 24 : b.name.length > 18 ? 21 : 23;
      const name = K.fit(b.name, maxW, size, att ? 700 : 400, -0.55);
      const descSize = att ? 19 : 17;
      const desc = K.fit(b.desc, maxW - 30, descSize, 400, -0.16);
      viz += K.t(tx, ty, name, size, P.ink, att ? 700 : 400, anch, -0.55) + K.t(tx, ty + 29, desc, descSize, att || st === 'running' ? col : P.muted, 400, anch, -0.16);
      const dw = K.measure(desc, descSize, 400, -0.16);
      if (st === 'done') viz += K.check(left ? tx + 14 : tx - 13, ty + 23, P.check, 0.65);
      if (att) viz += K.arrow(left ? tx + 18 : tx + dw + 22, ty + 23, col);
      const x0 = left ? 35 : X - 48;
      nodes += K.button(b.more ? 'main' : `node:${b.key}`, b.more ? 'Show every branch' : `Open ${b.name}${suffix}`, x0, Y - hitH / 2, left ? X + 30 - x0 : 1580 - x0, hitH, viz, K.circ(X, Y, att ? 47 : 27, 'none', col, 1.2, 0.75));
    });
  }

  const empty = !vm.map.main && !vm.map.targets.length;
  let label;
  if (!vm.goal) label = K.t(CX, 556, 'Pick a goal', 36, P.ink, 700, 'middle', -1.45) + K.t(CX, 589, 'Choose one on the left, or press Ctrl K to start one.', 20, P.sub, 400, 'middle', -0.25);
  else if (empty) label = K.t(CX, 556, 'No sessions yet', 36, P.ink, 700, 'middle', -1.45);
  else label = K.t(CX, 556, 'Main session', 36, P.ink, 700, 'middle', -1.45);
  if (vm.map.mainBranch?.latest) label += latestMark(K, CX, 501);
  let core = K.button(empty ? 'new-session' : vm.map.mainBranch ? `node:${vm.map.mainBranch.key}` : 'main', empty ? 'Start a session for this goal' : `Inspect the main session${vm.map.main ? `: ${vm.map.main.title}` : ''}`, CX - 167, 184, 334, 380, K.core(CX, CY, 0.99, empty) + label, K.glow(CX, 356, 215, 'ice', 0.13) + K.line(CX - 58, 603, CX + 58, 603, P.ice));
  if (vm.goal) {
    const waitingVisible = items.some((b) => b.kind !== 'Batch' && isWaiting(b.state));
    const dec = vm.decisions[0];
    if (empty) {
      core += K.button('new-session', 'Start a session', 690, 566, 220, 36, K.t(CX - 10, 589, 'Start a session', 20, P.ice, 700, 'middle') + K.arrow(CX + 82, 584, P.ice, false, 0.9));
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
  return K.grp('spatial_map', K.grp('session_links', edges) + K.grp('session_core', core) + K.grp('session_targets', nodes));
}

// ---------------------------------------------------------------- shared bits for the inner views
const back = (K, x = 1516, y = 199, label = 'Back to map') => K.button('home', label, x - 156, y - 26, 181, 50, K.t(x - 20, y + 6, label, 17, K.P.muted, 400, 'end') + K.closeMark(x, y, K.P.ink));

function textButton(K, d, name, x, y, label, col, w = 700) {
  const lw = K.measure(label, 20, w);
  return { s: K.button(d, name, x - 2, y, lw + 50, 48, K.t(x, y + 31, label, 20, col, w) + K.arrow(x + lw + 22, y + 25, col, false)), w: lw + 50 };
}


// ---------------------------------------------------------------- batch / branch list
export const LIST_PAGE = 5;

export function batchView(K, vm) {
  const { P } = K;
  const { group, wave } = vm;
  const map = group ? { ...vm.map, batch: group.batch, plan: null, done: group.done, total: group.children.length }
    : vm.map.groups.length > 1 ? { ...vm.map, batch: null } : vm.map;
  const g = vm.goal;
  let s = back(K, 1518, 193);
  const phase = vm.phase >= 0 ? vm.track.stages[vm.phase] : null;
  s += K.core(205, 375, 0.6) + K.t(205, 503, group?.agents ? 'Agents' : map.batch ? `Batch ${map.batch.id}` : map.plan ? 'Batch plan' : 'Main session', 26, P.ink, 700, 'middle', -0.6);
  s += K.t(205, 531, group?.agents ? group.desc : map.batch ? `${map.done} of ${map.total} done` : map.plan ? `${map.total} tasks` : `${map.sessionCount} session${map.sessionCount === 1 ? '' : 's'}`, 18, P.muted, 400, 'middle');
  s += K.mono(432, 209, `GOAL #${g.id}   /   ${String(g.project || 'No project').toUpperCase()}`, 14, P.ice);
  const heading = group?.agents ? group.name : phase ? `Stage ${pad(vm.phase + 1)}   /   ${phase.title}` : map.batch ? map.batch.title || `Batch ${map.batch.id}` : map.plan ? map.plan.title || 'Batch plan' : 'All sessions';
  s += K.t(430, 251, K.fit(heading, 760, 37, 700, -1.4), 37, P.ink, 700, 'start', -1.4);
  let note = 'The main session is coordinating this work.';
  if (group) {
    const progress = group.agents ? (wave ? 'Agent ' + pad(wave.wave) : group.desc) : wave ? 'Wave ' + pad(wave.wave) + '   /   ' + STATE_LABEL[wave.state]
      : group.waves.length + (group.waves.length === 1 ? ' wave' : ' waves');
    const parent = group.parent;
    note = parent && !group.agents ? progress + '   /   From ' + sessionDisplayTitle(parent, { goal: vm.goal }) : progress;
  } else if (isWaiting(vm.state)) note = 'A decision is waiting for you.';
  else if (vm.state === 'done') note = 'Everything here is complete.';
  else if (vm.state === 'paused') note = 'This goal is paused.';
  else if (vm.state === 'queued') note = 'Nothing is running right now.';
  s += K.t(432, 284, K.fit(note, 738, 19), 19, P.muted);
  const allLabel = group?.agents ? 'All agents' : 'All waves';
  if (wave) s += K.button('group:' + group.batchId, allLabel, 1050, 163, 184, 46, K.t(1142, 194, allLabel, 19, P.ice, 400, 'middle'));
  if (phase) s += K.button('main', 'Show every branch', 1220, 252, 270, 43, K.t(1460, 280, 'Show all', 18, P.ice, 400, 'end') + K.arrow(1481, 275, P.ice));
  else if (map.batch) s += K.button(`batch:${map.batch.id}`, 'Open the batch panel', 1220, 252, 270, 43, K.t(1460, 280, 'Open batch panel', 18, P.ice, 400, 'end') + K.arrow(1481, 275, P.ice));
  else if (map.plan) s += K.button('review', 'Review the plan', 1220, 252, 270, 43, K.t(1460, 280, 'Review plan', 18, P.amber, 400, 'end') + K.arrow(1481, 275, P.amber));
  const rows = vm.listRows;
  if (!rows.length) s += K.t(432, 360, phase ? 'Nothing recorded for this stage yet.' : 'No branches yet.', 22, P.muted);
  const off = Math.min(vm.listOffset, Math.floor(Math.max(0, rows.length - 1) / LIST_PAGE) * LIST_PAGE);
  rows.slice(off, off + LIST_PAGE).forEach((b, j) => {
    const y = 341 + j * 58;
    const st = b.state;
    const c = K.stateColor(st);
    const q = st === 'queued';
    s += K.p(`M282 370C357 370 335 ${y} 439 ${y}`, q ? P.dim : c, 1.2, q ? 0.8 : 0.6, q ? 'stroke-dasharray="3 5"' : '');
    let tag = b.kind === 'Plan task' ? 'PLAN' : b.kind === 'Main' ? 'MAIN' : 'SIDE';
    if (b.kind === 'Coordinator') tag = 'COORDINATOR';
    if (b.agentGroup) tag = b.kind === 'Review' ? 'REVIEW' : b.branchName ? 'WRITER' : 'AGENT';
    if (b.wave) tag = !group && map.groups.length > 1 ? 'B' + b.batchId + ' / W' + pad(b.wave) : 'WAVE ' + pad(b.wave);
    s += K.button(`node:${b.key}`, `View ${b.name}`, 422, y - 27, 1068, 52, K.symbol(448, y, st, 0.55) + K.mono(491, y + 5, tag, 14, P.muted) + K.t(646, y + 7, K.fit(b.name, 370, 22, 400, -0.4), 22, P.ink, 400, 'start', -0.4) + K.t(1040, y + 6, b.agentGroup ? K.fit(b.model || 'Agent', 150, 17) : b.kind, 17, P.muted) + K.t(1206, y + 6, K.fit(isWaiting(st) ? b.desc : STATE_LABEL[st], 220, 18), 18, c) + K.arrow(1459, y, c), K.line(492, y + 23, 1470, y + 23, c, 1, 0.7));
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

// Keep titles legible on long loops. Stage actions always use the full ledger's live indices.
export const STAGES_PER_PAGE = 6;
function loopHeader(K, vm) {
  const { stages, name } = vm.track;
  const { P } = K;
  const start = vm.stageStart ?? 0;
  const end = Math.min(stages.length, start + STAGES_PER_PAGE);
  const done = stages.filter((s) => s.state === 'done').length;
  const head = K.fit('LOOP   /   ' + String(name ?? '').toUpperCase(), 560, 17, 400, 0.6, true);
  const w = K.measure(head, 17, 400, 0.6, true);
  let s = K.button('loop', 'Open loop details', 40, 620, w + 162, 44,
    K.mono(48, 649, head, 17, P.muted) + K.mono(w + 72, 649, 'DETAILS', 16, P.ice) + K.arrow(w + 152, 643, P.ice, true, 0.8));
  if (stages.length > STAGES_PER_PAGE) {
    s += K.mono(1120, 649, `STEPS ${start + 1}–${end}`, 17, P.sub, 'middle');
    if (start) s += K.button('stages-prev', 'Previous steps', 970, 619, 58, 44, K.p('M1005 634l-9 9 9 9', P.ice, 2));
    if (end < stages.length) s += K.button('stages-next', 'Next steps', 1212, 619, 58, 44, K.p('M1235 634l9 9-9 9', P.ice, 2));
  }
  return s + K.mono(1552, 649, done === stages.length ? 'COMPLETE' : `${done} OF ${stages.length} DONE`, 17, done === stages.length ? P.done : P.muted, 'end');
}

/**
 * The loop as a mountain range: one peak per step.
 * Height and colour carry the state: done = settled green, active = tallest and lit, blocked /
 * review = raised warning, paused = violet, queued = low and faint. A rail underneath fills with
 * progress. Each peak opens that stage's work (`stage<i>`).
 */
export function loopRange(K, vm) {
  const { P } = K;
  const { stages, step } = vm.track;
  let s = '';
  if (!stages.length) {
    s += `<g opacity=".5">${K.landscape(800, 739, 1500, 22, false, 0, P.peak)}</g>`;
    s += K.t(800, 784, vm.goal ? 'No loop attached' : '', 21, P.soft, 400, 'middle', -0.5);
    if (vm.goal) s += K.button('attach-loop', 'Attach a loop to this goal', 700, 790, 200, 34, K.t(790, 810, 'Attach a loop', 19, P.ice, 700, 'middle') + K.arrow(862, 805, P.ice, true, 0.75));
    return K.grp('loop_range', s);
  }
  const start = vm.stageStart ?? 0;
  const page = stages.slice(start, start + STAGES_PER_PAGE);
  const N = page.length;
  const gap = Math.min(292, 1480 / N);
  const X = (i) => 800 + (i - start - (N - 1) / 2) * gap;
  const allDone = stages.every((st) => st.state === 'done');
  // peaks: draw inactive first so the active one sits on top
  const order = page.map((st, i) => start + i).sort((a, b) => (a === step && !allDone ? 1 : 0) - (b === step && !allDone ? 1 : 0));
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
      `<g class="peak${active ? ' peak-active' : ''}"${tone === 'queued' ? ' opacity=".55"' : ''}>${wave}</g>` + (active ? K.line(cx, 739 - height + 6, cx, 728, col, 1, 0.7) : ''),
      K.glow(cx, 738, 82, K.glowId(tone), 0.2) + K.line(cx - 32, 828, cx + 32, 828, P.ice, 1.8));
    const size = active ? 24 : 22;
    labels += stageMark(K, cx, 748, tone, col);
    labels += K.t(cx, 784, K.fit(st.title, gap - 14, size, active ? 700 : 400, -0.5), size, active || tone === 'done' ? P.ink : P.soft, active ? 700 : 400, 'middle', -0.5);
    const sub = `${pad(i + 1)}   /   ${active && tone === 'running' ? 'Running now' : STATE_LABEL[tone] ?? tone}`;
    labels += K.t(cx, 808, K.fit(sub, gap - 14, 17), 17, tone === 'queued' ? P.muted : col, 400, 'middle');
  }
  // progress rail
  const x0 = X(start);
  const x1 = X(start + N - 1);
  const xp = allDone ? x1 : Math.max(x0, Math.min(x1, X(step)));
  s += K.line(x0, 822, x1, 822, P.line, 2) + (N > 1 ? K.line(x0, 822, xp, 822, allDone ? P.done : P.ice, 2) : '');
  page.forEach((st, j) => { const i = j + start; const tone = stageTone(vm, st, i, allDone); s += K.circ(X(i), 822, 3, tone === 'queued' ? P.bg : tone === 'done' ? P.done : K.stateColor(tone), tone === 'queued' ? P.dim : 'none', 1.2); });
  return K.grp('loop_range', s + peaks + `<g pointer-events="none">${labels}</g>`);
}

/** Compact variant for short screens: numbered steps on a line. */
export function numberedStages(K, vm) {
  const { P } = K;
  const { stages, step } = vm.track;
  if (!stages.length) return K.grp('loop_steps', K.line(42, 711, 1558, 711, P.rule) + K.t(42, 690, vm.goal ? 'No loop attached' : '', 19, P.muted));
  const allDone = stages.every((st) => st.state === 'done');
  const start = vm.stageStart ?? 0;
  const page = stages.slice(start, start + STAGES_PER_PAGE);
  const slot = 1516 / Math.max(page.length, 4);
  let s = K.line(42, 711, 1558, 711, P.rule);
  page.forEach((st, j) => {
    const i = start + j;
    const x0 = 42 + j * slot;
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
// The drawing is laid out on a 1600-wide board. It is drawn at most this many px per board unit, so text
// keeps its size next to the HTML on big screens; the rest of the canvas is open space, not a frame.
export const MAX_SCALE = 0.85;

/**
 * The drawing fills the whole canvas: its viewBox matches the canvas size (`box` in px), with the board
 * centred in it. `box.right` (px) can keep a strip on the right free; the Study cockpit passes none.
 */
export function renderFrame(K, vm, box = null) {
  const h = vm.view === 'map' ? 500 : 568;
  const inner = vm.view === 'batch' ? batchView(K, vm) : vm.view === 'detail' && vm.branch ? detailView(K, vm) : mapView(K, vm);
  let view = `0 0 1600 ${h}`;
  if (box?.w > 0 && box?.h > 0) {
    const free = Math.max(box.w - (box.right || 0), box.w * 0.5);
    // A small margin: crowded maps put labels right up to the board edge.
    const s = Math.min(free / 1660, box.h / h, MAX_SCALE);
    const vw = box.w / s, vh = box.h / s;
    const x = -(free / s - 1600) / 2, y = -(vh - h) / 2;
    view = `${x.toFixed(1)} ${y.toFixed(1)} ${vw.toFixed(1)} ${vh.toFixed(1)}`;
  }
  // The drawing can be panned and zoomed (`vm.pan`). The HTML goal toolbar owns the space above it.
  const pan = vm.pan ?? { x: 0, y: 0, s: 1 };
  const body = '<g class="study-pan" transform="translate(' + pan.x + ' ' + pan.y + ') scale(' + pan.s + ')">' +
    '<g transform="translate(0 -129)">' + inner + '</g></g>';
  return { height: h, svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${view}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Relie">${K.defs}${body}</svg>` };
}

/**
 * Where the stopped loop step sits in the loop bar, so the resume control can hang from it:
 * `{ x, y, top, height, tone }` in loop-bar board units (the summit of the active peak, or the top of
 * the active numbered step), or null when the step is not on the shown page or nothing stopped.
 * Uses the same geometry as loopRange / numberedStages.
 */
export function loopStopAnchor(vm) {
  const { stages = [], step = 0 } = vm.track ?? {};
  if (vm.view !== 'map' || !stages.length || stages.every((st) => st.state === 'done')) return null;
  const start = vm.stageStart ?? 0;
  const N = Math.min(STAGES_PER_PAGE, stages.length - start);
  if (step < start || step >= start + N) return null;
  const tone = stageTone(vm, stages[step], step, false);
  if (vm.compact) {
    const slot = 1516 / Math.max(N, 4);
    return { x: 42 + (step - start) * slot + (slot - 7) / 2, y: 662, top: 616, height: 140, tone };
  }
  const gap = Math.min(292, 1480 / N);
  // The active peak is 105 high on the 739 baseline (loopRange).
  return { x: 800 + (step - start - (N - 1) / 2) * gap, y: 739 - 105, top: 616, height: 226, tone };
}

/**
 * The loop range as its own drawing, pinned to the bottom of the workspace (map view only).
 * It uses the gradients defined by the main drawing, which is always shown with it.
 */
export function renderLoopBar(K, vm) {
  if (vm.view !== 'map') return '';
  const box = vm.compact ? '0 616 1600 140' : '0 616 1600 226';
  const header = vm.track.stages.length ? loopHeader(K, vm) : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}" role="group" aria-label="Loop">${vm.compact ? numberedStages(K, vm) : loopRange(K, vm)}${header}</svg>`;
}
