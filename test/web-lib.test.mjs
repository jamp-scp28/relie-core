import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Fragment, h, mount } from '../web/public/lib/h.mjs';
import {
  CONSOLE_TABS,
  isNotesKey,
  resolveShellKey,
  resolveShellKeyEvent,
  resolve_shell_key,
  tabFromShortcut,
} from '../web/public/lib/keys.mjs';
import { escapeHtml, renderInline, renderMarkdown } from '../web/public/lib/markdown.mjs';
import { createStore } from '../web/public/lib/store.mjs';
import { paletteItems } from '../web/public/main.mjs';
import { flattenBranches } from '../web/public/components/canvas.mjs';
import { backgroundLabel, filterGoals, goalRows, projectOptions, sessionRows, statusText } from '../web/public/lib/goals.mjs';
import { buildRequest, createOmnibar, cycle, emptyDraft, heroCopy, loadDraft, resolveOmnibarKey, saveDraft, typeChoices } from '../web/public/components/omnibar.mjs';

function createMockDocument() {
  class MockNode {
    constructor(nodeType, tagName = null, namespaceURI = null) {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.namespaceURI = namespaceURI;
      this.childNodes = [];
      this.attributes = {};
      this.style = {};
      this.dataset = {};
      this.listeners = {};
      this.className = '';
      this.innerHTML = '';
      this.value = '';
    }
    appendChild(child) {
      if (child.nodeType === 11) {
        for (const c of child.childNodes) this.childNodes.push(c);
      } else {
        this.childNodes.push(child);
      }
      return child;
    }
    replaceChildren(...nodes) {
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
    }
    addEventListener(type, fn) {
      this.listeners[type] = this.listeners[type] ?? [];
      this.listeners[type].push(fn);
    }
  }

  return {
    createElement: (tag) => new MockNode(1, tag.toUpperCase()),
    createElementNS: (ns, tag) => new MockNode(1, tag, ns),
    createTextNode: (text) => {
      const n = new MockNode(3);
      n.textContent = String(text);
      return n;
    },
    createDocumentFragment: () => new MockNode(11),
  };
}

function withMockDocument(fn) {
  const prev = globalThis.document;
  globalThis.document = createMockDocument();
  try {
    return fn(globalThis.document);
  } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
}

describe('web/public/lib/h.mjs', () => {
  it('creates elements with props, events, styles, and flattened children', () => {
    withMockDocument((doc) => {
      let clicked = 0;
      const el = h(
        'button',
        {
          type: 'button',
          class: ['btn', null, 'primary'],
          style: { color: 'red', padding: '4px' },
          dataset: { id: 42 },
          onClick: () => { clicked++; },
          disabled: false,
          hidden: true,
        },
        'Save',
        null,
        false,
        [' ', h('span', null, 'Now')],
      );

      assert.equal(el.tagName, 'BUTTON');
      assert.equal(el.className, 'btn primary');
      assert.equal(el.style.color, 'red');
      assert.equal(el.dataset.id, '42');
      assert.equal(el.attributes.type, 'button');
      assert.equal('disabled' in el.attributes, false);
      assert.equal(el.attributes.hidden, '');
      assert.equal(el.childNodes.length, 3);
      assert.equal(el.childNodes[0].textContent, 'Save');
      assert.equal(el.childNodes[2].tagName, 'SPAN');

      el.listeners.click[0]();
      assert.equal(clicked, 1);

      const frag = h(Fragment, null, h('p', null, 'a'), h('p', null, 'b'));
      assert.equal(frag.nodeType, 11);
      const container = doc.createElement('div');
      mount(container, frag);
      assert.equal(container.childNodes.length, 2);
    });
  });

  it('supports function components and implicit children without props', () => {
    withMockDocument(() => {
      const Pill = ({ label, children }) => h('span', { class: 'pill' }, label, ':', ...children);
      const el = h(Pill, { label: 'status' }, 'ok');
      assert.equal(el.tagName, 'SPAN');
      assert.equal(el.className, 'pill');
      assert.equal(el.childNodes.map((n) => n.textContent).join(''), 'status:ok');

      const p = h('p', 'hello');
      assert.equal(p.tagName, 'P');
      assert.equal(p.childNodes[0].textContent, 'hello');
    });
  });

  it('creates SVG elements in the SVG namespace and sets class via setAttribute', () => {
    withMockDocument(() => {
      const svg = h('svg', { class: 'icon', viewBox: '0 0 24 24' }, h('path', { d: 'M0 0' }));
      assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
      assert.equal(svg.attributes.class, 'icon');
      assert.equal(svg.className, '');
      assert.equal(svg.childNodes[0].namespaceURI, 'http://www.w3.org/2000/svg');
    });
  });
});

describe('web/public/lib/keys.mjs', () => {
  it('ports resolve_shell_key from relie console/view.rs', () => {
    assert.equal(resolve_shell_key, resolveShellKey);
    assert.deepEqual(resolveShellKey('escape', false, false, false), { type: 'back' });
    assert.deepEqual(resolveShellKey('Escape', false, false, false), { type: 'back' });
    assert.equal(resolveShellKey('escape', false, true, false), null);

    assert.deepEqual(resolveShellKey('h', false, false, false), { type: 'home' });
    assert.deepEqual(resolveShellKey('h', true, false, false), { type: 'home' });
    assert.equal(resolveShellKey('h', false, true, false), null);
    assert.equal(resolveShellKey('h', false, false, true), null);

    assert.deepEqual(resolveShellKey('1', true, false, false), { type: 'select_tab', tab: CONSOLE_TABS[0].id });
    assert.deepEqual(resolveShellKey('9', true, false, false), { type: 'select_tab', tab: CONSOLE_TABS[8].id });
    assert.deepEqual(resolveShellKey('0', true, false, false), { type: 'select_tab', tab: CONSOLE_TABS[9].id });
    assert.equal(resolveShellKey('1', false, false, false), null);
    assert.equal(tabFromShortcut('x'), null);

    assert.deepEqual(resolveShellKey('tab', true, false, false), { type: 'step_tab', delta: 1 });
    assert.deepEqual(resolveShellKey('Tab', true, false, true), { type: 'step_tab', delta: -1 });
    assert.deepEqual(resolveShellKey('g', true, false, false), { type: 'jump_to_goal' });
    assert.deepEqual(resolveShellKey('r', true, false, false), { type: 'refresh' });
    assert.equal(resolveShellKey('x', true, false, false), null);
  });

  it('supports Ctrl+K command palette and Ctrl+N notes helper', () => {
    assert.deepEqual(resolveShellKey('k', true, false, false), { type: 'command_palette' });
    assert.deepEqual(resolveShellKey('K', true, false, false), { type: 'command_palette' });
    assert.equal(resolveShellKey('k', false, false, false), null);
    assert.equal(isNotesKey('n', true, false, false), true);
    assert.equal(isNotesKey('n', false, false, false), false);
  });

  it('ignores plain h when typing inside editable elements', () => {
    assert.equal(
      resolveShellKeyEvent({ key: 'h', ctrlKey: false, altKey: false, shiftKey: false, target: { tagName: 'INPUT' } }),
      null,
    );
    assert.deepEqual(
      resolveShellKeyEvent({ key: 'h', ctrlKey: true, altKey: false, shiftKey: false, target: { tagName: 'INPUT' } }),
      { type: 'home' },
    );
  });
});

describe('web/public/lib/markdown.mjs', () => {
  it('escapes raw HTML in text, inline code, and fenced code blocks', () => {
    assert.equal(escapeHtml('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');

    const html = renderMarkdown('Hello <img src=x onerror=alert(1)> and `<b>code</b>`\n\n```html\n<script>bad()</script>\n```');
    assert.ok(!html.includes('<script>'));
    assert.ok(!html.includes('<img'));
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(html.includes('<code>&lt;b&gt;code&lt;/b&gt;</code>'));
    assert.ok(html.includes('<pre><code class="language-html">&lt;script&gt;bad()&lt;/script&gt;</code></pre>'));
  });

  it('blocks unsafe javascript: and data: URLs while allowing https links', () => {
    const safe = renderInline('[site](https://example.com/a?x=1&y=2)');
    assert.ok(safe.includes('<a href="https://example.com/a?x=1&amp;y=2"'));

    const unsafeJs = renderInline('[click](javascript:alert(1))');
    assert.ok(!unsafeJs.includes('<a '));
    assert.equal(unsafeJs, 'click');

    const unsafeData = renderInline('[img](data:text/html,<script>1</script>)');
    assert.ok(!unsafeData.includes('<a '));
  });

  it('keeps underscores and asterisks inside link URLs literal', () => {
    const out = renderInline('see [ledger](src/app/loop_ledger_v2.mjs) and [q](https://x.io/a*b*c)');
    assert.ok(out.includes('href="src/app/loop_ledger_v2.mjs"'), out);
    assert.ok(out.includes('href="https://x.io/a*b*c"'), out);
    assert.ok(!out.includes('<em>'), out);
  });

  it('linkifies bare http(s) URLs while keeping trailing punctuation outside the link', () => {
    const out = renderInline('QA at https://qa.example/build?v=1&env=qa. Also [named](https://docs.example/a).');
    assert.ok(out.includes('<a href="https://qa.example/build?v=1&amp;env=qa" target="_blank" rel="noopener noreferrer">https://qa.example/build?v=1&amp;env=qa</a>.'), out);
    assert.ok(out.includes('<a href="https://docs.example/a" target="_blank" rel="noopener noreferrer">named</a>.'), out);
  });

  it('renders headings, lists, blockquotes, and tables', () => {
    const md = [
      '# Title',
      '',
      '> quote',
      '',
      '- [x] done',
      '- [ ] todo',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
    ].join('\n');
    const html = renderMarkdown(md);
    assert.ok(html.includes('<h1>Title</h1>'));
    assert.ok(html.includes('<blockquote><p>quote</p></blockquote>'));
    assert.ok(html.includes('<ul><li><input type="checkbox" disabled checked>done</li>'));
    assert.ok(html.includes('<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>'));
  });

  it('handles partial/streaming markdown without ReDoS or infinite loops', () => {
    const start = Date.now();
    // 1. Unclosed long markdown link (previously caused exponential ReDoS hang)
    const partialLink = renderMarkdown('[chat-modal.mjs](file:///C:/Users/jorge/source/repos/relie-core/web/public/components/chat-modal.mjs');
    assert.ok(partialLink.includes('[chat-modal.mjs]('));

    // 2. Link with spaces inside URL
    const spacedLink = renderInline('[label](not a valid url with spaces)');
    assert.ok(spacedLink.includes('[label](not a valid url with spaces)'));

    // 3. Balanced nested parentheses in URL
    const wiki = renderInline('[Wiki](https://en.wikipedia.org/wiki/Foo_(bar))');
    assert.ok(wiki.includes('href="https://en.wikipedia.org/wiki/Foo_(bar)"'));

    // 4. Streaming partial heading (`## `) and fence with spaces/inline triple backticks (previously looped forever)
    const partialHeading = renderMarkdown('## ', { hideProtocolTags: false });
    assert.equal(partialHeading, '<h2></h2>');

    const spacedFence = renderMarkdown('```bash -lc "npm test"\necho ok\n```');
    assert.ok(spacedFence.includes('<pre><code class="language-bash">echo ok</code></pre>'));

    const inlineTriple = renderMarkdown('```inline```');
    assert.ok(inlineTriple.includes('inline'));

    assert.ok(Date.now() - start < 500, 'markdown rendering took too long');
  });
});

describe('web/public/lib/store.mjs', () => {
  it('fetches initial state via injected fetchImpl and notifies subscribers', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url.endsWith('/api/projects')) return { ok: true, text: async () => JSON.stringify({ projects: [{ name: 'relie-core' }] }) };
      if (url.endsWith('/api/goals')) return { ok: true, text: async () => JSON.stringify({ goals: [{ id: 73, title: 'Web shell' }] }) };
      if (url.endsWith('/api/sessions')) return { ok: true, text: async () => JSON.stringify({ sessions: [{ id: 's1', goalId: 73 }] }) };
      return { ok: false, status: 404, statusText: 'Not Found', text: async () => '' };
    };

    const store = createStore({ fetchImpl });
    const seenStates = [];
    const unsub = store.subscribe((s) => seenStates.push(s));

    await store.refresh();
    assert.equal(calls.length, 4);
    assert.equal(store.getState().projects.length, 1);
    assert.equal(store.getState().goals[0].id, 73);
    assert.equal(store.getState().sessions[0].id, 's1');
    assert.equal(store.getState().error, null);
    assert.ok(seenStates.length >= 2);

    unsub();
  });

  it('connects and disconnects injected EventSourceImpl and processes SSE messages', () => {
    const instances = [];
    class MockEventSource {
      constructor(url) {
        this.url = url;
        this.closed = false;
        instances.push(this);
      }
      close() {
        this.closed = true;
      }
    }

    const store = createStore({ EventSourceImpl: MockEventSource });
    store.connect('/api/events');
    assert.equal(instances.length, 1);
    assert.equal(instances[0].url, '/api/events');

    instances[0].onopen();
    assert.equal(store.getState().connected, true);

    instances[0].onmessage({ data: JSON.stringify({ type: 'log', message: 'worker ready', goals: [{ id: 1, title: 'G1' }] }) });
    assert.equal(store.getState().goals.length, 1);
    assert.equal(store.getState().output.at(-1).text, 'worker ready');

    instances[0].onerror();
    assert.equal(store.getState().connected, false);

    store.disconnect();
    assert.equal(instances[0].closed, true);
  });

  it('handles keyboard actions including Ctrl+K palette, tab stepping, and jump_to_goal', () => {
    const store = createStore();
    store.setState({ sessions: [{ id: 's1', goalId: 99 }], selectedSessionId: 's1' });

    store.handleKeyAction({ type: 'command_palette' });
    assert.equal(store.getState().paletteOpen, true);

    store.handleKeyAction({ type: 'back' });
    assert.equal(store.getState().paletteOpen, false);

    store.handleKeyAction({ type: 'step_tab', delta: 1 });
    assert.equal(store.getState().activeTab, 'jobs');

    store.handleKeyAction({ type: 'jump_to_goal' });
    assert.equal(store.getState().selectedGoalId, 99);

    store.handleKeyAction({ type: 'home' });
    assert.equal(store.getState().activeTab, 'projects');
    assert.equal(store.getState().selectedSessionId, null);
    assert.equal(store.getState().selectedGoalId, null);
  });
});

describe('web/public shell files', () => {
  it('defines tokens in app.css, loads main.mjs + layout.css, and lays out goals/main/side', () => {
    const html = readFileSync(join(process.cwd(), 'web/public/index.html'), 'utf8');
    const css = readFileSync(join(process.cwd(), 'web/public/app.css'), 'utf8');
    const layout = readFileSync(join(process.cwd(), 'web/public/layout.css'), 'utf8');

    assert.ok(html.includes('./app.css'));
    assert.ok(html.includes('./layout.css'));
    assert.ok(html.includes('./main.mjs'));
    assert.ok(css.includes('--color-paper: #F9F9FF'));
    assert.ok(css.includes('[data-theme="navy"]'));
    assert.ok(css.includes('--color-violet: #8B5CF6'));
    assert.ok(css.includes('--color-emerald: #10B981'));
    assert.ok(css.includes('--color-danger: #F87171'));
    assert.ok(layout.includes('"left main side"'));
    assert.ok(layout.includes('290px'));
    assert.ok(layout.includes('370px'));
    assert.ok(layout.includes('[data-view="goal"]'));
    for (const cls of ['.shell-grid', '.app-header', '.goal-card', '.milestones', '.flow-pane', '.flow-toolbar', '.side-out', '.activity']) {
      assert.ok(layout.includes(cls), `missing ${cls}`);
    }
    assert.ok(!/trunk/i.test(html + layout));
  });

  it('flattens nested branches depth-first with parent rows', () => {
    const rows = flattenBranches([
      { id: 'a', children: [{ id: 'a1', children: [] }] },
      { id: 'b', children: [] },
    ]);
    assert.deepEqual(rows.map((r) => [r.branch.id, r.depth, r.parentRow]), [['a', 1, -1], ['a1', 2, 0], ['b', 1, -1]]);
  });

  it('ranks palette items: pinned goals first on an empty query, matches first, closed goals hidden', () => {
    const state = {
      pins: [7],
      sessions: [
        { id: 's1', title: 'idle chat', status: 'idle' },
        { id: 's2', title: 'web ui', status: 'running' },
      ],
      goals: [
        { id: 7, title: 'Relie-Core Imp', status: 'working', kind: 'goal' },
        { id: 8, title: 'old thing', status: 'done', kind: 'goal' },
      ],
    };
    const empty = paletteItems(state, '');
    assert.equal(empty[0].id, 7);
    assert.equal(empty[1].id, 's2');
    assert.ok(!empty.some((it) => it.kind === 'goal' && it.id === 8));
    const q = paletteItems(state, 'web');
    assert.equal(q[0].id, 's2');
  });
});

describe('web/public/lib/goals.mjs', () => {
  const goals = [
    { id: 1, title: 'A', project: 'alpha', status: 'working', kind: 'goal', lastActiveAt: '2026-12-01' },
    { id: 2, title: 'B', project: 'beta', status: 'open', kind: 'goal', lastActiveAt: '2026-12-05' },
    { id: 3, title: 'C', project: null, status: 'blocked', kind: 'goal', lastActiveAt: '2026-12-06' },
    { id: 4, title: 'D', project: 'alpha', status: 'done', kind: 'goal', lastActiveAt: '2026-12-07' },
    { id: 5, title: 'bucket', project: 'alpha', status: 'open', kind: 'group', lastActiveAt: '2026-12-07' },
  ];

  it('filters by project, status and query, sorted by last activity, groups excluded', () => {
    assert.deepEqual(filterGoals(goals, { status: 'active' }).map((g) => g.id), [3, 2, 1]);
    assert.deepEqual(filterGoals(goals, { project: 'alpha', status: 'all' }).map((g) => g.id), [1, 4]);
    assert.deepEqual(filterGoals(goals, { project: '(none)' }).map((g) => g.id), [3]);
    assert.deepEqual(filterGoals(goals, { status: 'closed' }).map((g) => g.id), [4]);
    assert.deepEqual(filterGoals(goals, { status: 'all', query: 'beta' }).map((g) => g.id), [2]);
    assert.deepEqual(projectOptions(goals), ['all', 'alpha', 'beta', '(none)']);
  });

  it('puts pinned goals under ★ MAIN in pin order, then groups by project with (no project) last', () => {
    const active = filterGoals(goals, { status: 'active' });
    const { rows, order } = goalRows(active, [1, 3]);
    assert.deepEqual(rows.map((r) => (r.type === 'goal' ? r.goal.id : `[${r.label}]`)), ['[★ MAIN]', 1, 3, '[beta]', 2]);
    assert.deepEqual(order.map((g) => g.id), [1, 3, 2]);
    const flat = goalRows(active, [], { grouped: false });
    assert.deepEqual(flat.rows.map((r) => r.goal?.id), [3, 2, 1]);
  });

  it('nests projects under categories, honours collapse keys and lists empty projects', () => {
    const active = filterGoals(goals, { status: 'active' });
    const projects = [
      { name: 'Alpha', category: 'Engineering', archived: false },
      { name: 'beta', category: 'Support', archived: false },
      { name: 'gamma', category: 'Engineering', archived: false },
      { name: 'old', category: 'Support', archived: true },
    ];
    const label = (r) => (r.type === 'goal' ? r.goal.id : `${r.type}:${r.label}${r.type === 'goal' ? '' : `(${r.count})`}`);
    const { rows } = goalRows(active, [], { projects, includeEmpty: true });
    assert.deepEqual(rows.map(label), [
      'category:Engineering(2)', 'project:Alpha(1)', 1, 'project:gamma(0)',
      'category:Support(1)', 'project:beta(1)', 2,
      'category:Uncategorized(1)', 'project:(no project)(1)', 3,
    ]);
    assert.equal(rows.find((r) => r.type === 'project' && r.label === 'Alpha').project, 'Alpha');

    const collapsed = goalRows(active, [], { projects, collapsed: ['c:Support', 'p:alpha'] });
    assert.deepEqual(collapsed.rows.map(label), [
      'category:Engineering(1)', 'project:Alpha(1)',
      'category:Support(1)',
      'category:Uncategorized(1)', 'project:(no project)(1)', 3,
    ]);
    assert.deepEqual(collapsed.order.map((g) => g.id), [3]);
  });

  it('formats status text with glyphs and ages', () => {
    const now = Date.parse('2026-12-08T12:00:00Z');
    assert.equal(statusText('working', '2026-12-08T11:59:48Z', { now }), '● running 12s');
    assert.equal(statusText('done', '2026-12-08T11:58:00Z', { now }), '◆ done 2m ago');
    assert.equal(statusText('idle', '2026-12-08T11:00:00Z', { now }), '◦ idle');
    assert.equal(statusText('idle', '2026-12-08T11:00:00Z', { now, backgroundAgents: 1, backgroundCommands: 1 }), '◦ idle · 1 background task running');
    assert.equal(statusText('idle', '2026-12-08T11:00:00Z', { now, backgroundAgents: 3, backgroundCommands: 1 }), '◦ idle · 3 background tasks running');
    assert.equal(backgroundLabel(2, 0), '2 agents');
    assert.equal(backgroundLabel(1, 1), '1 background task');
    assert.equal(statusText('idle', '2026-12-08T11:00:00Z', { now, unseen: true }), '✦ done 1h ago');
    assert.equal(statusText('idle', '2026-12-08T11:00:00Z', { now, backgroundAgents: 2 }), '◦ idle · 2 agents running');
    assert.equal(statusText('idle', '2026-12-08T11:00:00Z', { now, backgroundAgents: 1 }), '◦ idle · 1 agent running');
    assert.equal(statusText('idle', '2026-12-08T11:00:00Z', { now, backgroundAgents: 0 }), '◦ idle');
    assert.equal(
      statusText('idle', '2026-12-08T11:00:00Z', { now, backgroundAgents: [{ title: 'A' }, { title: 'B' }] }),
      '◦ idle · 2 agents running',
    );
  });

  it('groups sessions by project, live first', () => {
    const { order } = sessionRows([
      { id: 'a', project: 'alpha', status: 'idle', updatedAt: '2026-12-08' },
      { id: 'b', project: 'alpha', status: 'running', updatedAt: '2026-12-01' },
      { id: 'c', project: null, status: 'idle', updatedAt: '2026-12-09' },
    ]);
    assert.deepEqual(order.map((s) => s.id), ['b', 'a', 'c']);
  });
});

describe('web/public/components/omnibar.mjs', () => {
  it('builds goal, chat and goal-session requests like the Ink composer', () => {
    const base = { engine: 'claude', model: 'opus', project: 'relie', loopId: 3, goalId: null };
    assert.deepEqual(buildRequest({ ...base, type: 'goal', title: 'Web UI', message: 'Build it' }), {
      path: '/api/sessions',
      body: { prompt: 'goal: Web UI\nBuild it', engine: 'claude', model: 'opus', project: 'relie', loopId: 3 },
    });
    assert.equal(buildRequest({ ...base, type: 'goal', title: '', message: 'Build it' }).body.prompt, 'goal: Build it');
    assert.deepEqual(buildRequest({ ...base, type: 'chat', title: 'ignored', message: 'hi' }), {
      path: '/api/sessions',
      body: { prompt: 'hi', engine: 'claude', model: 'opus', project: 'relie' },
    });
    assert.deepEqual(buildRequest({ ...base, type: 'session', goalId: 154, message: '' }), {
      path: '/api/goals/154/start',
      body: { prompt: '', engine: 'claude', model: 'opus' },
    });
    for (const type of ['goal', 'chat', 'session']) {
      const draft = { type, goalId: 1, message: 'hi', engine: 'codex', effort: 'xhigh' };
      assert.equal(buildRequest(draft).body.effort, 'xhigh');
      assert.equal(buildRequest({ ...draft, engine: 'agy' }).body.effort, undefined);
    }
    assert.ok(buildRequest({ ...base, type: 'goal', message: '  ' }).error);
    assert.ok(buildRequest({ ...base, type: 'session', goalId: null }).error);
  });

  it('maps Ctrl+hotkeys to fields by key code (Shift reverses) and cycles options with wrap-around', () => {
    assert.deepEqual(resolveOmnibarKey({ ctrlKey: true, code: 'KeyE', key: 'e' }), { field: 'engine', delta: 1 });
    assert.deepEqual(resolveOmnibarKey({ ctrlKey: true, shiftKey: true, code: 'KeyM', key: 'M' }), { field: 'model', delta: -1 });
    assert.deepEqual(resolveOmnibarKey({ ctrlKey: true, code: 'KeyG', key: 'g' }), { field: 'type', delta: 1 });
    assert.equal(resolveOmnibarKey({ ctrlKey: true, code: 'KeyT', key: 't' }), null, 'Ctrl+T belongs to the browser');
    assert.equal(resolveOmnibarKey({ ctrlKey: true, code: 'KeyC', key: 'c' }), null, 'copy/paste keep working');
    assert.equal(resolveOmnibarKey({ altKey: true, ctrlKey: true, code: 'KeyE' }), null);
    assert.equal(resolveOmnibarKey({ code: 'KeyE', key: 'e' }), null);
    assert.deepEqual(resolveOmnibarKey({ ctrlKey: true, code: 'ArrowDown', key: 'ArrowDown' }), { field: 'match', delta: 1 });
    assert.equal(cycle([null, 'a', 'b'], 'b', 1), null);
    assert.equal(cycle([null, 'a', 'b'], null, -1), 'b');
    assert.deepEqual(typeChoices(null), ['goal', 'chat']);
    assert.deepEqual(typeChoices(7), ['goal', 'chat', 'session']);
  });

  it('persists the draft and tolerates broken storage', () => {
    const mem = new Map();
    const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
    saveDraft(storage, { ...emptyDraft(), message: 'keep me', engine: 'agy' });
    assert.equal(loadDraft(storage).message, 'keep me');
    assert.equal(loadDraft(storage).engine, 'agy');
    mem.set('relie-web-omnibar', '{broken');
    assert.deepEqual(loadDraft(storage), emptyDraft());
  });

  it('Esc closes without touching the draft, Enter submits, Ctrl+E cycles the engine, inputs are never rebuilt', () => {
    withMockDocument(() => {
      const calls = [];
      const host = document.createElement('div');
      const bar = createOmnibar(host, {
        onDraft: (p) => calls.push(['draft', p]),
        onSubmit: () => calls.push(['submit']),
        onClose: () => calls.push(['close']),
        onOpenMatch: () => {},
        onMatchIndex: () => {},
      });
      bar.render({ open: true, draft: { ...emptyDraft(), type: 'chat', message: 'half typed' }, models: { claude: [], agy: [], agyRefreshedAt: '2026-12-08' }, goals: [], projects: [], loops: [] });
      assert.equal(bar.elements.message.value, 'half typed');
      const key = (props) => {
        const evt = { preventDefault() { evt.prevented = true; }, target: bar.elements.message, ...props };
        bar.elements.message.listeners.keydown.forEach((fn) => fn(evt));
        return evt;
      };
      assert.ok(key({ key: 'Escape' }).prevented);
      key({ key: 'Enter' });
      key({ key: 'Enter', shiftKey: true });
      key({ key: 'e', code: 'KeyE', ctrlKey: true });
      key({ key: 'E', code: 'KeyE', ctrlKey: true, shiftKey: true });
      // Ctrl+Shift+E wraps backwards past metadata keys like agyRefreshedAt.
      assert.deepEqual(calls, [['close'], ['submit'], ['draft', { engine: 'agy', model: null, effort: null }], ['draft', { engine: 'agy', model: null, effort: null }]]);
      key({ key: 'u', code: 'KeyU', ctrlKey: true });
      assert.deepEqual(calls.pop(), ['draft', { effort: 'low' }]);
      // Re-rendering while typing must keep the very same input elements attached (focus would drop otherwise).
      const { message, title } = bar.elements;
      const parentOf = (root, target) => { for (const c of root.childNodes ?? []) { if (c === target) return root; const p = parentOf(c, target); if (p) return p; } return null; };
      const before = parentOf(host, message);
      bar.render({ open: true, draft: { ...emptyDraft(), type: 'goal', title: 'T', message: 'half typed more' }, models: {}, goals: [], projects: [], loops: [], matches: [{ kind: 'goal', id: 1, label: '#1 x' }], matchIndex: 0 });
      assert.equal(bar.elements.message, message);
      assert.equal(parentOf(host, message), before);
      assert.ok(parentOf(host, title));
      assert.equal(message.value, 'half typed more');
    });
  });

  it('inline composer hero names what you are about to start and matches the primary action', () => {
    const goal = { id: 169, title: 'Relie-Core new UI', project: 'engineering' };
    const session = heroCopy({ ...emptyDraft(), type: 'session', goalId: 169 }, goal);
    assert.deepEqual(session.eyebrow, ['New session', 'Goal #169', 'engineering']);
    assert.equal(session.title, 'Relie-Core new UI');
    assert.equal(session.action, 'Start session');
    assert.equal(heroCopy({ ...emptyDraft(), type: 'session' }, goal, true).action, 'Attach session');
    assert.equal(heroCopy({ ...emptyDraft(), type: 'chat' }, null).action, 'Start chat');
    assert.equal(heroCopy(emptyDraft(), null).action, 'Create goal');
    withMockDocument(() => {
      const host = document.createElement('div');
      const bar = createOmnibar(host, { onDraft() {}, onSubmit() {}, onClose() {}, onOpenMatch() {}, onMatchIndex() {} });
      bar.render({ open: true, inline: true, draft: { ...emptyDraft(), type: 'session', goalId: 169 }, goals: [goal], models: {}, projects: [], loops: [] });
      assert.equal(bar.elements.message.placeholder, session.placeholder);
    });
  });

  it('supports / and \\ skill completions and @ plugin/repo/project completions from the omnibar message', () => {
    withMockDocument(() => {
      const host = document.createElement('div');
      const drafts = [];
      const submitted = [];
      const bar = createOmnibar(host, {
        onDraft: (p) => drafts.push(p),
        onSubmit: () => submitted.push(true),
        onClose: () => {},
        onOpenMatch: () => {},
        onMatchIndex: () => {},
        onPasteError: () => {},
      });
      const completionSources = {
        slash: [{ name: 'flowmap', hint: 'Map code execution flows.' }],
        at: [
          { name: 'github', hint: 'plugin · github' },
          { name: 'relie-core', hint: 'repo · C:/repos/relie-core' },
          { name: 'relie', hint: 'project' },
        ],
      };
      const findAll = (root, pred, out = []) => {
        if (!root) return out;
        if (pred(root)) out.push(root);
        for (const c of root.childNodes ?? []) findAll(c, pred, out);
        return out;
      };
      const render = (draft) => {
        bar.render({ open: true, draft: { ...emptyDraft(), type: 'chat', ...draft }, models: {}, goals: [], projects: [], loops: [], completionSources });
        const m = bar.elements.message;
        m.selectionStart = m.value.length;
        m.selectionEnd = m.value.length;
      };

      // Backslash triggers skill completion and Enter accepts it (inserting the normalized `/name `).
      render({ message: '\\fl' });
      const messageEl = bar.elements.message;
      messageEl.listeners.input.forEach((fn) => fn({ target: messageEl }));
      const skillItems = findAll(bar.elements.completions, (n) => n.className === 'omni-completion-item' || String(n.className ?? '').split(/\s+/).includes('omni-completion-item'));
      assert.equal(skillItems.length, 1);

      const acceptKey = { preventDefault() { acceptKey.prevented = true; }, stopPropagation() { acceptKey.stopped = true; }, target: messageEl, key: 'Enter' };
      messageEl.listeners.keydown.forEach((fn) => fn(acceptKey));
      assert.equal(acceptKey.prevented, true);
      assert.equal(messageEl.value, '/flowmap ');
      assert.ok(drafts.some((p) => p.message === '/flowmap '));

      // Typing @ suggests plugins, repos, and projects; clicking inserts the mention.
      render({ message: '/flowmap check @' });
      messageEl.listeners.input.forEach((fn) => fn({ target: messageEl }));
      const mentionItems = findAll(bar.elements.completions, (n) => String(n.className ?? '').split(/\s+/).includes('omni-completion-item'));
      assert.equal(mentionItems.length, 3);

      // Escape dismisses only the popup (omnibar stays open via onClose not called).
      let closed = 0;
      const closeTracked = createOmnibar(host, {
        onDraft: () => {},
        onSubmit: () => {},
        onClose: () => { closed++; },
        onOpenMatch: () => {},
        onMatchIndex: () => {},
        onPasteError: () => {},
      });
      closeTracked.render({ open: true, draft: { ...emptyDraft(), type: 'chat', message: '/flowmap check @' }, models: {}, goals: [], projects: [], loops: [], completionSources });
      const cm = closeTracked.elements.message;
      cm.selectionStart = cm.value.length;
      cm.selectionEnd = cm.value.length;
      cm.listeners.input.forEach((fn) => fn({ target: cm }));
      assert.ok(findAll(closeTracked.elements.completions, (n) => String(n.className ?? '').split(/\s+/).includes('omni-completion-item')).length > 0);
      const esc = { preventDefault() { esc.prevented = true; }, stopPropagation() { esc.stopped = true; }, target: cm, key: 'Escape' };
      cm.listeners.keydown.forEach((fn) => fn(esc));
      assert.equal(esc.prevented, true);
      assert.equal(closed, 0, 'Escape should dismiss the popup, not close the omnibar');
      assert.equal(findAll(closeTracked.elements.completions, (n) => String(n.className ?? '').split(/\s+/).includes('omni-completion-item')).length, 0);

      assert.equal(submitted.length, 0, 'accepting a completion must not submit the omnibar');
    });
  });
});
