import { Fragment, h, mount } from './lib/h.mjs';
import { CONSOLE_TABS, resolveShellKeyEvent } from './lib/keys.mjs';
import { renderMarkdown } from './lib/markdown.mjs';
import { createStore } from './lib/store.mjs';

function renderHeader(state, store) {
  const activeTabInfo = CONSOLE_TABS.find((t) => t.id === state.activeTab) ?? CONSOLE_TABS[0];
  return h(
    'header',
    { class: 'pane-header' },
    h(
      'div',
      { class: 'brand-pill' },
      h('span', null, 'Relie'),
      h('span', { class: 'badge badge-apricot' }, `${activeTabInfo.glyph} ${activeTabInfo.label}`),
      h(
        'span',
        { class: state.connected ? 'badge badge-ok' : 'badge' },
        state.connected ? 'Live' : 'Offline',
      ),
    ),
    h(
      'div',
      { class: 'header-actions' },
      h(
        'button',
        {
          type: 'button',
          class: 'btn',
          onClick: () => store.togglePalette(true),
        },
        'Palette (Ctrl+K)',
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'btn',
          onClick: () => store.toggleTheme(),
        },
        state.theme === 'navy' ? 'Beige' : 'Navy',
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'btn',
          onClick: () => store.refresh(),
        },
        state.loading ? 'Refreshing...' : 'Refresh',
      ),
    ),
  );
}

function renderTrunk(state, store) {
  const sessions = state.sessions ?? [];
  const goals = state.goals ?? [];

  return h(
    'aside',
    { class: 'pane-trunk', 'aria-label': 'Trunk' },
    h('div', { class: 'pane-title' }, h('span', null, 'Trunk'), h('span', null, `${sessions.length + goals.length}`)),
    h(
      'div',
      { class: 'pane-body' },
      sessions.length === 0 && goals.length === 0
        ? h('div', { class: 'badge' }, 'No active sessions or goals')
        : null,
      ...sessions.map((s) =>
        h(
          'button',
          {
            type: 'button',
            class: ['list-item', state.selectedSessionId === s.id ? 'is-active' : ''],
            onClick: () => store.selectSession(s.id),
          },
          h('span', null, s.title || s.id),
          h('span', { class: 'badge' }, s.status ?? 'session'),
        ),
      ),
      ...goals.map((g) =>
        h(
          'button',
          {
            type: 'button',
            class: ['list-item', state.selectedGoalId === g.id ? 'is-active' : ''],
            onClick: () => store.selectGoal(g.id),
          },
          h('span', null, `#${g.id} ${g.title ?? ''}`),
          h('span', { class: 'badge' }, g.status ?? 'goal'),
        ),
      ),
    ),
  );
}

function renderCanvas(state) {
  const session = state.sessions.find((s) => s.id === state.selectedSessionId);
  const goal = state.goals.find((g) => g.id === state.selectedGoalId);
  const activeTabInfo = CONSOLE_TABS.find((t) => t.id === state.activeTab) ?? CONSOLE_TABS[0];

  let heading = `${activeTabInfo.glyph} ${activeTabInfo.label}`;
  let markdownBody = `Active hub: **${activeTabInfo.label}** (\`${activeTabInfo.id}\`). Press \`Ctrl+K\` to open the command palette.`;

  if (session) {
    heading = session.title || `Session ${session.id}`;
    markdownBody = session.summary || session.prompt || `Session \`${session.id}\` (${session.status ?? 'active'}).`;
  } else if (goal) {
    heading = `Goal #${goal.id}: ${goal.title ?? ''}`;
    markdownBody = goal.doneWhen || goal.description || `Status: **${goal.status ?? 'open'}**`;
  }

  return h(
    'main',
    { class: 'pane-canvas relie-dots-bg', 'aria-label': 'Canvas' },
    h('h2', { style: { margin: '0 0 12px 0', fontSize: '18px' } }, heading),
    state.error ? h('div', { class: 'badge badge-apricot', style: { marginBottom: '12px' } }, state.error) : null,
    h('div', { class: 'md', html: renderMarkdown(markdownBody) }),
  );
}

function renderRoots(state, store) {
  const projects = state.projects ?? [];
  return h(
    'section',
    { class: 'pane-roots', 'aria-label': 'Roots' },
    h('div', { class: 'pane-title' }, h('span', null, 'Roots'), h('span', null, `${projects.length}`)),
    h(
      'div',
      { class: 'pane-body' },
      projects.length === 0
        ? h('div', { class: 'badge' }, 'No workspace roots')
        : null,
      ...projects.map((p) => {
        const name = typeof p === 'string' ? p : p.name ?? p.path ?? String(p);
        return h(
          'button',
          {
            type: 'button',
            class: ['list-item', state.activeRoot === name ? 'is-active' : ''],
            onClick: () => store.selectRoot(name),
          },
          h('span', null, name),
        );
      }),
    ),
  );
}

function renderOutput(state) {
  const lines = state.output ?? [];
  return h(
    'section',
    { class: 'pane-output', 'aria-label': 'Output' },
    h('div', { class: 'pane-title' }, h('span', null, 'Output'), h('span', null, `${lines.length}`)),
    h(
      'div',
      { class: 'pane-body' },
      lines.length === 0
        ? h('div', { class: 'output-line' }, 'Waiting for events...')
        : null,
      ...lines.map((entry) =>
        h('div', { class: 'output-line' }, `[${entry.kind ?? 'info'}] ${entry.text ?? ''}`),
      ),
    ),
  );
}

function renderPalette(state, store) {
  if (!state.paletteOpen) return null;
  return h(
    'div',
    {
      class: 'palette-overlay',
      onClick: (e) => {
        if (e.target === e.currentTarget) store.togglePalette(false);
      },
    },
    h(
      'div',
      { class: 'palette-dialog', role: 'dialog', 'aria-label': 'Command Palette' },
      h(
        'div',
        { class: 'palette-header' },
        h('span', null, 'Switch Hub'),
        h('button', { type: 'button', class: 'btn', onClick: () => store.togglePalette(false) }, 'Esc'),
      ),
      h(
        'div',
        { class: 'palette-list' },
        ...CONSOLE_TABS.map((tab) =>
          h(
            'button',
            {
              type: 'button',
              class: ['list-item', state.activeTab === tab.id ? 'is-active' : ''],
              onClick: () => store.selectTab(tab.id),
            },
            h('span', null, `${tab.glyph} ${tab.label}`),
            tab.shortcut ? h('span', { class: 'badge' }, `Ctrl+${tab.shortcut}`) : null,
          ),
        ),
      ),
    ),
  );
}

/**
 * Render the full 4-quadrant shell DOM tree from the current store state.
 */
export function renderShell(store) {
  const state = store.getState();
  return h(
    Fragment,
    null,
    h(
      'div',
      { class: 'shell-grid' },
      renderHeader(state, store),
      renderTrunk(state, store),
      renderCanvas(state),
      renderRoots(state, store),
      renderOutput(state),
    ),
    renderPalette(state, store),
  );
}

/**
 * Mount the shell into `#app`, bind keyboard shortcuts, and connect to SSE/API.
 */
export function boot({ root = globalThis.document?.getElementById('app'), store = createStore() } = {}) {
  if (!root) return null;

  const syncTheme = (theme) => {
    const html = globalThis.document?.documentElement;
    if (!html) return;
    if (theme === 'navy') html.setAttribute('data-theme', 'navy');
    else html.removeAttribute('data-theme');
  };

  const render = () => {
    syncTheme(store.getState().theme);
    mount(root, renderShell(store));
  };

  const unsubscribe = store.subscribe(render);
  render();

  const onKeyDown = (event) => {
    const action = resolveShellKeyEvent(event);
    if (!action) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    store.handleKeyAction(action);
  };

  globalThis.window?.addEventListener('keydown', onKeyDown);
  store.connect('/api/events');
  void store.refresh();

  return () => {
    unsubscribe();
    globalThis.window?.removeEventListener('keydown', onKeyDown);
    store.disconnect();
  };
}

if (typeof globalThis.document !== 'undefined' && globalThis.document.getElementById('app')) {
  boot();
}
