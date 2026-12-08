import { h, mount } from './lib/h.mjs';
import { isEditableTarget } from './lib/keys.mjs';
import { renderMarkdown } from './lib/markdown.mjs';
import { createStore } from './lib/store.mjs';
import { flattenBranches, renderCanvas } from './components/canvas.mjs';

const POLL_MS = 1500;
const LIVE = new Set(['running', 'working', 'starting']);

const sessionTitle = (s) => s?.shortTitle || s?.title || s?.id || '';
const isLive = (s) => LIVE.has(String(s?.status ?? '').toLowerCase());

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

/** Palette items: sessions and goals, ranked by fuzzy match, live/needing-you first on empty query. */
export function paletteItems(state, query) {
  const items = [
    ...(state.sessions ?? []).map((s) => ({ kind: 'session', id: s.id, label: sessionTitle(s), hint: s.status, live: isLive(s) })),
    ...(state.goals ?? [])
      .filter((g) => !['done', 'dropped', 'closed'].includes(String(g.status)))
      .map((g) => ({ kind: 'goal', id: g.id, label: `#${g.id} ${g.title ?? ''}`, hint: g.status, live: false })),
  ];
  return items
    .map((it) => ({ ...it, score: fuzzyScore(query, it.label) + (it.live ? 0.5 : 0) }))
    .filter((it) => it.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 40);
}

export function createApp({ root, store = createStore(), doc = globalThis.document, win = globalThis.window } = {}) {
  store.setState({
    detail: null,
    tree: null,
    selectedBranchId: null,
    railOpen: true,
    paletteQuery: '',
    paletteIndex: 0,
    sending: false,
    theme: win?.localStorage?.getItem('relie-theme') || 'navy',
  });

  // ---------- data ----------
  const loadSelected = async () => {
    const id = store.getState().selectedSessionId;
    if (!id) return;
    try {
      const [detail, tree] = await Promise.all([
        store.fetchJson(`/api/sessions/${encodeURIComponent(id)}`),
        store.fetchJson(`/api/tree/${encodeURIComponent(id)}`).catch(() => null),
      ]);
      if (store.getState().selectedSessionId === id) store.setState({ detail, tree, error: null });
    } catch (err) {
      store.setState({ error: err.message });
    }
  };

  const selectSession = (id) => {
    store.setState({ selectedSessionId: id, detail: null, tree: null, selectedBranchId: null, paletteOpen: false });
    win?.history?.replaceState?.(null, '', `#s=${encodeURIComponent(id)}`);
    void loadSelected();
    focusComposer();
  };

  const selectGoal = (goalId) => {
    const sessions = (store.getState().sessions ?? []).filter((s) => s.goalId === goalId);
    store.setState({ selectedGoalId: goalId, paletteOpen: false });
    if (sessions[0]) selectSession(sessions[0].id);
  };

  const send = async ({ queue = false } = {}) => {
    const text = composer.value.trim();
    if (!text || store.getState().sending) return;
    const id = store.getState().selectedSessionId;
    store.setState({ sending: true });
    try {
      if (id) {
        await store.fetchJson(`/api/sessions/${encodeURIComponent(id)}/messages`, {
          method: 'POST',
          body: JSON.stringify(queue ? { prompt: text, queue: true } : { prompt: text }),
        });
      } else {
        const res = await store.fetchJson('/api/sessions', { method: 'POST', body: JSON.stringify({ prompt: text }) });
        if (res?.id) selectSession(res.id);
      }
      composer.value = '';
      store.appendOutput({ kind: queue ? 'queued' : 'sent', text: text.slice(0, 120) });
      await store.refresh();
      await loadSelected();
    } catch (err) {
      store.setState({ error: err.message });
    } finally {
      store.setState({ sending: false });
    }
  };

  const stop = async () => {
    const id = store.getState().selectedSessionId;
    if (!id) return;
    try {
      await store.fetchJson(`/api/sessions/${encodeURIComponent(id)}/stop`, { method: 'POST', body: '{}' });
      await loadSelected();
    } catch (err) {
      store.setState({ error: err.message });
    }
  };

  const answer = async (approval, allow, always = false) => {
    try {
      await store.fetchJson(`/api/approvals/${encodeURIComponent(approval.id)}`, {
        method: 'POST',
        body: JSON.stringify({ allow, always }),
      });
      await store.refresh();
    } catch (err) {
      store.setState({ error: err.message });
    }
  };

  // ---------- persistent DOM (so typing and scroll survive re-renders) ----------
  const composer = h('textarea', {
    class: 'composer-input',
    rows: 3,
    placeholder: 'Talk to the trunk…  Enter send · Shift+Enter newline · Ctrl+Enter queue',
    onKeydown: (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        void send({ queue: e.ctrlKey || e.metaKey });
      }
    },
  });
  const focusComposer = () => setTimeout(() => composer.focus?.(), 0);

  const regions = {
    header: h('header', { class: 'pane-header' }),
    rail: h('nav', { class: 'pane-rail' }),
    trunkHead: h('div', { class: 'pane-title' }),
    transcript: h('div', { class: 'transcript' }),
    approvals: h('div', { class: 'approvals' }),
    composerBar: h('div', { class: 'composer-bar' }),
    canvas: h('main', { class: 'pane-canvas relie-dots-bg', 'aria-label': 'Branches' }),
    output: h('section', { class: 'pane-output', 'aria-label': 'Output' }),
    palette: h('div', { class: 'palette-host' }),
  };
  const shell = h(
    'div',
    { class: 'shell-grid' },
    regions.header,
    regions.rail,
    h(
      'aside',
      { class: 'pane-trunk', 'aria-label': 'Trunk' },
      regions.trunkHead,
      regions.transcript,
      regions.approvals,
      h('div', { class: 'composer' }, composer, regions.composerBar),
    ),
    regions.canvas,
    regions.output,
  );
  mount(root, shell);
  root.appendChild(regions.palette);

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
          st.error ? h('span', { class: 'badge badge-apricot', title: st.error }, `⚠ ${st.error.slice(0, 80)}`) : null,
        ),
        h(
          'div',
          { class: 'header-actions' },
          h('button', { type: 'button', class: 'btn', onClick: () => openPalette() }, 'Jump  Ctrl+K'),
          h('button', { type: 'button', class: 'btn', onClick: () => store.setState({ railOpen: !st.railOpen }) }, 'Rail  Ctrl+B'),
          h('button', { type: 'button', class: 'btn', onClick: () => newTrunk() }, 'New trunk  Ctrl+N'),
          h(
            'button',
            {
              type: 'button',
              class: 'btn',
              onClick: () => {
                const theme = st.theme === 'navy' ? 'beige' : 'navy';
                win?.localStorage?.setItem('relie-theme', theme);
                store.setState({ theme });
              },
            },
            st.theme === 'navy' ? '☀' : '☾',
          ),
        ),
      ),
    );

  const renderRail = (st) => {
    shell.classList?.toggle('rail-closed', !st.railOpen);
    const sessions = [...(st.sessions ?? [])].sort((a, b) => Number(isLive(b)) - Number(isLive(a)));
    const approvalsBySession = new Set((st.approvals ?? []).map((a) => a.sessionId));
    const goals = (st.goals ?? []).filter((g) => !['done', 'dropped', 'closed'].includes(String(g.status)));
    mount(
      regions.rail,
      h(
        'div',
        { class: 'rail-body' },
        h('div', { class: 'pane-title' }, h('span', null, 'Sessions'), h('span', null, String(sessions.length))),
        ...sessions.map((s) =>
          h(
            'button',
            { type: 'button', class: ['list-item', s.id === st.selectedSessionId ? 'is-active' : ''], onClick: () => selectSession(s.id), title: s.title },
            h('span', { class: 'li-title' }, `${isLive(s) ? '● ' : ''}${sessionTitle(s)}`),
            approvalsBySession.has(s.id) ? h('span', { class: 'badge badge-apricot' }, 'needs you') : h('span', { class: 'badge' }, s.status ?? ''),
          ),
        ),
        h('div', { class: 'pane-title' }, h('span', null, 'Goals'), h('span', null, String(goals.length))),
        ...goals.map((g) =>
          h(
            'button',
            { type: 'button', class: ['list-item', g.id === st.selectedGoalId ? 'is-active' : ''], onClick: () => selectGoal(g.id), title: g.doneWhen ?? '' },
            h('span', { class: 'li-title' }, `#${g.id} ${g.title ?? ''}`),
            h('span', { class: 'badge' }, g.status ?? ''),
          ),
        ),
      ),
    );
  };

  let lastTranscriptSession;
  const renderTrunk = (st) => {
    const session = st.detail?.session ?? (st.sessions ?? []).find((s) => s.id === st.selectedSessionId);
    mount(
      regions.trunkHead,
      h(
        'div',
        { class: 'trunk-head' },
        h('span', { class: 'li-title' }, session ? sessionTitle(session) : 'New trunk'),
        session ? h('span', { class: isLive(session) ? 'badge badge-ok' : 'badge' }, session.status) : null,
        session?.model ? h('span', { class: 'badge' }, session.model) : null,
      ),
    );

    // Transcript: keep the user's scroll position unless they were at the bottom.
    const el = regions.transcript;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    const turns = st.detail?.turns ?? [];
    const activity = st.detail?.activity;
    mount(
      el,
      h(
        'div',
        null,
        !session ? h('div', { class: 'empty' }, h('p', null, 'Start a new trunk: type below and press Enter.'), h('p', null, 'Or pick a session on the left (Ctrl+K to jump).')) : null,
        ...turns.map((t) =>
          h(
            'div',
            { class: `turn turn-${t.role === 'user' ? 'user' : 'agent'}` },
            h('div', { class: 'turn-role' }, t.role === 'user' ? 'you' : 'trunk'),
            h('div', { class: 'md', html: renderMarkdown(t.text ?? '') }),
          ),
        ),
        session && isLive(session) && activity
          ? h(
              'div',
              { class: 'activity' },
              h('div', { class: 'activity-step' }, `◌ ${activity.activeStep ?? 'working…'}`),
              ...(activity.logs ?? []).slice(-8).map((l) => h('div', { class: 'output-line' }, l)),
            )
          : null,
      ),
    );
    if (atBottom || lastTranscriptSession !== st.selectedSessionId) el.scrollTop = el.scrollHeight;
    lastTranscriptSession = st.selectedSessionId;

    const pending = (st.approvals ?? []).filter((a) => !st.selectedSessionId || a.sessionId === st.selectedSessionId);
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

    mount(
      regions.composerBar,
      h(
        'div',
        { class: 'composer-actions' },
        h('button', { type: 'button', class: 'btn btn-primary', disabled: st.sending, onClick: () => send() }, st.sending ? 'Sending…' : session ? 'Send' : 'Start trunk'),
        session && isLive(session) ? h('button', { type: 'button', class: 'btn', onClick: () => send({ queue: true }) }, 'Queue') : null,
        session && isLive(session) ? h('button', { type: 'button', class: 'btn btn-danger', onClick: () => stop() }, 'Stop') : null,
      ),
    );
  };

  const selectedBranch = (st) => flattenBranches(st.tree?.branches ?? []).find((r) => r.branch.id === st.selectedBranchId)?.branch ?? null;

  const renderCanvasPane = (st) => {
    const rows = flattenBranches(st.tree?.branches ?? []);
    const running = rows.filter((r) => r.branch.status === 'running').length;
    mount(
      regions.canvas,
      h(
        'div',
        { class: 'canvas-wrap' },
        h(
          'div',
          { class: 'pane-title canvas-title' },
          h('span', null, 'Branches'),
          h('span', null, st.tree ? `${rows.length} total · ${running} running · ↑↓ select · Enter pick up` : ''),
        ),
        st.tree
          ? renderCanvas({ tree: st.tree, selectedId: st.selectedBranchId, onSelect: (b) => store.setState({ selectedBranchId: b.id }) })
          : h('div', { class: 'empty' }, st.selectedSessionId ? 'Loading tree…' : 'Pick or start a trunk to see its branches.'),
      ),
    );
  };

  const renderOutput = (st) => {
    const b = selectedBranch(st);
    if (!b) {
      const lines = st.output ?? [];
      mount(
        regions.output,
        h(
          'div',
          { class: 'output-wrap' },
          h('div', { class: 'pane-title' }, h('span', null, 'Output'), h('span', null, 'select a branch to see what it brought back')),
          h('div', { class: 'pane-body' }, lines.length === 0 ? h('div', { class: 'output-line' }, 'Waiting for events…') : null, ...lines.slice(-50).map((e) => h('div', { class: 'output-line' }, `[${e.kind}] ${e.text}`))),
        ),
      );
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
            b.sessionId ? h('button', { type: 'button', class: 'btn btn-primary', onClick: () => selectSession(b.sessionId) }, 'Pick up  ⏎') : null,
            h('button', { type: 'button', class: 'btn', onClick: () => store.setState({ selectedBranchId: null }) }, 'Close  Esc'),
          ),
        ),
        h(
          'div',
          { class: 'pane-body' },
          h(
            'div',
            { class: 'meta-row' },
            h('span', { class: `badge status-badge-${b.status}` }, b.status),
            r.engine ? h('span', { class: 'badge' }, r.engine) : null,
            r.model ? h('span', { class: 'badge' }, r.model) : null,
            r.branch ? h('span', { class: 'badge' }, `⎇ ${r.branch}`) : null,
            b.startedAt ? h('span', { class: 'badge' }, `started ${String(b.startedAt).slice(0, 16).replace('T', ' ')}`) : null,
            b.endedAt ? h('span', { class: 'badge' }, `ended ${String(b.endedAt).slice(0, 16).replace('T', ' ')}`) : null,
          ),
          h('div', { class: 'md', html: renderMarkdown(r.summary || '_No report yet._') }),
        ),
      ),
    );
  };

  const openPalette = () => {
    store.setState({ paletteOpen: true, paletteQuery: '', paletteIndex: 0 });
  };
  const newTrunk = () => {
    store.setState({ selectedSessionId: null, detail: null, tree: null, selectedBranchId: null });
    win?.history?.replaceState?.(null, '', '#');
    focusComposer();
  };

  let paletteInput = null;
  const renderPalette = (st) => {
    if (!st.paletteOpen) {
      mount(regions.palette, h('div', null));
      paletteInput = null;
      return;
    }
    const items = paletteItems(st, st.paletteQuery);
    const choose = (it) => (it.kind === 'session' ? selectSession(it.id) : selectGoal(it.id));
    if (!paletteInput) {
      paletteInput = h('input', {
        class: 'palette-input',
        placeholder: 'Jump to a session or goal…',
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
    }
    mount(
      regions.palette,
      h(
        'div',
        { class: 'palette-overlay', onClick: (e) => { if (e.target === e.currentTarget) store.setState({ paletteOpen: false }); } },
        h(
          'div',
          { class: 'palette-dialog', role: 'dialog' },
          paletteInput,
          h(
            'div',
            { class: 'palette-list' },
            items.length === 0 ? h('div', { class: 'empty' }, 'No matches') : null,
            ...items.map((it, i) =>
              h(
                'button',
                { type: 'button', class: ['list-item', i === st.paletteIndex ? 'is-active' : ''], onClick: () => choose(it) },
                h('span', { class: 'li-title' }, `${it.kind === 'goal' ? '◎' : it.live ? '●' : '○'} ${it.label}`),
                h('span', { class: 'badge' }, `${it.kind} · ${it.hint ?? ''}`),
              ),
            ),
          ),
        ),
      ),
    );
    setTimeout(() => paletteInput?.focus?.(), 0);
  };

  // ---------- render loop (only re-render regions whose inputs changed) ----------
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
    if (changed('header', st.connected, st.error, st.railOpen, st.theme)) renderHeader(st);
    if (changed('rail', st.sessions, st.goals, st.approvals, st.selectedSessionId, st.selectedGoalId, st.railOpen)) renderRail(st);
    if (changed('trunk', st.detail, st.approvals, st.selectedSessionId, st.sending, st.sessions?.find((s) => s.id === st.selectedSessionId)?.status)) renderTrunk(st);
    if (changed('canvas', st.tree, st.selectedBranchId, st.selectedSessionId)) renderCanvasPane(st);
    if (changed('output', st.tree, st.selectedBranchId, st.output)) renderOutput(st);
    if (changed('palette', st.paletteOpen, st.paletteQuery, st.paletteIndex, st.paletteOpen ? st.sessions : null)) renderPalette(st);
  };
  const unsubscribe = store.subscribe(render);

  // ---------- keys ----------
  const onKeyDown = (e) => {
    const st = store.getState();
    const ctrl = e.ctrlKey || e.metaKey;
    const key = String(e.key ?? '').toLowerCase();
    if (ctrl && key === 'k') { e.preventDefault(); st.paletteOpen ? store.setState({ paletteOpen: false }) : openPalette(); return; }
    if (ctrl && key === 'b') { e.preventDefault(); store.setState({ railOpen: !st.railOpen }); return; }
    if (ctrl && key === 'n') { e.preventDefault(); newTrunk(); return; }
    if (ctrl && key === 'r') { e.preventDefault(); void store.refresh(); void loadSelected(); return; }
    if (st.paletteOpen) return;
    if (key === 'escape') {
      if (st.selectedBranchId) store.setState({ selectedBranchId: null });
      else if (doc?.activeElement === composer) composer.blur?.();
      return;
    }
    if (isEditableTarget(e.target)) return;
    const rows = flattenBranches(st.tree?.branches ?? []);
    const idx = rows.findIndex((r) => r.branch.id === st.selectedBranchId);
    if (key === 'arrowdown' || key === 'j') { e.preventDefault(); const r = rows[Math.min(idx + 1, rows.length - 1)]; if (r) store.setState({ selectedBranchId: r.branch.id }); }
    else if (key === 'arrowup' || key === 'k') { e.preventDefault(); const r = rows[Math.max(idx - 1, 0)]; if (r) store.setState({ selectedBranchId: r.branch.id }); }
    else if (key === 'enter' && idx >= 0 && rows[idx].branch.sessionId) { e.preventDefault(); selectSession(rows[idx].branch.sessionId); }
    else if (key === '/' || key === 'i') { e.preventDefault(); focusComposer(); }
  };
  win?.addEventListener?.('keydown', onKeyDown);

  // ---------- live data ----------
  store.connect('/api/events');
  let lastUpdated = null;
  const poll = setInterval(() => {
    const st = store.getState();
    const s = (st.sessions ?? []).find((x) => x.id === st.selectedSessionId);
    // Running sessions change activity without touching the DB, so poll them; otherwise follow updatedAt.
    if (s && (isLive(s) || s.updatedAt !== lastUpdated)) {
      lastUpdated = s.updatedAt;
      void loadSelected();
    }
  }, POLL_MS);

  render();
  void store.refresh().then(() => {
    const m = /#s=([^&]+)/.exec(win?.location?.hash ?? '');
    if (m) selectSession(decodeURIComponent(m[1]));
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
