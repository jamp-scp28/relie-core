import { stepTabId } from './keys.mjs';

const MAX_OUTPUT_ITEMS = 200;

/**
 * Creates a lightweight observable state store for the Relie web shell.
 * Dependency-injectable `fetchImpl` and `EventSourceImpl` allow unit testing in Node.
 *
 * @param {object} [opts]
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {typeof EventSource} [opts.EventSourceImpl]
 * @param {string} [opts.baseUrl='']
 */
export function createStore({
  fetchImpl = globalThis.fetch,
  EventSourceImpl = globalThis.EventSource,
  baseUrl = '',
} = {}) {
  let state = {
    connected: false,
    loading: false,
    error: null,
    theme: 'beige',
    activeTab: 'projects',
    activeRoot: null,
    selectedSessionId: null,
    selectedGoalId: null,
    paletteOpen: false,
    projects: [],
    goals: [],
    sessions: [],
    approvals: [],
    output: [],
    lastEventAt: null,
  };

  const listeners = new Set();
  let eventSource = null;

  function getState() {
    return state;
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function setState(patchOrUpdater) {
    const nextPatch = typeof patchOrUpdater === 'function' ? patchOrUpdater(state) : patchOrUpdater;
    if (!nextPatch || typeof nextPatch !== 'object') return state;
    state = { ...state, ...nextPatch };
    for (const listener of listeners) {
      listener(state);
    }
    return state;
  }

  function appendOutput(entry) {
    const item = typeof entry === 'string'
      ? { ts: Date.now(), kind: 'info', text: entry }
      : { ts: Date.now(), kind: 'info', ...entry };
    setState((prev) => ({
      output: [...prev.output, item].slice(-MAX_OUTPUT_ITEMS),
    }));
  }

  async function fetchJson(path, options = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('fetch implementation is not available');
    }
    const headers = {
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    };
    const res = await fetchImpl(`${baseUrl}${path}`, {
      ...options,
      headers,
    });
    const text = typeof res.text === 'function' ? await res.text() : '';
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!res.ok) {
      const msg = json?.error ?? json?.message ?? (text || res.statusText || `HTTP ${res.status}`);
      throw new Error(String(msg));
    }
    return json;
  }

  async function refresh() {
    setState({ loading: true, error: null });
    try {
      const [projectsRes, goalsRes, sessionsRes, approvalsRes] = await Promise.allSettled([
        fetchJson('/api/projects'),
        fetchJson('/api/goals'),
        fetchJson('/api/sessions'),
        fetchJson('/api/approvals'),
      ]);

      const patch = { loading: false };
      if (projectsRes.status === 'fulfilled' && projectsRes.value) {
        patch.projects = projectsRes.value.projects ?? projectsRes.value ?? [];
      }
      if (goalsRes.status === 'fulfilled' && goalsRes.value) {
        patch.goals = goalsRes.value.goals ?? goalsRes.value ?? [];
      }
      if (sessionsRes.status === 'fulfilled' && sessionsRes.value) {
        patch.sessions = sessionsRes.value.sessions ?? sessionsRes.value ?? [];
      }
      if (approvalsRes.status === 'fulfilled' && approvalsRes.value) {
        patch.approvals = approvalsRes.value.approvals ?? approvalsRes.value ?? [];
      }

      const allFailed = [projectsRes, goalsRes, sessionsRes, approvalsRes].every((r) => r.status === 'rejected');
      if (allFailed) {
        patch.error = projectsRes.reason?.message ?? 'Failed to refresh state';
      }
      setState(patch);
      return state;
    } catch (err) {
      setState({ loading: false, error: err?.message ?? String(err) });
      return state;
    }
  }

  function handleServerEvent(rawData) {
    let payload = rawData;
    if (typeof rawData === 'string') {
      try {
        payload = JSON.parse(rawData);
      } catch {
        appendOutput({ kind: 'event', text: rawData });
        setState({ lastEventAt: Date.now() });
        return;
      }
    }

    setState({ lastEventAt: Date.now() });
    if (!payload || typeof payload !== 'object') return;

    const patch = {};
    if (Array.isArray(payload.projects)) patch.projects = payload.projects;
    if (Array.isArray(payload.goals)) patch.goals = payload.goals;
    if (Array.isArray(payload.sessions)) patch.sessions = payload.sessions;
    if (Array.isArray(payload.approvals)) patch.approvals = payload.approvals;
    if (Array.isArray(payload.pins)) patch.pins = payload.pins;
    if (Array.isArray(payload.unseen)) patch.unseen = payload.unseen;
    if ('adaptive' in payload) patch.adaptive = payload.adaptive ?? null;
    if ('worker' in payload) patch.worker = payload.worker && typeof payload.worker === 'object' ? payload.worker : null;
    if (Object.keys(patch).length > 0) setState(patch);

    if (payload.text || payload.message || payload.type) {
      appendOutput({
        kind: payload.kind ?? payload.type ?? 'event',
        text: payload.text ?? payload.message ?? JSON.stringify(payload),
      });
    }
  }

  function connect(url = '/api/events') {
    disconnect();
    if (typeof EventSourceImpl !== 'function') return null;

    const es = new EventSourceImpl(`${baseUrl}${url}`);
    eventSource = es;

    es.onopen = () => {
      setState({ connected: true, error: null });
    };
    es.onerror = () => {
      setState({ connected: false });
    };
    es.onmessage = (event) => {
      handleServerEvent(event?.data);
    };
    es.addEventListener?.('island', (event) => handleIslandEvent(event?.data));
    return es;
  }

  const islandListeners = new Set();
  /** Subscribes to Relie Island UI actions (focus goal, open session, type...). */
  function onIslandAction(fn) {
    islandListeners.add(fn);
    return () => islandListeners.delete(fn);
  }

  function handleIslandEvent(rawData) {
    let action;
    try {
      action = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
    } catch {
      return;
    }
    if (!action || typeof action !== 'object' || typeof action.type !== 'string') return;
    for (const fn of islandListeners) {
      try {
        fn(action);
      } catch {
        // One broken listener must not stop the others.
      }
    }
  }

  function disconnect() {
    if (eventSource && typeof eventSource.close === 'function') {
      eventSource.close();
    }
    eventSource = null;
    if (state.connected) {
      setState({ connected: false });
    }
  }

  function selectTab(tab) {
    setState({ activeTab: tab, paletteOpen: false });
  }

  function stepTab(delta = 1) {
    setState((prev) => ({ activeTab: stepTabId(prev.activeTab, delta) }));
  }

  function selectRoot(root) {
    setState({ activeRoot: root });
  }

  function selectSession(sessionId) {
    setState({ selectedSessionId: sessionId, paletteOpen: false });
  }

  function selectGoal(goalId) {
    setState({ selectedGoalId: goalId, paletteOpen: false });
  }

  function togglePalette(force) {
    setState((prev) => ({
      paletteOpen: typeof force === 'boolean' ? force : !prev.paletteOpen,
    }));
  }

  function toggleTheme() {
    setState((prev) => ({
      theme: prev.theme === 'navy' ? 'beige' : 'navy',
    }));
  }

  function handleKeyAction(action) {
    if (!action) return;
    switch (action.type) {
      case 'command_palette':
        togglePalette();
        break;
      case 'back':
        if (state.paletteOpen) {
          togglePalette(false);
        } else if (state.selectedSessionId != null) {
          setState({ selectedSessionId: null });
        } else if (state.selectedGoalId != null) {
          setState({ selectedGoalId: null });
        }
        break;
      case 'home':
        setState({
          paletteOpen: false,
          selectedSessionId: null,
          selectedGoalId: null,
          activeTab: 'projects',
        });
        break;
      case 'select_tab':
        if (action.tab) selectTab(action.tab);
        break;
      case 'step_tab':
        stepTab(action.delta ?? 1);
        break;
      case 'jump_to_goal': {
        const currentSession = state.sessions.find((s) => s.id === state.selectedSessionId);
        if (currentSession?.goalId != null) {
          selectGoal(currentSession.goalId);
        }
        break;
      }
      case 'refresh':
        void refresh();
        break;
      default:
        break;
    }
  }

  return {
    getState,
    subscribe,
    setState,
    appendOutput,
    fetchJson,
    refresh,
    connect,
    disconnect,
    selectTab,
    stepTab,
    selectRoot,
    selectSession,
    selectGoal,
    togglePalette,
    toggleTheme,
    handleKeyAction,
    handleServerEvent,
    handleIslandEvent,
    onIslandAction,
  };
}
