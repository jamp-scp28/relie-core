/**
 * View helpers shared by Study, chat and the outputs drawer.
 * Pure functions of their arguments: titles, icons, progress and activity summaries.
 */
import { h } from '../../lib/h.mjs';
import { elapsedLabel, isClosed, isRunning, sessionDisplayTitle, statusLabel, statusText } from '../../lib/goals.mjs';
import { ledgerCounts } from '../loop-panel.mjs';

export const DONE_STATUSES = new Set(['done', 'completed', 'finished', 'merged', 'pr_open', 'approved', 'passed']);

export const sessionTitle = (s, opts) => sessionDisplayTitle(s, opts);
export const goalTitle = (g) => g?.shortTitle || g?.title || `Goal #${g?.id}`;

const ICONS = {
  pin: [['path', { d: 'M15 3l6 6-3 1-4 5v4l-9-9h4l5-4zM9.5 14.5 3 21' }]],
  plus: [['path', { d: 'M12 4v16M4 12h16' }]],
  chevron: [['path', { d: 'M6 9l6 6 6-6' }]],
  loop: [
    ['path', { d: 'M12 12C9 8 8 6.6 5.8 6.6a5.4 5.4 0 0 0 0 10.8c4.1 0 8.3-10.8 12.4-10.8a5.4 5.4 0 0 1 0 10.8C16 17.4 15 16 12 12Z', transform: 'translate(1 1) scale(.92)' }],
  ],
  review: [
    ['path', { d: 'M6 3h12a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3h-7l-5 4v-4a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3Z' }],
    ['path', { d: 'M12 7v4m0 3v.1', 'stroke-linecap': 'round' }],
  ],
  closed: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M8 12l3 3 5-6' }]],
  close: [['path', { d: 'M6 6l12 12M6 18 18 6' }]],
  // Focus frame: four corners around a centre dot (re-centre the canvas).
  recenter: [['path', { d: 'M4 9V6a2 2 0 0 1 2-2h3M15 4h3a2 2 0 0 1 2 2v3M20 15v3a2 2 0 0 1-2 2h-3M9 20H6a2 2 0 0 1-2-2v-3' }], ['circle', { cx: 12, cy: 12, r: 2.4, fill: 'currentColor', stroke: 'none' }]],
  pause: [['path', { d: 'M8 5v14M16 5v14', 'stroke-width': 3.5 }]],
  play: [['path', { d: 'M6 4l13 8-13 8z', fill: 'currentColor' }]],
  outputs: [
    ['rect', { x: 3, y: 4, width: 18, height: 16, rx: 3 }],
    ['path', { d: 'M15 4v16' }],
  ],
  new_session: [
    ['path', { d: 'M13 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7' }],
    ['path', { d: 'M7 9l3 3-3 3m5 0h4M18 2v6m-3-3h6' }],
  ],
  sun: [
    ['circle', { cx: 12, cy: 12, r: 4 }],
    ['path', { d: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5' }],
  ],
  moon: [['path', { d: 'M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10z' }]],
  search: [
    ['circle', { cx: 11, cy: 11, r: 7 }],
    ['line', { x1: 21, y1: 21, x2: 16.65, y2: 16.65 }],
  ],
  memory: [
    ['rect', { x: 6, y: 6, width: 12, height: 12, rx: 2 }],
    ['rect', { x: 9, y: 9, width: 6, height: 6 }],
    ['path', { d: 'M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4' }],
  ],
  target: [
    ['circle', { cx: 12, cy: 12, r: 9 }],
    ['circle', { cx: 12, cy: 12, r: 5 }],
    ['circle', { cx: 12, cy: 12, r: 1.5 }],
  ],
  add_comment: [
    ['path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }],
    ['path', { d: 'M12 7v6M9 10h6' }],
  ],
  account_tree: [
    ['rect', { x: 3, y: 3, width: 6, height: 6, rx: 1 }],
    ['rect', { x: 15, y: 4, width: 6, height: 6, rx: 1 }],
    ['rect', { x: 15, y: 14, width: 6, height: 6, rx: 1 }],
    ['path', { d: 'M9 6h6M9 6v11h6' }],
  ],
  open_in_full: [
    ['polyline', { points: '15 3 21 3 21 9' }],
    ['polyline', { points: '9 21 3 21 3 15' }],
    ['line', { x1: 21, y1: 3, x2: 14, y2: 10 }],
    ['line', { x1: 3, y1: 21, x2: 10, y2: 14 }],
  ],
  layers: [
    ['polygon', { points: '12 2 2 7 12 12 22 7 12 2' }],
    ['polyline', { points: '2 12 12 17 22 12' }],
    ['polyline', { points: '2 17 12 22 22 17' }],
  ],
  chat: [
    ['path', { d: 'M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z' }],
  ],
  more: [
    ['circle', { cx: 5, cy: 12, r: 1 }],
    ['circle', { cx: 12, cy: 12, r: 1 }],
    ['circle', { cx: 19, cy: 12, r: 1 }],
  ],
  pulse: [
    ['polyline', { points: '22 12 18 12 15 21 9 3 6 12 2 12' }],
  ],
};

export function svgIcon(name, size = 14) {
  const shapes = ICONS[name] ?? ICONS.layers;
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    ...shapes.map(([tag, attrs]) => h(tag, attrs)),
  );
}

export function fuzzyScore(query, text) {
  const q = query.toLowerCase();
  const t = String(text ?? '').toLowerCase();
  if (!q) return 1;
  const idx = t.indexOf(q);
  if (idx >= 0) return 100 - idx;
  let ti = 0;
  for (const ch of q) {
    ti = t.indexOf(ch, ti);
    if (ti < 0) return 0;
    ti += 1;
  }
  return 1;
}

/** Ctrl+P (jump) items: open goals and sessions, fuzzy-ranked; pinned and live work first on an empty query. */
export function paletteItems(state, query) {
  const pins = new Set((state.pins ?? []).map(Number));
  const items = [
    ...(state.goals ?? [])
      .filter((g) => g.kind !== 'group' && !isClosed(g.status))
      .map((g) => ({
        kind: 'goal',
        id: g.id,
        label: `#${g.id} ${goalTitle(g)}`,
        hint: g.project ? `@${g.project}` : statusLabel(g.status),
        boost: pins.has(Number(g.id)) ? 1 : 0,
      })),
    ...(state.sessions ?? []).map((s) => ({
      kind: 'session',
      id: s.id,
      label: sessionTitle(s),
      hint: statusLabel(s.status),
      boost: isRunning(s.status) ? 0.5 : 0,
    })),
  ];
  return items
    .map((it) => ({ ...it, score: fuzzyScore(query, it.label) + it.boost }))
    .filter((it) => it.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 40);
}

/**
 * Overall progress for a goal and what it is measured on, so the Status & Progress card
 * never disagrees with the Loop card:
 * - a closed goal is 100%;
 * - a goal with a loop is measured on its loop steps (the loop is the plan);
 * - otherwise on batch + goal tasks, then on sessions that have finished.
 * @returns {{ percent: number, basis: string }}  `basis` reads e.g. "2/5 loop steps"
 */
export function describeGoalProgress(goal, detail) {
  if (!goal) return { percent: 0, basis: '' };
  const gs = String(goal.status ?? '').toLowerCase();
  if (DONE_STATUSES.has(gs) || gs === 'done') return { percent: 100, basis: 'goal closed' };
  const pct = (done, total) => (total ? Math.round((done / total) * 100) : 0);

  if (detail?.loop) {
    const { done, total } = ledgerCounts(detail.loop.ledger);
    if (total > 0) return { percent: pct(done, total), basis: `${done}/${total} loop steps` };
  }

  const batches = detail?.batches ?? [];
  const batchTasks = batches.flatMap((b) => b?.tasks ?? []);
  const goalTasks = detail?.tasks ?? [];
  const total = batchTasks.length + goalTasks.length;
  if (total > 0) {
    const done =
      batchTasks.filter((t) => DONE_STATUSES.has(String(t?.status ?? '').toLowerCase())).length +
      goalTasks.filter((t) => Boolean(t?.doneAt) || DONE_STATUSES.has(String(t?.status ?? '').toLowerCase())).length;
    return { percent: pct(done, total), basis: `${done}/${total} tasks` };
  }
  const sessions = detail?.sessions ?? [];
  if (sessions.length > 0) {
    const doneSessions = sessions.filter((s) => !isRunning(s.status) && ['idle', 'done', 'completed', 'closed'].includes(String(s.status ?? '').toLowerCase())).length;
    return { percent: pct(doneSessions, sessions.length), basis: `${doneSessions}/${sessions.length} sessions finished` };
  }
  return { percent: 0, basis: '' };
}

/** Overall progress percentage (0-100); see `describeGoalProgress`. */
export function computeGoalProgress(goal, detail) {
  return describeGoalProgress(goal, detail).percent;
}

/** Builds milestone timeline entries for the left sidebar from batches, plans, gates, and tasks. */
export function buildMilestones(goal, detail) {
  if (!goal || !detail) return [];
  const items = [];
  const batches = Array.isArray(detail.batches) ? detail.batches : [];
  const plans = Array.isArray(detail.plans) ? detail.plans : [];
  const gates = Array.isArray(detail.gates) ? detail.gates : [];
  const tasks = Array.isArray(detail.tasks) ? detail.tasks : [];

  for (const b of batches) {
    const bTasks = b?.tasks ?? [];
    const done = bTasks.filter((t) => DONE_STATUSES.has(String(t?.status ?? '').toLowerCase())).length;
    const st = String(b?.status ?? '').toLowerCase();
    const isDone = DONE_STATUSES.has(st);
    const isActive = isRunning(st) || st === 'reviewing';
    items.push({
      id: `batch-${b.id}`,
      title: b.title || `Batch #${b.id}`,
      meta: `${statusLabel(b.status)}${bTasks.length ? ` • ${done}/${bTasks.length} tasks` : ''}`,
      state: isDone ? 'done' : isActive ? 'active' : 'pending',
      ref: { type: 'batch', id: b.id },
    });
  }

  for (const p of plans) {
    items.push({
      id: `plan-${p.id ?? p.sessionId}`,
      title: p.title || 'Batch Plan',
      meta: `Needs approval • ${(p.tasks ?? []).length} tasks`,
      state: 'active',
      ref: { type: 'plan', id: p.id ?? p.sessionId, plan: p },
    });
  }

  for (const g of gates) {
    items.push({
      id: `gate-${g.id}`,
      title: g.text || `Gate #${g.id}`,
      meta: 'Human gate • blocked',
      state: 'active',
      ref: { type: 'gate', id: g.id, gate: g },
    });
  }

  for (const t of tasks.slice(0, 6)) {
    const isDone = Boolean(t?.doneAt) || DONE_STATUSES.has(String(t?.status ?? '').toLowerCase());
    items.push({
      id: `task-${t.id}`,
      title: t.title ?? t.text ?? `Task #${t.id}`,
      meta: isDone ? 'Completed' : statusLabel(t.status || 'open'),
      state: isDone ? 'done' : isRunning(t.status) ? 'active' : 'pending',
      ref: null,
    });
  }

  if (items.length === 0) {
    for (const s of (detail.sessions ?? []).slice(0, 5)) {
      const running = isRunning(s.status);
      const isDone = !running && ['idle', 'done', 'completed', 'closed'].includes(String(s.status ?? '').toLowerCase());
      items.push({
        id: `sess-${s.id}`,
        title: sessionTitle(s),
        meta: statusText(s.status, s.updatedAt, { backgroundAgents: s.backgroundAgents, backgroundCommands: s.backgroundCommands }),
        state: isDone ? 'done' : running ? 'active' : 'pending',
        ref: { type: 'session', id: s.id },
      });
    }
  }

  return items;
}

export function formatClock(ts) {
  if (!ts) return '';
  if (typeof ts === 'number') {
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(11, 19);
  }
  const s = String(ts);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return s.slice(11, 19);
  return elapsedLabel(ts, { ago: true });
}

/** Builds live activity stream entries for the right panel. */
export function buildActivityStream({ detail, approvals = [], output = [] } = {}) {
  const entries = [];
  for (const a of approvals ?? []) {
    entries.push({
      tone: 'amber',
      text: `Approval needed: ${a.tool ?? 'tool'}${a.summary ? ` — ${String(a.summary).slice(0, 80)}` : ''}`,
      time: formatClock(a.createdAt) || 'now',
    });
  }
  for (const g of detail?.gates ?? []) {
    entries.push({
      tone: 'amber',
      text: `Gate: ${String(g.text ?? `Gate #${g.id}`).slice(0, 80)}`,
      time: formatClock(g.createdAt) || 'gate',
    });
  }
  for (const s of (detail?.sessions ?? []).slice(0, 6)) {
    entries.push({
      tone: isRunning(s.status) ? 'azure' : 'emerald',
      text: `${sessionTitle(s)} • ${statusLabel(s.status)}`,
      time: formatClock(s.updatedAt) || '',
    });
  }
  for (const b of (detail?.batches ?? []).slice(0, 4)) {
    entries.push({
      tone: isRunning(b.status) ? 'azure' : 'emerald',
      text: `Batch #${b.id} ${b.title ?? ''} (${statusLabel(b.status)})`.trim(),
      time: formatClock(b.updatedAt ?? b.createdAt) || '',
    });
  }
  for (const n of (detail?.notes ?? []).slice(0, 4)) {
    entries.push({
      tone: 'violet',
      text: `Note: ${String(n.text ?? '').slice(0, 90)}`,
      time: formatClock(n.at) || '',
    });
  }
  for (const o of (output ?? []).slice(-5).reverse()) {
    entries.push({
      tone: 'violet',
      text: String(o.text ?? '').slice(0, 90),
      time: formatClock(o.ts) || '',
    });
  }
  return entries.slice(0, 12);
}
