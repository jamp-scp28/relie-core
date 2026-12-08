/**
 * Pure goal execution flow-graph builder for relie-web.
 * Maps `{ goal, detail, approvals }` into React-Flow-compatible `{ nodes, edges }`
 * following the tiered orchestrator/batch/session/gate layout.
 * Pure: no DOM, no fetch, no Node built-ins.
 */

import { isRunning, statusLabel } from './goals.mjs';

const TIER_Y = [10, 115, 230, 335];
const TIER_STEP_X = [240, 240, 205, 205];
const CENTER_X = 250;
const MIN_GAP_X = 205;

const DONE_STATUSES = new Set(['done', 'completed', 'finished', 'idle', 'closed', 'merged', 'pr_open', 'approved', 'passed']);
const PENDING_STATUSES = new Set(['pending', 'queued', 'waiting', 'paused', 'blocked', 'review', 'reviewing', 'planned', 'draft', 'failed', 'error', 'conflict', 'cancelled', 'canceled', 'dropped']);
const DRAFT_BATCH_STATUSES = new Set(['draft', 'pending', 'awaiting_approval', 'needs_approval']);

const COLORS = {
  emerald: '#10B981',
  amber: '#F59E0B',
  blue: '#3B82F6',
  slate: '#64748B',
  violet: '#8B5CF6',
};

function clip(text, max = 48) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

function clampProgress(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return Math.max(0, Math.min(100, Math.round(val)));
}

function tierY(tier) {
  if (tier < TIER_Y.length) return TIER_Y[tier];
  return TIER_Y[3] + (tier - 3) * 105;
}

function sessionTitle(s) {
  return clip(s?.shortTitle || s?.title || s?.id || 'Session', 48);
}

function goalTitle(g) {
  return clip(g?.shortTitle || g?.title || (g?.id != null ? `Goal #${g.id}` : 'Goal'), 48);
}

function isDoneStatus(status) {
  return DONE_STATUSES.has(String(status ?? '').trim().toLowerCase());
}

function sessionKind(status) {
  const s = String(status ?? '').trim().toLowerCase();
  if (isRunning(s)) return 'session_running';
  if (PENDING_STATUSES.has(s)) return 'session_pending';
  if (DONE_STATUSES.has(s)) return 'session_done';
  return 'session_pending';
}

function sessionBadge(status, hasApproval) {
  if (hasApproval) return 'Needs You';
  const s = String(status ?? '').trim().toLowerCase();
  if (isRunning(s)) return 'Running';
  if (s === 'merged') return 'Merged ✓';
  if (s === 'pr_open') return 'PR Open';
  if (DONE_STATUSES.has(s)) return '100% ✓';
  if (s === 'blocked') return 'Blocked';
  if (s === 'failed' || s === 'error') return 'Failed';
  if (s === 'queued') return 'Queued';
  if (s === 'planned') return 'Gated';
  if (s === 'cancelled' || s === 'canceled') return 'Cancelled';
  const lbl = statusLabel(s);
  return lbl ? lbl[0].toUpperCase() + lbl.slice(1) : 'Pending';
}

function batchBadge(status) {
  const s = String(status ?? '').trim().toLowerCase();
  if (s === 'merged') return 'Merged ✓';
  if (s === 'pr_open') return 'PR Open';
  if (s === 'done' || s === 'completed') return 'Done ✓';
  if (s === 'blocked' || s === 'conflict') return 'Blocked';
  if (s === 'failed' || s === 'error') return 'Failed';
  if (s === 'cancelled' || s === 'canceled') return 'Cancelled';
  return 'Approved ✓';
}

function makeEdge({ id, source, target, label = undefined, animated = false, color = COLORS.slate, dashed = null }) {
  const style = { stroke: color, strokeWidth: 1.5 };
  if (dashed) style.strokeDasharray = dashed;
  const edge = {
    id,
    source,
    target,
    type: 'smoothstep',
    style,
    markerEnd: { type: 'arrowclosed', color },
  };
  if (label) edge.label = label;
  if (animated) edge.animated = true;
  return edge;
}

function sessionActions(s, pendingApprovals) {
  const actions = [{ id: 'open', label: 'Open', tone: 'neutral' }];
  if (pendingApprovals.length > 0) {
    actions.unshift(
      { id: 'approve', label: 'Allow', tone: 'primary' },
      { id: 'deny', label: 'Deny', tone: 'danger' },
    );
  }
  if (isRunning(s?.status)) {
    actions.push({ id: 'stop', label: 'Stop', tone: 'danger' });
  }
  return actions;
}

function batchActions(b) {
  const s = String(b?.status ?? '').trim().toLowerCase();
  const actions = [{ id: 'open', label: 'Open', tone: 'neutral' }];
  if (s === 'blocked' || s === 'conflict') {
    actions.push({ id: 'resolve', label: 'Resolve', tone: 'warn' });
  } else if (s === 'done' || s === 'completed' || s === 'reviewing') {
    actions.unshift({ id: 'merge', label: 'Merge', tone: 'primary' });
    actions.push({ id: 'pr', label: 'Open PR', tone: 'neutral' });
  } else if (s === 'running') {
    actions.push({ id: 'cancel', label: 'Cancel', tone: 'danger' });
  }
  return actions;
}

function pickMainSession(sessions, batches, plans, gates) {
  if (!sessions.length) return null;
  const referencedSources = new Set();
  for (const b of batches) {
    if (b?.sourceSessionId) referencedSources.add(b.sourceSessionId);
  }
  for (const p of plans) {
    if (p?.sessionId) referencedSources.add(p.sessionId);
  }
  for (const g of gates) {
    if (g?.session) referencedSources.add(g.session);
  }
  const childParents = new Set(sessions.map((s) => s.parentId).filter(Boolean));

  const scored = sessions.map((s, idx) => {
    let score = 0;
    if (referencedSources.has(s.id)) score += 100;
    if (childParents.has(s.id)) score += 50;
    if (isRunning(s.status)) score += 20;
    return { s, score, idx };
  });
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored[0].s;
}

function resolveBatchPlans(detail) {
  if (Array.isArray(detail?.batchPlans)) return detail.batchPlans;
  if (Array.isArray(detail?.plans)) return detail.plans;
  const count = Number(detail?.batchPlans ?? 0);
  if (Number.isInteger(count) && count > 0) {
    const capped = Math.min(count, 10);
    return Array.from({ length: capped }, (_, i) => ({
      id: `plan-${i + 1}`,
      title: capped === 1 ? 'Batch Plan: Awaiting Approval' : `Batch Plan ${i + 1}: Awaiting Approval`,
      status: 'draft',
      tasks: [],
      _synthetic: true,
      _ord: i + 1,
    }));
  }
  return [];
}

/**
 * Builds React-Flow-compatible `{ nodes, edges }` for a goal and its detail snapshot.
 *
 * @param {{ goal?: object | null, detail?: object | null, approvals?: Array<object> }} [input]
 * @returns {{ nodes: Array<object>, edges: Array<object> }}
 */
export function buildFlowGraph({ goal = null, detail = null, approvals = [] } = {}) {
  const resolvedGoal = goal ?? detail?.goal ?? null;
  if (!resolvedGoal && !detail) {
    return { nodes: [], edges: [] };
  }

  const sessions = Array.isArray(detail?.sessions) ? detail.sessions : [];
  const batches = Array.isArray(detail?.batches) ? detail.batches : [];
  const gates = Array.isArray(detail?.gates) ? detail.gates : [];
  const plans = resolveBatchPlans(detail);
  const goalTasks = Array.isArray(detail?.tasks) ? detail.tasks : [];

  const sessionById = new Map();
  for (const s of sessions) {
    if (s?.id) sessionById.set(s.id, s);
  }

  const taskSessionIds = new Set();
  for (const b of batches) {
    for (const t of b?.tasks ?? []) {
      if (t?.sessionId) taskSessionIds.add(t.sessionId);
    }
  }
  for (const p of plans) {
    for (const t of p?.tasks ?? []) {
      if (t?.sessionId) taskSessionIds.add(t.sessionId);
    }
  }

  const rootSessions = sessions.filter((s) => s?.id && !s.parentId && !taskSessionIds.has(s.id));
  const mainSession = pickMainSession(rootSessions, batches, plans, gates);

  const approvalList = Array.isArray(approvals) ? approvals : (Array.isArray(approvals?.approvals) ? approvals.approvals : []);
  const approvalsBySession = new Map();
  for (const a of approvalList) {
    if (!a?.sessionId) continue;
    const key = String(a.sessionId);
    if (!approvalsBySession.has(key)) approvalsBySession.set(key, []);
    approvalsBySession.get(key).push(a);
  }

  const nodes = [];
  const edges = [];
  const nodeById = new Map();
  const nodeIdBySessionId = new Map();
  const tierNodes = new Map();

  const registerNode = (node, tier, preferredX = null) => {
    nodes.push(node);
    nodeById.set(node.id, { node, tier, preferredX });
    if (!tierNodes.has(tier)) tierNodes.set(tier, []);
    tierNodes.get(tier).push(node);
    return node;
  };

  // --- Tier 0: Orchestrator ---
  const mainApprovals = mainSession ? (approvalsBySession.get(String(mainSession.id)) ?? []) : [];
  const activeSessionCount = sessions.filter((s) => isRunning(s?.status)).length;
  const allBatchTasks = batches.flatMap((b) => b?.tasks ?? []);
  const countableTotal = allBatchTasks.length + goalTasks.length;
  let orchProgress = null;
  if (isDoneStatus(resolvedGoal?.status)) {
    orchProgress = 100;
  } else if (countableTotal > 0) {
    const doneTasks =
      allBatchTasks.filter((t) => isDoneStatus(t?.status)).length +
      goalTasks.filter((t) => Boolean(t?.doneAt) || isDoneStatus(t?.status)).length;
    orchProgress = Math.round((doneTasks / countableTotal) * 100);
  } else if (sessions.length > 0) {
    const nonMain = sessions.filter((s) => s.id !== mainSession?.id);
    if (nonMain.length > 0) {
      const doneSess = nonMain.filter((s) => isDoneStatus(s.status)).length;
      orchProgress = Math.round((doneSess / nonMain.length) * 100);
    }
  }

  const orchSubtitleParts = [];
  if (resolvedGoal?.id != null) orchSubtitleParts.push(`Goal #${resolvedGoal.id}`);
  if (activeSessionCount > 0) orchSubtitleParts.push(`${activeSessionCount} Active`);
  else if (mainSession?.model || mainSession?.engine) orchSubtitleParts.push(mainSession.model || mainSession.engine);
  else if (resolvedGoal?.status) orchSubtitleParts.push(statusLabel(resolvedGoal.status));

  let orchBadge = 'Idle';
  if (mainApprovals.length > 0) orchBadge = 'Needs You';
  else if (mainSession && isRunning(mainSession.status)) orchBadge = orchProgress != null ? `Live • ${orchProgress}%` : 'Live';
  else if (resolvedGoal?.status) {
    const lbl = statusLabel(resolvedGoal.status);
    orchBadge = orchProgress != null ? `${lbl[0].toUpperCase() + lbl.slice(1)} • ${orchProgress}%` : lbl[0].toUpperCase() + lbl.slice(1);
  }

  const orchActions = mainSession
    ? sessionActions(mainSession, mainApprovals)
    : [{ id: 'new_session', label: 'New session', tone: 'primary' }];

  const mainNode = registerNode(
    {
      id: 'main',
      type: 'relie',
      position: { x: CENTER_X, y: TIER_Y[0] },
      data: {
        kind: 'orchestrator',
        title: mainSession ? sessionTitle(mainSession) : goalTitle(resolvedGoal),
        subtitle: orchSubtitleParts.join(' • ') || 'Root Coordinator',
        badge: orchBadge,
        category: 'Main Orchestrator Session',
        progress: orchProgress,
        ref: mainSession
          ? { type: 'session', id: mainSession.id }
          : { type: 'goal', id: resolvedGoal?.id ?? 'main' },
        actions: orchActions,
      },
    },
    0,
    CENTER_X,
  );
  if (mainSession) nodeIdBySessionId.set(mainSession.id, mainNode.id);

  // --- Tier 1+: Independent root sessions ---
  const independentSessions = rootSessions.filter((s) => s.id !== mainSession?.id);
  for (const s of independentSessions) {
    const sApprovals = approvalsBySession.get(String(s.id)) ?? [];
    const kind = sessionKind(s.status);
    const id = `session-${s.id}`;
    const node = registerNode(
      {
        id,
        type: 'relie',
        position: { x: 0, y: TIER_Y[1] },
        data: {
          kind,
          title: sessionTitle(s),
          subtitle: s.model || s.engine ? `Independent • ${s.model || s.engine}` : 'No Batch • Independent',
          badge: sessionBadge(s.status, sApprovals.length > 0),
          category: 'Independent Session',
          progress: kind === 'session_done' ? 100 : kind === 'session_pending' ? 0 : clampProgress(s.progress),
          ref: { type: 'session', id: s.id },
          actions: sessionActions(s, sApprovals),
        },
      },
      1,
    );
    nodeIdBySessionId.set(s.id, node.id);
    const edgeColor = kind === 'session_done' ? COLORS.emerald : kind === 'session_running' ? COLORS.blue : COLORS.slate;
    edges.push(
      makeEdge({
        id: `e-main-${node.id}`,
        source: mainNode.id,
        target: node.id,
        label: 'independent',
        animated: kind === 'session_running',
        color: edgeColor,
      }),
    );
  }

  // --- Launched Batches (batch_approved) & Batch Plans (batch_approval) ---
  const pendingChildWork = []; // { parentNode, parentTier, edge, node, sessionId? }

  batches.forEach((b, idx) => {
    const isDraftBatch = DRAFT_BATCH_STATUSES.has(String(b?.status ?? '').trim().toLowerCase());
    const batchKind = isDraftBatch ? 'batch_approval' : 'batch_approved';
    const tasks = Array.isArray(b?.tasks) ? b.tasks : [];
    const doneTasks = tasks.filter((t) => isDoneStatus(t?.status)).length;
    const sourceNodeId = (b?.sourceSessionId && nodeIdBySessionId.get(b.sourceSessionId)) || mainNode.id;
    const sourceTier = nodeById.get(sourceNodeId)?.tier ?? 0;
    const tier = sourceTier + 1;
    const batchId = `batch-${b?.id ?? idx + 1}`;

    const batchNode = registerNode(
      {
        id: batchId,
        type: 'relie',
        position: { x: 0, y: tierY(tier) },
        data: {
          kind: batchKind,
          title: clip(b?.title || `Batch #${b?.id ?? idx + 1}`, 48),
          subtitle: isDraftBatch
            ? 'Human Approval Gate'
            : tasks.length
              ? `${doneTasks}/${tasks.length} Tasks`
              : b?.integrationBranch || 'Approved Batch',
          badge: isDraftBatch ? 'Approve Batch' : batchBadge(b?.status),
          category: isDraftBatch ? 'Human Approval Gate' : 'Approved Work Batch',
          progress: isDraftBatch ? null : tasks.length > 0 ? Math.round((doneTasks / tasks.length) * 100) : null,
          ref: { type: 'batch', id: b?.id ?? idx + 1 },
          actions: isDraftBatch
            ? [{ id: 'approve_batch', label: 'Approve & Launch', tone: 'primary' }]
            : batchActions(b),
        },
      },
      tier,
    );

    const label = isDraftBatch
      ? 'needs approval'
      : `batch ${String(b?.id ?? idx + 1).padStart(2, '0')}`;
    edges.push(
      makeEdge({
        id: `e-${sourceNodeId}-${batchId}`,
        source: sourceNodeId,
        target: batchId,
        label,
        animated: isDraftBatch,
        color: isDraftBatch ? COLORS.amber : COLORS.emerald,
      }),
    );

    tasks.forEach((t, tIdx) => {
      const linked = t?.sessionId ? sessionById.get(t.sessionId) ?? null : null;
      const effectiveStatus = linked?.status ?? t?.status ?? (isDraftBatch ? 'planned' : 'queued');
      const tKind = isDraftBatch ? 'session_pending' : sessionKind(effectiveStatus);
      const tApprovals = t?.sessionId ? (approvalsBySession.get(String(t.sessionId)) ?? []) : [];
      const taskNodeId = `task-${b?.id ?? idx + 1}-${t?.id ?? tIdx + 1}`;
      const childTier = tier + 1;

      const taskNode = {
        id: taskNodeId,
        type: 'relie',
        position: { x: 0, y: tierY(childTier) },
        data: {
          kind: tKind,
          title: clip(t?.title || linked?.shortTitle || linked?.title || `Task #${t?.id ?? tIdx + 1}`, 48),
          subtitle: isDraftBatch
            ? `Awaiting Batch ${b?.id ?? idx + 1}`
            : t?.branchName || linked?.model || linked?.engine || `Batch #${b?.id ?? idx + 1}`,
          badge: sessionBadge(effectiveStatus, tApprovals.length > 0),
          category: `Batch ${String(b?.id ?? idx + 1).padStart(2, '0')} Session`,
          progress: tKind === 'session_done' ? 100 : tKind === 'session_pending' ? 0 : clampProgress(t?.progress ?? linked?.progress),
          ref: t?.sessionId ? { type: 'session', id: t.sessionId } : { type: 'task', id: t?.id ?? tIdx + 1 },
          actions: t?.sessionId
            ? sessionActions(linked ?? { status: effectiveStatus }, tApprovals)
            : [{ id: 'open', label: 'Open', tone: 'neutral' }],
        },
      };

      const edge =
        tKind === 'session_pending'
          ? makeEdge({
              id: `e-${batchId}-${taskNodeId}`,
              source: batchId,
              target: taskNodeId,
              label: isDraftBatch ? 'gated' : 'queued',
              color: COLORS.slate,
              dashed: '4 4',
            })
          : makeEdge({
              id: `e-${batchId}-${taskNodeId}`,
              source: batchId,
              target: taskNodeId,
              animated: tKind === 'session_running',
              color: tKind === 'session_done' ? COLORS.emerald : COLORS.blue,
            });

      pendingChildWork.push({ node: taskNode, tier: childTier, edge, parentId: batchId, sessionId: t?.sessionId ?? null });
    });
  });

  // --- Batch Plans (batch_approval) ---
  plans.forEach((p, idx) => {
    const planIdRaw = p?.id ?? `plan-${idx + 1}`;
    const planSlug = String(planIdRaw).replace(/^plan[:\-]/, '');
    const planNodeId = `plan-${planSlug}`;
    const sourceNodeId = (p?.sessionId && nodeIdBySessionId.get(p.sessionId)) || mainNode.id;
    const sourceTier = nodeById.get(sourceNodeId)?.tier ?? 0;
    const tier = sourceTier + 1;
    const tasks = Array.isArray(p?.tasks) ? p.tasks : [];

    const planNode = registerNode(
      {
        id: planNodeId,
        type: 'relie',
        position: { x: 0, y: tierY(tier) },
        data: {
          kind: 'batch_approval',
          title: clip(p?.title || `Batch Plan #${idx + 1}`, 48),
          subtitle: tasks.length ? `${tasks.length} Planned Tasks` : 'Human Approval Gate',
          badge: 'Approve Batch',
          category: 'Human Approval Gate',
          progress: null,
          ref: { type: 'plan', id: p?._synthetic ? p._ord : planIdRaw },
          actions: [
            { id: 'approve_batch', label: 'Approve & Launch', tone: 'primary' },
            { id: 'open', label: 'Review Plan', tone: 'neutral' },
          ],
        },
      },
      tier,
    );

    edges.push(
      makeEdge({
        id: `e-${sourceNodeId}-${planNode.id}`,
        source: sourceNodeId,
        target: planNode.id,
        label: 'needs approval',
        animated: true,
        color: COLORS.amber,
      }),
    );

    tasks.forEach((t, tIdx) => {
      const taskNodeId = `${planNode.id}-task-${t?.id ?? tIdx + 1}`;
      const childTier = tier + 1;
      const taskNode = {
        id: taskNodeId,
        type: 'relie',
        position: { x: 0, y: tierY(childTier) },
        data: {
          kind: 'session_pending',
          title: clip(t?.title || `Planned Task ${tIdx + 1}`, 48),
          subtitle: clip(p?.title || 'Awaiting Batch Approval', 48),
          badge: 'Gated',
          category: 'Planned Batch Session',
          progress: 0,
          ref: { type: 'task', id: t?.id ?? tIdx + 1 },
          actions: [{ id: 'open', label: 'Open', tone: 'neutral' }],
        },
      };
      const edge = makeEdge({
        id: `e-${planNode.id}-${taskNodeId}`,
        source: planNode.id,
        target: taskNodeId,
        label: 'gated',
        color: COLORS.slate,
        dashed: '4 4',
      });
      pendingChildWork.push({ node: taskNode, tier: childTier, edge, parentId: planNode.id, sessionId: null });
    });
  });

  // --- Gates (gate) ---
  gates.forEach((g, idx) => {
    const sourceNodeId = (g?.session && nodeIdBySessionId.get(g.session)) || mainNode.id;
    const sourceTier = nodeById.get(sourceNodeId)?.tier ?? 0;
    const tier = sourceTier + 1;
    const gateId = `gate-${g?.id ?? idx + 1}`;

    registerNode(
      {
        id: gateId,
        type: 'relie',
        position: { x: 0, y: tierY(tier) },
        data: {
          kind: 'gate',
          title: clip(g?.text || `Gate #${g?.id ?? idx + 1}`, 48),
          subtitle: g?.session ? `Session ${clip(g.session, 24)}` : 'Human Gate',
          badge: 'Gate • Blocked',
          category: 'Human Approval Gate',
          progress: null,
          ref: { type: 'gate', id: g?.id ?? idx + 1 },
          actions: [
            { id: 'approve_gate', label: 'Approve', tone: 'primary' },
            { id: 'dismiss_gate', label: 'Dismiss', tone: 'danger' },
          ],
        },
      },
      tier,
    );

    edges.push(
      makeEdge({
        id: `e-${sourceNodeId}-${gateId}`,
        source: sourceNodeId,
        target: gateId,
        label: 'gate',
        animated: true,
        color: COLORS.amber,
        dashed: '4 4',
      }),
    );
  });

  // Register Tier 2 batch/plan task nodes after Tier 1 nodes so Tier 1 stays left-to-right clean
  for (const item of pendingChildWork) {
    registerNode(item.node, item.tier, item.parentId ?? null);
    if (item.sessionId) nodeIdBySessionId.set(item.sessionId, item.node.id);
    edges.push(item.edge);
  }

  // --- Side Sessions (side_session with parentId) ---
  const sideQueue = sessions.filter((s) => s?.id && s.parentId && !taskSessionIds.has(s.id) && s.id !== mainSession?.id);
  const placedSideIds = new Set();
  let progressed = true;

  while (sideQueue.length > 0 && progressed) {
    progressed = false;
    for (let i = 0; i < sideQueue.length; ) {
      const s = sideQueue[i];
      if (placedSideIds.has(s.id)) {
        sideQueue.splice(i, 1);
        continue;
      }
      const parentNodeId = nodeIdBySessionId.get(s.parentId);
      // Wait until parent is placed unless parent doesn't exist in remaining queue
      const parentInQueue = !parentNodeId && sideQueue.some((other) => other.id === s.parentId);
      if (parentInQueue) {
        i += 1;
        continue;
      }
      const resolvedParentId = parentNodeId ?? mainNode.id;
      const parentEntry = nodeById.get(resolvedParentId);
      const tier = (parentEntry?.tier ?? 0) + 1;
      const sApprovals = approvalsBySession.get(String(s.id)) ?? [];
      const running = isRunning(s.status);
      const id = `session-${s.id}`;

      const sideNode = registerNode(
        {
          id,
          type: 'relie',
          position: { x: 0, y: tierY(tier) },
          data: {
            kind: 'side_session',
            title: sessionTitle(s),
            subtitle: parentEntry ? `Attached to ${clip(parentEntry.node.data.title, 26)}` : 'User Attached Q&A',
            badge: sApprovals.length > 0 ? 'Needs You' : running ? 'Side • Running' : 'Side Thread',
            category: 'User Side-Question Session',
            progress: null,
            ref: { type: 'session', id: s.id },
            actions: sessionActions(s, sApprovals),
          },
        },
        tier,
        resolvedParentId,
      );
      nodeIdBySessionId.set(s.id, sideNode.id);
      placedSideIds.add(s.id);
      edges.push(
        makeEdge({
          id: `e-${resolvedParentId}-${sideNode.id}`,
          source: resolvedParentId,
          target: sideNode.id,
          label: 'side-question',
          animated: running,
          color: COLORS.violet,
          dashed: '4 3',
        }),
      );
      sideQueue.splice(i, 1);
      progressed = true;
    }
  }

  // Break any parentId cycle among remaining side sessions by attaching to main
  for (const s of sideQueue) {
    if (placedSideIds.has(s.id)) continue;
    const sApprovals = approvalsBySession.get(String(s.id)) ?? [];
    const running = isRunning(s.status);
    const id = `session-${s.id}`;
    const sideNode = registerNode(
      {
        id,
        type: 'relie',
        position: { x: 0, y: TIER_Y[1] },
        data: {
          kind: 'side_session',
          title: sessionTitle(s),
          subtitle: 'User Attached Q&A',
          badge: sApprovals.length > 0 ? 'Needs You' : running ? 'Side • Running' : 'Side Thread',
          category: 'User Side-Question Session',
          progress: null,
          ref: { type: 'session', id: s.id },
          actions: sessionActions(s, sApprovals),
        },
      },
      1,
      mainNode.id,
    );
    nodeIdBySessionId.set(s.id, sideNode.id);
    placedSideIds.add(s.id);
    edges.push(
      makeEdge({
        id: `e-${mainNode.id}-${sideNode.id}`,
        source: mainNode.id,
        target: sideNode.id,
        label: 'side-question',
        animated: running,
        color: COLORS.violet,
        dashed: '4 3',
      }),
    );
  }

  // --- Tier Layout Pass (left-to-right centered, collision-free) ---
  const maxTier = Math.max(0, ...tierNodes.keys());
  for (let t = 0; t <= maxTier; t += 1) {
    const list = tierNodes.get(t);
    if (!list || list.length === 0) continue;
    const y = tierY(t);

    if (t === 0) {
      for (const n of list) {
        n.position = { x: CENTER_X, y };
      }
      continue;
    }

    if (t <= 2) {
      const step = TIER_STEP_X[t] ?? MIN_GAP_X;
      const startX = CENTER_X - ((list.length - 1) * step) / 2;
      list.forEach((n, i) => {
        n.position = { x: Math.round(startX + i * step), y };
      });
      continue;
    }

    // Tier 3+: align each node beneath its parent's computed x, then de-overlap left-to-right
    const withParentX = list.map((n, idx) => {
      const pref = nodeById.get(n.id)?.preferredX;
      const parentX = typeof pref === 'string' ? nodeById.get(pref)?.node.position.x : null;
      return { n, idx, targetX: typeof parentX === 'number' ? parentX : CENTER_X };
    });
    withParentX.sort((a, b) => a.targetX - b.targetX || a.idx - b.idx);

    let prevX = -Infinity;
    for (const item of withParentX) {
      let x = Math.round(item.targetX);
      if (x < prevX + MIN_GAP_X) x = prevX + MIN_GAP_X;
      item.n.position = { x, y };
      prevX = x;
    }
  }

  return { nodes, edges };
}
