import { h, mount } from './lib/h.mjs';
import { isEditableTarget } from './lib/keys.mjs';
import { createStore } from './lib/store.mjs';
import { mountFlow } from './components/flow.mjs';
import { openChatModal, openSpawnModal } from './components/chat-modal.mjs';
import { activeStepIndex, renderLoopPanel, stepLabel } from './components/loop-panel.mjs';
import { openConfirmModal, openModal } from './components/modal.mjs';
import { describeLoopActivity } from './lib/loop-activity.mjs';
import { openBatchModal, openGateModal } from './components/batch-modal.mjs';
import { openConfigModal } from './components/config-modal.mjs';
import { createOnboarding } from './components/onboarding.mjs';
import { buildRequest, createOmnibar, loadDraft, saveDraft } from './components/omnibar.mjs';
import { openPauseReviewModal } from './components/pause-review.mjs';
import { buildCompletionSources } from './lib/completions.mjs';
import { icon } from './lib/sidebar-icons.mjs';
import {
  GOAL_STATUS_FILTERS,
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
import { renderHeader as renderHeaderView } from './components/cockpit/header.mjs';
import { renderLeft as renderLeftView } from './components/cockpit/left.mjs';
import { renderRight as renderRightView } from './components/cockpit/right.mjs';
import { renderCenter as renderCenterView } from './components/cockpit/center.mjs';
import { buildActivityStream, buildMilestones, computeGoalProgress, describeGoalProgress, goalTitle, paletteItems, sessionTitle } from './components/cockpit/shared.mjs';
import { createStudyCockpit, STUDY_DEFAULT } from './components/study/cockpit.mjs';
import { isResumePending } from './lib/study-model.mjs';

// Re-exported for callers and tests that import them from main.mjs.
export { paletteItems, describeGoalProgress, computeGoalProgress, buildMilestones, buildActivityStream };

const POLL_MS = 1500;
const loadPrefs = (win) => {
  try {
    return JSON.parse(win?.localStorage?.getItem('relie-web-prefs') ?? '{}') ?? {};
  } catch {
    return {};
  }
};

function normalizeAgentId(value) {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toLowerCase();
  return clean || null;
}

function normalizeSetupWorkspace(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const path = raw.trim();
    return path ? { path, name: '' } : null;
  }
  if (typeof raw === 'object') {
    const path = String(raw.path ?? raw.workspace ?? raw.dir ?? '').trim();
    if (!path) return null;
    const name = String(raw.name ?? raw.label ?? '').trim();
    return { ...raw, path, name };
  }
  return null;
}

function collectRecentWorkspaces(status) {
  const out = [];
  const seen = new Set();
  const push = (item, fallbackName = '') => {
    const ws = normalizeSetupWorkspace(item);
    if (!ws || seen.has(ws.path)) return;
    seen.add(ws.path);
    out.push({ ...ws, name: ws.name || fallbackName });
  };
  if (Array.isArray(status?.recentWorkspaces)) {
    for (const item of status.recentWorkspaces) push(item);
  }
  if (Array.isArray(status?.workspaces)) {
    for (const item of status.workspaces) push(item);
  }
  if (status?.workspace) push(status.workspace, 'Current workspace');
  if (status?.legacyWorkspace) push(status.legacyWorkspace, 'Legacy workspace');
  return out;
}

function adaptAgentEntry(raw, fallbackId = '') {
  if (!raw || typeof raw !== 'object') return raw;
  const rawStatus = String(raw.status ?? '').trim().toLowerCase();
  let status = raw.status;
  let installed = raw.installed;
  let authenticated = raw.authenticated ?? raw.authed;

  if (rawStatus === 'login-required') {
    status = 'needs_auth';
    if (installed === undefined) installed = true;
    if (authenticated === undefined) authenticated = false;
  } else if (rawStatus === 'unknown') {
    status = 'error';
  } else if (rawStatus === 'ready') {
    if (installed === undefined) installed = true;
    if (authenticated === undefined) authenticated = true;
  } else if (rawStatus === 'missing') {
    if (installed === undefined) installed = false;
    if (authenticated === undefined) authenticated = false;
  }

  const id = raw.id ?? raw.engine ?? raw.agent ?? fallbackId;
  const detail = raw.detail ?? raw.message ?? raw.reason ?? raw.summary;
  const hint = raw.hint ?? raw.remediation ?? raw.action;
  const path = raw.path ?? raw.bin ?? (raw.command && /[\\/]/.test(String(raw.command)) ? raw.command : undefined);

  return {
    ...raw,
    ...(id ? { id } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(installed !== undefined ? { installed } : {}),
    ...(authenticated !== undefined ? { authenticated } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(hint !== undefined ? { hint } : {}),
    ...(path !== undefined ? { path } : {}),
  };
}

function adaptSetupAgentsResponse(res) {
  if (!res) return res;
  if (Array.isArray(res)) return res.map((item) => adaptAgentEntry(item));
  if (typeof res !== 'object' || res.ok === false || res.error) return res;
  if (Array.isArray(res.agents)) {
    return { ...res, agents: res.agents.map((item) => adaptAgentEntry(item)) };
  }
  if (Array.isArray(res.list)) {
    return { ...res, agents: res.list.map((item) => adaptAgentEntry(item)) };
  }
  if (res.agents && typeof res.agents === 'object') {
    const mapped = {};
    for (const [k, v] of Object.entries(res.agents)) {
      mapped[k] = adaptAgentEntry(v, k);
    }
    return { ...res, agents: mapped };
  }
  return res;
}

/**
 * @param {object} opts
 * @param {'study'|'classic'} [opts.defaultLayout] layout when the user has no saved preference:
 *   `study` = the Relie-Study cockpit (components/study), `classic` = the 3-column workspace.
 */
export function createApp({ root, store = createStore(), doc = globalThis.document, win = globalThis.window, defaultLayout = 'classic' } = {}) {
  const prefs = loadPrefs(win);
  const readSavedDraftEngine = () => {
    try {
      const raw = JSON.parse(win?.localStorage?.getItem('relie-web-omnibar') ?? 'null');
      return normalizeAgentId(raw?.engine);
    } catch {
      return null;
    }
  };
  const initialDefaultAgent = normalizeAgentId(prefs.defaultAgent);
  const initialDraft = loadDraft(win?.localStorage);
  if (initialDefaultAgent && !readSavedDraftEngine()) {
    initialDraft.engine = initialDefaultAgent;
  }
  store.setState({
    layout: prefs.layout === 'study' || prefs.layout === 'classic' ? prefs.layout : defaultLayout,
    studyCompact: Boolean(prefs.studyCompact),
    study: { ...STUDY_DEFAULT },
    leftMode: prefs.leftMode ?? 'goals',
    leftOpen: false,
    rightOpen: prefs.rightOpen ?? false,
    flowExpanded: {},
    focus: 'left',
    filters: { project: 'all', status: 'active', grouped: true, query: '', ...(prefs.filters ?? {}) },
    collapsed: Array.isArray(prefs.collapsed) ? prefs.collapsed : [],
    pins: [],
    unseen: [],
    goalDetail: null,
    goalLoading: false,
    editingContextGoalId: null,
    editingSpecGoalId: null,
    editingNoteId: null,
    showAllNotes: false,
    savingGoalField: false,
    defaultAgent: initialDefaultAgent,
    draft: initialDraft,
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
      JSON.stringify({
        leftMode: st.leftMode,
        filters: { ...st.filters, query: '' },
        collapsed: st.collapsed ?? [],
        theme: st.theme,
        rightOpen: st.rightOpen,
        layout: st.layout,
        studyCompact: st.studyCompact,
        defaultAgent: st.defaultAgent ?? null,
      }),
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

  let goalRequest = 0;
  const loadGoal = async () => {
    const id = store.getState().selectedGoalId;
    if (id == null) return;
    const request = ++goalRequest;
    const current = () => request === goalRequest && store.getState().selectedGoalId === id;
    try {
      const detail = await store.fetchJson(`/api/goals/${id}/detail`);
      if (!current()) return;
      const resuming = store.getState().resuming ?? {};
      const stillPaused = Boolean(detail?.loop?.state?.paused) || detail?.goal?.status === 'blocked';
      const patch = { goalDetail: detail, goalLoading: false };
      if (resuming[id] != null && !stillPaused) {
        const { [id]: _done, ...rest } = resuming;
        patch.resuming = rest;
      }
      store.setState(patch);
      // The attach picker needs the templates.
      if (!detail?.loop && !store.getState().loops) void loadLoops();
    } catch (err) {
      if (current()) store.setState({ goalLoading: false, error: err.message });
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
      const projects = projectsRes?.projects ?? (Array.isArray(projectsRes) ? projectsRes : null);
      store.setState({
        // The snapshot only carries active goals, so the composer's project picker and the goal tree's
        // categories need the registered projects from here. Keep the last list if the fetch failed.
        ...(projects ? { projects } : {}),
        completionSources: buildCompletionSources({
          skills: skillsRes?.skills ?? (Array.isArray(skillsRes) ? skillsRes : []),
          links: linksRes?.links ?? (Array.isArray(linksRes) ? linksRes : []),
          plugins: pluginsRes?.plugins ?? (Array.isArray(pluginsRes) ? pluginsRes : []),
          projects: projects ?? [],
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
    const goalId = goal?.id ?? detail?.goal?.id ?? pauseData?.goalId ?? null;
    const resuming = Boolean(goal && isResumePending(goal, { detail, resuming: isResuming(goal.id) }));
    if (resuming) {
      const ra = loop?.state?.resumeAfter;
      const hasAnswer = Boolean((ra && typeof ra === 'object' && ra.sessionId) || goal?.attention?.kind === 'resuming' || detail?.pause?.resumeAfter);
      return {
        goalId,
        goalTitle: goal ? goalTitle(goal) : '',
        loopName: loop?.name ?? '',
        reason: hasAnswer ? 'Processing your answer; the loop resumes when the reply finishes.' : 'Starting the next step…',
        sessionId: ra?.sessionId ?? goal?.attention?.sessionId ?? detail?.pause?.sessionId ?? null,
        summary: hasAnswer ? 'Agent operating…' : 'Resuming loop…',
        questions: [],
        paused: true,
        resuming: true,
        hasAnswer,
      };
    }
    const loopPaused = Boolean(loop?.state?.paused) && loop?.state?.lastDecision !== 'done';
    const blocked = Boolean(detail?.blockedReason && !loopPaused);
    const raw = pauseData?.pause && typeof pauseData.pause === 'object' ? pauseData.pause : pauseData;
    if (raw && typeof raw === 'object' && raw.paused === false && !blocked) return null;
    const dataPaused =
      raw &&
      typeof raw === 'object' &&
      Boolean(
        raw.paused === true ||
          raw.reason ||
          raw.pauseReason ||
          (Array.isArray(raw.questions) && raw.questions.length > 0),
      );
    if (!loopPaused && !dataPaused && !blocked) return null;
    const questions = Array.isArray(raw?.questions)
      ? raw.questions
      : Array.isArray(detail?.pause?.questions)
        ? detail.pause.questions
        : [];
    return {
      ...(raw ?? {}),
      goalId,
      goalTitle: goal ? goalTitle(goal) : (raw?.goalTitle ?? ''),
      loopName: loop?.name ?? raw?.loopName ?? '',
      reason: raw?.reason ?? raw?.pauseReason ?? detail?.pause?.reason ?? loop?.state?.pauseReason ?? detail?.blockedReason ?? '',
      sessionId: raw?.sessionId ?? detail?.pause?.sessionId ?? loop?.coordinatorSessionId ?? loop?.state?.sessionId ?? null,
      summary: raw?.summary ?? raw?.questionsSummary ?? detail?.pause?.summary ?? '',
      questions,
      followUp: Array.isArray(raw?.followUp) ? raw.followUp : [],
      paused: true,
      blocked,
      onReview: () => {
        const cur = store.getState();
        const latestGoal =
          goalId != null
            ? ((cur.goals ?? []).find((g) => g.id === goalId) ??
                (cur.goalDetail?.goal?.id === goalId ? cur.goalDetail.goal : goal))
            : goal;
        const latestDetail = goalId != null && cur.goalDetail?.goal?.id === goalId ? cur.goalDetail : detail;
        openPauseReviewModalFor(latestGoal, latestDetail);
      },
    };
  };

  // All entry points (including spawn, outputs, batch and deep links) use the active layout.
  const openChatModalForSession = (id) => openSession(id);
  const mountSessionChat = (sessionId, panel = null) => {
    const st = store.getState();
    const sess =
      (st.sessions ?? []).find((x) => x.id === sessionId) ??
      st.goalDetail?.sessions?.find((x) => x.id === sessionId);
    const goalId =
      sess?.goalId ??
      (st.goalDetail?.sessions?.some((x) => x.id === sessionId) ? st.goalDetail?.goal?.id : null);
    const resolveGoal = (snapshot) => {
      const g =
        goalId != null
          ? ((snapshot.goals ?? []).find((x) => x.id === goalId) ??
              (snapshot.goalDetail?.goal?.id === goalId ? snapshot.goalDetail.goal : null))
          : null;
      const d = goalId != null && snapshot.goalDetail?.goal?.id === goalId ? snapshot.goalDetail : null;
      return { goalObj: g, detail: d };
    };
    const { goalObj, detail } = resolveGoal(st);
    const initialPauseContext = buildPauseContextForSession(goalObj, detail);
    let fetchedPauseData = null;
    let unsubPause = null;

    if (!panel) store.setState({ selectedSessionId: sessionId, paletteOpen: false });
    void call(`/api/sessions/${encodeURIComponent(sessionId)}/seen`).catch(() => {});
    const modal = openChatModal({
      sessionId,
      panel,
      // Recorded kit worlds have session summaries but may omit the transcript endpoint.
      // Keep real transport errors visible and never invent turns or action outcomes.
      fetchJson: !panel ? store.fetchJson : async (path, opts) => {
        try { return await store.fetchJson(path, opts); }
        catch (err) {
          if (opts?.method || !err.message.startsWith('not recorded in world "') ||
              path !== `/api/sessions/${encodeURIComponent(sessionId)}`) throw err;
          const snapshot = store.getState();
          const session = snapshot.sessions.find((s) => s.id === sessionId) ?? sess;
          if (!session) throw err;
          return { session, approvals: snapshot.approvals, turns: [
            session.firstPrompt && { role: 'user', text: session.firstPrompt, time: session.createdAt },
            session.last && { role: 'assistant', text: session.last, time: session.updatedAt },
          ].filter(Boolean) };
        }
      },
      completionSources: panel ? st.completionSources : null,
      pauseContext: initialPauseContext,
      pollMs: POLL_MS,
      doc,
      onSend: async (prompt) => {
        await call(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, { prompt });
        // Refresh the conversation immediately, in parallel with the surrounding workspace.
        void Promise.all([loadSnapshot(), loadGoal()]);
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
        unsubPause?.();
        unsubPause = null;
        if (!panel) {
          if (activeModal === modal) activeModal = null;
          void loadSnapshot();
          void loadGoal();
        }
      },
    });
    if (!panel) activeModal = modal;
    if (goalId != null) {
      let fetchingPause = false;
      const syncPause = (snapshot) => {
        if (modal.isClosed()) return;
        const { goalObj: g, detail: d } = resolveGoal(snapshot);
        if (d?.loop && !d.loop.state?.paused) fetchedPauseData = null;
        const nextCtx = buildPauseContextForSession(g, d, fetchedPauseData);
        modal.setPauseContext?.(nextCtx);
        if (nextCtx && !nextCtx.resuming && !fetchedPauseData && !fetchingPause && !isClosed(g?.status)) {
          fetchingPause = true;
          void store
            .fetchJson(`/api/goals/${goalId}/pause`)
            .then((res) => {
              fetchingPause = false;
              if (modal.isClosed()) return;
              fetchedPauseData = res?.paused === false ? null : res;
              const cur = resolveGoal(store.getState());
              modal.setPauseContext?.(buildPauseContextForSession(cur.goalObj, cur.detail, fetchedPauseData));
            })
            .catch(() => { fetchingPause = false; });
        }
      };
      unsubPause = store.subscribe(syncPause);
      if ((initialPauseContext || !detail) && !isClosed(goalObj?.status)) {
        fetchingPause = true;
        void store
          .fetchJson(`/api/goals/${goalId}/pause`)
          .then((res) => {
            fetchingPause = false;
            if (modal.isClosed()) return;
            fetchedPauseData = res?.paused === false ? null : res;
            const cur = resolveGoal(store.getState());
            modal.setPauseContext?.(buildPauseContextForSession(cur.goalObj, cur.detail, fetchedPauseData));
          })
          .catch(() => { fetchingPause = false; });
      }
    }
    return modal;
  };

  // In the Study layout, batch controls, plan review, gates, pause review and the loop open as a sheet
  // inside the workspace (like the inline chat) instead of a floating modal. Same components, same handlers.
  const sheetModal = () => (store.getState().layout === 'study'
    ? (opts) => openModal({ ...opts, container: study.sheet, inline: true })
    : undefined);

  let loopSheet = null;
  const renderLoopSheet = () => {
    if (!loopSheet || loopSheet.modal.isClosed()) return;
    const st = store.getState();
    const g = currentGoal();
    if (!g || g.id !== loopSheet.goalId) return closeActiveModal();
    const d = st.goalDetail?.goal?.id === g.id ? st.goalDetail : null;
    const { modal } = loopSheet;
    const body = modal.bodyEl;
    const reader = loopSheet.reader;
    if (reader && d?.loop && reader.stage >= 0) {
      reader.key = d.loop.ledger?.filter((s) => !s.retired)[reader.stage]?.key;
      reader.stage = -1;
    }
    const activity = describeLoopActivity({ goal: g, detail: d, worker: st.worker, resuming: isResuming(g.id) });
    const sessions = new Map((d?.sessions ?? []).map((s) => [String(s.id), sessionTitle(s)]));
    // Polling should leave an open instruction, scroll position and keyboard focus intact.
    const signature = JSON.stringify([goalTitle(g), g.status, d?.loop, Boolean(d), d?.loop ? null : st.loops,
      st.loopBusy, activity, isResuming(g.id), reader?.key, [...sessions]]);
    if (loopSheet.signature === signature) return;
    loopSheet.signature = signature;
    const outline = body.querySelector('.sl-outline');
    const detail = body.querySelector('.sl-detail');
    const prompt = body.querySelector('.sl-prompt');
    const focus = doc.activeElement;
    const outlineTop = outline?.scrollTop ?? 0, detailTop = detail?.scrollTop ?? 0;
    loopSheet.modal.setTitle(d?.loop?.name || (d ? 'No loop attached' : 'Loop'));
    loopSheet.modal.setSubtitle(`Goal #${g.id} · ${goalTitle(g)}`);
    loopSheet.modal.setBody(d
      ? renderLoopPanel(h, {
        loop: d.loop,
        loops: st.loops,
        busy: st.loopBusy,
        closed: isClosed(g.status),
        activity, reader,
        resuming: isResuming(g.id),
      }, {
        onAttach: (templateId) => void setGoalLoop(g, templateId),
        onDetach: () => confirmDetachLoop(g, d.loop),
        onPause: () => void goalAction('pause', g),
        onReviewPause: () => openPauseReviewModalFor(g, d),
        onResume: () => openPauseReviewModalFor(g, d),
        onComplete: () => void goalAction('done', g),
        sessionLabel: (id) => sessions.get(String(id)),
        onOpenSession: openSession,
        onOpenBatch: (id) => openBatchModalFor({ batch: store.getState().goalDetail?.batches?.find((b) => b.id === id) ?? { id } }),
        onManageLoops: () => openConfigModalFor('loops'),
      })
      : h('p', { class: 'faint' }, 'Loading the loop…'));
    if (!reader || !d?.loop) return;
    const nextOutline = body.querySelector('.sl-outline');
    const nextDetail = body.querySelector('.sl-detail');
    const changedStep = detail?.dataset.step !== nextDetail?.dataset.step;
    const nextPrompt = body.querySelector('.sl-prompt');
    const current = body.querySelector('[aria-current="step"]');
    if (nextOutline) nextOutline.scrollTop = outlineTop;
    if (nextDetail && !changedStep) {
      if (prompt && nextPrompt) nextPrompt.open = prompt.open;
      nextDetail.scrollTop = detailTop;
    }
    // The initial sheet becomes visible after the cockpit's mutation observer runs.
    if (!outline || changedStep) queueMicrotask(() => current?.scrollIntoView?.({ block: 'nearest' }));
    if (outline?.contains(focus) || focus?.classList?.contains('sl-current')) current?.focus?.({ preventScroll: true });
    else if (focus?.classList?.contains('sl-picker')) body.querySelector('.sl-picker')?.focus?.({ preventScroll: true });
    else if (detail?.contains(focus)) nextDetail?.focus?.({ preventScroll: true });
  };
  /** A peak selects its non-retired step by key. Opening the whole loop follows current work. */
  const openLoopSheet = (step = -1) => {
    const g = currentGoal();
    if (!g) return null;
    closeActiveModal();
    if (!store.getState().loops) void loadLoops();
    const open = sheetModal() ?? openModal;
    const modal = open({
      category: 'Loop',
      title: '',
      doc,
      onClose: () => {
        if (activeModal === modal) activeModal = null;
        if (loopSheet?.modal === modal) loopSheet = null;
      },
    });
    modal.dialog.classList?.add?.('loop-sheet');
    activeModal = modal;
    const reader = store.getState().layout === 'study' ? {
      stage: step, key: null,
      onSelect(key) { reader.key = key; renderLoopSheet(); },
    } : null;
    loopSheet = { modal, goalId: g.id, reader };
    renderLoopSheet();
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
      openModal: sheetModal(),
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
      onReopenSetup: () => {
        closeActiveModal();
        void reopenOnboarding();
      },
      onMutate: async (info) => {
        if (info?.section === 'settings' && info?.id === 'defaultAgent') {
          const nextVal = info.item?.value ?? info.item?.defaultAgent ?? null;
          applyDefaultAgent(nextVal, { forceDraft: Boolean(normalizeAgentId(nextVal)) });
        }
        await Promise.all([
          loadSnapshot(),
          loadLoops(),
          loadCompletionSources(),
          loadGoal(),
          loadSettings(),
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
      openModal: sheetModal(),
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
    if (store.getState().layout === 'study') return openOmnibar({ goalId: goal.id, parents });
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
  const goalSelection = (goalId) => ({
    selectedGoalId: goalId, goalDetail: null, goalLoading: goalId != null, editingContextGoalId: null,
    editingSpecGoalId: null, editingNoteId: null, showAllNotes: false,
  });

  const selectGoal = (goalId, { focus } = {}) => {
    const { selectedGoalId, study: studyState } = store.getState();
    const same = selectedGoalId === goalId;
    store.setState({
      paletteOpen: false,
      ...(!same && studyState?.view === 'chat' ? { study: { ...STUDY_DEFAULT } } : {}),
      ...(same ? {} : goalSelection(goalId)),
      ...(focus ? { focus } : {}),
    });
    setHash(goalId == null ? '#' : `#g=${goalId}`);
    void loadGoal();
  };

  const openSession = (id, summary) => {
    if (!id) return;
    closeActiveModal();
    const st = store.getState();
    const s = (st.sessions ?? []).find((x) => x.id === id) ?? summary ?? st.goalDetail?.sessions?.find((x) => x.id === id);
    // A standalone chat must not inherit another goal's map, outputs or actions.
    const standalone = st.layout === 'study' && s?.goalId === null;
    const changeGoal = (standalone || s?.goalId != null) && s.goalId !== st.selectedGoalId;
    if (changeGoal && st.layout !== 'study') selectGoal(s.goalId);
    setHash(`#s=${encodeURIComponent(id)}`);
    if (st.layout === 'study') {
      // Publish the destination in one render. Going via selectGoal would briefly
      // mount the map and tear down the session switcher on cross-goal jumps.
      store.setState((p) => ({
        ...(changeGoal ? goalSelection(s.goalId) : {}),
        selectedSessionId: id, paletteOpen: false, omniOpen: false,
        ...(standalone ? { rightOpen: false } : {}),
        study: {
          ...p.study, view: 'chat', chatId: id, node: null, phase: -1,
          chatSummary: s && { id, title: s.title, shortTitle: s.shortTitle, firstPrompt: s.firstPrompt, model: s.model },
        },
      }));
      if (changeGoal) void loadGoal();
      return;
    }
    return mountSessionChat(id);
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

  const openOmnibar = ({ goalId, type, project, parents = null } = {}) => {
    const st = store.getState();
    const patch = {};
    if (goalId != null) Object.assign(patch, { type: 'session', goalId });
    else if (type) Object.assign(patch, { type, ...(type === 'session' ? {} : { goalId: null }) });
    if (project !== undefined && goalId == null) patch.project = project;
    else if (goalId == null && !type && st.draft.type === 'session') {
      // An empty composer follows the active goal. Keep a saved draft on its original goal.
      if (st.draft.goalId == null || !st.draft.message?.trim()) patch.goalId = st.selectedGoalId ?? null;
    }
    updateDraft(patch);
    const active = st.study?.view === 'chat' ? st.study.chatId : null;
    const parentId = parents?.find((p) => p.id === active)?.id ?? parents?.[0]?.id;
    store.setState({ omniOpen: true, omniParents: parents, omniParentId: parentId, paletteOpen: false, omniError: null, omniMatchIndex: -1 });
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
        // Preview writes return only an acknowledgement. Prefer the server's canonical order.
        const current = store.getState().pins ?? [];
        const pinned = current.some((id) => Number(id) === Number(goal.id));
        const pins = res.pins ?? (pinned ? current.filter((id) => Number(id) !== Number(goal.id)) : [goal.id, ...current]);
        store.setState({ pins });
        toast(pins.some((id) => Number(id) === Number(goal.id)) ? `#${goal.id} pinned` : `#${goal.id} unpinned`);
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
      openModal: sheetModal(),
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
    if (st.omniParents && draft.type === 'session' && !req.error) {
      if (!req.body.prompt) return store.setState({ omniError: 'Enter a side question first' });
      if (st.omniParentId) req.body.parentId = st.omniParentId;
    }
    if (req.error) return store.setState({ omniError: req.error });
    store.setState({ omniSending: true, omniError: null });
    try {
      const res = await store.fetchJson(req.path, { method: 'POST', body: JSON.stringify(req.body) });
      // Keep the prompt visible in its starting state until we can show the new chat.
      await loadSnapshot();
      const id = res?.id ?? res?.session?.id ?? res?.sessionId;
      if (!id || store.getState().layout !== 'study') {
        store.setState({ omniOpen: false });
        toast(draft.type === 'goal' ? 'Goal created' : 'Session started');
      }
      if (draft.type === 'session' && draft.goalId != null) selectGoal(draft.goalId, { focus: 'right' });
      if (id) openChatModalForSession(id);
      if (store.getState().draft === st.draft) updateDraft({ title: '', message: '' });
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
    goalTools: h('nav', { class: 'goal-tools-slot', 'aria-label': 'Goal filters and workspace controls' }),
    dock: h('nav', { class: 'dock', 'aria-label': 'Switch goals' }),
    leftHead: h('div', { class: 'left-head' }),
    leftList: h('div', { class: 'left-list' }),
    leftFoot: h('div', { class: 'left-foot' }),
    flowHead: h('div', { class: 'flow-head' }),
    flowToolbar: h('div', { class: 'flow-toolbar' }),
    flowLoop: h('div', {class:'loop-slot'}),
    flowQuickBar: h('div', { class: 'flow-quick-slot' }),
    flowEmpty: h('div', { class: 'flow-empty-slot' }),
    flowHost: h('div', { class: 'flow-host', 'aria-label': 'Orchestration Pipeline' }),
    rightHead: h('div', { class: 'side-out-head' }),
    rightOutputs: h('div', { class: 'side-out-outputs' }),
    rightActivity: h('div', { class: 'side-out-activity' }),
    omni: h('div', { class: 'omni-host' }),
    palette: h('div', { class: 'palette-host' }),
    toast: h('div', { class: 'toast-host' }),
    onboarding: h('div', { class: 'onboarding-host' }),
  };

  // Goal overflow menu (Pin / Autopilot / Done / Drop). Open state lives here so re-renders keep it.
  let goalMenuOpen = false;
  const isGoalMenuOpen = () => goalMenuOpen;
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
  const flowStage = h('div', { class: 'flow-stage' }, regions.goalTools, regions.flowHost, regions.flowToolbar, regions.flowLoop);
  const centerPane = h('section', { class: 'flow-pane', 'aria-label': 'Orchestration pipeline' }, regions.flowHead, regions.flowQuickBar, regions.flowEmpty, flowStage);
  const rightPane = h('aside', { class: 'side-out', 'aria-label': 'Outputs and activity' }, regions.rightHead, regions.rightOutputs, regions.rightActivity);

  const shell = h('div', { class: 'shell-grid' }, leftPane, centerPane, rightPane, regions.dock);
  mount(root, shell);
  root.appendChild(regions.omni);
  root.appendChild(regions.palette);
  root.appendChild(regions.toast);
  root.appendChild(regions.onboarding);

  const omnibar = createOmnibar(regions.omni, {
    onDraft: (patch) => updateDraft(patch),
    onSubmit: () => void submitOmnibar(),
    onClose: () => store.setState({ omniOpen: false }),
    onParent: (id) => store.setState({ omniParentId: id }),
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
  const renderHeader = (st) => renderHeaderView(st, { goalAction, selectGoal, doc, openConfigModalFor, openOmnibar, openPalette, regions, savePrefs, store, setLayout: (layout) => setLayout(layout) });

  const goalVisible = (st) => filterGoals(st.goals, st.filters);
  const goalTreeOpts = (st) => ({
    grouped: st.filters.grouped && st.filters.project === 'all',
    projects: st.projects ?? [],
    collapsed: st.collapsed ?? [],
    includeEmpty: !String(st.filters.query ?? '').trim(),
  });
  const leftOrder = (st) => {
    if (st.leftMode === 'sessions') return sessionRows(st.sessions, { query: st.filters.query }).order;
    if (!st.leftOpen && regions.dock.goalOrder) return regions.dock.goalOrder;
    return goalRows(goalVisible(st), st.pins, goalTreeOpts(st)).order;
  };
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

  const renderLeft = (st) => renderLeftView(st, { goalAction, goalStatusChip, goalTreeOpts, goalVisible, leftPane, openOmnibar, openPalette, openSession, regions, savePrefs, selectGoal, shell, statusChip, store, toggleCollapsed });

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

  const renderCenter = (st, opts) => renderCenterView(st, { answer, currentGoal, goalAction, isGoalMenuOpen, isResuming, openGateModalFor, openOmnibar, openPlanForReview, openSpawnForGoal, regions, setGoalMenuOpen, syncFlow, toast, toggleRightPanel, openSession, openBatchModalFor, openPauseReviewModalFor }, opts);

  // ---------- right panel: outputs & activity ----------
  const renderRight = (st) => renderRightView(st, { addGoalNote, answer, confirmDeleteNote, confirmDetachLoop, contextInput, currentGoal, doc, goalAction, goalStatusChip, isResuming, noteEditInput, noteInput, openBatchModalFor, openChatModalForSession, openConfigModalFor, openPauseReviewModalFor, openSession, regions, rightPersistentInputs, saveEditedNote, saveGoalContext, saveGoalSpec, setGoalLoop, specDoneInput, specRulesInput, store, toggleRightPanel });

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

  // ---------- study cockpit (Relie-Study design; docs/relie-study-migration.md) ----------
  const setLayout = (layout) => {
    store.setState({ layout });
    savePrefs();
    toast(layout === 'study' ? 'New layout' : 'Classic layout (Ctrl+Shift+L to switch back)');
  };
  const study = createStudyCockpit({
    doc,
    win,
    store,
    actions: {
      currentGoal: () => currentGoal(),
      loadGoalHistory: async () => (await store.fetchJson('/api/goals?all=true')).goals,
      loadSessionIndex: async () => (await store.fetchJson('/api/session-index')).sessions,
      setLeftMode: (leftMode) => { store.setState({ leftMode }); savePrefs(); },
      mountSessionChat,
      showGoalHash: () => {
        const id = store.getState().selectedGoalId;
        setHash(id == null ? '#' : `#g=${id}`);
      },
      selectGoal: (id) => selectGoal(id),
      openSession,
      openOmnibar: (opts) => openOmnibar(opts),
      goalAction: (action, goal) => goalAction(action, goal),
      answer: (approval, allow, always) => answer(approval, allow, always),
      flowAction: (ref, actionId) => handleFlowAction(ref, actionId),
      openGateModalFor: (gate) => openGateModalFor(gate),
      openPlanForReview: (plan, goalId) => openPlanForReview(plan, goalId),
      openPauseReviewModalFor: (goal, detail) => openPauseReviewModalFor(goal, detail),
      openBatchModalFor: (opts) => openBatchModalFor(opts),
      isResuming: (goalId) => isResuming(goalId),
      toast: (text) => toast(text),
      setLayout,
      toggleCollapsed,
      openSpawnForGoal: (goal, detail) => openSpawnForGoal(goal, detail),
      toggleRightPanel: () => toggleRightPanel(),
      openConfigModalFor: (section) => openConfigModalFor(section),
      openLoopSheet: (step) => openLoopSheet(step),
      closeSheet: () => closeActiveModal(),
      toggleTheme: () => {
        store.setState((p) => ({ theme: p.theme === 'navy' ? 'beige' : 'navy' }));
        savePrefs();
      },
      toggleCompact: () => {
        store.setState((p) => ({ studyCompact: !p.studyCompact }));
        savePrefs();
      },
    },
  });
  study.root.style.display = 'none';
  root.insertBefore?.(study.root, regions.omni) ?? root.appendChild(study.root);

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

    // Layout switch: show one of the two cockpits and re-render the newly shown one from scratch.
    const studyOn = st.layout === 'study';
    const layoutSwitched = changed('layout', st.layout);
    if (layoutSwitched) {
      for (const k of Object.keys(memo)) if (k !== 'layout') delete memo[k];
      if (!studyOn) study.suspend();
      (studyOn ? study.composer : root).appendChild(regions.omni);
      if (shell.style) shell.style.display = studyOn ? 'none' : '';
      if (study.root.style) study.root.style.display = studyOn ? '' : 'none';
    }
    if (loopSheet && changed('loopSheet', st.selectedGoalId, st.goalDetail, st.loops, st.loopBusy, st.worker, st.resuming)) renderLoopSheet();
    if (studyOn) {
      if (changed('study', st.leftMode, st.omniOpen, st.collapsed, st.goals, st.sessions, st.approvals, st.pins, st.goalDetail, st.goalLoading, st.selectedGoalId, st.study, st.theme, st.resuming, st.connected, st.error, st.studyCompact, st.rightOpen)) {
        study.render(st);
      }
      // The outputs panel is the classic right pane, moved into the study drawer while it's open.
      if (st.rightOpen && !st.goalLoading) {
        if (rightPane.parentNode !== study.drawer) {
          study.drawer.appendChild(rightPane);
          delete memo.right;
        }
        if (changed('right', st.selectedGoalId, st.goalDetail, st.approvals, st.output, activeGoalObj, st.loops, st.loopBusy, st.worker, st.resuming, st.editingContextGoalId, st.editingSpecGoalId, st.editingNoteId, st.showAllNotes, st.savingGoalField)) {
          renderRight(st);
        }
      }
    } else {
      if (rightPane.parentNode !== shell) {
        shell.insertBefore(rightPane, regions.dock);
        delete memo.right;
      }
      if (changed('header', st.pins, st.filters.project, st.connected, st.error, st.leftOpen, st.rightOpen, st.theme, st.approvals, st.goals, st.sessions, st.selectedGoalId)) {
        renderHeader(st);
      }
      if (changed('left', st.goals, st.projects, st.collapsed, st.sessions, st.pins, st.unseen, st.approvals, st.filters, st.leftMode, st.selectedGoalId, st.selectedSessionId, st.leftOpen, st.focus, st.goalDetail)) {
        renderLeft(st);
      }
      shell.classList?.toggle('right-closed', !st.rightOpen);
      if (changed('center', st.rightOpen, st.pins, st.selectedGoalId, st.goalDetail, st.approvals, activeGoalObj, st.flowExpanded, st.worker, st.resuming)) {
        renderCenter(st, { forceFlow: layoutSwitched });
      }
      if (changed('right', st.selectedGoalId, st.goalDetail, st.approvals, st.output, activeGoalObj, st.loops, st.loopBusy, st.worker, st.resuming, st.editingContextGoalId, st.editingSpecGoalId, st.editingNoteId, st.showAllNotes, st.savingGoalField)) {
        renderRight(st);
      }
    }
    if (changed('omni', st.omniParents, st.omniParentId, st.omniOpen, st.draft, st.models, st.loops, st.completionSources, st.omniSending, st.omniError, st.omniMatchIndex, st.omniOpen ? st.goals : null, st.omniOpen ? st.projects : null, st.selectedGoalId)) {
      omnibar.render({
        open: st.omniOpen,
        inline: studyOn,
        parents: st.omniParents,
        parentId: st.omniParentId,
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

  // The composer type before Ctrl+J switched it to a quick chat (restored by Ctrl+K).
  let quickChatFrom = null;
  let onboarding = null;
  let studyBooted = false;
  let destroyed = false;

  const applyDefaultAgent = (agent, { forceDraft = false } = {}) => {
    const next = normalizeAgentId(agent);
    const prevDefault = store.getState().defaultAgent ?? null;
    store.setState({ defaultAgent: next });
    savePrefs();
    if (!next) return;
    const curDraft = store.getState().draft;
    const savedEngine = readSavedDraftEngine();
    if (forceDraft || !savedEngine || curDraft.engine === (prevDefault || 'claude')) {
      if (curDraft.engine !== next) {
        updateDraft({ engine: next, model: null, effort: null });
      }
    }
  };

  const loadSettings = async () => {
    try {
      const settings = await store.fetchJson('/api/settings');
      if (destroyed || !settings || typeof settings !== 'object') return null;
      if (Object.prototype.hasOwnProperty.call(settings, 'defaultAgent')) {
        applyDefaultAgent(settings.defaultAgent);
      }
      return settings;
    } catch {
      return null;
    }
  };

  const closeOnboarding = () => {
    if (onboarding) {
      onboarding.destroy?.();
      onboarding = null;
    }
    regions.onboarding.replaceChildren?.();
  };

  const bootStudy = () => {
    if (destroyed) return;
    if (!studyBooted) {
      studyBooted = true;
      try {
        const locUrl = new URL(String(win?.location?.href ?? ''), win?.location?.origin || 'http://127.0.0.1');
        let changedUrl = false;
        for (const param of ['t', 'reopen', 'setup']) {
          if (locUrl.searchParams.has(param)) {
            locUrl.searchParams.delete(param);
            changedUrl = true;
          }
        }
        if (changedUrl) {
          win?.history?.replaceState?.(null, '', `${locUrl.pathname}${locUrl.search}${locUrl.hash}`);
        }
      } catch {
        // ignore in minimal test shims
      }
      store.connect('/api/events');
    }
    void loadCompletionSources();
    void loadSettings();
    void loadSnapshot().then(() => {
      if (destroyed) return;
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
  };

  const openOnboarding = ({ status = null, reopened = false, canClose } = {}) => {
    if (destroyed) return null;
    closeOnboarding();
    closeActiveModal();
    store.setState({ paletteOpen: false, omniOpen: false });

    let workspaceChanged = false;
    const adaptedAgents = status?.agents ? adaptSetupAgentsResponse(status.agents) : null;
    const initialWorkspace = normalizeSetupWorkspace(status?.workspace);
    const initialPath =
      initialWorkspace?.path ||
      String(status?.workspacePath ?? status?.staleWorkspace ?? status?.suggestedPath ?? status?.defaultPath ?? '').trim();
    const initialDefault = normalizeAgentId(
      status?.defaultAgent ??
      status?.selectedAgent ??
      status?.onboarding?.defaultAgent ??
      store.getState().defaultAgent,
    );

    const submitWorkspace = async (mode, payload) => {
      const res = await store.fetchJson('/api/setup/workspace', {
        method: 'POST',
        body: JSON.stringify({
          mode,
          path: payload.path,
          ...(payload.name ? { name: payload.name } : {}),
        }),
      });
      workspaceChanged = true;
      if (res && typeof res === 'object' && res.agents) {
        return { ...res, agents: adaptSetupAgentsResponse(res.agents)?.agents ?? adaptSetupAgentsResponse(res.agents) };
      }
      return res;
    };

    const fetchAgents = async () => {
      const res = await store.fetchJson('/api/setup/agents');
      return adaptSetupAgentsResponse(res);
    };

    const completeSetup = async (summary) => {
      const wsPath =
        typeof summary?.workspace === 'string'
          ? summary.workspace
          : summary?.workspace?.path ?? null;
      const skipped = Boolean(summary?.skipped);
      const nextAgent = skipped ? null : normalizeAgentId(summary?.defaultAgent ?? summary?.agent);
      const res = await store.fetchJson('/api/setup/complete', {
        method: 'POST',
        body: JSON.stringify({
          workspace: wsPath,
          defaultAgent: nextAgent,
          skipped,
        }),
      });
      if (destroyed) return res;

      const resolvedAgent =
        res && Object.prototype.hasOwnProperty.call(res, 'defaultAgent')
          ? normalizeAgentId(res.defaultAgent)
          : nextAgent;
      await store.fetchJson('/api/settings', {
        method: 'PATCH',
        body: JSON.stringify({ defaultAgent: resolvedAgent ?? '' }),
      }).catch(() => null);
      if (destroyed) return res;

      applyDefaultAgent(resolvedAgent, { forceDraft: Boolean(resolvedAgent) });
      closeOnboarding();

      if (!studyBooted) {
        bootStudy();
      } else {
        if (workspaceChanged) {
          store.setState({ selectedGoalId: null, goalDetail: null, selectedSessionId: null, study: { ...STUDY_DEFAULT } });
          void loadSnapshot().then(() => {
            if (destroyed) return;
            const st = store.getState();
            const first = goalRows(filterGoals(st.goals, st.filters), st.pins, goalTreeOpts(st)).order[0];
            if (first) selectGoal(first.id);
          });
        } else {
          void loadSnapshot();
        }
        void loadLoops();
        void loadCompletionSources();
        void loadSettings();
        toast(resolvedAgent ? `Setup saved · Default agent: ${resolvedAgent}` : 'Setup saved');
      }
      return { ...(res && typeof res === 'object' ? res : {}), completed: true };
    };

    onboarding = createOnboarding({
      root: regions.onboarding,
      doc,
      win,
      initialState: {
        step: status?.step === 'agents' && initialWorkspace ? 'agents' : 'workspace',
        mode: status?.mode === 'open' || status?.mode === 'create'
          ? status.mode
          : initialWorkspace
            ? 'open'
            : undefined,
        workspace: initialWorkspace,
        workspacePath: initialPath,
        suggestedPath: String(status?.suggestedPath ?? status?.defaultPath ?? '').trim(),
        workspaceName: initialWorkspace?.name || '',
        recentWorkspaces: collectRecentWorkspaces(status),
        agents: adaptedAgents?.agents ?? adaptedAgents,
        defaultAgent: initialDefault,
        reopened: Boolean(reopened || status?.reopened),
        canClose:
          typeof canClose === 'boolean'
            ? canClose
            : Boolean(
                status?.canClose ??
                  ((reopened || status?.reopened) && (studyBooted || status?.initialized === true)),
              ),
      },
      createWorkspace: (payload) => submitWorkspace('create', payload),
      openWorkspace: (payload) => submitWorkspace('open', payload),
      browseDirectories: (dirPath) =>
        store.fetchJson(
          dirPath ? `/api/setup/browse?path=${encodeURIComponent(dirPath)}` : '/api/setup/browse',
        ),
      getAgentStatuses: () => fetchAgents(),
      retryAgents: () => fetchAgents(),
      skipAgents: async ({ workspace, agents }) =>
        completeSetup({ workspace, agents, defaultAgent: null, skipped: true }),
      finish: (summary) => completeSetup(summary),
      onClose: () => {
        closeOnboarding();
        if (!studyBooted && status?.initialized === true) {
          const statusDefaultAgent = normalizeAgentId(
            status?.defaultAgent ?? status?.selectedAgent ?? status?.onboarding?.defaultAgent,
          );
          if (statusDefaultAgent) {
            applyDefaultAgent(statusDefaultAgent);
          }
          bootStudy();
          return;
        }
        if (workspaceChanged && studyBooted) {
          store.setState({ selectedGoalId: null, goalDetail: null, selectedSessionId: null, study: { ...STUDY_DEFAULT } });
          void loadSnapshot();
          void loadLoops();
          void loadCompletionSources();
          void loadSettings();
        }
      },
    });
    return onboarding;
  };

  const reopenOnboarding = async () => {
    const status = await store.fetchJson('/api/setup/status').catch(() => null);
    if (destroyed) return null;
    return openOnboarding({ status: status ?? {}, reopened: true, canClose: true });
  };

  const onKeyDown = (e) => {
    if (onboarding) return;
    if (e.key === 'Enter' && e.target?.closest?.('button, select')) return;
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
    if (ctrl && e.shiftKey && lower === 'l') {
      e.preventDefault();
      setLayout(st.layout === 'study' ? 'classic' : 'study');
      return;
    }
    if (st.layout === 'study' && study.handleKey(e)) return;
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
      if (st.omniOpen) store.setState({ omniOpen: false });
      // Ctrl+K keeps its own mode: a quick chat from Ctrl+J does not stick to it.
      else if (quickChatFrom && st.draft?.type === 'chat') {
        openOmnibar(quickChatFrom === 'session' && st.selectedGoalId != null ? { goalId: st.selectedGoalId }
          : { type: quickChatFrom === 'session' ? 'goal' : quickChatFrom });
      }
      else openOmnibar();
      if (!st.omniOpen) quickChatFrom = null;
      return;
    }
    // Ctrl+J: a plain chat (no goal, no loop) for a quick question. Open as another type, it switches
    // the composer to chat; open as a chat, it closes. `code` keeps it on J for any keyboard layout.
    if (ctrl && !e.shiftKey && !e.altKey && (lower === 'j' || e.code === 'KeyJ')) {
      e.preventDefault();
      if (st.omniOpen && st.draft?.type === 'chat') store.setState({ omniOpen: false });
      else {
        if (st.draft?.type !== 'chat') quickChatFrom = st.draft?.type ?? 'goal';
        openOmnibar({ type: 'chat' });
      }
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
      void loadCompletionSources();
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

    if (lower === 'f' && !e.shiftKey) {
      e.preventDefault();
      regions.dock.deck?.focus();
      return;
    }
    if (key === 's' && !st.leftOpen) {
      regions.dock.deck?.cycle();
      return;
    }
    if (key === '/') {
      e.preventDefault();
      store.setState({ focus: 'left', leftOpen: true });
      searchInput.focus?.();
      return;
    }
    if (key === 'm') {
      store.setState({ leftOpen: true, leftMode: st.leftMode === 'goals' ? 'sessions' : 'goals' });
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
  let lastGoalActive = null;
  const poll = setInterval(() => {
    const st = store.getState();
    if (st.selectedGoalId != null && !st.goalLoading) {
      const g = (st.goals ?? []).find((x) => x.id === st.selectedGoalId);
      const hasLive = (st.sessions ?? []).some(
        (s) =>
          s.goalId === st.selectedGoalId &&
          (isRunning(s.status) ||
            (Array.isArray(s.backgroundAgents) ? s.backgroundAgents.length : Number(s.backgroundAgents) || 0) > 0),
      );
      const isResumingNow =
        isResuming(st.selectedGoalId) ||
        g?.attention?.kind === 'resuming' ||
        Boolean(st.goalDetail?.loop?.state?.resumeAfter);
      const sig = `${g?.lastActiveAt}|${g?.status}|${g?.autopilot}|${g?.attention?.kind ?? ''}|${hasLive || isResumingNow ? Date.now() : ''}`;
      if (g && sig !== lastGoalActive) {
        lastGoalActive = sig;
        void loadGoal();
      }
    }
  }, POLL_MS);
  poll.unref?.();

  render();
  void (async () => {
    let statusUrl = '/api/setup/status';
    try {
      const rawSearch = win?.location?.search;
      const locSearch =
        typeof rawSearch === 'string' && rawSearch.length > 0
          ? rawSearch
          : new URL(String(win?.location?.href ?? ''), win?.location?.origin || 'http://127.0.0.1').search;
      const locParams = new URLSearchParams(locSearch);
      const setupParams = new URLSearchParams();
      for (const key of ['reopen', 'setup']) {
        const val = locParams.get(key);
        if (val !== null) setupParams.set(key, val);
      }
      const qs = setupParams.toString();
      if (qs) statusUrl = `${statusUrl}?${qs}`;
    } catch {
      // ignore in minimal test shims
    }
    const status = await store.fetchJson(statusUrl).catch(() => null);
    if (destroyed) return;
    if (status?.needsSetup === true) {
      openOnboarding({
        status,
        reopened: Boolean(status.reopened),
        canClose: Boolean(status.canClose ?? (status.reopened && status.initialized === true)),
      });
      return;
    }
    const statusDefaultAgent = normalizeAgentId(
      status?.defaultAgent ?? status?.selectedAgent ?? status?.onboarding?.defaultAgent,
    );
    if (statusDefaultAgent) {
      applyDefaultAgent(statusDefaultAgent);
    }
    bootStudy();
  })();

  return () => {
    destroyed = true;
    clearInterval(poll);
    closeOnboarding();
    unsubscribe();
    closeActiveModal();
    flowInstance?.destroy?.();
    flowInstance = null;
    study.destroy();
    win?.removeEventListener?.('keydown', onKeyDown);
    doc?.removeEventListener?.('pointerdown', onDocPointerDown);
    store.disconnect();
  };
}

if (typeof globalThis.document !== 'undefined' && globalThis.document.getElementById?.('app')) {
  createApp({ root: globalThis.document.getElementById('app'), defaultLayout: 'study' });
}
