import { h, mount } from './lib/h.mjs';
import { isEditableTarget } from './lib/keys.mjs';
import { renderMarkdown } from './lib/markdown.mjs';
import { createStore } from './lib/store.mjs';
import { buildFlowGraph } from './lib/flow-graph.mjs';
import { mountFlow } from './components/flow.mjs';
import { openChatModal, openSpawnModal } from './components/chat-modal.mjs';
import { renderApprovalCard } from './components/approval-card.mjs';
import { activeStepIndex, ledgerCounts, renderLoopActivity, renderLoopPanel, stepLabel } from './components/loop-panel.mjs';
import { describeLoopActivity, isResumeAfterPending } from './lib/loop-activity.mjs';
import { openConfirmModal } from './components/modal.mjs';
import { openBatchModal, openGateModal } from './components/batch-modal.mjs';
import { openConfigModal } from './components/config-modal.mjs';
import { buildRequest, createOmnibar, loadDraft, saveDraft } from './components/omnibar.mjs';
import { openPauseReviewModal } from './components/pause-review.mjs';
import { buildCompletionSources } from './lib/completions.mjs';
import { icon, projectIconFor } from './lib/sidebar-icons.mjs';
import {
  GOAL_STATUS_FILTERS,
  elapsedLabel,
  filterGoals,
  goalRows,
  isClosed,
  isRunning,
  projectOptions,
  sessionRows,
  statusLabel,
  statusText,
  statusTone,
} from './lib/goals.mjs';

const POLL_MS = 1500;
const DONE_STATUSES = new Set(['done', 'completed', 'finished', 'merged', 'pr_open', 'approved', 'passed']);

const sessionTitle = (s) => s?.shortTitle || s?.title || s?.id || '';
const goalTitle = (g) => g?.shortTitle || g?.title || `Goal #${g?.id}`;

const ICONS = {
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
};

function svgIcon(name, size = 14) {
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

function fuzzyScore(query, text) {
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

function formatClock(ts) {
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

const loadPrefs = (win) => {
  try {
    return JSON.parse(win?.localStorage?.getItem('relie-web-prefs') ?? '{}') ?? {};
  } catch {
    return {};
  }
};

export function createApp({ root, store = createStore(), doc = globalThis.document, win = globalThis.window } = {}) {
  const prefs = loadPrefs(win);
  store.setState({
    leftMode: prefs.leftMode ?? 'goals',
    leftOpen: true,
    rightOpen: prefs.rightOpen ?? true,
    flowExpanded: {},
    focus: 'left',
    filters: { project: 'all', status: 'active', grouped: true, query: '', ...(prefs.filters ?? {}) },
    collapsed: Array.isArray(prefs.collapsed) ? prefs.collapsed : [],
    pins: [],
    unseen: [],
    goalDetail: null,
    editingContextGoalId: null,
    editingSpecGoalId: null,
    editingNoteId: null,
    showAllNotes: false,
    savingGoalField: false,
    draft: loadDraft(win?.localStorage),
    omniOpen: false,
    omniSending: false,
    omniError: null,
    omniMatchIndex: -1,
    loops: null,
    loopBusy: false,
    // goalId -> ms when Resume was clicked; shows "Resuming…" until the server reports the unpause.
    resuming: {},
    models: null,
    completionSources: null,
    paletteOpen: false,
    paletteQuery: '',
    paletteIndex: 0,
    theme: prefs.theme ?? 'navy',
    toast: null,
  });

  const savePrefs = () => {
    const st = store.getState();
    win?.localStorage?.setItem(
      'relie-web-prefs',
      JSON.stringify({ leftMode: st.leftMode, filters: { ...st.filters, query: '' }, collapsed: st.collapsed ?? [], theme: st.theme, rightOpen: st.rightOpen }),
    );
  };

  const toast = (text) => {
    store.setState({ toast: text });
    const t = setTimeout(() => {
      if (store.getState().toast === text) store.setState({ toast: null });
    }, 3500);
    t.unref?.();
  };

  const call = async (path, body, method = 'POST') => {
    try {
      return await store.fetchJson(path, { method, body: JSON.stringify(body ?? {}) });
    } catch (err) {
      store.setState({ error: err.message });
      throw err;
    }
  };

  // ---------- data ----------
  const loadSnapshot = async () => {
    try {
      const snap = await store.fetchJson('/api/snapshot');
      store.setState({
        sessions: snap.sessions ?? [],
        goals: snap.goals ?? [],
        approvals: snap.approvals ?? [],
        pins: snap.pins ?? [],
        unseen: snap.unseen ?? [],
        worker: snap.worker ?? null,
        error: null,
      });
    } catch (err) {
      store.setState({ error: err.message });
    }
  };

  const loadGoal = async () => {
    const id = store.getState().selectedGoalId;
    if (id == null) return;
    try {
      const detail = await store.fetchJson(`/api/goals/${id}/detail`);
      if (store.getState().selectedGoalId !== id) return;
      const resuming = store.getState().resuming ?? {};
      const stillPaused = Boolean(detail?.loop?.state?.paused) || detail?.goal?.status === 'blocked';
      if (resuming[id] != null && !stillPaused) {
        const { [id]: _done, ...rest } = resuming;
        store.setState({ goalDetail: detail, resuming: rest });
      } else {
        store.setState({ goalDetail: detail });
      }
      // The attach picker needs the templates.
      if (!detail?.loop && !store.getState().loops) void loadLoops();
    } catch (err) {
      store.setState({ error: err.message });
    }
  };

  const loadLoops = () =>
    store
      .fetchJson('/api/loops')
      .then((r) => store.setState({ loops: r?.loops ?? [] }))
      .catch(() => store.setState({ loops: [] }));

  const loadCompletionSources = async () => {
    try {
      const [skillsRes, linksRes, pluginsRes, projectsRes] = await Promise.all([
        store.fetchJson('/api/skills').catch(() => null),
        store.fetchJson('/api/links').catch(() => null),
        store.fetchJson('/api/plugins').catch(() => null),
        store.fetchJson('/api/projects').catch(() => null),
      ]);
      store.setState({
        completionSources: buildCompletionSources({
          skills: skillsRes?.skills ?? (Array.isArray(skillsRes) ? skillsRes : []),
          links: linksRes?.links ?? (Array.isArray(linksRes) ? linksRes : []),
          plugins: pluginsRes?.plugins ?? (Array.isArray(pluginsRes) ? pluginsRes : []),
          projects: projectsRes?.projects ?? (Array.isArray(projectsRes) ? projectsRes : []),
        }),
      });
    } catch {
      store.setState({ completionSources: { slash: [], at: [] } });
    }
  };

  // ---------- modals ----------
  let activeModal = null;
  const closeActiveModal = () => {
    if (activeModal && !activeModal.isClosed?.()) {
      const prev = activeModal;
      activeModal = null;
      prev.close?.();
    }
  };

  const mergePauseData = (base, incoming) => {
    const raw = incoming?.pause && typeof incoming.pause === 'object' ? incoming.pause : incoming;
    if (!raw || typeof raw !== 'object') return base;
    const merged = { ...base };
    for (const [k, v] of Object.entries(raw)) {
      if (v !== undefined) merged[k] = v;
    }
    return merged;
  };

  const buildPauseContextForSession = (goal, detail, pauseData = null) => {
    const loop = detail?.loop;
    const closed = isClosed(goal?.status);
    if (closed) return null;
    const loopPaused = Boolean(loop?.state?.paused) && loop?.state?.lastDecision !== 'done';
    const raw = pauseData?.pause && typeof pauseData.pause === 'object' ? pauseData.pause : pauseData;
    if (raw && typeof raw === 'object' && raw.paused === false) return null;
    const dataPaused =
      raw &&
      typeof raw === 'object' &&
      Boolean(
        raw.paused === true ||
          raw.reason ||
          raw.pauseReason ||
          (Array.isArray(raw.questions) && raw.questions.length > 0),
      );
    if (!loopPaused && !dataPaused) return null;
    const goalId = goal?.id ?? detail?.goal?.id ?? raw?.goalId ?? null;
    return {
      ...(raw ?? {}),
      goalId,
      goalTitle: goal ? goalTitle(goal) : (raw?.goalTitle ?? ''),
      loopName: loop?.name ?? raw?.loopName ?? '',
      reason: raw?.reason ?? raw?.pauseReason ?? loop?.state?.pauseReason ?? '',
      sessionId: raw?.sessionId ?? loop?.coordinatorSessionId ?? loop?.state?.sessionId ?? null,
      summary: raw?.summary ?? raw?.questionsSummary ?? '',
      questions: Array.isArray(raw?.questions) ? raw.questions : [],
      followUp: Array.isArray(raw?.followUp) ? raw.followUp : [],
      paused: true,
      onAnswer: async ({ answers, message, resumeAfter }) => {
        if (goalId == null) return null;
        if (resumeAfter) setResuming(goalId, true);
        let res;
        try {
          res = await call(`/api/goals/${goalId}/pause/answer`, { answers, message, resumeAfter });
        } catch (err) {
          if (resumeAfter) setResuming(goalId, false);
          throw err;
        }
        toast(resumeAfter ? `#${goalId} answer sent; the loop resumes when the reply finishes` : `#${goalId} reply sent`);
        await Promise.all([loadSnapshot(), loadGoal()]);
        return res;
      },
    };
  };

  const openChatModalForSession = (sessionId) => {
    if (!sessionId) return;
    closeActiveModal();
    const st = store.getState();
    const sess =
      (st.sessions ?? []).find((x) => x.id === sessionId) ??
      st.goalDetail?.sessions?.find((x) => x.id === sessionId);
    const goalId =
      sess?.goalId ??
      (st.goalDetail?.sessions?.some((x) => x.id === sessionId) ? st.goalDetail?.goal?.id : null);
    const goalObj =
      goalId != null
        ? ((st.goals ?? []).find((g) => g.id === goalId) ??
            (st.goalDetail?.goal?.id === goalId ? st.goalDetail.goal : null))
        : null;
    const detail = goalId != null && st.goalDetail?.goal?.id === goalId ? st.goalDetail : null;
    const initialPauseContext = buildPauseContextForSession(goalObj, detail);

    store.setState({ selectedSessionId: sessionId, paletteOpen: false });
    void call(`/api/sessions/${encodeURIComponent(sessionId)}/seen`).catch(() => {});
    const modal = openChatModal({
      sessionId,
      fetchJson: store.fetchJson,
      pauseContext: initialPauseContext,
      pollMs: POLL_MS,
      doc,
      onSend: async (prompt) => {
        await call(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, { prompt });
        await Promise.all([loadSnapshot(), loadGoal()]);
      },
      onStop: async (sid) => {
        await call(`/api/sessions/${encodeURIComponent(sid)}/stop`);
        await Promise.all([loadSnapshot(), loadGoal()]);
      },
      onAnswer: async (approval, allow, always) => {
        await call(`/api/approvals/${encodeURIComponent(approval.id)}`, { allow, always });
        await Promise.all([loadSnapshot(), loadGoal()]);
      },
      onClose: () => {
        if (activeModal === modal) activeModal = null;
        void loadSnapshot();
        void loadGoal();
      },
    });
    activeModal = modal;
    if (goalId != null && (initialPauseContext || !detail) && !isClosed(goalObj?.status)) {
      void store
        .fetchJson(`/api/goals/${goalId}/pause`)
        .then((res) => {
          if (modal.isClosed()) return;
          const nextCtx = buildPauseContextForSession(goalObj, detail, res);
          if (nextCtx) modal.setPauseContext?.(nextCtx);
          else if (res?.paused === false) modal.setPauseContext?.(null);
        })
        .catch(() => {});
    }
    return modal;
  };

  const openBatchModalFor = ({ batch = null, plan = null } = {}) => {
    if (!batch && !plan) return;
    closeActiveModal();
    const selectedGoalId = store.getState().selectedGoalId;
    const resolvedPlan =
      plan && plan.goalId == null && plan.goal_id == null && selectedGoalId != null
        ? { ...plan, goalId: selectedGoalId }
        : plan;
    const modal = openBatchModal({
      batch,
      plan: resolvedPlan,
      fetchJson: store.fetchJson,
      call,
      doc,
      onOpenSession: (sid) => openChatModalForSession(sid),
      onAction: async (action) => {
        toast(`Batch ${action} completed`);
        await Promise.all([loadSnapshot(), loadGoal()]);
      },
      onClose: () => {
        if (activeModal === modal) activeModal = null;
      },
    });
    activeModal = modal;
    return modal;
  };

  const openConfigModalFor = (initialSection = null) => {
    closeActiveModal();
    store.setState({ paletteOpen: false, omniOpen: false });
    const modal = openConfigModal({
      fetchJson: store.fetchJson,
      call,
      doc,
      initialSection,
      onMutate: async () => {
        await Promise.all([
          loadSnapshot(),
          loadLoops(),
          loadCompletionSources(),
          loadGoal(),
        ]);
      },
      onClose: () => {
        if (activeModal === modal) activeModal = null;
      },
    });
    activeModal = modal;
    return modal;
  };

  const openGateModalFor = (gate) => {
    if (!gate || gate.id == null) return;
    closeActiveModal();
    const modal = openGateModal({
      gate,
      fetchJson: store.fetchJson,
      call,
      doc,
      onAction: async (action) => {
        toast(`Gate ${action} completed`);
        await Promise.all([loadSnapshot(), loadGoal()]);
      },
      onClose: () => {
        if (activeModal === modal) activeModal = null;
      },
    });
    activeModal = modal;
    return modal;
  };

  const openSpawnForGoal = (goal, detail) => {
    if (!goal) return;
    closeActiveModal();
    const dSessions = detail?.sessions ?? [];
    const fallback = (store.getState().sessions ?? []).filter((s) => s.goalId === goal.id);
    const list = dSessions.length ? dSessions : fallback;
    const parents = list.length
      ? list.map((s) => ({ id: s.id, title: `${sessionTitle(s)} (${statusLabel(s.status)})` }))
      : [{ id: '', title: `Goal #${goal.id}: ${goalTitle(goal)} (Root)` }];
    const modal = openSpawnModal({
      parents,
      subtitle: `Goal #${goal.id} • ${goalTitle(goal)}`,
      doc,
      onSpawn: async ({ parentId, prompt }) => {
        const res = await call(`/api/goals/${goal.id}/start`, {
          prompt,
          ...(parentId ? { parentId } : {}),
        });
        await Promise.all([loadSnapshot(), loadGoal()]);
        toast('Side session attached');
        const createdId = res?.id ?? res?.session?.id ?? res?.sessionId;
        if (createdId) openChatModalForSession(createdId);
      },
      onClose: () => {
        if (activeModal === modal) activeModal = null;
      },
    });
    activeModal = modal;
    return modal;
  };

  // ---------- navigation & actions ----------
  const setHash = (hash) => win?.history?.replaceState?.(null, '', hash);
  const selectGoal = (goalId, { focus } = {}) => {
    const same = store.getState().selectedGoalId === goalId;
    store.setState({
      selectedGoalId: goalId,
      paletteOpen: false,
      ...(same ? {} : { goalDetail: null, editingContextGoalId: null, editingSpecGoalId: null, editingNoteId: null, showAllNotes: false }),
      ...(focus ? { focus } : {}),
    });
    setHash(`#g=${goalId}`);
    void loadGoal();
  };

  const openSession = (id) => {
    const st = store.getState();
    const s = (st.sessions ?? []).find((x) => x.id === id) ?? st.goalDetail?.sessions?.find((x) => x.id === id);
    if (s?.goalId != null && s.goalId !== st.selectedGoalId) {
      selectGoal(s.goalId);
    }
    setHash(`#s=${encodeURIComponent(id)}`);
    openChatModalForSession(id);
  };

  const back = () => {
    const st = store.getState();
    if (activeModal && !activeModal.isClosed?.()) {
      closeActiveModal();
      return;
    }
    if (st.paletteOpen) return store.setState({ paletteOpen: false });
    if (st.focus === 'right') return store.setState({ focus: 'left' });
  };

  const updateDraft = (patch) => {
    if (!patch || !Object.keys(patch).length) return;
    const draft = { ...store.getState().draft, ...patch };
    saveDraft(win?.localStorage, draft);
    store.setState({ draft, omniError: null });
  };

  const openOmnibar = ({ goalId, type, project } = {}) => {
    const st = store.getState();
    const patch = {};
    if (goalId != null) Object.assign(patch, { type: 'session', goalId });
    else if (type) Object.assign(patch, { type, ...(type === 'session' ? {} : { goalId: null }) });
    if (project !== undefined && goalId == null) patch.project = project;
    else if (st.draft.type === 'session' && st.draft.goalId == null) patch.goalId = st.selectedGoalId ?? null;
    updateDraft(patch);
    store.setState({ omniOpen: true, paletteOpen: false, omniError: null, omniMatchIndex: -1 });
    if (!st.models) store.fetchJson('/api/models').then((m) => store.setState({ models: m ?? {} })).catch(() => store.setState({ models: {} }));
    if (!st.loops) void loadLoops();
    if (!st.completionSources) void loadCompletionSources();
    omnibar.focus();
  };

  const RESUMING_TTL_MS = 60_000;
  /** Marks (or clears) a goal as resuming, so its Resume controls turn into "Resuming…" at once. */
  const setResuming = (goalId, on) => {
    const { [goalId]: _prev, ...rest } = store.getState().resuming ?? {};
    store.setState({ resuming: on ? { ...rest, [goalId]: Date.now() } : rest });
    if (on) {
      // Re-render when the optimistic flag expires, in case no update arrives.
      const t = setTimeout(() => {
        if ((store.getState().resuming ?? {})[goalId] != null) setResuming(goalId, false);
      }, RESUMING_TTL_MS);
      t.unref?.();
    }
  };
  const isResuming = (goalId) => {
    const at = (store.getState().resuming ?? {})[goalId];
    return at != null && Date.now() - at < RESUMING_TTL_MS;
  };

  const currentGoal = () => {
    const st = store.getState();
    return st.goalDetail?.goal?.id === st.selectedGoalId
      ? { ...st.goalDetail.goal, ...(st.goals ?? []).find((g) => g.id === st.selectedGoalId) }
      : (st.goals ?? []).find((g) => g.id === st.selectedGoalId);
  };

  const goalAction = async (action, goal = currentGoal()) => {
    if (!goal) return;
    try {
      if (action === 'pin') {
        const res = await call(`/api/pins/${goal.id}`);
        store.setState({ pins: res.pins ?? [] });
        toast(res.action === 'pinned' ? `#${goal.id} pinned to MAIN` : `#${goal.id} unpinned`);
        return;
      }
      if (action === 'autopilot') {
        await call(`/api/goals/${goal.id}`, { autopilot: !goal.autopilot }, 'PATCH');
        toast(`#${goal.id} autopilot ${goal.autopilot ? 'off' : 'on'}`);
      } else if (action === 'pause') {
        await call(`/api/goals/${goal.id}/pause`, { reason: 'paused from relie-web' });
        toast(`#${goal.id} paused`);
      } else if (action === 'resume') {
        if (isResuming(goal.id)) return;
        setResuming(goal.id, true);
        try {
          await call(`/api/goals/${goal.id}/resume`);
        } catch (err) {
          setResuming(goal.id, false);
          throw err;
        }
        toast(`#${goal.id} resumed`);
      } else if (action === 'done' || action === 'drop') {
        const isDone = action === 'done';
        const status = isDone ? 'done' : 'dropped';
        const st = store.getState();
        const detailSessions = st.goalDetail?.goal?.id === goal.id ? (st.goalDetail.sessions ?? []) : [];
        const liveCount = detailSessions.length
          ? detailSessions.filter((s) => isRunning(s.status)).length
          : (st.sessions ?? []).filter((s) => s.goalId === goal.id && isRunning(s.status)).length;
        const warning =
          liveCount > 0
            ? `${liveCount} session${liveCount === 1 ? ' is' : 's are'} still running under this goal.`
            : '';
        closeActiveModal();
        const modal = openConfirmModal({
          category: isDone ? 'COMPLETE GOAL' : 'DROP GOAL',
          title: isDone ? `Mark goal #${goal.id} as complete?` : `Drop goal #${goal.id}?`,
          subtitle: goalTitle(goal),
          message: isDone
            ? 'Moves this goal to closed goals as done. You can reopen it later if needed.'
            : 'Marks this goal as dropped and stops active autopilot work on it. You can reopen it later if needed.',
          warning,
          confirmLabel: isDone ? 'Mark Complete' : 'Drop Goal',
          confirmingLabel: isDone ? 'Completing…' : 'Dropping…',
          variant: isDone ? 'primary' : 'danger',
          showReason: true,
          reasonLabel: isDone ? 'Completion note (optional)' : 'Reason (optional)',
          reasonPlaceholder: isDone ? 'e.g., Shipped and verified in tests' : 'e.g., Superseded by another approach',
          doc,
          onConfirm: async ({ reason }) => {
            await call(`/api/goals/${goal.id}`, { status, ...(reason ? { reason } : {}) }, 'PATCH');
            toast(`#${goal.id} ${status}`);
            await Promise.all([loadSnapshot(), loadGoal()]);
          },
          onClose: () => {
            if (activeModal === modal) activeModal = null;
          },
        });
        activeModal = modal;
        return;
      } else if (action === 'reopen') {
        await call(`/api/goals/${goal.id}/reopen`, { reason: 'Reopened from relie-web' });
        toast(`#${goal.id} reopened`);
      }
      await loadSnapshot();
      await loadGoal();
    } catch {
      // error already shown
    }
  };

  /** Attaches `templateId` to the goal, or detaches its loop when `templateId` is null. */
  const setGoalLoop = async (goal, templateId = null) => {
    if (store.getState().loopBusy) return;
    store.setState({ loopBusy: true });
    try {
      const path = `/api/goals/${goal.id}/loop`;
      if (templateId == null) await call(path, null, 'DELETE');
      else await call(path, { templateId });
      toast(`#${goal.id} loop ${templateId == null ? 'detached' : 'attached'}`);
    } catch {
      // error already shown
    }
    await Promise.all([loadSnapshot(), loadGoal()]);
    store.setState({ loopBusy: false });
  };

  /** Review loop/goal pause details, answer structured pause questions, or resume with instructions. */
  const openPauseReviewModalFor = (goal, detail = null) => {
    if (!goal) return null;
    closeActiveModal();
    // Checkpoint context for the modal header/strip: "step 2/4" and the step that just finished.
    const ledger = Array.isArray(detail?.loop?.ledger) ? detail.loop.ledger.filter((item) => !item.retired) : [];
    const activeIdx = activeStepIndex(ledger);
    const doneBefore = ledger.slice(0, activeIdx === -1 ? ledger.length : activeIdx).filter((item) => item.status === 'done');
    const lastDone = doneBefore[doneBefore.length - 1];
    const initialPause = {
      goalId: goal.id,
      goalTitle: goalTitle(goal),
      loopName: detail?.loop?.name ?? null,
      stepLabel: detail?.loop ? stepLabel(detail.loop, ledger) : null,
      stepTitle: activeIdx >= 0 ? (ledger[activeIdx].title || ledger[activeIdx].key || null) : null,
      lastDoneStep: lastDone ? lastDone.title || lastDone.key || null : null,
      reason: detail?.loop?.state?.pauseReason ?? detail?.blockedReason ?? '',
      sessionId: detail?.loop?.coordinatorSessionId ?? detail?.loop?.state?.sessionId ?? null,
      isCauseSession: false,
      questions: [],
      followUp: [],
    };
    let latestPause = initialPause;
    const modal = openPauseReviewModal({
      pause: latestPause,
      doc,
      onOpenSession: (sid) => openChatModalForSession(sid),
      onAnswer: async ({ answers, message, resumeAfter }) => {
        if (resumeAfter) setResuming(goal.id, true);
        let res;
        try {
          res = await call(`/api/goals/${goal.id}/pause/answer`, { answers, message, resumeAfter });
        } catch (err) {
          if (resumeAfter) setResuming(goal.id, false);
          throw err;
        }
        toast(resumeAfter ? `#${goal.id} answer sent; the loop resumes when the reply finishes` : `#${goal.id} reply sent`);
        if (resumeAfter || res?.close === true || res?.resumed === true) {
          // Close now; the goal view shows "Resuming…" while the reply and the reloads finish.
          void Promise.all([loadSnapshot(), loadGoal()]);
          return { close: true };
        }
        await Promise.all([loadSnapshot(), loadGoal()]);
        if (res?.pause && typeof res.pause === 'object') {
          latestPause = mergePauseData(latestPause, res.pause);
          return { pause: latestPause };
        }
        if (Array.isArray(res?.followUp)) {
          latestPause = { ...latestPause, followUp: res.followUp };
          return { followUp: res.followUp };
        }
        const refreshed = await store.fetchJson(`/api/goals/${goal.id}/pause`).catch(() => null);
        if (refreshed && typeof refreshed === 'object') {
          latestPause = mergePauseData(latestPause, refreshed);
          return { pause: latestPause };
        }
        return res;
      },
      onResume: async ({ instructions, markStepDone }) => {
        setResuming(goal.id, true);
        try {
          await call(`/api/goals/${goal.id}/resume`, {
            instructions: String(instructions ?? '').trim(),
            markStepDone: Boolean(markStepDone),
          });
        } catch (err) {
          setResuming(goal.id, false);
          throw err;
        }
        toast(`#${goal.id} resumed${instructions ? ' with instructions' : ''}`);
        // Close now; the goal view shows "Resuming…" until the reloads report the unpause.
        void Promise.all([loadSnapshot(), loadGoal()]);
      },
      onClose: () => {
        if (activeModal === modal) activeModal = null;
      },
    });
    activeModal = modal;
    void store
      .fetchJson(`/api/goals/${goal.id}/pause`)
      .then((res) => {
        if (modal.isClosed()) return;
        latestPause = mergePauseData(latestPause, res);
        modal.setPause(latestPause);
      })
      .catch(() => {
        // Keep fallback pause summary if /pause endpoint is unavailable.
      });
    return modal;
  };

  /** Detaching drops the loop's checklist, so it asks first. */
  const confirmDetachLoop = (goal, loop) => {
    closeActiveModal();
    const modal = openConfirmModal({
      category: 'DETACH LOOP',
      title: `Detach ${loop?.name ? `"${loop.name}"` : 'the loop'} from goal #${goal.id}?`,
      subtitle: goalTitle(goal),
      message: 'The coordinator stops running loop steps for this goal and its loop checklist (step progress, notes and subtasks) is cleared. Sessions and batches are kept.',
      confirmLabel: 'Detach Loop',
      confirmingLabel: 'Detaching…',
      variant: 'danger',
      doc,
      onConfirm: () => setGoalLoop(goal),
      onClose: () => {
        if (activeModal === modal) activeModal = null;
      },
    });
    activeModal = modal;
  };

  const submitOmnibar = async () => {
    const st = store.getState();
    if (st.omniSending) return;
    const draft = st.draft.type === 'session' && st.draft.goalId == null ? { ...st.draft, goalId: st.selectedGoalId } : st.draft;
    const req = buildRequest(draft);
    if (req.error) return store.setState({ omniError: req.error });
    store.setState({ omniSending: true, omniError: null });
    try {
      const res = await store.fetchJson(req.path, { method: 'POST', body: JSON.stringify(req.body) });
      updateDraft({ title: '', message: '' });
      store.setState({ omniOpen: false });
      await loadSnapshot();
      const id = res?.id ?? res?.session?.id ?? res?.sessionId;
      toast(draft.type === 'goal' ? 'Goal created' : 'Session started');
      if (draft.goalId != null) selectGoal(draft.goalId, { focus: 'right' });
      if (id) openChatModalForSession(id);
    } catch (err) {
      store.setState({ omniError: err.message });
    } finally {
      store.setState({ omniSending: false });
    }
  };

  const answer = async (approval, allow, always = false) => {
    await call(`/api/approvals/${encodeURIComponent(approval.id)}`, { allow, always }).catch(() => {});
    await Promise.all([loadSnapshot(), loadGoal()]);
  };

  const addGoalNote = async (text) => {
    const id = store.getState().selectedGoalId;
    const trimmed = String(text ?? '').trim();
    if (!trimmed || id == null) return;
    try {
      await call(`/api/goals/${id}/notes`, { text: trimmed });
      noteInput.value = '';
      await loadGoal();
    } catch {
      // error already shown
    }
  };

  const saveGoalContext = async (goal) => {
    if (!goal || store.getState().savingGoalField) return;
    store.setState({ savingGoalField: true });
    try {
      await call(`/api/goals/${goal.id}`, { context: contextInput.value }, 'PATCH');
      store.setState({ editingContextGoalId: null });
      await Promise.all([loadSnapshot(), loadGoal()]);
      toast('References & Release saved');
    } catch {
      // error already shown
    } finally {
      store.setState({ savingGoalField: false });
    }
  };

  const saveGoalSpec = async (goal) => {
    if (!goal || store.getState().savingGoalField) return;
    store.setState({ savingGoalField: true });
    try {
      await call(`/api/goals/${goal.id}`, { doneWhen: specDoneInput.value, rules: specRulesInput.value }, 'PATCH');
      store.setState({ editingSpecGoalId: null });
      await Promise.all([loadSnapshot(), loadGoal()]);
      toast('Goal spec saved');
    } catch {
      // error already shown
    } finally {
      store.setState({ savingGoalField: false });
    }
  };

  const saveEditedNote = async (goal, noteId) => {
    if (!goal || noteId == null || store.getState().savingGoalField) return;
    const trimmed = String(noteEditInput.value ?? '').trim();
    if (!trimmed) return;
    store.setState({ savingGoalField: true });
    try {
      await call(`/api/goals/${goal.id}/notes/${noteId}`, { text: trimmed }, 'PATCH');
      store.setState({ editingNoteId: null });
      await loadGoal();
      toast('Note updated');
    } catch {
      // error already shown
    } finally {
      store.setState({ savingGoalField: false });
    }
  };

  const confirmDeleteNote = (goal, note) => {
    if (!goal || note?.id == null) return;
    closeActiveModal();
    const preview = String(note.text ?? '').trim();
    const modal = openConfirmModal({
      category: 'DELETE NOTE',
      title: `Delete note from goal #${goal.id}?`,
      subtitle: goalTitle(goal),
      message: preview.length > 200 ? `${preview.slice(0, 200)}…` : preview,
      confirmLabel: 'Delete Note',
      confirmingLabel: 'Deleting…',
      variant: 'danger',
      doc,
      onConfirm: async () => {
        await call(`/api/goals/${goal.id}/notes/${note.id}`, null, 'DELETE');
        if (store.getState().editingNoteId === note.id) store.setState({ editingNoteId: null });
        await loadGoal();
        toast('Note deleted');
      },
      onClose: () => {
        if (activeModal === modal) activeModal = null;
      },
    });
    activeModal = modal;
  };

  const openPlanForReview = (plan, goalId = store.getState().selectedGoalId) => {
    if (!plan) return null;
    const target = goalId != null && plan.goalId == null && plan.goal_id == null ? { ...plan, goalId } : plan;
    return openBatchModalFor({ plan: target });
  };

  // ---------- persistent inputs (typing survives re-renders) ----------
  const searchInput = h('input', {
    class: 'search-input',
    placeholder: 'Filter…  ( / )',
    'aria-label': 'Filter goals and sessions',
    onInput: (e) => store.setState((p) => ({ filters: { ...p.filters, query: e.target.value } })),
    onKeydown: (e) => {
      if (e.key === 'Escape' || e.key === 'Enter') {
        e.preventDefault();
        searchInput.blur?.();
        store.setState({ focus: 'left' });
      }
    },
  });

  const noteInput = h('textarea', {
    class: 'composer-input',
    rows: 2,
    placeholder: 'Add a note to this goal…  Ctrl+Enter',
    onKeydown: (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void addGoalNote(noteInput.value);
      }
    },
  });

  const contextInput = h('textarea', {
    class: 'composer-input side-out-editor-input',
    rows: 5,
    placeholder: 'QA build URL, release links, release notes (Markdown supported)…  Ctrl+Enter to save',
    onKeydown: (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void saveGoalContext(currentGoal());
      } else if (e.key === 'Escape') {
        e.preventDefault();
        store.setState({ editingContextGoalId: null });
      }
    },
  });

  const specDoneInput = h('textarea', {
    class: 'composer-input side-out-editor-input',
    rows: 3,
    placeholder: 'What does done look like?',
    onKeydown: (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void saveGoalSpec(currentGoal());
      } else if (e.key === 'Escape') {
        e.preventDefault();
        store.setState({ editingSpecGoalId: null });
      }
    },
  });

  const specRulesInput = h('textarea', {
    class: 'composer-input side-out-editor-input',
    rows: 2,
    placeholder: 'Rules agents must enforce…  Ctrl+Enter to save',
    onKeydown: (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void saveGoalSpec(currentGoal());
      } else if (e.key === 'Escape') {
        e.preventDefault();
        store.setState({ editingSpecGoalId: null });
      }
    },
  });

  const noteEditInput = h('textarea', {
    class: 'composer-input side-out-editor-input',
    rows: 3,
    placeholder: 'Edit note…  Ctrl+Enter to save',
    onKeydown: (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void saveEditedNote(currentGoal(), store.getState().editingNoteId);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        store.setState({ editingNoteId: null });
      }
    },
  });

  const rightPersistentInputs = [noteInput, contextInput, specDoneInput, specRulesInput, noteEditInput];

  // ---------- 3-column Aether layout ----------
  const regions = {
    header: h('header', { class: 'app-header' }),
    leftHead: h('div', { class: 'left-head' }),
    leftList: h('div', { class: 'left-list' }),
    leftFoot: h('div', { class: 'left-foot' }),
    flowHead: h('div', { class: 'flow-head' }),
    flowToolbar: h('div', { class: 'flow-toolbar' }),
    flowQuickBar: h('div', { class: 'flow-quick-slot' }),
    flowEmpty: h('div', { class: 'flow-empty-slot' }),
    flowHost: h('div', { class: 'flow-host relie-dots-bg', 'aria-label': 'Orchestration Pipeline' }),
    rightHead: h('div', { class: 'side-out-head' }),
    rightOutputs: h('div', { class: 'side-out-outputs' }),
    rightActivity: h('div', { class: 'side-out-activity' }),
    omni: h('div', { class: 'omni-host' }),
    palette: h('div', { class: 'palette-host' }),
    toast: h('div', { class: 'toast-host' }),
  };

  // Goal overflow menu (Pin / Autopilot / Done / Drop). Open state lives here so re-renders keep it.
  let goalMenuOpen = false;
  const setGoalMenuOpen = (open) => {
    goalMenuOpen = open;
    const menu = regions.flowHead.querySelector?.('.flow-menu');
    if (!menu) return;
    menu.className = open ? 'flow-menu is-open' : 'flow-menu';
    menu.querySelector?.('.flow-menu-trigger')?.setAttribute?.('aria-expanded', String(open));
  };
  const onDocPointerDown = (e) => {
    if (goalMenuOpen && !e.target?.closest?.('.flow-menu')) setGoalMenuOpen(false);
  };

  const leftScroll = h('div', { class: 'left-scroll' }, regions.leftList);
  const searchField = h('label', { class: 'search-field' }, icon('search', { size: 14, className: 'search-icon' }), searchInput);
  const leftPane = h('nav', { class: 'pane-left', 'aria-label': 'Goals and sessions' }, regions.leftHead, searchField, leftScroll, regions.leftFoot);
  // The toolbar floats over the canvas (top-right), so it shares a positioned stage with the graph.
  const flowStage = h('div', { class: 'flow-stage' }, regions.flowHost, regions.flowToolbar);
  const centerPane = h('section', { class: 'flow-pane', 'aria-label': 'Orchestration pipeline' }, regions.flowHead, regions.flowQuickBar, regions.flowEmpty, flowStage);
  const rightPane = h('aside', { class: 'side-out', 'aria-label': 'Outputs and activity' }, regions.rightHead, regions.rightOutputs, regions.rightActivity);

  const shell = h('div', { class: 'shell-grid' }, regions.header, leftPane, centerPane, rightPane);
  mount(root, shell);
  root.appendChild(regions.omni);
  root.appendChild(regions.palette);
  root.appendChild(regions.toast);

  const omnibar = createOmnibar(regions.omni, {
    onDraft: (patch) => updateDraft(patch),
    onSubmit: () => void submitOmnibar(),
    onClose: () => store.setState({ omniOpen: false }),
    onMatchIndex: (i) => store.setState({ omniMatchIndex: i }),
    onOpenMatch: (it) => {
      store.setState({ omniOpen: false });
      if (it.kind === 'session') openSession(it.id);
      else selectGoal(it.id, { focus: 'right' });
    },
    onPasteError: (msg) => store.setState({ omniError: msg }),
  });

  const omniMatches = (st) => {
    const q = String(st.draft.title || st.draft.message || '').split('\n')[0].trim();
    return q.length >= 3 ? paletteItems(st, q).filter((it) => it.score > 1).slice(0, 5) : [];
  };

  // ---------- renderers ----------
  const renderHeader = (st) => {
    const runningCount = (st.sessions ?? []).filter((s) => isRunning(s.status)).length;
    const openGoals = (st.goals ?? []).filter((g) => g.kind !== 'group' && !isClosed(g.status)).length;
    const approvalsCount = (st.approvals ?? []).length;
    const dotClass = !st.connected ? 'status-dot is-muted' : approvalsCount > 0 ? 'status-dot is-amber' : 'status-dot';
    const statusLine = !st.connected
      ? 'Offline • Reconnecting…'
      : runningCount > 0
        ? `Main Session Active • ${runningCount} running`
        : 'Live • Ready';
    const telemetry = `${openGoals} goal${openGoals === 1 ? '' : 's'} • ${(st.sessions ?? []).length} session${(st.sessions ?? []).length === 1 ? '' : 's'}${approvalsCount ? ` • ${approvalsCount} approval${approvalsCount === 1 ? '' : 's'}` : ''}`;
    const activeTitleGoal = (st.goals ?? []).find((x) => x.id === st.selectedGoalId) ?? null;
    if (doc) {
      const prefix = approvalsCount > 0 ? `(${approvalsCount}) ` : '';
      doc.title = activeTitleGoal ? `${prefix}Relie — #${activeTitleGoal.id} ${goalTitle(activeTitleGoal)}` : `${prefix}Relie`;
    }

    mount(
      regions.header,
      h(
        'div',
        { class: 'header-row' },
        h(
          'div',
          { class: 'brand-pill' },
          h('img', { class: 'brand-logo', src: './icons/app-badge.svg', alt: '', width: 24, height: 24, 'aria-hidden': 'true' }),
          h('span', null, 'Relie'),
          approvalsCount ? h('span', { class: 'badge badge-apricot' }, `${approvalsCount} need you`) : null,
          st.error
            ? h(
                'span',
                {
                  class: 'badge badge-danger',
                  title: st.error,
                  onClick: () => store.setState({ error: null }),
                },
                `⚠ ${String(st.error).slice(0, 72)}  ✕`,
              )
            : null,
        ),
        h(
          'div',
          { class: 'app-header-search' },
          h('span', { class: 'app-header-search-icon' }, svgIcon('search', 14)),
          h('input', {
            type: 'text',
            readonly: true,
            value: '',
            placeholder: 'New goal, agent session, or jump to work…',
            'aria-label': 'Open omnibar (Ctrl+K)',
            onClick: () => openOmnibar(),
          }),
          h('kbd', null, 'Ctrl+K'),
        ),
        h(
          'div',
          { class: 'app-header-right' },
          h(
            'div',
            { class: 'app-header-status' },
            h(
              'div',
              { class: 'app-header-status-row' },
              h('span', { class: dotClass, 'aria-hidden': 'true' }),
              h('span', null, statusLine),
            ),
            h('span', { class: 'app-header-telemetry' }, telemetry),
          ),
          h(
            'div',
            { class: 'app-header-controls' },
            h('button', { type: 'button', class: 'btn btn-primary', onClick: () => openOmnibar() }, '＋ New', h('kbd', null, 'Ctrl+K')),
            h('button', { type: 'button', class: 'btn', onClick: () => openPalette() }, 'Jump', h('kbd', null, 'Ctrl+P')),
            h('button', { type: 'button', class: 'btn', onClick: () => store.setState({ leftOpen: !st.leftOpen }) }, 'List', h('kbd', null, 'Ctrl+B')),
            h(
              'button',
              { type: 'button', class: ['btn', st.rightOpen ? '' : 'is-active'], title: st.rightOpen ? 'Hide outputs panel' : 'Show outputs panel', 'aria-pressed': String(!st.rightOpen), onClick: toggleRightPanel },
              'Outputs',
              h('kbd', null, 'Ctrl+.'),
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'btn',
                title: 'Workspace configuration (Ctrl+,)',
                'data-action': 'open-config',
                onClick: () => openConfigModalFor(),
              },
              'Config',
              h('kbd', null, 'Ctrl+,'),
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'btn',
                title: 'Toggle theme',
                onClick: () => {
                  store.setState({ theme: st.theme === 'navy' ? 'beige' : 'navy' });
                  savePrefs();
                },
              },
              st.theme === 'navy' ? '☀' : '☾',
            ),
          ),
        ),
      ),
    );
  };

  const goalVisible = (st) => filterGoals(st.goals, st.filters);
  const goalTreeOpts = (st) => ({
    grouped: st.filters.grouped && st.filters.project === 'all',
    projects: st.projects ?? [],
    collapsed: st.collapsed ?? [],
    includeEmpty: !String(st.filters.query ?? '').trim(),
  });
  const leftOrder = (st) =>
    st.leftMode === 'goals' ? goalRows(goalVisible(st), st.pins, goalTreeOpts(st)).order : sessionRows(st.sessions, { query: st.filters.query }).order;
  const toggleCollapsed = (key) => {
    store.setState((p) => {
      const cur = new Set(p.collapsed ?? []);
      if (cur.has(key)) cur.delete(key);
      else cur.add(key);
      return { collapsed: [...cur] };
    });
    savePrefs();
  };
  /** All known project names: registered (non-archived) projects plus any used by goals. */
  const knownProjects = (st) => {
    const seen = new Map();
    for (const p of st.projects ?? []) if (p?.name && !p.archived) seen.set(String(p.name).toLowerCase(), String(p.name));
    for (const g of st.goals ?? []) if (g?.project && !seen.has(String(g.project).toLowerCase())) seen.set(String(g.project).toLowerCase(), String(g.project));
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  };

  const statusChip = (status, ts, opts) => h('span', { class: `status status-${statusTone(opts?.unseen ? 'done' : status)}` }, statusText(status, ts, opts));
  // A "working" goal with no live sessions is active but not actively running a session,
  // so label it `active` instead of the misleading `running`.
  const goalStatusChip = (g) =>
    isRunning(g.status) && !(g.liveSessions > 0)
      ? h('span', { class: 'status status-active' }, '● active')
      : statusChip(g.status, g.lastActiveAt);

  const renderLeft = (st) => {
    shell.classList?.toggle('left-closed', !st.leftOpen);
    leftPane.classList?.toggle('is-focused', st.focus === 'left');
    const projects = projectOptions((st.goals ?? []).filter((g) => g.kind !== 'group'));
    const visibleGoals = goalVisible(st);
    const setFilter = (patch) => {
      store.setState((p) => ({ filters: { ...p.filters, ...patch } }));
      savePrefs();
    };

    mount(
      regions.leftHead,
      h(
        'div',
        null,
        h(
          'div',
          { class: 'left-tabs' },
          h(
            'button',
            {
              type: 'button',
              class: ['tab', st.leftMode === 'goals' ? 'is-active' : ''],
              onClick: () => {
                store.setState({ leftMode: 'goals' });
                savePrefs();
              },
            },
            'Goals',
            h('span', { class: 'tab-count' }, String(visibleGoals.length)),
          ),
          h(
            'button',
            {
              type: 'button',
              class: ['tab', st.leftMode === 'sessions' ? 'is-active' : ''],
              onClick: () => {
                store.setState({ leftMode: 'sessions' });
                savePrefs();
              },
            },
            'Sessions',
            h('span', { class: 'tab-count' }, String((st.sessions ?? []).length)),
          ),
          h('kbd', { class: 'tab-hint', title: 'Switch Goals / Sessions (m)' }, 'm'),
        ),
        st.leftMode === 'goals'
          ? h(
              'div',
              { class: 'filter-row' },
              h(
                'div',
                { class: 'select-wrap select-wrap--project' },
                h(
                  'select',
                  { class: 'select', title: 'Project (p)', 'aria-label': 'Project filter', onChange: (e) => setFilter({ project: e.target.value }) },
                  ...projects.map((p) => h('option', { value: p, ...(p === st.filters.project ? { selected: true } : {}) }, p === 'all' ? 'All projects' : p)),
                ),
                icon('chevron', { size: 14, className: 'select-chevron' }),
              ),
              h(
                'div',
                { class: 'select-wrap select-wrap--status' },
                h(
                  'select',
                  { class: 'select', title: 'Status (s)', 'aria-label': 'Status filter', onChange: (e) => setFilter({ status: e.target.value }) },
                  ...GOAL_STATUS_FILTERS.map((s) => h('option', { value: s, ...(s === st.filters.status ? { selected: true } : {}) }, s)),
                ),
                icon('chevron', { size: 14, className: 'select-chevron' }),
              ),
              h(
                'button',
                {
                  type: 'button',
                  class: ['group-toggle', st.filters.grouped ? 'is-on' : ''],
                  title: 'Group by project (g)',
                  'aria-pressed': String(Boolean(st.filters.grouped)),
                  onClick: () => setFilter({ grouped: !st.filters.grouped }),
                },
                icon(st.filters.grouped ? 'tree' : 'list', { size: 14 }),
                st.filters.grouped ? 'grouped' : 'flat',
              ),
            )
          : null,
      ),
    );

    const pins = new Set((st.pins ?? []).map(Number));
    const unseen = new Set(st.unseen ?? []);
    const needsYou = new Set((st.approvals ?? []).map((a) => a.sessionId));
    const approvalsByGoal = new Set();
    for (const a of st.approvals ?? []) {
      const sid = a?.sessionId ?? a?.session;
      if (sid == null) continue;
      const s = (st.sessions ?? []).find((x) => x.id === sid);
      if (s?.goalId != null) approvalsByGoal.add(s.goalId);
    }
    const cursorId = st.leftMode === 'goals' ? st.selectedGoalId : st.selectedSessionId;

    let rows;
    if (st.leftMode === 'goals') {
      const unseenByGoal = new Map();
      for (const s of st.sessions ?? []) {
        if (s.goalId != null && unseen.has(s.id)) unseenByGoal.set(s.goalId, (unseenByGoal.get(s.goalId) ?? 0) + 1);
      }
      rows = goalRows(visibleGoals, st.pins, goalTreeOpts(st)).rows.map((row) => {
        if (row.type === 'header') {
          return h(
            'div',
            { class: ['group-header', row.isMain ? 'is-main' : ''] },
            h(
              'span',
              { class: 'tree-label' },
              row.isMain ? icon('chevron', { size: 12, className: 'tree-chevron' }) : null,
              row.isMain ? icon('star', { size: 12, className: 'main-star' }) : null,
              row.isMain ? 'MAIN' : row.label,
            ),
            h('span', { class: 'count-badge' }, String(row.count)),
          );
        }
        if (row.type === 'category') {
          return h(
            'button',
            {
              type: 'button',
              class: ['group-header', 'tree-category', row.collapsed ? 'is-collapsed' : ''],
              'aria-expanded': String(!row.collapsed),
              title: row.collapsed ? 'Expand category' : 'Collapse category',
              onClick: () => toggleCollapsed(row.key),
            },
            h('span', { class: 'tree-label' }, icon('chevron', { size: 12, className: 'tree-chevron' }), row.label),
            h('span', { class: 'tree-sub' }, `${row.count} project${row.count === 1 ? '' : 's'}`),
          );
        }
        if (row.type === 'project') {
          const pIcon = projectIconFor(row.project);
          return h(
            'div',
            { class: ['tree-project', row.collapsed ? 'is-collapsed' : ''], dataset: { project: row.project ?? '' } },
            h(
              'button',
              {
                type: 'button',
                class: 'tree-project-toggle',
                'aria-expanded': String(!row.collapsed),
                title: row.collapsed ? 'Expand project' : 'Collapse project',
                onClick: () => toggleCollapsed(row.key),
              },
              icon('chevron', { size: 12, className: 'tree-chevron' }),
              h('span', { class: ['project-icon', `tone-${pIcon.tone}`] }, icon(pIcon.icon, { size: 13 })),
              h('span', { class: 'tree-project-name' }, row.label),
              h('span', { class: 'tree-sub' }, `(${row.count})`),
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'tree-add',
                title: row.project ? `New goal in ${row.project}` : 'New goal without a project',
                'aria-label': row.project ? `New goal in ${row.project}` : 'New goal without a project',
                onClick: (e) => {
                  e.stopPropagation();
                  openOmnibar({ type: 'goal', project: row.project ?? null });
                },
              },
              icon('plus', { size: 14 }),
            ),
          );
        }
        const g = row.goal;
        const pinned = pins.has(Number(g.id));
        const finished = unseenByGoal.get(g.id) ?? 0;
        const pendingApproval = approvalsByGoal.has(g.id);
        const loopStep = g.loop ? stepLabel(g.loop) : null;
        const isPinCard = Boolean(row.pinned);
        return h(
          'div',
          {
            class: [
              'goal-row',
              row.nested ? 'is-nested' : '',
              isPinCard ? 'is-pin-card' : '',
              g.id === cursorId ? 'is-active' : '',
              isClosed(g.status) ? 'is-closed' : '',
              pendingApproval ? 'needs-attention' : '',
            ],
            dataset: { id: g.id },
            onClick: () => selectGoal(g.id),
            onDblclick: () => selectGoal(g.id, { focus: 'right' }),
          },
          isPinCard ? h('span', { class: 'pin-star', 'aria-hidden': 'true' }, icon('star', { size: 13 })) : null,
          h(
            'div',
            { class: 'goal-main' },
            h('div', { class: 'goal-title' }, h('span', { class: 'goal-id' }, `#${g.id}`), h('span', { class: 'goal-name' }, goalTitle(g))),
            h(
              'div',
              { class: 'goal-meta' },
              goalStatusChip(g),
              loopStep ? h('span', { class: 'chip', title: 'Loop progress' }, loopStep) : null,
              (pinned || !st.filters.grouped || st.filters.project !== 'all') && g.project ? h('span', { class: 'chip' }, `@${g.project}`) : null,
              g.liveSessions > 0 ? h('span', { class: 'chip chip-run' }, `${g.liveSessions} live`) : null,
              pendingApproval ? h('span', { class: 'chip chip-wait' }, 'needs you') : null,
              finished > 0 ? h('span', { class: 'chip chip-done' }, `✦ ${finished} finished`) : null,
              g.gates > 0 ? h('span', { class: 'chip chip-wait' }, `${g.gates} gate${g.gates === 1 ? '' : 's'}`) : null,
              g.autopilot ? h('span', { class: 'chip chip-mono', title: 'Autopilot on' }, 'auto') : null,
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              class: ['pin', pinned ? 'is-pinned' : ''],
              title: pinned ? 'Unpin from MAIN (P)' : 'Pin to MAIN (P)',
              'aria-label': pinned ? `Unpin goal #${g.id}` : `Pin goal #${g.id} to MAIN`,
              'aria-pressed': String(pinned),
              onClick: (e) => {
                e.stopPropagation();
                void goalAction('pin', g);
              },
            },
            icon('pin', { size: 13 }),
          ),
        );
      });
    } else {
      rows = sessionRows(st.sessions, { query: st.filters.query }).rows.map((row) => {
        if (row.type === 'header') {
          return h('div', { class: 'group-header' }, h('span', { class: 'tree-label' }, row.label), h('span', { class: 'count-badge' }, String(row.count)));
        }
        const s = row.session;
        return h(
          'div',
          {
            class: ['goal-row', s.id === cursorId ? 'is-active' : ''],
            dataset: { id: s.id },
            onClick: () => openSession(s.id),
          },
          h('span', { class: ['session-dot', isRunning(s.status) ? 'is-live' : ''], 'aria-hidden': 'true' }),
          h(
            'div',
            { class: 'goal-main' },
            h('div', { class: 'goal-title' }, sessionTitle(s)),
            h(
              'div',
              { class: 'goal-meta' },
              statusChip(s.status, s.updatedAt, { unseen: unseen.has(s.id), backgroundAgents: s.backgroundAgents, backgroundCommands: s.backgroundCommands }),
              needsYou.has(s.id) ? h('span', { class: 'chip chip-wait' }, 'needs you') : null,
              s.model || s.engine ? h('span', { class: 'chip' }, s.model || s.engine) : null,
              s.goalId != null ? h('span', { class: 'chip' }, `#${s.goalId}`) : null,
            ),
          ),
        );
      });
    }

    mount(regions.leftList, h('div', null, ...(rows.length ? rows : [h('div', { class: 'empty' }, 'Nothing matches the current filter.')])));
    regions.leftList.querySelector?.('.goal-row.is-active')?.scrollIntoView?.({ block: 'nearest' });

    mount(
      regions.leftFoot,
      h(
        'div',
        null,
        h(
          'div',
          { class: 'left-foot-actions' },
          h('button', { type: 'button', class: 'foot-btn foot-btn--ghost', onClick: () => openPalette() }, 'Jump ', h('kbd', null, 'Ctrl+P')),
          h('button', { type: 'button', class: 'foot-btn foot-btn--primary', onClick: () => openOmnibar({ type: 'goal' }) }, icon('plus', { size: 14 }), 'Add Goal'),
        ),
        h(
          'div',
          { class: 'left-hints' },
          ...(st.leftMode === 'goals'
            ? [['j/k', 'move'], ['Enter', 'open'], ['P', 'pin'], ['n', 'new'], ['a', 'auto'], ['m', 'sessions'], ['/', 'filter']]
            : [['j/k', 'move'], ['Enter', 'open'], ['m', 'goals'], ['/', 'filter']]
          ).map(([k, label]) => h('span', { class: 'hint' }, h('kbd', null, k), ` ${label}`)),
        ),
      ),
    );
  };

  // ---------- center panel: React Flow + toolbar ----------
  let flowInstance = null;
  let lastGraph = { nodes: [], edges: [] };

  const normalizeGraphNodes = (nodes) => (nodes ?? []).map((n) => ({ ...n, type: 'orchestratorNode' }));

  const findBatchForRef = (detail, batchId) =>
    (detail?.batches ?? []).find((b) => String(b.id) === String(batchId)) ?? { id: batchId };

  const findPlanForRef = (detail, ref, node) => {
    const plans = Array.isArray(detail?.plans) ? detail.plans : (Array.isArray(detail?.batchPlans) ? detail.batchPlans : []);
    const matched = plans.find((p, idx) => String(p.id ?? p.sessionId ?? idx + 1) === String(ref.id));
    if (matched) return matched;
    return {
      id: `plan-${ref.id}`,
      title: node?.data?.title || 'Batch Plan',
      status: 'draft',
      goalId: detail?.goal?.id ?? store.getState().selectedGoalId,
      tasks: [],
    };
  };

  const findGateForRef = (detail, ref, node) =>
    (detail?.gates ?? []).find((x) => String(x.id) === String(ref.id)) ?? {
      id: ref.id,
      text: node?.data?.title || `Gate #${ref.id}`,
    };

  /** Flips a collapsible canvas card (batch, plan, or the idle-session group). */
  const toggleFlowNode = (ref) => {
    if (!ref?.id) return;
    store.setState((p) => ({ flowExpanded: { ...(p.flowExpanded ?? {}), [ref.id]: !ref.expanded } }));
  };

  const toggleRightPanel = () => {
    store.setState((p) => ({ rightOpen: !p.rightOpen }));
    savePrefs();
  };

  const handleFlowNodeClick = (_ev, node) => {
    const g = currentGoal();
    const d = g && store.getState().goalDetail?.goal?.id === g.id ? store.getState().goalDetail : null;
    const ref = node?.data?.ref;
    if (!ref) return;
    if (ref.type === 'toggle') {
      toggleFlowNode(ref);
      return;
    }
    if (ref.type === 'session') {
      openChatModalForSession(ref.id);
    } else if (ref.type === 'batch') {
      openBatchModalFor({ batch: findBatchForRef(d, ref.id) });
    } else if (ref.type === 'plan') {
      openPlanForReview(findPlanForRef(d, ref, node), g?.id);
    } else if (ref.type === 'gate') {
      openGateModalFor(findGateForRef(d, ref, node));
    } else if (ref.type === 'task') {
      const parentBatch = (d?.batches ?? []).find((b) => (b.tasks ?? []).some((t) => String(t.id) === String(ref.id)));
      if (parentBatch) openBatchModalFor({ batch: parentBatch });
      else {
        const parentPlan = (d?.plans ?? []).find((p) => (p.tasks ?? []).some((t) => String(t.id) === String(ref.id)));
        if (parentPlan) openPlanForReview(parentPlan, g?.id);
      }
    } else if (ref.type === 'goal') {
      openOmnibar({ goalId: ref.id ?? g?.id });
    }
  };

  const handleFlowAction = async (ref, actionId) => {
    const st = store.getState();
    const g = currentGoal();
    const d = g && st.goalDetail?.goal?.id === g.id ? st.goalDetail : null;
    if (!ref) return;

    if (actionId === 'toggle' || ref.type === 'toggle') {
      toggleFlowNode(ref);
      return;
    }
    if (actionId === 'open' || actionId === 'review_plan') {
      handleFlowNodeClick(null, { data: { ref } });
      return;
    }
    if (actionId === 'new_session') {
      openOmnibar({ goalId: ref.id ?? g?.id });
      return;
    }
    if (actionId === 'approve' || actionId === 'deny') {
      const approval = (st.approvals ?? []).find((a) => String(a.sessionId) === String(ref.id));
      if (approval) await answer(approval, actionId === 'approve', false);
      return;
    }
    if (actionId === 'stop' && ref.type === 'session') {
      await call(`/api/sessions/${encodeURIComponent(ref.id)}/stop`).catch(() => {});
      await Promise.all([loadSnapshot(), loadGoal()]);
      return;
    }
    if (actionId === 'approve_batch') {
      if (ref.type === 'plan') {
        openPlanForReview(findPlanForRef(d, ref, null), g?.id);
      } else if (ref.type === 'batch') {
        openBatchModalFor({ batch: findBatchForRef(d, ref.id) });
      }
      return;
    }
    if (ref.type === 'batch' && ['merge', 'pr', 'cancel', 'resolve'].includes(actionId)) {
      await call(`/api/batches/${encodeURIComponent(ref.id)}/${actionId}`, {}).catch(() => {});
      toast(`Batch ${actionId} triggered`);
      await Promise.all([loadSnapshot(), loadGoal()]);
      return;
    }
    if (ref.type === 'gate' && actionId === 'approve_gate') {
      await call(`/api/proposals/${encodeURIComponent(ref.id)}/approve`, {}).catch(() => {});
      toast('Gate approved');
      await Promise.all([loadSnapshot(), loadGoal()]);
      return;
    }
    if (ref.type === 'gate' && actionId === 'dismiss_gate') {
      await call(`/api/proposals/${encodeURIComponent(ref.id)}`, {}, 'DELETE').catch(() => {});
      toast('Gate dismissed');
      await Promise.all([loadSnapshot(), loadGoal()]);
    }
  };

  let flowResetSeq = 0;
  const syncFlow = (graph, force = false) => {
    lastGraph = graph;
    const nodes = normalizeGraphNodes(graph.nodes);
    const edges = graph.edges ?? [];
    const hasVendor = Boolean((win?.React ?? globalThis.React) && (win?.ReactDOM ?? globalThis.ReactDOM) && (win?.ReactFlow ?? globalThis.ReactFlow));
    if (!hasVendor) {
      if (!flowInstance) {
        mount(regions.flowHost, h('div', { class: 'empty' }, `${nodes.length} pipeline node${nodes.length === 1 ? '' : 's'} ready.`));
      }
      return;
    }
    if (!flowInstance) {
      flowInstance = mountFlow(regions.flowHost, {
        nodes,
        edges,
        onNodeClick: handleFlowNodeClick,
        onAction: handleFlowAction,
      });
    } else if (force) {
      flowInstance.update({
        resetKey: (flowResetSeq += 1),
        nodes: nodes.map((n) => ({ ...n, position: { ...n.position } })),
        edges: edges.map((e) => ({ ...e })),
        onNodeClick: handleFlowNodeClick,
        onAction: handleFlowAction,
      });
    } else {
      flowInstance.update({
        nodes,
        edges,
        onNodeClick: handleFlowNodeClick,
        onAction: handleFlowAction,
      });
    }
  };

  const renderCenter = (st, { forceFlow = false } = {}) => {
    const g = currentGoal();
    const d = g && st.goalDetail?.goal?.id === g.id ? st.goalDetail : null;
    const dSessions = d?.sessions ?? [];
    const dPlans = d?.plans ?? [];
    const dGates = d?.gates ?? [];
    const runningCount = dSessions.filter((s) => isRunning(s.status)).length;
    const goalSessionIds = new Set(dSessions.map((s) => s.id));
    const goalApprovals = (st.approvals ?? []).filter((a) => !a.sessionId || goalSessionIds.has(a.sessionId));

    const closed = g ? isClosed(g.status) : false;
    const resumingNow = g ? isResuming(g.id) : false;
    const headActivity = g ? describeLoopActivity({ goal: g, detail: d, worker: st.worker, resuming: resumingNow }) : null;
    const pinned = g ? (st.pins ?? []).map(Number).includes(Number(g.id)) : false;
    const paused = Boolean(d?.loop?.state?.paused) || g?.status === 'blocked';
    const menuItem = (label, action, extraClass = '') =>
      h(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          class: `flow-menu-item${extraClass ? ` ${extraClass}` : ''}`,
          onClick: () => {
            setGoalMenuOpen(false);
            void goalAction(action, g);
          },
        },
        label,
      );

    mount(
      regions.flowHead,
      g
        ? h(
            'div',
            { class: 'header-row' },
            h(
              'div',
              { class: 'flow-head-left' },
              h('div', { class: 'flow-head-icon' }, svgIcon('memory', 15)),
              h(
                'div',
                { class: 'flow-head-meta' },
                h(
                  'div',
                  { class: 'flow-head-title-row' },
                  h('h1', { class: 'flow-head-title', title: `#${g.id} ${goalTitle(g)}` }, h('span', { class: 'flow-head-id' }, `#${g.id}`), ` ${goalTitle(g)}`),
                  g.autopilot ? h('span', { class: 'flow-head-pill', title: 'Autopilot on' }, 'autopilot') : null,
                ),
                h(
                  'div',
                  { class: 'flow-head-sub' },
                  // Between loop sessions, say what the loop is doing instead of a static status.
                  headActivity?.busy
                    ? renderLoopActivity(h, headActivity, 'is-inline')
                    : h(
                        'span',
                        { class: ['flow-head-state', runningCount > 0 ? 'is-running' : g.status === 'blocked' ? 'is-blocked' : closed ? 'is-closed' : 'is-idle'] },
                        h('span', { class: 'flow-head-state-dot', 'aria-hidden': 'true' }),
                        runningCount > 0 ? `${runningCount} running` : statusLabel(g.status),
                      ),
                  h('span', { class: 'flow-head-sep', 'aria-hidden': 'true' }, '•'),
                  h('span', { class: 'flow-head-status' }, `${dSessions.length} session${dSessions.length === 1 ? '' : 's'}`),
                  g.project ? h('span', { class: 'flow-head-sep', 'aria-hidden': 'true' }, '•') : null,
                  g.project ? h('span', { class: 'flow-head-project' }, `@${g.project}`) : null,
                ),
              ),
            ),
            h(
              'div',
              { class: 'flow-head-actions' },
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small flow-head-side',
                  title: 'Attach a side Q&A session to this goal',
                  'aria-label': 'Attach Side Session',
                  onClick: () => openSpawnForGoal(g, d),
                },
                svgIcon('add_comment', 14),
                h('span', { class: 'flow-head-btn-label' }, 'Side session'),
              ),
              dPlans.length > 0
                ? h(
                    'button',
                    {
                      type: 'button',
                      class: 'btn btn-small btn-warn-soft',
                      title: 'Review engine/model configuration and launch batch plan',
                      onClick: () => openPlanForReview(dPlans[0], g.id),
                    },
                    `Launch Plan${dPlans.length > 1 ? ` (${dPlans.length})` : ''}`,
                  )
                : null,
              !closed
                ? paused && (resumingNow || isResumeAfterPending(d?.loop))
                  ? h('button', { type: 'button', class: 'btn btn-small is-busy', disabled: true, 'aria-busy': 'true' }, 'Resuming…')
                  : h('button', { type: 'button', class: 'btn btn-small', onClick: () => void goalAction(paused ? 'resume' : 'pause', g) }, paused ? 'Resume' : 'Pause')
                : h('button', { type: 'button', class: 'btn btn-small', onClick: () => void goalAction('reopen', g) }, 'Reopen'),
              h('button', { type: 'button', class: 'btn btn-primary btn-small', onClick: () => openOmnibar({ goalId: g.id }) }, '+ New Session', h('kbd', null, 'n')),
              h(
                'div',
                { class: goalMenuOpen ? 'flow-menu is-open' : 'flow-menu' },
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-small btn-icon flow-menu-trigger',
                    title: 'More goal actions',
                    'aria-label': 'More goal actions',
                    'aria-haspopup': 'menu',
                    'aria-expanded': String(goalMenuOpen),
                    onClick: () => setGoalMenuOpen(!goalMenuOpen),
                  },
                  svgIcon('more', 15),
                ),
                h(
                  'div',
                  { class: 'flow-menu-list', role: 'menu' },
                  menuItem(pinned ? 'Unpin' : 'Pin', 'pin'),
                  !closed ? menuItem(g.autopilot ? 'Autopilot off' : 'Autopilot on', 'autopilot') : null,
                  !closed ? menuItem('Mark done', 'done') : null,
                  !closed ? h('div', { class: 'flow-menu-sep', role: 'separator' }) : null,
                  !closed ? menuItem('Drop goal', 'drop', 'is-danger') : null,
                ),
              ),
            ),
          )
        : h(
            'div',
            { class: 'header-row' },
            h('div', { class: 'flow-head-left' }, h('div', { class: 'flow-head-icon' }, svgIcon('memory', 18)), h('h1', { class: 'flow-head-title' }, 'Orchestration Workspace')),
            h('button', { type: 'button', class: 'btn btn-primary btn-small', onClick: () => openOmnibar() }, 'New goal or chat', h('kbd', null, 'Ctrl+K')),
          ),
    );

    // Floating canvas toolbar (top-right of the graph): layout reset and full-screen view.
    regions.flowToolbar.style.display = g ? '' : 'none';
    mount(
      regions.flowToolbar,
      h(
        'div',
        { class: 'flow-toolbar-actions', role: 'toolbar', 'aria-label': 'Diagram tools' },
        h(
          'button',
          {
            type: 'button',
            class: 'flow-tool-btn',
            title: 'Auto layout',
            'aria-label': 'Auto layout',
            disabled: !g,
            onClick: () => {
              if (!g) return;
              syncFlow(buildFlowGraph({ goal: g, detail: d, approvals: st.approvals, expanded: st.flowExpanded }), true);
              toast('Layout reset');
            },
          },
          svgIcon('account_tree', 14),
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'flow-tool-btn',
            title: 'Expand diagram',
            'aria-label': 'Expand Diagram',
            disabled: !g,
            onClick: () => regions.flowHost.querySelector?.('[data-flow-expand="true"]')?.click?.(),
          },
          svgIcon('open_in_full', 14),
        ),
      ),
    );

    const hasQuickItems = Boolean(g && (goalApprovals.length > 0 || dGates.length > 0 || dPlans.length > 0));
    mount(
      regions.flowQuickBar,
      hasQuickItems
        ? h(
            'div',
            { class: 'flow-quick-bar' },
            ...goalApprovals.slice(0, 2).map((a) =>
              h(
                'div',
                { class: 'flow-quick-item' },
                h('span', { class: 'flow-quick-label' }, `⚠ ${a.tool ?? 'Approval'}:`),
                h('span', { class: 'flow-quick-text' }, a.summary || JSON.stringify(a.input ?? {}).slice(0, 120)),
                h('button', { type: 'button', class: 'btn btn-small btn-ok', onClick: () => void answer(a, true, false) }, 'Allow'),
                h('button', { type: 'button', class: 'btn btn-small', onClick: () => void answer(a, true, true) }, 'Allow session'),
                h('button', { type: 'button', class: 'btn btn-small btn-danger', onClick: () => void answer(a, false, false) }, 'Deny'),
              ),
            ),
            ...dGates.slice(0, 2).map((gate) =>
              h(
                'div',
                { class: 'flow-quick-item' },
                h('span', { class: 'flow-quick-label' }, 'Gate:'),
                h('span', { class: 'flow-quick-text' }, gate.text || `Gate #${gate.id}`),
                h('button', { type: 'button', class: 'btn btn-small', onClick: () => openGateModalFor(gate) }, 'Review Gate'),
              ),
            ),
            ...dPlans.slice(0, 1).map((plan) =>
              h(
                'div',
                { class: 'flow-quick-item' },
                h('span', { class: 'flow-quick-label' }, 'Batch Plan:'),
                h('span', { class: 'flow-quick-text' }, plan.title || `${(plan.tasks ?? []).length} tasks ready`),
                h('button', { type: 'button', class: 'btn btn-small btn-primary', onClick: () => openPlanForReview(plan, g.id) }, 'Review & Launch'),
              ),
            ),
          )
        : h('div', null),
    );

    if (!g) {
      regions.flowHost.style.display = 'none';
      mount(
        regions.flowEmpty,
        h(
          'div',
          { class: 'empty big-empty' },
          h('img', { class: 'empty-brand-logo', src: './icons/logo.svg', alt: 'Relie', width: 64, height: 64 }),
          h('h2', null, 'Pick a goal'),
          h('p', null, 'Choose a goal on the left, Ctrl+P to jump, or Ctrl+K to start a new goal or chat. Pin core goals with ★ so they stay on top as MAIN.'),
          h('button', { type: 'button', class: 'btn btn-primary', onClick: () => openOmnibar() }, 'New goal or chat', h('kbd', null, 'Ctrl+K')),
        ),
      );
      return;
    }

    regions.flowHost.style.display = 'flex';
    mount(regions.flowEmpty, h('div', null));
    const graph = buildFlowGraph({ goal: g, detail: d, approvals: st.approvals, expanded: st.flowExpanded });
    syncFlow(graph, forceFlow);
  };

  // ---------- right panel: outputs & activity ----------
  const renderRight = (st) => {
    const g = currentGoal();
    const d = g && st.goalDetail?.goal?.id === g.id ? st.goalDetail : null;

    mount(
      regions.rightHead,
      h(
        'div',
        { class: 'side-out-head-row' },
        h(
          'div',
          null,
          h('span', { class: 'side-out-kicker' }, 'GENERATED OUTPUTS & ARTIFACTS'),
          h('h2', { class: 'side-out-title' }, 'Outputs & Activity'),
        ),
        h('button', { type: 'button', class: 'side-out-collapse', title: 'Hide panel (Ctrl+.)', 'aria-label': 'Hide outputs panel', onClick: toggleRightPanel }, '»'),
      ),
    );

    if (!g) {
      mount(regions.rightOutputs, h('div', { class: 'empty' }, 'Select a goal to inspect outputs, sessions, and notes.'));
      mount(regions.rightActivity, h('div', null));
      return;
    }

    const batches = d?.batches ?? [];
    const sessions = d?.sessions ?? [];
    const notes = d?.notes ?? [];
    const totalNotes = d?.totalNotes ?? notes.length;
    const specGoal = d?.goal?.id === g.id ? { ...g, ...d.goal } : g;
    const editingContext = st.editingContextGoalId === g.id;
    const editingSpec = st.editingSpecGoalId === g.id;
    const visibleNotes = st.showAllNotes ? notes : notes.slice(0, 4);
    const activityItems = buildActivityStream({ detail: d, approvals: st.approvals, output: st.output });
    const goalSessionIds = new Set(sessions.map((s) => s.id));
    const goalApprovals = (st.approvals ?? []).filter((a) => !a.sessionId || goalSessionIds.has(a.sessionId));
    const approvalSessions = new Set(goalApprovals.map((a) => a.sessionId ?? a.session));
    const { percent: progress, basis: progressBasis } = describeGoalProgress(g, d);

    const activeEl = doc?.activeElement;
    const savedFocus = rightPersistentInputs.includes(activeEl)
      ? { el: activeEl, start: activeEl.selectionStart, end: activeEl.selectionEnd }
      : null;

    mount(
      regions.rightOutputs,
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        h(
          'section',
          { class: 'side-out-card side-out-status' },
          h('div', { class: 'goal-progress' },
            h('div', { class: 'goal-progress-head' },
              h('span', { class: 'goal-progress-label' }, 'Status & Progress'),
              goalStatusChip(g),
            ),
            h('div', { class: 'goal-progress-track', role: 'progressbar', 'aria-valuenow': String(progress), 'aria-valuemin': '0', 'aria-valuemax': '100' },
              h('div', { class: 'goal-progress-fill', style: { width: `${progress}%` } }),
            ),
            h('div', { class: 'side-out-progress-meta' },
              h('span', { class: 'faint', title: 'What the percentage is measured on' }, `${progress}% complete${progressBasis ? ` · ${progressBasis}` : ''}`),
              g.liveSessions > 0 ? h('span', { class: 'chip chip-run' }, `${g.liveSessions} live`) : null,
              g.autopilot ? h('span', { class: 'chip' }, 'auto') : null,
            ),
          ),
        ),
        // Wait for the detail so a goal with a loop never flashes the attach picker.
        d && (d.loop || !isClosed(g.status))
          ? renderLoopPanel(
              h,
              // Closed goals keep their ledger visible, with the controls disabled.
              {
                loop: d.loop,
                loops: st.loops,
                busy: st.loopBusy,
                closed: isClosed(g.status),
                activity: describeLoopActivity({ goal: g, detail: d, worker: st.worker, resuming: isResuming(g.id) }),
                resuming: isResuming(g.id),
              },
              {
                onAttach: (templateId) => void setGoalLoop(g, templateId),
                onDetach: () => confirmDetachLoop(g, d.loop),
                onPause: () => void goalAction('pause', g),
                onReviewPause: () => openPauseReviewModalFor(g, d),
                onResume: () => openPauseReviewModalFor(g, d),
                onComplete: () => void goalAction('done', g),
                onOpenSession: openSession,
                onOpenBatch: (id) => openBatchModalFor({ batch: batches.find((b) => b.id === id) ?? { id } }),
                onManageLoops: () => openConfigModalFor('loops'),
              },
            )
          : null,
        goalApprovals.length
          ? h(
              'section',
              { class: ['side-out-card', 'side-out-needs', 'needs-attention'] },
              h('div', { class: 'card-title' }, `⚠ Needs you (${goalApprovals.length})`),
              ...goalApprovals.map((a) => {
                const sid = a.sessionId ?? a.session;
                const owner = sessions.find((s) => s.id === sid);
                return renderApprovalCard(h, a, {
                  className: 'side-out-approval',
                  sessionLabel: owner ? sessionTitle(owner) : sid ? String(sid).slice(0, 13) : '',
                  onAnswer: (ap, allow, always) => void answer(ap, allow, always),
                  onOpen: sid ? () => openChatModalForSession(sid) : undefined,
                });
              }),
            )
          : null,
        // A goal with a loop shows its pause in the Loop card; this banner is for loop-less goals.
        d?.blockedReason && !d.loop
          ? h(
              'div',
              { class: 'banner banner-wait' },
              h('strong', null, '◐ Paused: '),
              d.blockedReason,
              d.pending ? h('div', { class: 'banner-sub' }, `Pending ${d.pending.kind}: ${String(d.pending.text ?? '').slice(0, 160)}`) : null,
              h('div', null, h('button', { type: 'button', class: 'btn btn-small btn-primary', onClick: () => openPauseReviewModalFor(g, d) }, 'Resume…', h('kbd', null, 'u'))),
            )
          : null,
        batches.length
          ? h(
              'section',
              { class: 'side-out-list' },
              h('h3', { class: 'side-out-section-title' }, `Batch Outputs (${batches.length})`),
              ...batches.slice(0, 6).map((b) => {
                const tasks = b.tasks ?? [];
                const done = tasks.filter((t) => DONE_STATUSES.has(String(t.status ?? '').toLowerCase())).length;
                const toneCls = isRunning(b.status) ? '' : DONE_STATUSES.has(String(b.status ?? '').toLowerCase()) ? 'is-cyan' : 'is-amber';
                return h(
                  'div',
                  {
                    class: 'side-out-item is-clickable',
                    onClick: () => openBatchModalFor({ batch: b }),
                  },
                  h(
                    'div',
                    { class: 'side-out-item-main' },
                    h('div', { class: ['side-out-item-icon', toneCls] }, svgIcon('layers', 15)),
                    h(
                      'div',
                      { class: 'side-out-item-text' },
                      h('span', { class: 'side-out-item-title' }, `#${b.id} ${b.title || 'Work Batch'}`),
                      h(
                        'span',
                        { class: 'side-out-item-sub' },
                        `${statusLabel(b.status)}${tasks.length ? ` • ${done}/${tasks.length} tasks` : ''}${b.integrationBranch ? ` • ${b.integrationBranch}` : ''}`,
                      ),
                    ),
                  ),
                  h('span', { class: 'btn btn-small' }, 'Inspect'),
                );
              }),
            )
          : null,
        h(
          'section',
          { class: 'side-out-list' },
          h('h3', { class: 'side-out-section-title' }, `Sessions (${sessions.length})`),
          ...(sessions.length
            ? sessions.slice(0, 6).map((s) => {
                const needsYou = approvalSessions.has(s.id);
                const tone = needsYou ? 'amber' : isRunning(s.status) ? 'azure' : DONE_STATUSES.has(String(s.status ?? '').toLowerCase()) ? 'emerald' : 'muted';
                return h(
                  'div',
                  {
                    class: ['side-out-item', 'side-out-session', `is-tone-${tone}`, 'is-clickable', needsYou ? 'needs-attention' : ''],
                    onClick: () => openChatModalForSession(s.id),
                  },
                  h(
                    'div',
                    { class: 'side-out-item-main' },
                    h('div', { class: ['side-out-item-icon', s.parentId ? 'is-violet' : isRunning(s.status) ? '' : 'is-emerald'] }, svgIcon('chat', 15)),
                    h(
                      'div',
                      { class: 'side-out-item-text' },
                      h('span', { class: 'side-out-item-title' }, sessionTitle(s)),
                      h(
                        'span',
                        { class: 'side-out-item-sub' },
                        `${statusText(s.status, s.updatedAt, { backgroundAgents: s.backgroundAgents, backgroundCommands: s.backgroundCommands })}${s.model || s.engine ? ` • ${s.model || s.engine}` : ''}${needsYou ? ' • needs you' : ''}`,
                      ),
                    ),
                  ),
                  h('span', { class: 'btn btn-small' }, needsYou ? 'Reply' : 'Chat'),
                );
              })
            : [h('div', { class: 'empty' }, 'No sessions yet. Press n to start one.')]),
        ),
        h(
          'article',
          { class: 'side-out-card side-out-refs' },
          h(
            'div',
            { class: 'side-out-card-head' },
            h('div', { class: 'card-title' }, 'References & Release'),
            !editingContext
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-small',
                    disabled: st.savingGoalField,
                    onClick: () => {
                      contextInput.value = specGoal.context ?? '';
                      store.setState({ editingContextGoalId: g.id });
                      setTimeout(() => contextInput.focus?.(), 0);
                    },
                  },
                  String(specGoal.context ?? '').trim() ? 'Edit' : 'Add',
                )
              : null,
          ),
          editingContext
            ? h(
                'div',
                { class: 'side-out-editor' },
                contextInput,
                h(
                  'div',
                  { class: 'side-out-editor-actions' },
                  h('button', { type: 'button', class: 'btn btn-small btn-primary', disabled: st.savingGoalField, onClick: () => void saveGoalContext(g) }, st.savingGoalField ? 'Saving…' : 'Save'),
                  h('button', { type: 'button', class: 'btn btn-small', disabled: st.savingGoalField, onClick: () => store.setState({ editingContextGoalId: null }) }, 'Cancel'),
                  h('span', { class: 'faint' }, 'Markdown & links supported · Ctrl+Enter'),
                ),
              )
            : String(specGoal.context ?? '').trim()
              ? h('div', { class: 'md side-out-refs-body', html: renderMarkdown(specGoal.context) })
              : h('div', { class: 'faint' }, 'No references or release links yet — add QA links, build URLs, or release notes.'),
        ),
        h(
          'article',
          { class: 'side-out-card side-out-spec' },
          h(
            'div',
            { class: 'side-out-card-head' },
            h('div', { class: 'card-title' }, 'Goal Spec & Notes'),
            !editingSpec
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-small',
                    disabled: st.savingGoalField,
                    onClick: () => {
                      specDoneInput.value = specGoal.doneWhen ?? '';
                      specRulesInput.value = specGoal.rules ?? '';
                      store.setState({ editingSpecGoalId: g.id });
                      setTimeout(() => specDoneInput.focus?.(), 0);
                    },
                  },
                  'Edit spec',
                )
              : null,
          ),
          editingSpec
            ? h(
                'div',
                { class: 'side-out-editor' },
                h('label', { class: 'side-out-editor-label' }, 'Done when'),
                specDoneInput,
                h('label', { class: 'side-out-editor-label' }, 'Rules'),
                specRulesInput,
                h(
                  'div',
                  { class: 'side-out-editor-actions' },
                  h('button', { type: 'button', class: 'btn btn-small btn-primary', disabled: st.savingGoalField, onClick: () => void saveGoalSpec(g) }, st.savingGoalField ? 'Saving…' : 'Save'),
                  h('button', { type: 'button', class: 'btn btn-small', disabled: st.savingGoalField, onClick: () => store.setState({ editingSpecGoalId: null }) }, 'Cancel'),
                ),
              )
            : h(
                'div',
                { class: 'side-out-spec-body' },
                h('div', { class: 'md', html: renderMarkdown(specGoal.doneWhen || '_Done criteria not set._') }),
                specGoal.rules ? h('div', { class: 'md', html: renderMarkdown(`**Rules:** ${specGoal.rules}`) }) : null,
              ),
          h(
            'div',
            { class: 'side-out-note-form' },
            noteInput,
            h('button', { type: 'button', class: 'btn btn-small btn-primary', onClick: () => void addGoalNote(noteInput.value) }, 'Add'),
          ),
          ...visibleNotes.map((n) => {
            const editingThisNote = n.id != null && st.editingNoteId === n.id;
            return h(
              'div',
              { class: 'side-out-note' },
              h(
                'div',
                { class: 'side-out-note-head' },
                h('span', { class: 'faint' }, elapsedLabel(n.at, { ago: true })),
                n.id != null && !editingThisNote
                  ? h(
                      'div',
                      { class: 'side-out-note-actions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          class: 'side-out-note-btn',
                          disabled: st.savingGoalField,
                          onClick: () => {
                            noteEditInput.value = n.text ?? '';
                            store.setState({ editingNoteId: n.id });
                            setTimeout(() => noteEditInput.focus?.(), 0);
                          },
                        },
                        'Edit',
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          class: 'side-out-note-btn is-danger',
                          disabled: st.savingGoalField,
                          onClick: () => confirmDeleteNote(g, n),
                        },
                        'Delete',
                      ),
                    )
                  : null,
              ),
              editingThisNote
                ? h(
                    'div',
                    { class: 'side-out-editor' },
                    noteEditInput,
                    h(
                      'div',
                      { class: 'side-out-editor-actions' },
                      h('button', { type: 'button', class: 'btn btn-small btn-primary', disabled: st.savingGoalField, onClick: () => void saveEditedNote(g, n.id) }, st.savingGoalField ? 'Saving…' : 'Save'),
                      h('button', { type: 'button', class: 'btn btn-small', disabled: st.savingGoalField, onClick: () => store.setState({ editingNoteId: null }) }, 'Cancel'),
                    ),
                  )
                : h('div', { class: 'md side-out-note-body', html: renderMarkdown(String(n.text ?? '')) }),
            );
          }),
          notes.length > 4
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'side-out-note-toggle',
                  onClick: () => store.setState({ showAllNotes: !st.showAllNotes }),
                },
                st.showAllNotes
                  ? 'Show fewer notes'
                  : `Show all ${notes.length} notes${totalNotes > notes.length ? ` (${totalNotes} total)` : ''}`,
              )
            : null,
        ),
      ),
    );

    if (savedFocus?.el?.parentNode && doc?.activeElement !== savedFocus.el) {
      savedFocus.el.focus?.();
      if (typeof savedFocus.start === 'number' && typeof savedFocus.end === 'number') {
        savedFocus.el.setSelectionRange?.(savedFocus.start, savedFocus.end);
      }
    }

    mount(
      regions.rightActivity,
      h(
        'section',
        { class: 'activity' },
        h('h3', { class: 'activity-title' }, 'Live Activity Stream'),
        activityItems.length
          ? h(
              'ul',
              { class: 'activity-list' },
              ...activityItems.map((it) =>
                h(
                  'li',
                  { class: 'activity-item' },
                  h('span', { class: ['activity-dot', it.tone !== 'emerald' ? `is-${it.tone}` : ''], 'aria-hidden': 'true' }),
                  h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, it.text),
                  it.time ? h('span', { class: 'activity-time' }, it.time) : null,
                ),
              ),
            )
          : h('div', { class: 'faint' }, 'Waiting for activity events…'),
      ),
    );
  };

  // ---------- palette (Ctrl+P) ----------
  const openPalette = () => store.setState({ paletteOpen: true, paletteQuery: '', paletteIndex: 0 });
  const choose = (it) => (it.kind === 'session' ? openSession(it.id) : selectGoal(it.id, { focus: 'right' }));

  const paletteInput = h('input', {
    class: 'palette-input',
    placeholder: 'Jump to a goal or session…   ↑/↓ select · Enter open · Esc close',
    onInput: (e) => store.setState({ paletteQuery: e.target.value, paletteIndex: 0 }),
    onKeydown: (e) => {
      const cur = store.getState();
      const list = paletteItems(cur, cur.paletteQuery);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        store.setState({ paletteIndex: Math.min(cur.paletteIndex + 1, list.length - 1) });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        store.setState({ paletteIndex: Math.max(cur.paletteIndex - 1, 0) });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (list[cur.paletteIndex]) choose(list[cur.paletteIndex]);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        store.setState({ paletteOpen: false });
      }
    },
  });
  const paletteList = h('div', { class: 'palette-list' });
  const paletteOverlay = h('div', { class: 'palette-overlay', style: { display: 'none' } }, h('div', { class: 'palette-dialog', role: 'dialog' }, paletteInput, paletteList));
  paletteOverlay.addEventListener?.('mousedown', (e) => {
    if (e.target === paletteOverlay) store.setState({ paletteOpen: false });
  });
  mount(regions.palette, paletteOverlay);

  let paletteWasOpen = false;
  const renderPalette = (st) => {
    paletteOverlay.style.display = st.paletteOpen ? '' : 'none';
    if (!st.paletteOpen) {
      paletteWasOpen = false;
      return;
    }
    if (!paletteWasOpen) {
      paletteWasOpen = true;
      paletteInput.value = st.paletteQuery ?? '';
      setTimeout(() => paletteInput.focus?.(), 0);
    }
    const items = paletteItems(st, st.paletteQuery);
    mount(
      paletteList,
      h(
        'div',
        null,
        items.length === 0 ? h('div', { class: 'empty' }, 'No matches') : null,
        ...items.map((it, i) =>
          h(
            'button',
            {
              type: 'button',
              tabindex: -1,
              class: ['list-item', i === st.paletteIndex ? 'is-active' : ''],
              onMousedown: (e) => e.preventDefault(),
              onClick: () => choose(it),
            },
            h('span', { class: 'li-title' }, `${it.kind === 'goal' ? '◎' : '○'} ${it.label}`),
            h('span', { class: 'badge' }, `${it.kind} · ${it.hint ?? ''}`),
          ),
        ),
      ),
    );
  };

  // ---------- render loop ----------
  const memo = {};
  const changed = (key, ...deps) => {
    const sig = JSON.stringify(deps);
    if (memo[key] === sig) return false;
    memo[key] = sig;
    return true;
  };

  let hasConnectedOnce = false;
  let wasConnected = false;

  const render = () => {
    const st = store.getState();
    if (st.connected && !wasConnected) {
      if (hasConnectedOnce) {
        void loadSnapshot();
        void loadGoal();
      }
      hasConnectedOnce = true;
    }
    wasConnected = Boolean(st.connected);
    doc?.documentElement?.setAttribute?.('data-theme', st.theme);
    const activeGoalObj = (st.goals ?? []).find((g) => g.id === st.selectedGoalId) ?? null;

    if (changed('header', st.connected, st.error, st.leftOpen, st.rightOpen, st.theme, st.approvals, st.goals, st.sessions, st.selectedGoalId)) {
      renderHeader(st);
    }
    if (changed('left', st.goals, st.projects, st.collapsed, st.sessions, st.pins, st.unseen, st.approvals, st.filters, st.leftMode, st.selectedGoalId, st.selectedSessionId, st.leftOpen, st.focus, st.goalDetail)) {
      renderLeft(st);
    }
    shell.classList?.toggle('right-closed', !st.rightOpen);
    if (changed('center', st.selectedGoalId, st.goalDetail, st.approvals, activeGoalObj, st.flowExpanded, st.worker, st.resuming)) {
      renderCenter(st);
    }
    if (changed('right', st.selectedGoalId, st.goalDetail, st.approvals, st.output, activeGoalObj, st.loops, st.loopBusy, st.worker, st.resuming, st.editingContextGoalId, st.editingSpecGoalId, st.editingNoteId, st.showAllNotes, st.savingGoalField)) {
      renderRight(st);
    }
    if (changed('omni', st.omniOpen, st.draft, st.models, st.loops, st.completionSources, st.omniSending, st.omniError, st.omniMatchIndex, st.omniOpen ? st.goals : null, st.omniOpen ? st.projects : null, st.selectedGoalId)) {
      omnibar.render({
        open: st.omniOpen,
        draft: st.draft,
        goals: st.goals,
        projects: knownProjects(st),
        models: st.models,
        loops: st.loops,
        completionSources: st.completionSources ?? { slash: [], at: [] },
        matches: omniMatches(st),
        matchIndex: st.omniMatchIndex,
        sending: st.omniSending,
        error: st.omniError,
        selectedGoalId: st.selectedGoalId,
      });
    }
    if (changed('palette', st.paletteOpen, st.paletteQuery, st.paletteIndex)) renderPalette(st);
    if (changed('toast', st.toast)) mount(regions.toast, st.toast ? h('div', { class: 'toast' }, st.toast) : h('div', null));
  };
  const unsubscribe = store.subscribe(render);

  // ---------- keyboard ----------
  const moveLeft = (delta) => {
    const st = store.getState();
    const order = leftOrder(st);
    if (!order.length) return;
    const curId = st.leftMode === 'goals' ? st.selectedGoalId : st.selectedSessionId;
    const idx = order.findIndex((x) => x.id === curId);
    const next = order[Math.max(0, Math.min(order.length - 1, (idx < 0 ? -1 : idx) + delta))];
    if (st.leftMode === 'goals') selectGoal(next.id);
    else store.setState({ selectedSessionId: next.id });
  };

  const onKeyDown = (e) => {
    if (goalMenuOpen && e.key === 'Escape') {
      setGoalMenuOpen(false);
      return;
    }
    if (doc?.querySelector?.('.modal-backdrop')) return;
    const st = store.getState();
    const ctrl = e.ctrlKey || e.metaKey;
    const key = String(e.key ?? '');
    const lower = key.toLowerCase();
    if (e.defaultPrevented) return;
    if (ctrl && (lower === 'p' || (lower === 'k' && e.shiftKey))) {
      e.preventDefault();
      if (st.paletteOpen) store.setState({ paletteOpen: false });
      else {
        store.setState({ omniOpen: false });
        openPalette();
      }
      return;
    }
    if (ctrl && lower === 'k') {
      e.preventDefault();
      st.omniOpen ? store.setState({ omniOpen: false }) : openOmnibar();
      return;
    }
    if (ctrl && key === ',') {
      e.preventDefault();
      openConfigModalFor();
      return;
    }
    if (st.omniOpen) return;
    if (ctrl && lower === 'b') {
      e.preventDefault();
      store.setState({ leftOpen: !st.leftOpen });
      return;
    }
    if (ctrl && e.key === '.') {
      e.preventDefault();
      toggleRightPanel();
      return;
    }
    if (ctrl && lower === 'n') {
      e.preventDefault();
      openOmnibar(st.focus === 'right' && st.selectedGoalId != null ? { goalId: st.selectedGoalId } : { type: st.draft.type === 'session' ? 'goal' : st.draft.type });
      return;
    }
    if (ctrl && lower === 'r') {
      e.preventDefault();
      void loadSnapshot();
      void loadGoal();
      return;
    }
    if (ctrl && lower === 'g') {
      e.preventDefault();
      if (st.selectedGoalId != null) selectGoal(st.selectedGoalId, { focus: 'right' });
      return;
    }
    if (st.paletteOpen) return;
    if (key === 'Escape') {
      if (isEditableTarget(e.target)) {
        e.target.blur?.();
        return;
      }
      back();
      return;
    }
    if (isEditableTarget(e.target) || ctrl || e.altKey) return;

    if (key === '/') {
      e.preventDefault();
      store.setState({ focus: 'left', leftOpen: true });
      searchInput.focus?.();
      return;
    }
    if (key === 'm') {
      store.setState({ leftMode: st.leftMode === 'goals' ? 'sessions' : 'goals' });
      savePrefs();
      return;
    }
    if (key === 'h' || key === 'ArrowLeft') {
      store.setState({ focus: 'left' });
      return;
    }
    if (key === 'l' || key === 'ArrowRight') {
      store.setState({ focus: 'right' });
      return;
    }

    if (key === 'j' || key === 'ArrowDown') {
      e.preventDefault();
      moveLeft(1);
      return;
    }
    if (key === 'k' || key === 'ArrowUp') {
      e.preventDefault();
      moveLeft(-1);
      return;
    }
    if (key === 'Enter') {
      e.preventDefault();
      if (st.leftMode === 'sessions' && st.selectedSessionId) openSession(st.selectedSessionId);
      else if (st.selectedGoalId != null) selectGoal(st.selectedGoalId, { focus: 'right' });
      return;
    }
    if (st.leftMode === 'goals' && st.selectedGoalId != null) {
      const g = currentGoal();
      const closed = isClosed(g?.status);
      if (key === 'P') return void goalAction('pin');
      if (key === 'n') return openOmnibar({ goalId: st.selectedGoalId });
      if (key === 'a' && !closed) return void goalAction('autopilot');
      if (key === 'u' && !closed) return void goalAction(st.goalDetail?.blockedReason || g?.status === 'blocked' ? 'resume' : 'pause');
      if (key === 'd' && !closed) return void goalAction('done');
      if (key === 'x' && !closed) return void goalAction('drop');
      if (key === 'r' && closed) return void goalAction('reopen');
      if (key === 'g') {
        store.setState((p) => ({ filters: { ...p.filters, grouped: !p.filters.grouped } }));
        savePrefs();
        return;
      }
      if (key === 'p') {
        const opts = projectOptions((st.goals ?? []).filter((x) => x.kind !== 'group'));
        const next = opts[(opts.indexOf(st.filters.project) + 1) % opts.length];
        store.setState((p) => ({ filters: { ...p.filters, project: next } }));
        savePrefs();
        toast(`Project: ${next}`);
        return;
      }
      if (key === 's') {
        const next = GOAL_STATUS_FILTERS[(GOAL_STATUS_FILTERS.indexOf(st.filters.status) + 1) % GOAL_STATUS_FILTERS.length];
        store.setState((p) => ({ filters: { ...p.filters, status: next } }));
        savePrefs();
        toast(`Status: ${next}`);
      }
    }
  };
  win?.addEventListener?.('keydown', onKeyDown);
  doc?.addEventListener?.('pointerdown', onDocPointerDown);

  // ---------- live data ----------
  try {
    const locUrl = new URL(String(win?.location?.href ?? ''), win?.location?.origin || 'http://127.0.0.1');
    if (locUrl.searchParams.has('t')) {
      locUrl.searchParams.delete('t');
      win?.history?.replaceState?.(null, '', `${locUrl.pathname}${locUrl.search}${locUrl.hash}`);
    }
  } catch {
    // ignore in minimal test shims
  }
  store.connect('/api/events');
  let lastGoalActive = null;
  const poll = setInterval(() => {
    const st = store.getState();
    if (st.selectedGoalId != null) {
      const g = (st.goals ?? []).find((x) => x.id === st.selectedGoalId);
      const hasLive = (st.sessions ?? []).some(
        (s) =>
          s.goalId === st.selectedGoalId &&
          (isRunning(s.status) ||
            (Array.isArray(s.backgroundAgents) ? s.backgroundAgents.length : Number(s.backgroundAgents) || 0) > 0),
      );
      const sig = `${g?.lastActiveAt}|${g?.status}|${g?.autopilot}|${hasLive ? Date.now() : ''}`;
      if (g && sig !== lastGoalActive) {
        lastGoalActive = sig;
        void loadGoal();
      }
    }
  }, POLL_MS);
  poll.unref?.();

  render();
  void loadSnapshot().then(() => {
    const hash = win?.location?.hash ?? '';
    const s = /#s=([^&]+)/.exec(hash);
    const g = /#g=(\d+)/.exec(hash);
    if (s) openSession(decodeURIComponent(s[1]));
    else if (g) selectGoal(Number(g[1]));
    else {
      const st = store.getState();
      const first = goalRows(filterGoals(st.goals, st.filters), st.pins, goalTreeOpts(st)).order[0];
      if (first) selectGoal(first.id);
    }
  });

  return () => {
    clearInterval(poll);
    unsubscribe();
    closeActiveModal();
    flowInstance?.destroy?.();
    flowInstance = null;
    win?.removeEventListener?.('keydown', onKeyDown);
    doc?.removeEventListener?.('pointerdown', onDocPointerDown);
    store.disconnect();
  };
}

if (typeof globalThis.document !== 'undefined' && globalThis.document.getElementById?.('app')) {
  createApp({ root: globalThis.document.getElementById('app') });
}
