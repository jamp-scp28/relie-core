import { h, mount } from './lib/h.mjs';
import { isEditableTarget } from './lib/keys.mjs';
import { renderMarkdown } from './lib/markdown.mjs';
import { createStore } from './lib/store.mjs';
import { flattenBranches, renderCanvas } from './components/canvas.mjs';
import { buildRequest, createOmnibar, loadDraft, saveDraft } from './components/omnibar.mjs';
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
const GOAL_SECTIONS = ['overview', 'sessions', 'batches', 'notes', 'tasks'];

const sessionTitle = (s) => s?.shortTitle || s?.title || s?.id || '';
const goalTitle = (g) => g?.shortTitle || g?.title || `Goal #${g?.id}`;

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
      .map((g) => ({ kind: 'goal', id: g.id, label: `#${g.id} ${goalTitle(g)}`, hint: g.project ? `@${g.project}` : statusLabel(g.status), boost: pins.has(Number(g.id)) ? 1 : 0 })),
    ...(state.sessions ?? []).map((s) => ({ kind: 'session', id: s.id, label: sessionTitle(s), hint: statusLabel(s.status), boost: isRunning(s.status) ? 0.5 : 0 })),
  ];
  return items
    .map((it) => ({ ...it, score: fuzzyScore(query, it.label) + it.boost }))
    .filter((it) => it.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 40);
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
    view: 'goal',
    leftMode: prefs.leftMode ?? 'goals',
    leftOpen: true,
    focus: 'left',
    filters: { project: 'all', status: 'active', grouped: true, query: '', ...(prefs.filters ?? {}) },
    pins: [],
    unseen: [],
    goalDetail: null,
    goalSection: 'overview',
    detail: null,
    tree: null,
    selectedBranchId: null,
    draft: loadDraft(win?.localStorage),
    omniOpen: false,
    omniSending: false,
    omniError: null,
    omniMatchIndex: -1,
    loops: null,
    models: null,
    paletteQuery: '',
    paletteIndex: 0,
    sending: false,
    theme: prefs.theme ?? 'navy',
    toast: null,
  });
  const savePrefs = () => {
    const st = store.getState();
    win?.localStorage?.setItem('relie-web-prefs', JSON.stringify({ leftMode: st.leftMode, filters: { ...st.filters, query: '' }, theme: st.theme }));
  };
  const toast = (text) => {
    store.setState({ toast: text });
    setTimeout(() => { if (store.getState().toast === text) store.setState({ toast: null }); }, 3500);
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
      store.setState({ sessions: snap.sessions ?? [], goals: snap.goals ?? [], approvals: snap.approvals ?? [], pins: snap.pins ?? [], unseen: snap.unseen ?? [], error: null });
    } catch (err) {
      store.setState({ error: err.message });
    }
  };

  const loadGoal = async () => {
    const id = store.getState().selectedGoalId;
    if (id == null) return;
    try {
      const detail = await store.fetchJson(`/api/goals/${id}/detail`);
      if (store.getState().selectedGoalId === id) store.setState({ goalDetail: detail });
    } catch (err) {
      store.setState({ error: err.message });
    }
  };

  const loadSession = async () => {
    const id = store.getState().selectedSessionId;
    if (!id) return;
    try {
      const [detail, tree] = await Promise.all([
        store.fetchJson(`/api/sessions/${encodeURIComponent(id)}`),
        store.fetchJson(`/api/tree/${encodeURIComponent(id)}`).catch(() => null),
      ]);
      if (store.getState().selectedSessionId === id) store.setState({ detail, tree });
    } catch (err) {
      store.setState({ error: err.message });
    }
  };

  // ---------- navigation ----------
  const setHash = (hash) => win?.history?.replaceState?.(null, '', hash);
  const selectGoal = (goalId, { focus } = {}) => {
    const same = store.getState().selectedGoalId === goalId && store.getState().view === 'goal';
    store.setState({ selectedGoalId: goalId, view: 'goal', paletteOpen: false, ...(same ? {} : { goalDetail: null, goalSection: 'overview' }), ...(focus ? { focus } : {}) });
    setHash(`#g=${goalId}`);
    void loadGoal();
  };
  const openSession = (id) => {
    const s = (store.getState().sessions ?? []).find((x) => x.id === id) ?? store.getState().goalDetail?.sessions?.find((x) => x.id === id);
    store.setState({
      selectedSessionId: id,
      view: 'session',
      detail: null,
      tree: null,
      selectedBranchId: null,
      paletteOpen: false,
      focus: 'right',
      ...(s?.goalId != null ? { selectedGoalId: s.goalId } : {}),
    });
    setHash(`#s=${encodeURIComponent(id)}`);
    void loadSession();
    void call(`/api/sessions/${encodeURIComponent(id)}/seen`).catch(() => {});
    focusComposer();
  };
  const back = () => {
    const st = store.getState();
    if (st.paletteOpen) return store.setState({ paletteOpen: false });
    if (st.view === 'session' && st.selectedBranchId) return store.setState({ selectedBranchId: null });
    if (st.view !== 'goal') {
      if (st.selectedGoalId != null) return selectGoal(st.selectedGoalId, { focus: 'right' });
      return store.setState({ view: 'goal', focus: 'left' });
    }
    if (st.focus === 'right') return store.setState({ focus: 'left' });
  };
  /**
   * Opens the omnibar. The draft is kept across opens; `goalId` switches it to a session for that
   * goal, and `type` forces a type (e.g. Ctrl+N from the goal list opens a plain goal + chat).
   */
  const openOmnibar = ({ goalId, type } = {}) => {
    const st = store.getState();
    const patch = {};
    if (goalId != null) Object.assign(patch, { type: 'session', goalId });
    else if (type) Object.assign(patch, { type, ...(type === 'session' ? {} : { goalId: null }) });
    else if (st.draft.type === 'session' && st.draft.goalId == null) patch.goalId = st.selectedGoalId ?? null;
    updateDraft(patch);
    store.setState({ omniOpen: true, paletteOpen: false, omniError: null, omniMatchIndex: -1 });
    if (!st.models) store.fetchJson('/api/models').then((m) => store.setState({ models: m ?? {} })).catch(() => store.setState({ models: {} }));
    if (!st.loops) store.fetchJson('/api/loops').then((r) => store.setState({ loops: r?.loops ?? [] })).catch(() => store.setState({ loops: [] }));
    omnibar.focus();
  };
  const updateDraft = (patch) => {
    if (!patch || !Object.keys(patch).length) return;
    const draft = { ...store.getState().draft, ...patch };
    saveDraft(win?.localStorage, draft);
    store.setState({ draft, omniError: null });
  };

  // ---------- goal actions (same API calls as the Ink cockpit) ----------
  const currentGoal = () => {
    const st = store.getState();
    return st.goalDetail?.goal?.id === st.selectedGoalId ? { ...st.goalDetail.goal, ...(st.goals ?? []).find((g) => g.id === st.selectedGoalId) } : (st.goals ?? []).find((g) => g.id === st.selectedGoalId);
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
        await call(`/api/goals/${goal.id}/resume`);
        toast(`#${goal.id} resumed`);
      } else if (action === 'done' || action === 'drop') {
        const status = action === 'done' ? 'done' : 'dropped';
        if (!win?.confirm?.(`Mark goal #${goal.id} "${goalTitle(goal)}" as ${status}?`)) return;
        await call(`/api/goals/${goal.id}`, { status }, 'PATCH');
        toast(`#${goal.id} ${status}`);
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

  // ---------- session actions ----------
  const send = async ({ queue = false } = {}) => {
    const text = composer.value.trim();
    const id = store.getState().selectedSessionId;
    if (!text || !id || store.getState().sending) return;
    store.setState({ sending: true });
    try {
      await call(`/api/sessions/${encodeURIComponent(id)}/messages`, queue ? { prompt: text, queue: true } : { prompt: text });
      composer.value = '';
      await loadSession();
    } catch {
      // shown
    } finally {
      store.setState({ sending: false });
    }
  };
  /** Creates what the omnibar draft describes; only a successful create clears the title and message. */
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
      if (id) openSession(id);
      else if (draft.goalId != null) selectGoal(draft.goalId, { focus: 'right' });
    } catch (err) {
      store.setState({ omniError: err.message });
    } finally {
      store.setState({ omniSending: false });
    }
  };
  const stop = async () => {
    const id = store.getState().selectedSessionId;
    if (!id) return;
    await call(`/api/sessions/${encodeURIComponent(id)}/stop`).catch(() => {});
    await loadSession();
  };
  const answer = async (approval, allow, always = false) => {
    await call(`/api/approvals/${encodeURIComponent(approval.id)}`, { allow, always }).catch(() => {});
    await loadSnapshot();
  };
  const addGoalNote = async (text) => {
    const id = store.getState().selectedGoalId;
    if (!text.trim() || id == null) return;
    await call(`/api/goals/${id}/notes`, { text }).catch(() => {});
    await loadGoal();
  };

  // ---------- persistent inputs (typing survives re-renders) ----------
  const composer = h('textarea', {
    class: 'composer-input',
    rows: 3,
    placeholder: 'Message this session…  Enter send · Shift+Enter newline · Ctrl+Enter queue',
    onKeydown: (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        void send({ queue: e.ctrlKey || e.metaKey });
      }
    },
  });
  const searchInput = h('input', {
    class: 'search-input',
    placeholder: 'Filter…  ( / )',
    onInput: (e) => store.setState((p) => ({ filters: { ...p.filters, query: e.target.value } })),
    onKeydown: (e) => {
      if (e.key === 'Escape' || e.key === 'Enter') { e.preventDefault(); searchInput.blur?.(); store.setState({ focus: 'left' }); }
    },
  });
  const focusComposer = () => setTimeout(() => composer.focus?.(), 0);

  // ---------- layout ----------
  const regions = {
    header: h('header', { class: 'pane-header' }),
    leftHead: h('div', { class: 'left-head' }),
    leftList: h('div', { class: 'left-list' }),
    leftFoot: h('div', { class: 'left-foot' }),
    goal: h('section', { class: 'pane-goal' }),
    omni: h('div', { class: 'omni-host' }),
    chatHead: h('div', { class: 'pane-title' }),
    transcript: h('div', { class: 'transcript' }),
    approvals: h('div', { class: 'approvals' }),
    composerBar: h('div', { class: 'composer-bar' }),
    canvas: h('section', { class: 'pane-canvas relie-dots-bg', 'aria-label': 'Branches' }),
    output: h('section', { class: 'pane-output', 'aria-label': 'Output' }),
    palette: h('div', { class: 'palette-host' }),
    toast: h('div', { class: 'toast-host' }),
  };
  const leftPane = h('nav', { class: 'pane-left' }, regions.leftHead, searchInput, regions.leftList, regions.leftFoot);
  const chatPane = h('section', { class: 'pane-chat' }, regions.chatHead, regions.transcript, regions.approvals, h('div', { class: 'composer' }, composer, regions.composerBar));
  const shell = h('div', { class: 'shell-grid' }, regions.header, leftPane, regions.goal, chatPane, regions.canvas, regions.output);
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
  });
  const omniMatches = (st) => {
    const q = String(st.draft.title || st.draft.message || '').split('\n')[0].trim();
    return q.length >= 3 ? paletteItems(st, q).filter((it) => it.score > 1).slice(0, 5) : [];
  };

  // ---------- renderers ----------
  const renderHeader = (st) =>
    mount(
      regions.header,
      h(
        'div',
        { class: 'header-row' },
        h(
          'div',
          { class: 'brand-pill' },
          h('span', { class: 'brand-mark' }, '◉'),
          h('span', null, 'Relie'),
          h('span', { class: st.connected ? 'badge badge-ok' : 'badge' }, st.connected ? 'Live' : 'Offline'),
          (st.approvals ?? []).length ? h('span', { class: 'badge badge-apricot' }, `${st.approvals.length} need you`) : null,
          st.error ? h('span', { class: 'badge badge-apricot', title: st.error, onClick: () => store.setState({ error: null }) }, `⚠ ${String(st.error).slice(0, 80)}  ✕`) : null,
        ),
        h(
          'div',
          { class: 'header-actions' },
          h('button', { type: 'button', class: 'btn btn-primary', onClick: () => openOmnibar() }, '＋ New', h('kbd', null, 'Ctrl+K')),
          h('button', { type: 'button', class: 'btn', onClick: () => openPalette() }, 'Jump', h('kbd', null, 'Ctrl+P')),
          h('button', { type: 'button', class: 'btn', onClick: () => store.setState({ leftOpen: !st.leftOpen }) }, 'List', h('kbd', null, 'Ctrl+B')),
          h('button', { type: 'button', class: 'btn', title: 'Theme', onClick: () => { store.setState({ theme: st.theme === 'navy' ? 'beige' : 'navy' }); savePrefs(); } }, st.theme === 'navy' ? '☀' : '☾'),
        ),
      ),
    );

  const goalVisible = (st) => filterGoals(st.goals, st.filters);
  const leftOrder = (st) =>
    st.leftMode === 'goals'
      ? goalRows(goalVisible(st), st.pins, { grouped: st.filters.grouped && st.filters.project === 'all' }).order
      : sessionRows(st.sessions, { query: st.filters.query }).order;

  const statusChip = (status, ts, opts) => h('span', { class: `status status-${statusTone(opts?.unseen ? 'done' : status)}` }, statusText(status, ts, opts));

  const renderLeft = (st) => {
    shell.classList?.toggle('left-closed', !st.leftOpen);
    leftPane.classList?.toggle('is-focused', st.focus === 'left');
    const projects = projectOptions((st.goals ?? []).filter((g) => g.kind !== 'group'));
    const visibleGoals = goalVisible(st);
    const setFilter = (patch) => { store.setState((p) => ({ filters: { ...p.filters, ...patch } })); savePrefs(); };
    mount(
      regions.leftHead,
      h(
        'div',
        null,
        h(
          'div',
          { class: 'left-tabs' },
          h('button', { type: 'button', class: ['tab', st.leftMode === 'goals' ? 'is-active' : ''], onClick: () => { store.setState({ leftMode: 'goals' }); savePrefs(); } }, 'Goals', h('span', { class: 'tab-count' }, String(visibleGoals.length))),
          h('button', { type: 'button', class: ['tab', st.leftMode === 'sessions' ? 'is-active' : ''], onClick: () => { store.setState({ leftMode: 'sessions' }); savePrefs(); } }, 'Sessions', h('span', { class: 'tab-count' }, String((st.sessions ?? []).length))),
          h('span', { class: 'tab-hint' }, 'm'),
        ),
        st.leftMode === 'goals'
          ? h(
              'div',
              { class: 'filter-row' },
              h(
                'select',
                { class: 'select', title: 'Project (p)', onChange: (e) => setFilter({ project: e.target.value }) },
                ...projects.map((p) => h('option', { value: p, ...(p === st.filters.project ? { selected: true } : {}) }, p === 'all' ? 'All projects' : p)),
              ),
              h(
                'select',
                { class: 'select', title: 'Status (s)', onChange: (e) => setFilter({ status: e.target.value }) },
                ...GOAL_STATUS_FILTERS.map((s) => h('option', { value: s, ...(s === st.filters.status ? { selected: true } : {}) }, s)),
              ),
              h('button', { type: 'button', class: ['btn', 'btn-small', st.filters.grouped ? 'is-on' : ''], title: 'Group by project (g)', onClick: () => setFilter({ grouped: !st.filters.grouped }) }, st.filters.grouped ? '▤ grouped' : '≡ flat'),
            )
          : null,
      ),
    );

    const pins = new Set((st.pins ?? []).map(Number));
    const unseen = new Set(st.unseen ?? []);
    const needsYou = new Set((st.approvals ?? []).map((a) => a.sessionId));
    const cursorId = st.leftMode === 'goals' ? st.selectedGoalId : st.selectedSessionId;
    let rows;
    if (st.leftMode === 'goals') {
      const unseenByGoal = new Map();
      for (const s of st.sessions ?? []) if (s.goalId != null && unseen.has(s.id)) unseenByGoal.set(s.goalId, (unseenByGoal.get(s.goalId) ?? 0) + 1);
      rows = goalRows(visibleGoals, st.pins, { grouped: st.filters.grouped && st.filters.project === 'all' }).rows.map((row) => {
        if (row.type === 'header') return h('div', { class: ['group-header', row.isMain ? 'is-main' : ''] }, h('span', null, row.label), h('span', { class: 'tab-count' }, String(row.count)));
        const g = row.goal;
        const pinned = pins.has(Number(g.id));
        const finished = unseenByGoal.get(g.id) ?? 0;
        return h(
          'div',
          {
            class: ['goal-row', g.id === cursorId ? 'is-active' : '', isClosed(g.status) ? 'is-closed' : ''],
            dataset: { id: g.id },
            onClick: () => selectGoal(g.id),
            onDblclick: () => selectGoal(g.id, { focus: 'right' }),
          },
          h('button', { type: 'button', class: ['pin', pinned ? 'is-pinned' : ''], title: pinned ? 'Unpin from MAIN (P)' : 'Pin to MAIN (P)', onClick: (e) => { e.stopPropagation(); void goalAction('pin', g); } }, pinned ? '★' : '☆'),
          h(
            'div',
            { class: 'goal-main' },
            h('div', { class: 'goal-title' }, h('span', { class: 'goal-id' }, `#${g.id}`), ' ', goalTitle(g)),
            h(
              'div',
              { class: 'goal-meta' },
              statusChip(g.status, g.lastActiveAt),
              (pinned || !st.filters.grouped || st.filters.project !== 'all') && g.project ? h('span', { class: 'chip' }, `@${g.project}`) : null,
              g.liveSessions > 0 ? h('span', { class: 'chip chip-run' }, `${g.liveSessions} live`) : null,
              finished > 0 ? h('span', { class: 'chip chip-done' }, `✦ ${finished} finished`) : null,
              g.gates > 0 ? h('span', { class: 'chip chip-wait' }, `${g.gates} gate${g.gates === 1 ? '' : 's'}`) : null,
              g.autopilot ? h('span', { class: 'chip', title: 'Autopilot on' }, 'auto') : null,
            ),
          ),
        );
      });
    } else {
      rows = sessionRows(st.sessions, { query: st.filters.query }).rows.map((row) => {
        if (row.type === 'header') return h('div', { class: 'group-header' }, h('span', null, row.label), h('span', { class: 'tab-count' }, String(row.count)));
        const s = row.session;
        return h(
          'div',
          { class: ['goal-row', s.id === cursorId ? 'is-active' : ''], dataset: { id: s.id }, onClick: () => openSession(s.id) },
          h('span', { class: 'pin' }, isRunning(s.status) ? '●' : '○'),
          h(
            'div',
            { class: 'goal-main' },
            h('div', { class: 'goal-title' }, sessionTitle(s)),
            h(
              'div',
              { class: 'goal-meta' },
              statusChip(s.status, s.updatedAt, { unseen: unseen.has(s.id) }),
              needsYou.has(s.id) ? h('span', { class: 'chip chip-wait' }, 'needs you') : null,
              s.model || s.engine ? h('span', { class: 'chip' }, s.model || s.engine) : null,
              s.goalId != null ? h('span', { class: 'chip' }, `#${s.goalId}`) : null,
            ),
          ),
        );
      });
    }
    mount(regions.leftList, h('div', null, ...(rows.length ? rows : [h('div', { class: 'empty' }, 'Nothing matches the current filter.')])));
    const active = regions.leftList.querySelector?.('.goal-row.is-active');
    active?.scrollIntoView?.({ block: 'nearest' });
    mount(
      regions.leftFoot,
      h('div', null, st.leftMode === 'goals' ? 'j/k move · Enter open · P pin · n new session · a auto · m sessions · Ctrl+K new · Ctrl+P jump' : 'j/k move · Enter open · m goals · Ctrl+K new · Ctrl+P jump'),
    );
  };

  const renderGoal = (st) => {
    if (st.view !== 'goal') return;
    const g = currentGoal();
    if (!g) {
      mount(
        regions.goal,
        h(
          'div',
          { class: 'empty big-empty' },
          h('h2', null, 'Pick a goal'),
          h('p', null, 'Choose a goal on the left, Ctrl+P to jump, or Ctrl+K to start a new goal or chat. Pin core goals with ★ so they stay on top as MAIN.'),
          h('button', { type: 'button', class: 'btn btn-primary', onClick: () => openOmnibar() }, 'New goal or chat', h('kbd', null, 'Ctrl+K')),
        ),
      );
      return;
    }
    const d = st.goalDetail?.goal?.id === g.id ? st.goalDetail : null;
    const pinned = (st.pins ?? []).map(Number).includes(Number(g.id));
    const closed = isClosed(g.status);
    const paused = Boolean(d?.loop?.state?.paused) || g.status === 'blocked';
    const section = st.goalSection;
    const act = (label, key, action, cls = '') => h('button', { type: 'button', class: `btn ${cls}`, onClick: () => void goalAction(action, g) }, label, h('kbd', null, key));

    const sessionItem = (s) =>
      h(
        'div',
        { class: 'goal-row', onClick: () => openSession(s.id) },
        h('span', { class: 'pin' }, isRunning(s.status) ? '●' : '○'),
        h(
          'div',
          { class: 'goal-main' },
          h('div', { class: 'goal-title' }, sessionTitle(s)),
          h('div', { class: 'goal-meta' }, statusChip(s.status, s.updatedAt, { unseen: (st.unseen ?? []).includes(s.id) }), s.model || s.engine ? h('span', { class: 'chip' }, s.model || s.engine) : null),
        ),
      );

    let body;
    if (!d) body = h('div', { class: 'empty' }, 'Loading…');
    else if (section === 'overview') {
      body = h(
        'div',
        { class: 'overview' },
        d.blockedReason
          ? h(
              'div',
              { class: 'banner banner-wait' },
              h('strong', null, '◐ Paused: '),
              d.blockedReason,
              d.pending ? h('div', { class: 'banner-sub' }, `Pending ${d.pending.kind}: ${String(d.pending.text ?? '').slice(0, 200)}`) : null,
              h('div', null, act('Resume', 'u', 'resume', 'btn-primary')),
            )
          : null,
        h('div', { class: 'card' }, h('div', { class: 'card-title' }, 'Done when'), h('div', { class: 'md', html: renderMarkdown(g.doneWhen || '_Not set._') })),
        g.rules ? h('div', { class: 'card' }, h('div', { class: 'card-title' }, 'Rules'), h('div', { class: 'md', html: renderMarkdown(g.rules) })) : null,
        g.nonGoals ? h('div', { class: 'card' }, h('div', { class: 'card-title' }, 'Non-goals'), h('div', { class: 'md', html: renderMarkdown(g.nonGoals) })) : null,
        d.gates.length
          ? h('div', { class: 'card' }, h('div', { class: 'card-title' }, `Gates (${d.gates.length})`), ...d.gates.map((x) => h('div', { class: 'list-line' }, `▲ ${x.text}`)))
          : null,
        h(
          'div',
          { class: 'card' },
          h('div', { class: 'card-title' }, `Recent sessions (${d.sessions.length})`),
          ...d.sessions.slice(0, 6).map(sessionItem),
          d.sessions.length === 0 ? h('div', { class: 'empty' }, 'No sessions yet. Press n to start one.') : null,
        ),
        d.notes.length
          ? h('div', { class: 'card' }, h('div', { class: 'card-title' }, 'Latest notes'), ...d.notes.slice(0, 4).map((n) => h('div', { class: 'list-line' }, h('span', { class: 'faint' }, `${elapsedLabel(n.at, { ago: true })} · `), String(n.text ?? '').slice(0, 220))))
          : null,
      );
    } else if (section === 'sessions') {
      body = h('div', null, ...(d.sessions.length ? d.sessions.map(sessionItem) : [h('div', { class: 'empty' }, 'No sessions yet.')]));
    } else if (section === 'batches') {
      body = h(
        'div',
        null,
        d.batchPlans ? h('div', { class: 'banner banner-wait' }, `${d.batchPlans} batch plan${d.batchPlans === 1 ? '' : 's'} waiting for approval.`) : null,
        ...(d.batches.length
          ? d.batches.map((b) => {
              const tasks = b.tasks ?? [];
              const done = tasks.filter((t) => ['done', 'merged', 'completed'].includes(t.status)).length;
              return h(
                'div',
                { class: 'goal-row', onClick: () => b.sourceSessionId && b.sourceSessionId !== 'standalone' ? openSession(b.sourceSessionId) : null },
                h('span', { class: 'pin' }, '⎇'),
                h(
                  'div',
                  { class: 'goal-main' },
                  h('div', { class: 'goal-title' }, `#${b.id} ${b.title ?? ''}`),
                  h('div', { class: 'goal-meta' }, statusChip(b.status, b.updatedAt ?? b.createdAt), tasks.length ? h('span', { class: 'chip' }, `${done}/${tasks.length} tasks`) : null, b.integrationBranch ? h('span', { class: 'chip' }, b.integrationBranch) : null),
                ),
              );
            })
          : [h('div', { class: 'empty' }, 'No batches for this goal.')]),
      );
    } else if (section === 'notes') {
      const noteInput = h('textarea', { class: 'composer-input', rows: 2, placeholder: 'Add a note to this goal…  Ctrl+Enter to save' });
      noteInput.addEventListener?.('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void addGoalNote(noteInput.value); }
      });
      body = h(
        'div',
        null,
        h('div', { class: 'note-add' }, noteInput, h('button', { type: 'button', class: 'btn btn-primary', onClick: () => addGoalNote(noteInput.value) }, 'Add note')),
        ...d.notes.map((n) => h('div', { class: 'card' }, h('div', { class: 'faint' }, `${String(n.at ?? '').slice(0, 16).replace('T', ' ')}${n.session ? ` · ${n.session}` : ''}`), h('div', { class: 'md', html: renderMarkdown(n.text ?? '') }))),
        d.totalNotes > d.notes.length ? h('div', { class: 'faint' }, `…and ${d.totalNotes - d.notes.length} older`) : null,
      );
    } else {
      const open = d.tasks.filter((t) => !t.doneAt);
      body = h(
        'div',
        null,
        ...(d.tasks.length
          ? [...open, ...d.tasks.filter((t) => t.doneAt)].map((t) => h('div', { class: ['list-line', t.doneAt ? 'is-closed' : ''] }, `${t.doneAt ? '☑' : '☐'} ${t.title ?? t.text ?? ''}`))
          : [h('div', { class: 'empty' }, 'No tasks for this goal.')]),
      );
    }

    mount(
      regions.goal,
      h(
        'div',
        { class: 'goal-view' },
        h(
          'div',
          { class: 'goal-head' },
          h(
            'div',
            { class: 'goal-head-title' },
            pinned ? h('span', { class: 'main-badge' }, '★ MAIN') : null,
            h('span', { class: 'goal-id' }, `#${g.id}`),
            h('span', null, g.title ?? ''),
          ),
          h(
            'div',
            { class: 'goal-meta' },
            statusChip(g.status, g.lastActiveAt),
            g.project ? h('span', { class: 'chip' }, `@${g.project}`) : null,
            h('span', { class: ['chip', g.autopilot ? 'chip-run' : ''] }, `autopilot ${g.autopilot ? 'on' : 'off'}`),
            d?.loop?.name ? h('span', { class: 'chip' }, `loop: ${d.loop.name}`) : null,
            h('span', { class: 'chip' }, `${g.sessions ?? d?.sessions?.length ?? 0} sessions`),
          ),
          h(
            'div',
            { class: 'goal-actions' },
            h('button', { type: 'button', class: 'btn btn-primary', onClick: () => openOmnibar({ goalId: g.id }) }, 'New session', h('kbd', null, 'n')),
            act(pinned ? 'Unpin' : 'Pin', 'P', 'pin'),
            !closed ? act(g.autopilot ? 'Autopilot off' : 'Autopilot on', 'a', 'autopilot') : null,
            !closed ? act(paused ? 'Resume' : 'Pause', 'u', paused ? 'resume' : 'pause') : null,
            !closed ? act('Done', 'd', 'done') : null,
            !closed ? act('Drop', 'x', 'drop', 'btn-danger') : null,
            closed ? act('Reopen', 'r', 'reopen') : null,
          ),
        ),
        h(
          'div',
          { class: 'section-tabs' },
          ...GOAL_SECTIONS.map((s, i) =>
            h('button', { type: 'button', class: ['tab', s === section ? 'is-active' : ''], onClick: () => store.setState({ goalSection: s }) }, `${i + 1} ${s[0].toUpperCase()}${s.slice(1)}`,
              s === 'sessions' && d ? h('span', { class: 'tab-count' }, String(d.sessions.length)) : null,
              s === 'batches' && d ? h('span', { class: 'tab-count' }, String(d.batches.length)) : null,
              s === 'notes' && d ? h('span', { class: 'tab-count' }, String(d.totalNotes)) : null,
              s === 'tasks' && d ? h('span', { class: 'tab-count' }, String(d.tasks.filter((t) => !t.doneAt).length)) : null),
          ),
        ),
        h('div', { class: 'goal-body' }, body),
      ),
    );
  };

  let lastTranscriptSession;
  const renderChat = (st) => {
    if (st.view !== 'session') return;
    const session = st.detail?.session ?? (st.sessions ?? []).find((s) => s.id === st.selectedSessionId);
    const goal = session?.goalId != null ? (st.goals ?? []).find((g) => g.id === session.goalId) : null;
    mount(
      regions.chatHead,
      h(
        'div',
        { class: 'chat-head' },
        goal ? h('button', { type: 'button', class: 'crumb', title: 'Back to goal (Esc / Ctrl+G)', onClick: () => selectGoal(goal.id, { focus: 'right' }) }, `← #${goal.id} ${goalTitle(goal)}`) : null,
        h('span', { class: 'li-title chat-title' }, session ? sessionTitle(session) : 'Session'),
        session ? statusChip(session.status, session.updatedAt) : null,
        session?.model ? h('span', { class: 'chip' }, session.model) : null,
      ),
    );

    const el = regions.transcript;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    const turns = st.detail?.turns ?? [];
    const activity = st.detail?.activity;
    mount(
      el,
      h(
        'div',
        null,
        !st.detail ? h('div', { class: 'empty' }, 'Loading…') : null,
        ...turns.map((t) =>
          h('div', { class: `turn turn-${t.role === 'user' ? 'user' : 'agent'}` }, h('div', { class: 'turn-role' }, t.role === 'user' ? 'you' : (session?.engine ?? 'agent')), h('div', { class: 'md', html: renderMarkdown(t.text ?? '') })),
        ),
        session && isRunning(session.status) && activity
          ? h('div', { class: 'activity' }, h('div', { class: 'activity-step' }, `◌ ${activity.activeStep ?? 'working…'}`), ...(activity.logs ?? []).slice(-8).map((l) => h('div', { class: 'output-line' }, l)))
          : null,
      ),
    );
    if (atBottom || lastTranscriptSession !== st.selectedSessionId) el.scrollTop = el.scrollHeight;
    lastTranscriptSession = st.selectedSessionId;

    const pending = (st.approvals ?? []).filter((a) => a.sessionId === st.selectedSessionId);
    mount(
      regions.approvals,
      h(
        'div',
        null,
        ...pending.map((a) =>
          h(
            'div',
            { class: 'approval-card' },
            h('div', { class: 'approval-title' }, `⚠ ${a.tool ?? 'Approval'} needs you`),
            h('div', { class: 'approval-body' }, a.summary || JSON.stringify(a.input ?? {}).slice(0, 300)),
            h(
              'div',
              { class: 'approval-actions' },
              h('button', { type: 'button', class: 'btn btn-ok', onClick: () => answer(a, true) }, 'Allow'),
              h('button', { type: 'button', class: 'btn', onClick: () => answer(a, true, true) }, 'Allow for session'),
              h('button', { type: 'button', class: 'btn btn-danger', onClick: () => answer(a, false) }, 'Deny'),
            ),
          ),
        ),
      ),
    );
    const live = session && isRunning(session.status);
    mount(
      regions.composerBar,
      h(
        'div',
        { class: 'composer-actions' },
        h('button', { type: 'button', class: 'btn btn-primary', disabled: st.sending, onClick: () => send() }, st.sending ? 'Sending…' : 'Send', h('kbd', null, 'Enter')),
        live ? h('button', { type: 'button', class: 'btn', onClick: () => send({ queue: true }) }, 'Queue', h('kbd', null, 'Ctrl+Enter')) : null,
        live ? h('button', { type: 'button', class: 'btn btn-danger', onClick: () => stop() }, 'Stop') : null,
      ),
    );
  };

  const selectedBranch = (st) => flattenBranches(st.tree?.branches ?? []).find((r) => r.branch.id === st.selectedBranchId)?.branch ?? null;

  const renderCanvasPane = (st) => {
    if (st.view !== 'session') return;
    const rows = flattenBranches(st.tree?.branches ?? []);
    const running = rows.filter((r) => r.branch.status === 'running').length;
    mount(
      regions.canvas,
      h(
        'div',
        { class: 'canvas-wrap' },
        h('div', { class: 'pane-title canvas-title' }, h('span', null, 'Branches'), h('span', null, st.tree ? `${rows.length} total · ${running} running · j/k select · Enter open` : '')),
        st.tree
          ? renderCanvas({ tree: st.tree, selectedId: st.selectedBranchId, onSelect: (b) => store.setState({ selectedBranchId: b.id }) })
          : h('div', { class: 'empty' }, 'Loading…'),
      ),
    );
  };

  const renderOutput = (st) => {
    if (st.view !== 'session') return;
    const b = selectedBranch(st);
    if (!b) {
      mount(regions.output, h('div', { class: 'output-wrap' }, h('div', { class: 'pane-title' }, h('span', null, 'Output'), h('span', null, 'select a branch to see what it brought back'))));
      return;
    }
    const r = b.returned ?? {};
    mount(
      regions.output,
      h(
        'div',
        { class: 'output-wrap' },
        h(
          'div',
          { class: 'pane-title' },
          h('span', null, `${b.kind === 'task' ? 'Task' : 'Session'}: ${b.label}`),
          h(
            'span',
            { class: 'header-actions' },
            b.sessionId ? h('button', { type: 'button', class: 'btn btn-primary', onClick: () => openSession(b.sessionId) }, 'Open', h('kbd', null, 'Enter')) : null,
            h('button', { type: 'button', class: 'btn', onClick: () => store.setState({ selectedBranchId: null }) }, 'Close', h('kbd', null, 'Esc')),
          ),
        ),
        h(
          'div',
          { class: 'pane-body' },
          h(
            'div',
            { class: 'meta-row' },
            h('span', { class: `status status-${statusTone(b.status)}` }, b.status),
            r.engine ? h('span', { class: 'chip' }, r.engine) : null,
            r.model ? h('span', { class: 'chip' }, r.model) : null,
            r.branch ? h('span', { class: 'chip' }, `⎇ ${r.branch}`) : null,
            b.startedAt ? h('span', { class: 'chip' }, `started ${elapsedLabel(b.startedAt, { ago: true })}`) : null,
            b.endedAt ? h('span', { class: 'chip' }, `ended ${elapsedLabel(b.endedAt, { ago: true })}`) : null,
          ),
          h('div', { class: 'md', html: renderMarkdown(r.summary || '_No report yet._') }),
        ),
      ),
    );
  };

  const openPalette = () => store.setState({ paletteOpen: true, paletteQuery: '', paletteIndex: 0 });
  const choose = (it) => (it.kind === 'session' ? openSession(it.id) : selectGoal(it.id, { focus: 'right' }));
  // Built once so the search input is never detached (detaching it drops focus while typing).
  const paletteInput = h('input', {
    class: 'palette-input',
    placeholder: 'Jump to a goal or session…   ↑/↓ select · Enter open · Esc close',
    onInput: (e) => store.setState({ paletteQuery: e.target.value, paletteIndex: 0 }),
    onKeydown: (e) => {
      const cur = store.getState();
      const list = paletteItems(cur, cur.paletteQuery);
      if (e.key === 'ArrowDown') { e.preventDefault(); store.setState({ paletteIndex: Math.min(cur.paletteIndex + 1, list.length - 1) }); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); store.setState({ paletteIndex: Math.max(cur.paletteIndex - 1, 0) }); }
      else if (e.key === 'Enter') { e.preventDefault(); if (list[cur.paletteIndex]) choose(list[cur.paletteIndex]); }
      else if (e.key === 'Escape') { e.preventDefault(); store.setState({ paletteOpen: false }); }
    },
  });
  const paletteList = h('div', { class: 'palette-list' });
  const paletteOverlay = h('div', { class: 'palette-overlay', style: { display: 'none' } }, h('div', { class: 'palette-dialog', role: 'dialog' }, paletteInput, paletteList));
  paletteOverlay.addEventListener?.('mousedown', (e) => { if (e.target === paletteOverlay) store.setState({ paletteOpen: false }); });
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
          h('button', { type: 'button', tabindex: -1, class: ['list-item', i === st.paletteIndex ? 'is-active' : ''], onMousedown: (e) => e.preventDefault(), onClick: () => choose(it) }, h('span', { class: 'li-title' }, `${it.kind === 'goal' ? '◎' : '○'} ${it.label}`), h('span', { class: 'badge' }, `${it.kind} · ${it.hint ?? ''}`)),
        ),
      ),
    );
  };
  // ---------- render loop: re-render only regions whose inputs changed ----------
  const memo = {};
  const changed = (key, ...deps) => {
    const sig = JSON.stringify(deps);
    if (memo[key] === sig) return false;
    memo[key] = sig;
    return true;
  };
  const render = () => {
    const st = store.getState();
    doc?.documentElement?.setAttribute?.('data-theme', st.theme);
    shell.dataset.view = st.view;
    if (changed('header', st.connected, st.error, st.leftOpen, st.theme, st.approvals?.length)) renderHeader(st);
    if (changed('left', st.goals, st.sessions, st.pins, st.unseen, st.approvals, st.filters, st.leftMode, st.selectedGoalId, st.selectedSessionId, st.leftOpen, st.focus)) renderLeft(st);
    if (changed('goal', st.view, st.goalDetail, st.goalSection, st.pins, st.unseen, st.view === 'goal' ? (st.goals ?? []).find((g) => g.id === st.selectedGoalId) : null, st.selectedGoalId)) renderGoal(st);
    if (changed('omni', st.omniOpen, st.draft, st.models, st.loops, st.omniSending, st.omniError, st.omniMatchIndex, st.omniOpen ? st.goals : null, st.selectedGoalId)) {
      omnibar.render({ open: st.omniOpen, draft: st.draft, goals: st.goals, projects: projectOptions(st.goals ?? []).filter((p) => p !== 'all' && p !== '(none)'), models: st.models, loops: st.loops, matches: omniMatches(st), matchIndex: st.omniMatchIndex, sending: st.omniSending, error: st.omniError, selectedGoalId: st.selectedGoalId });
    }
    if (changed('chat', st.view, st.detail, st.approvals, st.selectedSessionId, st.sending, st.goals?.length)) renderChat(st);
    if (changed('canvas', st.view, st.tree, st.selectedBranchId)) renderCanvasPane(st);
    if (changed('output', st.view, st.tree, st.selectedBranchId)) renderOutput(st);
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
    const st = store.getState();
    const ctrl = e.ctrlKey || e.metaKey;
    const key = String(e.key ?? '');
    const lower = key.toLowerCase();
    // The omnibar handles its own keys (Esc, Enter, Alt+hotkeys) and marks them handled.
    if (e.defaultPrevented) return;
    if (ctrl && (lower === 'p' || (lower === 'k' && e.shiftKey))) {
      e.preventDefault();
      if (st.paletteOpen) store.setState({ paletteOpen: false });
      else { store.setState({ omniOpen: false }); openPalette(); }
      return;
    }
    if (ctrl && lower === 'k') { e.preventDefault(); st.omniOpen ? store.setState({ omniOpen: false }) : openOmnibar(); return; }
    if (st.omniOpen) return;
    if (ctrl && lower === 'b') { e.preventDefault(); store.setState({ leftOpen: !st.leftOpen }); return; }
    if (ctrl && lower === 'n') { e.preventDefault(); openOmnibar(st.view === 'goal' && st.focus === 'right' && st.selectedGoalId != null ? { goalId: st.selectedGoalId } : { type: st.draft.type === 'session' ? 'goal' : st.draft.type }); return; }
    if (ctrl && lower === 'r') { e.preventDefault(); void loadSnapshot(); void loadGoal(); void loadSession(); return; }
    if (ctrl && lower === 'g') { e.preventDefault(); if (st.selectedGoalId != null) selectGoal(st.selectedGoalId, { focus: 'right' }); return; }
    if (st.paletteOpen) return;
    if (key === 'Escape') {
      if (isEditableTarget(e.target)) { e.target.blur?.(); return; }
      back();
      return;
    }
    if (isEditableTarget(e.target) || ctrl || e.altKey) return;

    if (key === '/') { e.preventDefault(); store.setState({ focus: 'left', leftOpen: true }); searchInput.focus?.(); return; }
    if (key === 'm') { store.setState({ leftMode: st.leftMode === 'goals' ? 'sessions' : 'goals' }); savePrefs(); return; }
    if (key === 'h' || key === 'ArrowLeft') { store.setState({ focus: 'left' }); return; }
    if (key === 'l' || key === 'ArrowRight') { store.setState({ focus: 'right' }); return; }

    // Session view, right side: branches and the composer.
    if (st.view === 'session' && st.focus === 'right') {
      const rows = flattenBranches(st.tree?.branches ?? []);
      const idx = rows.findIndex((r) => r.branch.id === st.selectedBranchId);
      if (key === 'j' || key === 'ArrowDown') { e.preventDefault(); const r = rows[Math.min(idx + 1, rows.length - 1)]; if (r) store.setState({ selectedBranchId: r.branch.id }); return; }
      if (key === 'k' || key === 'ArrowUp') { e.preventDefault(); const r = rows[Math.max(idx - 1, 0)]; if (r) store.setState({ selectedBranchId: r.branch.id }); return; }
      if (key === 'Enter' && idx >= 0 && rows[idx].branch.sessionId) { e.preventDefault(); openSession(rows[idx].branch.sessionId); return; }
      if (key === 'i') { e.preventDefault(); focusComposer(); return; }
      return;
    }

    // Goal view, right side: sections.
    if (st.view === 'goal' && st.focus === 'right' && /^[1-5]$/.test(key)) { store.setState({ goalSection: GOAL_SECTIONS[Number(key) - 1] }); return; }

    // Left list navigation (also works while the goal view is focused).
    if (key === 'j' || key === 'ArrowDown') { e.preventDefault(); moveLeft(1); return; }
    if (key === 'k' || key === 'ArrowUp') { e.preventDefault(); moveLeft(-1); return; }
    if (key === 'Enter') {
      e.preventDefault();
      if (st.leftMode === 'sessions' && st.selectedSessionId) openSession(st.selectedSessionId);
      else if (st.selectedGoalId != null) selectGoal(st.selectedGoalId, { focus: 'right' });
      return;
    }
    if (st.leftMode === 'goals' && st.view === 'goal' && st.selectedGoalId != null) {
      const g = currentGoal();
      const closed = isClosed(g?.status);
      if (key === 'P') return void goalAction('pin');
      if (key === 'n') return openOmnibar({ goalId: st.selectedGoalId });
      if (key === 'a' && !closed) return void goalAction('autopilot');
      if (key === 'u' && !closed) return void goalAction(st.goalDetail?.blockedReason || g?.status === 'blocked' ? 'resume' : 'pause');
      if (key === 'd' && !closed) return void goalAction('done');
      if (key === 'x' && !closed) return void goalAction('drop');
      if (key === 'r' && closed) return void goalAction('reopen');
      if (key === 'g') { store.setState((p) => ({ filters: { ...p.filters, grouped: !p.filters.grouped } })); savePrefs(); return; }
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

  // ---------- live data ----------
  store.connect('/api/events');
  let lastUpdated = null;
  let lastGoalActive = null;
  const poll = setInterval(() => {
    const st = store.getState();
    if (st.view === 'session') {
      const s = (st.sessions ?? []).find((x) => x.id === st.selectedSessionId);
      if (s && (isRunning(s.status) || s.updatedAt !== lastUpdated)) {
        lastUpdated = s.updatedAt;
        void loadSession();
      }
    } else if (st.view === 'goal' && st.selectedGoalId != null) {
      const g = (st.goals ?? []).find((x) => x.id === st.selectedGoalId);
      const sig = `${g?.lastActiveAt}|${g?.status}|${g?.autopilot}`;
      if (g && sig !== lastGoalActive) {
        lastGoalActive = sig;
        void loadGoal();
      }
    }
  }, POLL_MS);

  render();
  void loadSnapshot().then(() => {
    const hash = win?.location?.hash ?? '';
    const s = /#s=([^&]+)/.exec(hash);
    const g = /#g=(\d+)/.exec(hash);
    if (s) openSession(decodeURIComponent(s[1]));
    else if (g) selectGoal(Number(g[1]));
    else {
      const st = store.getState();
      const first = goalRows(filterGoals(st.goals, st.filters), st.pins, { grouped: st.filters.grouped }).order[0];
      if (first) selectGoal(first.id);
    }
  });

  return () => {
    clearInterval(poll);
    unsubscribe();
    win?.removeEventListener?.('keydown', onKeyDown);
    store.disconnect();
  };
}

if (typeof globalThis.document !== 'undefined' && globalThis.document.getElementById?.('app')) {
  createApp({ root: globalThis.document.getElementById('app') });
}
