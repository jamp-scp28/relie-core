/**
 * View-model for the "study" cockpit (see docs/relie-study-migration.md §2).
 * Turns the store's goals/sessions/approvals and a goal's detail into what the SVG views draw:
 * six display states, the loop track, the main session with its branches, pending decisions,
 * the goal strip and the all-goals index. Pure: no DOM, no fetch.
 */
import { isClosed, isRunning, elapsedLabel, sessionDisplayTitle } from './goals.mjs';

export const STATES = Object.freeze(['done', 'running', 'review', 'blocked', 'paused', 'queued']);
export const STATE_LABEL = Object.freeze({ done: 'Done', running: 'Running', review: 'Review', blocked: 'Blocked', paused: 'Paused', queued: 'Queued' });
export const STATE_VERB = Object.freeze({ done: 'View output', running: 'Inspect work', review: 'Decide', blocked: 'Resolve issue', paused: 'Resume loop', queued: 'View dependency' });
export const isWaiting = (state) => state === 'review' || state === 'blocked';

const DONE = new Set(['done', 'completed', 'merged', 'approved', 'passed', 'pr_open', 'finished', 'closed', 'dropped', 'cancelled', 'canceled', 'skipped', 'idle']);
const FAILED = new Set(['failed', 'error', 'blocked', 'conflict', 'conflicted']);
const REVIEW = new Set(['review', 'reviewing', 'waiting', 'needs_review', 'awaiting_approval', 'approval']);

/** Any task / session / ledger-step status → one of the six display states. */
export function itemState(status) {
  const s = String(status ?? '').toLowerCase();
  if (isRunning(s) || s === 'in_progress') return 'running';
  if (DONE.has(s)) return 'done';
  if (FAILED.has(s)) return 'blocked';
  if (REVIEW.has(s)) return 'review';
  if (s === 'paused') return 'paused';
  return 'queued';
}

const byId = (list) => new Map((list ?? []).map((x) => [String(x.id), x]));
const detailFor = (goal, detail) => (goal && detail?.goal?.id === goal.id ? detail : null);
const approvalSessions = (approvals) => new Set((approvals ?? []).map((a) => String(a.sessionId)));

/** Session ids of a goal, from its detail when loaded, else from the snapshot's session list. */
export function goalSessionIds(goal, { detail = null, sessions = [] } = {}) {
  const d = detailFor(goal, detail);
  const list = d?.sessions ?? (sessions ?? []).filter((s) => s.goalId === goal?.id);
  return new Set(list.map((s) => String(s.id)));
}

// A failed task only stops the goal while its batch is still open; a finished batch is history.
const SETTLED_BATCH = new Set(['completed', 'done', 'merged', 'closed', 'cancelled', 'canceled', 'pr_open']);
const failedTasks = (d) => (d?.batches ?? []).filter((b) => !SETTLED_BATCH.has(String(b.status ?? '').toLowerCase()))
  .flatMap((b) => (b.tasks ?? []).filter((t) => itemState(t.status) === 'blocked').map((t) => ({ batch: b, task: t })));

/**
 * What stopped the goal: `{ kind: 'failed'|'input'|'paused' }` or null. The server sends it for every
 * goal in the snapshot (web/server/goal-routes.mjs goalAttention), so the rail shows the same state
 * whichever goal is selected. Without it (older server), fall back to the goal's own detail.
 */
export function goalAttention(goal, detail = null) {
  if (!goal) return null;
  if (goal.attention !== undefined) return goal.attention;
  const d = detailFor(goal, detail);
  if (d?.attention !== undefined) return d.attention;
  if (String(goal.status).toLowerCase() === 'blocked' || failedTasks(d).length) return { kind: 'failed' };
  if (d?.pause?.paused) return { kind: (d.pause.questions ?? []).length ? 'input' : 'paused', questions: (d.pause.questions ?? []).length };
  if (d?.loop?.state?.paused) return { kind: 'paused' };
  return null;
}

/** Work can continue in a second session while the goal needs a decision. */
export function hasLiveSession(goal, { detail, sessions } = {}) {
  if (!goal || isClosed(goal.status)) return false;
  if (goal.liveSessions > 0) return true;
  const list = detailFor(goal, detail)?.sessions;
  if (list) return list.some((s) => isRunning(s.status));
  return (sessions ?? []).some((s) => s.goalId === goal.id && isRunning(s.status));
}

/** The user already answered or clicked Resume and the agent/worker is taking over. */
export function isResumePending(goal, { detail = null, resuming = false } = {}) {
  if (!goal || isClosed(goal.status)) return false;
  if (resuming) return true;
  if (goal.attention?.kind === 'resuming') return true;
  const d = detailFor(goal, detail);
  if (d?.attention?.kind === 'resuming') return true;
  const ra = d?.loop?.state?.resumeAfter;
  return Boolean(d?.loop?.state?.paused && ra && typeof ra === 'object' && String(ra.sessionId ?? '').trim());
}

/** The goal's display state. Uses the detail when it belongs to this goal, the snapshot fields otherwise. */
export function goalState(goal, { detail = null, approvals = [], sessions = [], resuming = false } = {}) {
  if (!goal) return 'queued';
  if (isClosed(goal.status)) return 'done';
  const d = detailFor(goal, detail);
  const ids = goalSessionIds(goal, { detail: d, sessions });
  const asking = (approvals ?? []).some((a) => ids.has(String(a.sessionId)));
  if (isResumePending(goal, { detail: d, resuming })) {
    return asking || goal.gates > 0 || goal.openProposals > 0 ? 'review' : 'running';
  }
  // Only a process stops a goal: a failed loop or batch is blocked, a loop asking for input is review.
  const stop = goalAttention(goal, d)?.kind;
  if (stop === 'failed') return 'blocked';
  if (asking || goal.gates > 0 || goal.openProposals > 0 || stop === 'input') return 'review';
  if (stop === 'paused' || String(goal.status).toLowerCase() === 'paused') return 'paused';
  if (hasLiveSession(goal, { detail: d, sessions })) return 'running';
  return 'queued';
}

/** Label for a goal's state; an un-started goal that already has sessions reads "Idle", not "Queued". */
export function goalStateLabel(goal, state) {
  if (state === 'done' && String(goal?.status).toLowerCase() === 'dropped') return 'Dropped';
  if (state === 'queued' && (goal?.sessions ?? 0) > 0) return 'Idle';
  return STATE_LABEL[state] ?? state;
}

/** The batch the map is about: an unfinished one first, else the newest. */
export function pickBatch(detail) {
  const list = [...(detail?.batches ?? [])].sort((a, b) => Number(b.id) - Number(a.id));
  return list.find((b) => !['done', 'merged', 'closed', 'cancelled'].includes(String(b.status).toLowerCase())) ?? list[0] ?? null;
}

/**
 * Loop track for the bottom range: `{ kind: 'loop'|'none', name, stages:[{key,title,state,refs}], step }`.
 * Only a goal's loop ledger counts here; batches (and their waves) belong to the main session map.
 * `step` is the index of the active stage (the last one when everything is done).
 */
export function loopTrack(goal, detail) {
  const d = detailFor(goal, detail);
  const ledger = (d?.loop?.ledger ?? []).filter((s) => !s.retired);
  if (ledger.length) {
    const stages = ledger.map((s, i) => ({ key: s.key ?? `step-${i}`, title: s.title || s.key || `Step ${i + 1}`, state: itemState(s.status === 'pending' ? 'queued' : s.status), refs: s.refs ?? {} }));
    const running = stages.findIndex((s) => s.state === 'running');
    const firstOpen = running >= 0 ? running : stages.findIndex((s) => s.state !== 'done');
    return { kind: 'loop', name: d.loop.name ?? 'loop', stages, step: firstOpen === -1 ? stages.length - 1 : firstOpen, paused: Boolean(d.loop.state?.paused) };
  }
  return { kind: 'none', name: null, stages: [], step: 0, paused: false };
}

const durationLabel = (from, to, now) => {
  const a = Date.parse(String(from ?? ''));
  const b = to == null ? now : Date.parse(String(to));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return '';
  return elapsedLabel(a, { now: b });
};

const conflictLike = (text) => /conflict/i.test(String(text ?? ''));
const shortError = (text) => {
  const s = String(text ?? '').trim();
  if (!s) return 'Failed';
  if (conflictLike(s)) return 'Merge conflict';
  const first = s.split(/[.:\n]/)[0].trim();
  return first.length > 34 ? `${first.slice(0, 33)}…` : first;
};

function branchDesc(state, { session, task, approval, wave, now }) {
  if (approval) return `Allow ${approval.tool ?? 'tool'}?`;
  if (state === 'done') {
    const d = session ? durationLabel(session.createdAt, session.updatedAt, now) : '';
    return d ? `Done / ${d}` : 'Done';
  }
  if (state === 'running') {
    const d = session ? durationLabel(session.createdAt, null, now) : '';
    return d ? `Running / ${d}` : 'Running';
  }
  if (state === 'blocked') return shortError(task?.error);
  if (state === 'review') return 'Needs review';
  if (state === 'paused') return 'Paused';
  if (wave > 1) return `Waiting for wave ${wave - 1}`;
  return task ? 'Queued' : 'Idle';
}

// Some integrations number tasks locally within the batch.
const taskKey = (detail, batch, task) =>
  detail.batches.length > 1 ? 't:' + batch.id + ':' + task.id : 't:' + task.id;

function groupState(rows, status) {
  const states = new Set(rows.map((r) => r.state));
  if (!rows.length || (status && itemState(status) !== 'queued')) states.add(itemState(status));
  return ['blocked', 'review', 'paused', 'running', 'queued', 'done'].find((s) => states.has(s)) ?? 'queued';
}

// Compare actual activity across sources, including a resumed session on an older batch.
const activityTime = (row) => Date.parse(row?.updatedAt) || Date.parse(row?.createdAt) || 0;
const sessionTime = (s) => s?.status === 'closed' && 'lastTurnAt' in s
  ? Date.parse(s.lastTurnAt) || Date.parse(s.createdAt) || 0 : activityTime(s);
const byRecency = (a, b) => (b.activityAt || 0) - (a.activityAt || 0) ||
  Number(b.state === 'running') - Number(a.state === 'running') || Number(b.batchId ?? 0) - Number(a.batchId ?? 0);

/**
 * The map: main session + branches.
 * Branch: `{ key, ref:{type,id}, sessionId, taskId, batchId, name, state, desc, wave, kind, error, last, model }`.
 */
export function goalMap(goal, detail, { approvals = [], now = Date.now() } = {}) {
  const d = detailFor(goal, detail);
  const sessions = d?.sessions ?? [];
  const sById = byId(sessions);
  const asking = new Map((approvals ?? []).map((a) => [String(a.sessionId), a]));
  const batch = pickBatch(d);
  const plan = (d?.plans ?? [])[0] ?? null;
  const roots = sessions.filter((s) => !s.parentId).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const taskSessions = new Set((d?.batches ?? []).flatMap((b) => (b.tasks ?? []).map((t) => t.sessionId).filter(Boolean)));
  const sourceId = batch?.sourceSessionId ?? plan?.sessionId;
  const sourceSession = sById.get(String(sourceId));
  const mainId = sourceSession && !sourceSession.parentId && !taskSessions.has(sourceId)
    ? sourceId : roots.find((s) => !taskSessions.has(s.id))?.id ?? null;
  const main = mainId != null ? sById.get(String(mainId)) ?? null : null;

  const sessionBranch = (s) => {
    const approval = asking.get(String(s.id));
    const state = approval ? 'review' : itemState(s.status);
    return { key: `s:${s.id}`, ref: { type: 'session', id: s.id }, sessionId: s.id, name: sessionDisplayTitle(s, { goal }), state, desc: branchDesc(state, { session: s, approval, now }), wave: null, kind: 'Session', last: s.last ?? '', model: s.model || s.engine || '', activityAt: sessionTime(s) };
  };

  // Keep all tasks addressable by chat, approvals and loop references. The map draws
  // their batch once and links its wave markers to the corresponding task lists.
  const groups = [];
  let branches = [];
  let source = 'sessions';
  if (batch) {
    source = 'batch';
    for (const batch of d.batches) {
      const tasks = [...(batch.tasks ?? [])].sort((a, b) => (Number(a.wave) || 1) - (Number(b.wave) || 1) || Number(a.ord ?? a.id) - Number(b.ord ?? b.id));
      const children = tasks.map((t) => {
        const s = t.sessionId != null ? sById.get(String(t.sessionId)) : null;
        const approval = t.sessionId != null ? asking.get(String(t.sessionId)) : null;
        const state = approval ? 'review' : itemState(t.status);
        const wave = Number(t.wave) || 1;
        return {
          key: taskKey(d, batch, t), ref: s ? { type: 'session', id: s.id } : { type: 'task', id: t.id }, sessionId: s?.id ?? null, taskId: t.id, batchId: batch.id,
          name: t.title || `Task ${t.id}`, state, desc: branchDesc(state, { session: s, task: t, approval, wave, now }), wave, kind: s ? 'Session' : 'Task',
          activityAt: Math.max(sessionTime(s), state === 'queued' ? 0 : activityTime(t)),
          error: t.error ?? null, last: s?.last ?? '', model: t.model || s?.model || t.engine || '', branchName: t.branchName ?? '',
        };
      });
      const byWave = new Map();
      for (const child of children) {
        if (!byWave.has(child.wave)) byWave.set(child.wave, []);
        byWave.get(child.wave).push(child);
      }
      const waves = [...byWave].map(([wave, rows]) => ({ wave, rows, state: groupState(rows) }));
      const done = children.filter((b) => b.state === 'done').length;
      const state = groupState(children, batch.status);
      const activityAt = Math.max(state === 'queued' ? 0 : activityTime(batch),
        ...children.map((t) => t.activityAt), ...(batch.reviews ?? []).map(activityTime));
      groups.push({
        key: 'b:' + batch.id, batchId: batch.id, batch, kind: 'Batch', name: batch.title || 'Batch ' + batch.id,
        state, waves, children, done, activityAt, desc: done + ' of ' + children.length + ' done',
        parent: sById.get(String(batch.sourceSessionId)),
      });
      branches.push(...children);
    }
  } else if (plan) {
    source = 'plan';
    branches = (plan.tasks ?? []).map((t) => ({ key: `p:${t.id}`, ref: { type: 'plan', id: plan.id }, sessionId: null, taskId: t.id, planId: plan.id, name: t.title || `Task ${t.id}`, state: 'queued', desc: 'Draft / awaiting launch', wave: null, kind: 'Plan task', last: '', model: '' }));
  } else {
    branches = sessions.filter((s) => String(s.id) !== String(mainId)).map(sessionBranch).sort(byRecency);
  }
  // Return requests partition delivery. The UI keeps all work under its coordinator.
  const assignments = new Map();
  for (const child of sessions.filter(s => s.delegated && s.parentId && !taskSessions.has(s.id))) {
    let root = child;
    const path = new Set();
    while (root.delegated && !path.has(root.id) && sById.has(String(root.parentId))) {
      path.add(root.id);
      const next = sById.get(String(root.parentId));
      if (!next.delegated) break;
      root = next;
    }
    const parent = sById.get(String(root.parentId));
    if (!parent || path.has(parent.id)) continue;
    const id = 'agents-' + parent.id;
    if (!assignments.has(id)) assignments.set(id, { parent, children: [] });
    const row = sessionBranch(child);
    if (child.writer) {
      row.branchName = child.writer.branch;
      if (child.writer.state === 'blocked') {
        row.state = 'blocked';
        row.desc = row.error = child.writer.detail;
      } else if (child.writer.state === 'integrated') row.desc = 'Integrated into ' + child.writer.target;
      else if (row.state === 'done' && child.returnState === 'waiting') {
        row.state = 'queued';
        row.desc = 'Awaiting integration';
      }
    }
    if (child.delegateReview) {
      const { head, verdict } = child.delegateReview;
      row.kind = 'Review';
      row.name = 'Review ' + head.slice(0,8) + ' · ' + row.name;
      row.desc = 'Review ' + head.slice(0,8) + ' · ' + verdict.replaceAll('_',' ');
      if (!['approve','pending'].includes(verdict)) row.state = 'blocked';
    }
    row.agentGroup = id;
    row.parentId = child.parentId;
    if (child !== root) row.name = '↳ ' + row.name;
    assignments.get(id).children.push(row);
  }
  const coordinators = new Set();
  for (const [batchId, { parent, children }] of assignments) {
    coordinators.add(parent.id);
    const coordinator = { ...sessionBranch(parent), kind: 'Coordinator' };
    children.sort((a,b) => String(sById.get(String(a.sessionId))?.createdAt).localeCompare(String(sById.get(String(b.sessionId))?.createdAt)));
    const done = children.filter(c => c.state === 'done').length;
    const waves = children.map((row,i) => ({ wave: i + 1, rows: [row], state: row.state }));
    groups.push({ key: 'b:' + batchId, batchId, agents: true, kind: 'Agents', parent, members: [coordinator, ...children],
      name: sessionDisplayTitle(parent, { goal }), children, waves, done, state: groupState([coordinator, ...children]),
      activityAt: Math.max(coordinator.activityAt, ...children.map(c => c.activityAt)), desc: done + ' of ' + children.length + ' done' });
    const ids = new Set(children.map(c => c.sessionId));
    branches = branches.filter(b => !ids.has(b.sessionId)).concat(children);
  }
  const inBranches = new Set(branches.map((b) => String(b.sessionId)));
  const others = sessions.filter((s) => String(s.id) !== String(mainId) && !inBranches.has(String(s.id))).map(sessionBranch);
  const mainBranch = main ? sessionBranch(main) : null;
  const done = branches.filter((b) => b.state === 'done').length;
  // Keep dependencies in wave order inside a batch. The overview mixes sessions and batches.
  groups.sort(byRecency);
  const targets = recentBranches([...groups, ...[...branches, ...others].filter(b => b.batchId == null && !b.agentGroup && !coordinators.has(b.sessionId))]);
  const latest = [mainBranch, ...targets].filter((b) => b?.activityAt).sort(byRecency)[0] ?? null;
  if (latest) {
    latest.latest = true;
    latest.age = elapsedLabel(latest.activityAt, { now, ago: true });
  }
  return { main, mainBranch, batch, plan, branches, groups, targets, others, latest, source, done, total: branches.length, sessionCount: sessions.length };
}

/** Newest activity first in the full list. Draft tasks stay in their original order at the end. */
export function recentBranches(rows) {
  return [...rows].sort(byRecency);
}

/** Batch waves on the map: `{ total, current }` (current = first wave with unfinished work, else the last). */
export function batchWaves(map) {
  const waves = [...new Set(map.branches.map((b) => b.wave).filter(Boolean))].sort((x, y) => x - y);
  const open = waves.find((w) => map.branches.some((b) => b.wave === w && b.state !== 'done'));
  return { total: waves.length, current: open ?? waves.at(-1) ?? 0 };
}

/** "Batch 30 / 3 of 5 done", "Plan / 3 tasks", "4 sessions" … the line under the core. */
export function mapSummary(map) {
  if (map.groups.some(g => g.agents)) {
    const agents = map.groups.filter(g => g.agents).flatMap(g => g.children);
    return agents.length + (agents.length === 1 ? ' agent' : ' agents') + '   /   ' +
      agents.filter(a => a.state === 'running').length + ' running';
  }
  if (map.source === 'batch') {
    if (map.groups.length > 1) return map.groups.length + ' batches   /   ' + map.done + ' of ' + map.total + ' done';
    const w = batchWaves(map);
    return `Batch ${map.batch.id}   /   ${w.total > 1 ? `wave ${w.current} of ${w.total}   /   ` : ''}${map.done} of ${map.total} done`;
  }
  if (map.source === 'plan') return `Batch plan   /   ${map.total} task${map.total === 1 ? '' : 's'} to launch`;
  if (!map.sessionCount) return 'No sessions yet';
  const running = [map.mainBranch, ...map.branches, ...map.others].filter((b) => b?.state === 'running').length;
  return `${map.sessionCount} session${map.sessionCount === 1 ? '' : 's'}   /   ${running} running`;
}

/**
 * Pending human decisions for the goal, most urgent first.
 * `{ kind, key, eyebrow, title, context, sessionId?, branchKey?, choices:[{id,title,desc}], onResume, primary, payload }`.
 */
export function decisions(goal, detail, { approvals = [], sessions = [], resuming = false } = {}) {
  if (!goal) return [];
  const d = detailFor(goal, detail);
  const ids = goalSessionIds(goal, { detail: d, sessions });
  const sById = byId(d?.sessions ?? sessions);
  const out = [];
  for (const a of approvals ?? []) {
    if (!ids.has(String(a.sessionId))) continue;
    const s = sById.get(String(a.sessionId));
    out.push({
      kind: 'approval', key: `ap:${a.id}`, sessionId: a.sessionId, branchKey: `s:${a.sessionId}`,
      eyebrow: `${(sessionDisplayTitle(s, { goal }) || 'Session').toUpperCase()}   /   ${String(a.tool ?? 'TOOL').toUpperCase()}`,
      title: `Allow ${a.tool ?? 'this tool'}?`,
      context: a.summary || JSON.stringify(a.input ?? {}).slice(0, 140),
      choices: [
        { id: 'allow', title: 'Allow once', desc: 'Run this call. Ask again next time.' },
        { id: 'always', title: 'Allow for this session', desc: `Run it and stop asking for ${a.tool ?? 'this tool'} in this session.` },
        { id: 'deny', title: 'Deny', desc: 'Block the call. The session continues without it.' },
      ],
      onResume: 'The session continues from this tool call.',
      primary: { allow: 'Allow & resume', always: 'Allow & resume', deny: 'Deny & resume' },
      payload: a,
    });
  }
  for (const { batch, task } of failedTasks(d)) {
    out.push({
      kind: 'failed', key: 'f' + taskKey(d, batch, task), sessionId: task.sessionId ?? null, branchKey: taskKey(d, batch, task),
      eyebrow: `BATCH ${batch.id}   /   WAVE ${String(Number(task.wave) || 1).padStart(2, '0')}   /   ${String(task.title ?? '').toUpperCase()}`,
      title: conflictLike(task.error) ? `${task.title} hit a merge conflict` : `${task.title} failed`,
      context: task.error || 'The task stopped with an error.',
      choices: [
        { id: 'resolve', title: 'Resolve with an agent', desc: 'Start a session that fixes the failure, then retries the merge.' },
        { id: 'batch', title: 'Open the batch', desc: 'Inspect tasks, branches and logs before deciding.' },
        ...(task.sessionId ? [{ id: 'session', title: 'Open the session', desc: 'Read what the agent did and continue the chat.' }] : []),
      ],
      onResume: 'The batch continues with the next wave once this task passes.',
      primary: { resolve: 'Resolve & retry', batch: 'Open batch', session: 'Open session' },
      payload: { batch, task },
    });
  }
  for (const gate of d?.gates ?? []) {
    out.push({
      kind: 'gate', key: `gate:${gate.id}`, sessionId: gate.session ?? null, branchKey: gate.session ? `s:${gate.session}` : null,
      eyebrow: `HUMAN GATE   /   #${gate.id}`,
      title: gate.text || `Gate #${gate.id}`,
      context: 'A session stopped and asked a person to confirm before it continues.',
      choices: [
        { id: 'approve', title: 'Approve', desc: 'Confirm it. The waiting work continues.' },
        { id: 'details', title: 'Review details first', desc: 'Open the gate with its full context.' },
        { id: 'dismiss', title: 'Dismiss', desc: 'Close the gate without approving it.' },
      ],
      onResume: 'Approval lets the waiting session continue.',
      primary: { approve: 'Approve & resume', details: 'Open gate', dismiss: 'Dismiss gate' },
      payload: gate,
    });
  }
  for (const plan of d?.plans ?? []) {
    const n = (plan.tasks ?? []).length;
    out.push({
      kind: 'plan', key: `plan:${plan.id}`, sessionId: plan.sessionId ?? null, branchKey: null,
      eyebrow: 'SAVED PLAN   /   COORDINATOR',
      title: `Review “${plan.title || 'saved plan'}” in chat`,
      context: `${n} task${n === 1 ? '' : 's'} ready: ${(plan.tasks ?? []).slice(0, 3).map((t) => t.title).join(', ')}${n > 3 ? '…' : ''}`,
      choices: [{ id: 'review', title: 'Open coordinator', desc: 'Review the proposal and choose what to delegate in the original conversation.' }],
      onResume: 'Opening a saved plan starts no work.',
      primary: { review: 'Open coordinator' },
      payload: plan,
    });
  }
  const resumePending = isResumePending(goal, { detail: d, resuming });
  if (d?.pause?.paused && !resumePending) {
    const qs = d.pause.questions ?? [];
    out.push({
      kind: 'pause', key: 'pause', sessionId: d.pause.sessionId ?? null, branchKey: d.pause.sessionId ? `s:${d.pause.sessionId}` : null,
      eyebrow: `LOOP PAUSED${d.pause.kind ? `   /   ${String(d.pause.kind).toUpperCase()}` : ''}`,
      title: d.pause.summary || d.pause.reason || 'The loop paused',
      context: qs.length ? `${qs.length} question${qs.length === 1 ? '' : 's'} to answer before it continues.` : (d.pause.reason || 'Resume when you are ready.'),
      choices: [
        ...(qs.length ? [{ id: 'answer', title: 'Answer the questions', desc: 'Reply in the pause review, then resume.' }] : []),
        { id: 'resume', title: 'Resume as is', desc: 'Continue the loop from where it stopped.' },
      ],
      onResume: 'The loop continues from its current step.',
      primary: { answer: 'Answer questions', resume: 'Resume loop' },
      payload: d.pause,
    });
  } else if (d?.blockedReason && !resumePending && !out.some((x) => x.kind === 'failed' || x.kind === 'gate')) {
    out.push({
      kind: 'blocked', key: 'blocked', sessionId: null, branchKey: null,
      eyebrow: 'GOAL BLOCKED', title: d.blockedReason, context: 'The goal cannot continue until this is cleared.',
      choices: [{ id: 'resume', title: 'Resume the goal', desc: 'Try again from where it stopped.' }, { id: 'review', title: 'Review the pause', desc: 'See the full reason and answer any questions.' }],
      onResume: 'The goal continues from its current step.', primary: { resume: 'Resume', review: 'Open review' }, payload: null,
    });
  }
  return out;
}

/** Goals for the bottom strip: pins, then waiting, running and recent; max `max`; selected always in; stable order. */
export function stripGoals({ goals = [], pins = [], approvals = [], sessions = [], selectedGoalId = null, detail = null } = {}, max = 7) {
  const all = goals.filter((g) => g.kind !== 'group');
  const pinOrder = (pins ?? []).map(Number);
  const withState = all.map((g) => ({ goal: g, state: goalState(g, { detail, approvals, sessions }) }));
  const prio = (x) => {
    const pin = pinOrder.indexOf(Number(x.goal.id));
    if (pin >= 0) return pin;
    if (isClosed(x.goal.status)) return 1e6;
    return 1000 + (isWaiting(x.state) ? 0 : x.state === 'running' ? 100 : 200);
  };
  const picked = withState.filter((x) => !isClosed(x.goal.status) || pinOrder.includes(Number(x.goal.id)))
    .sort((a, b) => prio(a) - prio(b) || String(b.goal.lastActiveAt ?? '').localeCompare(String(a.goal.lastActiveAt ?? '')))
    .slice(0, max);
  if (selectedGoalId != null && !picked.some((x) => x.goal.id === selectedGoalId)) {
    const sel = withState.find((x) => x.goal.id === selectedGoalId);
    if (sel && picked.length >= max) picked[picked.length - 1] = sel;
    else if (sel) picked.push(sel);
  }
  return picked.sort((a, b) => {
    const pa = pinOrder.indexOf(Number(a.goal.id));
    const pb = pinOrder.indexOf(Number(b.goal.id));
    if (pa >= 0 || pb >= 0) return (pa < 0 ? 1e3 : pa) - (pb < 0 ? 1e3 : pb);
    return Number(a.goal.id) - Number(b.goal.id);
  }).map((x) => ({ ...x, pinned: pinOrder.includes(Number(x.goal.id)) }));
}

/** Rows for the all-goals index, filtered by `query` (title, project, state, #id). Open goals first. */
export function indexRows({ goals = [], approvals = [], sessions = [], detail = null } = {}, query = '') {
  const q = String(query ?? '').trim().toLowerCase();
  const rows = goals.filter((g) => g.kind !== 'group').map((g) => {
    const state = goalState(g, { detail, approvals, sessions });
    const asking = approvalSessions(approvals);
    const own = (sessions ?? []).filter((s) => s.goalId === g.id).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const marks = own.map((s) => (asking.has(String(s.id)) ? 'review' : itemState(s.status)));
    return { goal: g, state, label: goalStateLabel(g, state), marks, done: marks.filter((m) => m === 'done').length, total: marks.length };
  });
  const hit = (r) => !q || [r.goal.title, r.goal.shortTitle, r.goal.project, r.label, `#${r.goal.id}`, String(r.goal.id)].join(' ').toLowerCase().includes(q);
  return rows.filter(hit).sort((a, b) => Number(isClosed(a.goal.status)) - Number(isClosed(b.goal.status)) || Number(isWaiting(b.state)) - Number(isWaiting(a.state)) || Number(a.goal.id) - Number(b.goal.id));
}

/** Goals that need a person, in strip order then id: used by "N need you". */
export function attentionGoals(args) {
  const resumingMap = args.resuming ?? {};
  return (args.goals ?? []).filter((g) => g.kind !== 'group' && isWaiting(goalState(g, { ...args, resuming: Boolean(resumingMap[g.id]) })));
}
