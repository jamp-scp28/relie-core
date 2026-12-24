import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createOnboarding, normalizeAgentStatuses } from '../web/public/components/onboarding.mjs';

function createMockEnv() {
  class MockNode {
    constructor(nodeType, tagName = null, namespaceURI = null) {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.namespaceURI = namespaceURI;
      this.parentNode = null;
      this.childNodes = [];
      this.attributes = {};
      this.dataset = {};
      this.style = {};
      this.listeners = {};
      this.className = '';
      this.id = '';
      this.innerHTML = '';
      this.nodeValue = '';
      this.value = '';
      this.disabled = false;
      this.hidden = false;
      this.tabIndex = 0;
    }
    get textContent() {
      if (this.nodeType === 3) return String(this.nodeValue ?? '');
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(val) {
      const next = String(val ?? '');
      this.nodeValue = next;
      if (this.nodeType === 1) {
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = [];
        if (next) this.appendChild(doc.createTextNode(next));
      }
    }
    appendChild(child) {
      if (child.nodeType === 11) {
        for (const c of [...child.childNodes]) {
          c.parentNode = this;
          this.childNodes.push(c);
        }
      } else {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.childNodes.push(child);
      }
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    replaceChildren(...nodes) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === 'id') this.id = String(v);
      if (k === 'value') this.value = String(v);
      if (k === 'hidden') this.hidden = true;
      if (k === 'disabled') this.disabled = true;
    }
    removeAttribute(k) {
      delete this.attributes[k];
      if (k === 'hidden') this.hidden = false;
      if (k === 'disabled') this.disabled = false;
    }
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
    }
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    }
    removeEventListener(type, fn) {
      if (!this.listeners[type]) return;
      this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
    }
    dispatchEvent(type, ev = {}) {
      const event = {
        type,
        target: ev.target ?? this,
        currentTarget: this,
        defaultPrevented: false,
        cancelBubble: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.cancelBubble = true;
        },
        ...ev,
      };
      let node = this;
      while (node && !event.cancelBubble) {
        event.currentTarget = node;
        for (const fn of [...(node.listeners?.[type] ?? [])]) {
          fn(event);
        }
        node = event.bubbles === false ? null : node.parentNode;
      }
      return event;
    }
    querySelectorAll(selector) {
      const results = [];
      const match = (n) => {
        if (n.nodeType !== 1) return false;
        if (selector.startsWith('.')) {
          const parts = selector.slice(1).split('.');
          const classes = String(n.className ?? '').split(/\s+/);
          return parts.every((p) => classes.includes(p));
        }
        return n.tagName === selector.toUpperCase();
      };
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (match(c)) results.push(c);
          walk(c);
        }
      };
      walk(this);
      return results;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    focus() {
      doc.activeElement = this;
    }
  }

  const doc = {
    body: null,
    documentElement: null,
    activeElement: null,
    createElement: (tag) => new MockNode(1, tag.toUpperCase()),
    createElementNS: (ns, tag) => new MockNode(1, tag.toUpperCase(), ns),
    createTextNode: (val) => Object.assign(new MockNode(3), { nodeValue: String(val) }),
    createDocumentFragment: () => new MockNode(11),
  };
  doc.body = new MockNode(1, 'BODY');
  doc.documentElement = new MockNode(1, 'HTML');

  const winListeners = {};
  const win = {
    addEventListener(type, fn) {
      if (!winListeners[type]) winListeners[type] = [];
      winListeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!winListeners[type]) return;
      winListeners[type] = winListeners[type].filter((f) => f !== fn);
    },
    dispatchKey(key, extra = {}) {
      const ev = {
        key,
        code: extra.code ?? '',
        ctrlKey: Boolean(extra.ctrlKey),
        metaKey: Boolean(extra.metaKey),
        altKey: Boolean(extra.altKey),
        shiftKey: Boolean(extra.shiftKey),
        target: extra.target ?? doc.activeElement ?? doc.body,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      };
      for (const fn of [...(winListeners.keydown ?? [])]) fn(ev);
      return ev;
    },
    listenerCount(type) {
      return (winListeners[type] ?? []).length;
    },
  };

  return { doc, win };
}

const findAll = (node, pred) => [
  ...(pred(node) ? [node] : []),
  ...(node.childNodes ?? []).flatMap((c) => findAll(c, pred)),
];
const byClass = (root, cls) => findAll(root, (n) => String(n.className ?? '').split(/\s+/).includes(cls));
const byTag = (root, tag) => findAll(root, (n) => n.tagName === tag.toUpperCase());
const text = (node) =>
  node.nodeType === 3 ? node.nodeValue : (node.childNodes ?? []).map(text).join(' ').replace(/\s+/g, ' ').trim();
const button = (root, label) => byTag(root, 'BUTTON').find((b) => text(b) === label);
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('web/public/components/onboarding', () => {
  let prevDoc;
  let prevWin;
  let instances;

  beforeEach(() => {
    prevDoc = globalThis.document;
    prevWin = globalThis.window;
    instances = [];
  });

  afterEach(() => {
    for (const ob of instances) ob.destroy();
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  });

  const mountOnboarding = (opts = {}) => {
    const env = createMockEnv();
    const ob = createOnboarding({ doc: env.doc, win: env.win, root: env.doc.body, ...opts });
    instances.push(ob);
    return { ...env, ob };
  };

  it('ships onboarding.css and browser-safe onboarding.mjs without Node built-ins', () => {
    const cssPath = join(process.cwd(), 'web', 'public', 'onboarding.css');
    const jsPath = join(process.cwd(), 'web', 'public', 'components', 'onboarding.mjs');
    assert.equal(existsSync(cssPath), true);
    assert.equal(existsSync(jsPath), true);
    const css = readFileSync(cssPath, 'utf8');
    const js = readFileSync(jsPath, 'utf8');
    assert.match(css, /\.onboarding-root/);
    assert.match(css, /\.onboarding-agent\.is-selected/);
    assert.match(css, /\.onboarding-alert/);
    assert.match(css, /prefers-reduced-motion:\s*reduce/);
    assert.doesNotMatch(js, /from\s+['"]node:/);
  });

  it('normalizes Claude Code, Codex, and Antigravity (agy) statuses from arrays and maps', () => {
    const list = normalizeAgentStatuses({
      claude: { installed: true, authenticated: true, version: '2.1.0', path: '/usr/bin/claude' },
      codex: { installed: true, authenticated: false },
      agy: { installed: false },
    });
    assert.deepEqual(
      list.map((a) => [a.id, a.name, a.status, a.ready]),
      [
        ['claude', 'Claude Code', 'ready', true],
        ['codex', 'Codex', 'needs_auth', false],
        ['agy', 'Antigravity', 'missing', false],
      ],
    );
    assert.match(list[1].hint, /codex login/i);
    assert.match(list[2].hint, /RELIE_AGY_BIN/);
  });

  it('validates empty workspace paths with accessible error attributes and clears on input', async () => {
    let created = 0;
    const { ob } = mountOnboarding({
      createWorkspace: async () => {
        created += 1;
        return { path: '/tmp/ws' };
      },
    });

    const submitBtn = button(ob.root, 'Create workspace & continue');
    submitBtn.dispatchEvent('click');
    await tick();

    assert.equal(created, 0);
    assert.equal(ob.getState().step, 'workspace');
    const alert = byClass(ob.root, 'onboarding-alert')[0];
    assert.equal(alert.hidden, false);
    assert.equal(alert.getAttribute('role'), 'alert');
    assert.equal(alert.getAttribute('aria-live'), 'assertive');
    assert.match(text(alert), /Enter a workspace folder path/);

    const pathInput = byClass(ob.root, 'onboarding-input')[0];
    assert.equal(pathInput.getAttribute('aria-invalid'), 'true');
    assert.ok(pathInput.getAttribute('aria-describedby')?.includes(alert.id));

    pathInput.value = 'C:\\relie-ws';
    pathInput.dispatchEvent('input', { target: pathInput });
    assert.equal(alert.hidden, true);
    assert.equal(pathInput.getAttribute('aria-invalid'), null);
  });

  it('creates a new workspace, fetches agent readiness, selects default, and finishes', async () => {
    const calls = [];
    const { ob } = mountOnboarding({
      initialState: { suggestedPath: 'C:\\Users\\demo\\relie-workspace' },
      createWorkspace: async (payload) => {
        calls.push(['createWorkspace', payload]);
        return { workspace: { path: payload.path, name: payload.name || 'Demo' } };
      },
      getAgentStatuses: async (ctx) => {
        calls.push(['getAgentStatuses', ctx.workspace.path]);
        return {
          defaultAgent: 'claude',
          agents: [
            { id: 'claude', ready: true, version: '2.0.5' },
            { id: 'codex', ready: true, version: '0.18.0' },
            { id: 'agy', installed: false },
          ],
        };
      },
      selectDefaultAgent: async (id, ctx) => {
        calls.push(['selectDefaultAgent', id, ctx.workspace.path]);
        return { ok: true };
      },
      finish: async (summary) => {
        calls.push(['finish', summary.workspace.path, summary.defaultAgent, summary.skipped]);
        return { ok: true };
      },
    });

    const inputs = byClass(ob.root, 'onboarding-input');
    assert.equal(inputs[0].value, 'C:\\Users\\demo\\relie-workspace');
    inputs[1].value = 'Core Study';
    inputs[1].dispatchEvent('input', { target: inputs[1] });

    button(ob.root, 'Create workspace & continue').dispatchEvent('click');
    await tick();
    await tick();

    assert.equal(ob.getState().step, 'agents');
    assert.equal(ob.getState().selectedAgent, 'claude');

    const cards = byClass(ob.root, 'onboarding-agent');
    assert.equal(cards.length, 3);
    assert.equal(cards[0].getAttribute('aria-checked'), 'true');
    assert.equal(cards[1].getAttribute('aria-checked'), 'false');
    assert.equal(cards[2].getAttribute('aria-disabled'), 'true');

    // Switch default to Codex
    cards[1].dispatchEvent('click');
    await tick();
    assert.equal(ob.getState().selectedAgent, 'codex');
    assert.equal(byClass(ob.root, 'onboarding-agent')[1].getAttribute('aria-checked'), 'true');

    // Clicking an unavailable agent does nothing
    byClass(ob.root, 'onboarding-agent')[2].dispatchEvent('click');
    await tick();
    assert.equal(ob.getState().selectedAgent, 'codex');

    button(ob.root, 'Finish & open Study').dispatchEvent('click');
    await tick();

    assert.equal(ob.getState().completed, true);
    assert.deepEqual(calls, [
      ['createWorkspace', { path: 'C:\\Users\\demo\\relie-workspace', name: 'Core Study' }],
      ['getAgentStatuses', 'C:\\Users\\demo\\relie-workspace'],
      ['selectDefaultAgent', 'codex', 'C:\\Users\\demo\\relie-workspace'],
      ['finish', 'C:\\Users\\demo\\relie-workspace', 'codex', false],
    ]);
  });

  it('opens an existing workspace from detected list and supports retry & skip when no agents are ready', async () => {
    const calls = [];
    let attempt = 0;
    const { ob } = mountOnboarding({
      initialState: {
        recentWorkspaces: [
          { path: '/work/alpha', name: 'Alpha' },
          { path: '/work/beta', name: 'Beta' },
        ],
      },
      openWorkspace: async (payload) => {
        calls.push(['openWorkspace', payload.path]);
        return { path: payload.path, name: 'Beta' };
      },
      getAgentStatuses: async () => {
        calls.push(['getAgentStatuses']);
        return [
          { id: 'claude', installed: true, authenticated: false },
          { id: 'codex', installed: false },
          { id: 'agy', installed: false },
        ];
      },
      retryAgents: async () => {
        attempt += 1;
        calls.push(['retryAgents', attempt]);
        if (attempt === 1) {
          return [
            { id: 'claude', installed: true, authenticated: false },
            { id: 'codex', installed: true, authenticated: true },
            { id: 'agy', installed: false },
          ];
        }
        return [
          { id: 'claude', installed: false },
          { id: 'codex', installed: false },
          { id: 'agy', installed: false },
        ];
      },
      skipAgents: async (ctx) => {
        calls.push(['skipAgents', ctx.workspace.path]);
        return { ok: true };
      },
      finish: async (summary) => {
        calls.push(['finish', summary.defaultAgent, summary.skipped]);
      },
    });

    // Pick Beta from recent workspaces
    const recentBtns = byClass(ob.root, 'onboarding-recent-item');
    assert.equal(recentBtns.length, 2);
    recentBtns[1].dispatchEvent('click');
    assert.equal(ob.getState().mode, 'open');
    assert.equal(ob.getState().workspacePath, '/work/beta');

    button(ob.root, 'Open workspace & continue').dispatchEvent('click');
    await tick();
    await tick();

    assert.equal(ob.getState().step, 'agents');
    assert.equal(ob.getState().selectedAgent, null);
    assert.equal(button(ob.root, 'Finish & open Study').disabled, true);
    assert.match(text(byClass(ob.root, 'onboarding-agent')[0]), /Needs sign-in/);

    // First retry discovers Codex is ready
    button(ob.root, 'Re-check agents').dispatchEvent('click');
    await tick();
    assert.equal(ob.getState().selectedAgent, 'codex');
    assert.equal(button(ob.root, 'Finish & open Study').disabled, false);

    // Second retry simulates all unavailable again, then user skips
    button(ob.root, 'Re-check agents').dispatchEvent('click');
    await tick();
    assert.equal(ob.getState().selectedAgent, null);
    assert.equal(button(ob.root, 'Finish & open Study').disabled, true);

    button(ob.root, 'Continue without an agent').dispatchEvent('click');
    await tick();

    assert.equal(ob.getState().skipped, true);
    assert.equal(ob.getState().completed, true);
    assert.deepEqual(calls, [
      ['openWorkspace', '/work/beta'],
      ['getAgentStatuses'],
      ['retryAgents', 1],
      ['retryAgents', 2],
      ['skipAgents', '/work/beta'],
      ['finish', null, true],
    ]);
  });

  it('does not double-call finish when skipAgents returns completed: true', async () => {
    let finishCalls = 0;
    let skipCalls = 0;
    const { ob } = mountOnboarding({
      initialState: {
        step: 'agents',
        workspace: { path: '/ws/one' },
        agents: [{ id: 'claude', installed: false }],
      },
      skipAgents: async () => {
        skipCalls += 1;
        return { completed: true };
      },
      finish: async () => {
        finishCalls += 1;
      },
    });

    button(ob.root, 'Continue without an agent').dispatchEvent('click');
    await tick();

    assert.equal(skipCalls, 1);
    assert.equal(finishCalls, 0);
    assert.equal(ob.getState().completed, true);
    assert.equal(ob.getState().skipped, true);
  });

  it('supports keyboard navigation across mode switch, agent radiogroup, retry, back, and close', async () => {
    const selected = [];
    let retried = 0;
    let closed = 0;
    const { doc, win, ob } = mountOnboarding({
      initialState: {
        reopened: true,
        workspace: { path: '/ws/existing', name: 'Existing' },
        agents: [
          { id: 'claude', ready: true },
          { id: 'codex', installed: false },
          { id: 'agy', ready: true },
        ],
      },
      selectDefaultAgent: async (id) => {
        selected.push(id);
      },
      retryAgents: async () => {
        retried += 1;
        return [
          { id: 'claude', ready: true },
          { id: 'codex', ready: true },
          { id: 'agy', ready: true },
        ];
      },
      onClose: () => {
        closed += 1;
      },
    });

    // ArrowRight on mode switch toggles create <-> open
    const modeSwitch = byClass(ob.root, 'onboarding-mode')[0];
    assert.equal(ob.getState().mode, 'open');
    modeSwitch.dispatchEvent('keydown', { key: 'ArrowRight' });
    assert.equal(ob.getState().mode, 'create');
    modeSwitch.dispatchEvent('keydown', { key: 'ArrowLeft' });
    assert.equal(ob.getState().mode, 'open');

    // Step into agents screen
    await ob.setStep('agents');
    assert.equal(ob.getState().step, 'agents');
    assert.equal(ob.getState().selectedAgent, 'claude');

    // ArrowDown skips missing codex and selects ready agy
    const agentGroup = byClass(ob.root, 'onboarding-agents')[0];
    agentGroup.dispatchEvent('keydown', { key: 'ArrowDown' });
    await tick();
    assert.equal(ob.getState().selectedAgent, 'agy');

    // ArrowUp wraps back to claude
    agentGroup.dispatchEvent('keydown', { key: 'ArrowUp' });
    await tick();
    assert.equal(ob.getState().selectedAgent, 'claude');

    // End / Home select last / first ready agent
    agentGroup.dispatchEvent('keydown', { key: 'End' });
    await tick();
    assert.equal(ob.getState().selectedAgent, 'agy');
    agentGroup.dispatchEvent('keydown', { key: 'Home' });
    await tick();
    assert.equal(ob.getState().selectedAgent, 'claude');

    // Space on a ready agent card selects it
    byClass(ob.root, 'onboarding-agent')[2].dispatchEvent('keydown', { key: ' ' });
    await tick();
    assert.equal(ob.getState().selectedAgent, 'agy');

    // Press '1' shortcut when not in an input -> selects Claude Code
    win.dispatchKey('1', { target: doc.body });
    await tick();
    assert.equal(ob.getState().selectedAgent, 'claude');

    // Press 'r' -> triggers retry; ignored when target is an input
    const pathInput = byClass(ob.root, 'onboarding-input')[0];
    win.dispatchKey('r', { target: pathInput });
    await tick();
    assert.equal(retried, 0);

    win.dispatchKey('r', { target: doc.body });
    await tick();
    assert.equal(retried, 1);

    // Escape on agents step returns to workspace step
    win.dispatchKey('Escape');
    await tick();
    assert.equal(ob.getState().step, 'workspace');

    // Ctrl+Enter on workspace step submits form (here openWorkspace fallback)
    win.dispatchKey('Enter', { ctrlKey: true, target: pathInput });
    await tick();
    assert.equal(ob.getState().step, 'agents');
    win.dispatchKey('Escape');
    await tick();

    // Escape on workspace step when reopened triggers onClose
    win.dispatchKey('Escape');
    assert.equal(closed, 1);

    // destroy removes window keydown listener
    ob.destroy();
    assert.equal(win.listenerCount('keydown'), 0);
    assert.deepEqual(selected, ['agy', 'claude', 'agy', 'claude', 'agy', 'claude']);
  });

  it('recovers cleanly from workspace, agent check, default selection, skip, and finish errors', async () => {
    let failCreate = true;
    let failAgents = true;
    let failSelect = true;
    let failSkip = true;
    let failFinish = true;

    const { doc, win, ob } = mountOnboarding({
      createWorkspace: async ({ path }) => {
        if (failCreate) throw new Error('Directory is not writable');
        return { path };
      },
      getAgentStatuses: async () => {
        if (failAgents) throw new Error('Agent probe timed out');
        return [
          { id: 'claude', ready: true },
          { id: 'codex', ready: true },
          { id: 'agy', installed: false },
        ];
      },
      selectDefaultAgent: async () => {
        if (failSelect) throw new Error('Could not save default agent');
        return { ok: true };
      },
      skipAgents: async () => {
        if (failSkip) throw new Error('Could not save skip preference');
        return { ok: true };
      },
      finish: async () => {
        if (failFinish) return { ok: false, error: 'Database locked' };
        return { ok: true };
      },
    });

    const pathInput = byClass(ob.root, 'onboarding-input')[0];
    pathInput.value = '/readonly/ws';
    pathInput.dispatchEvent('input', { target: pathInput });

    // 1. Create workspace fails -> stays on step 1 with input preserved and alert focused
    button(ob.root, 'Create workspace & continue').dispatchEvent('click');
    await tick();
    assert.equal(ob.getState().step, 'workspace');
    assert.equal(pathInput.value, '/readonly/ws');
    const alert = byClass(ob.root, 'onboarding-alert')[0];
    assert.equal(alert.hidden, false);
    assert.match(text(alert), /Directory is not writable/);
    assert.equal(doc.activeElement, alert);

    // Escape dismisses alert without leaving step 1
    win.dispatchKey('Escape');
    assert.equal(alert.hidden, true);
    assert.equal(ob.getState().step, 'workspace');

    // 2. Fix create -> succeeds, advances to step 2, initial getAgentStatuses fails
    failCreate = false;
    button(ob.root, 'Create workspace & continue').dispatchEvent('click');
    await tick();
    await tick();
    assert.equal(ob.getState().step, 'agents');
    assert.equal(alert.hidden, false);
    assert.match(text(alert), /Agent probe timed out/);

    // 3. Retry recovers agents
    failAgents = false;
    button(ob.root, 'Re-check agents').dispatchEvent('click');
    await tick();
    assert.equal(alert.hidden, true);
    assert.equal(ob.getState().selectedAgent, 'claude');

    // 4. Selecting codex fails -> reverts selection to claude and shows error
    failSelect = true;
    byClass(ob.root, 'onboarding-agent')[1].dispatchEvent('click');
    await tick();
    assert.equal(ob.getState().selectedAgent, 'claude');
    assert.match(text(alert), /Could not save default agent/);

    // Retry selection succeeds
    failSelect = false;
    byClass(ob.root, 'onboarding-agent')[1].dispatchEvent('click');
    await tick();
    assert.equal(ob.getState().selectedAgent, 'codex');

    // 5. Skip fails -> shows accessible error and keeps completed false
    button(ob.root, 'Continue without an agent').dispatchEvent('click');
    await tick();
    assert.equal(ob.getState().completed, false);
    assert.match(text(alert), /Could not save skip preference/);

    // 6. Finish fails with { ok: false, error } -> stays incomplete, recovers on retry
    button(ob.root, 'Finish & open Study').dispatchEvent('click');
    await tick();
    assert.equal(ob.getState().completed, false);
    assert.match(text(alert), /Database locked/);

    failFinish = false;
    button(ob.root, 'Finish & open Study').dispatchEvent('click');
    await tick();
    assert.equal(ob.getState().completed, true);
  });

  it('supports Browse folder picker, navigation, relie.db detection, and Escape dismissal', async () => {
    const browseCalls = [];
    const { win, ob } = mountOnboarding({
      initialState: {
        workspacePath: '/home/dev/source/relie-workspace',
      },
      browseDirectories: async (dirPath) => {
        browseCalls.push(dirPath);
        if (!dirPath || dirPath === '/home/dev/source/relie-workspace' || dirPath === '/home/dev/source') {
          return {
            ok: true,
            path: '/home/dev/source',
            parent: '/home/dev',
            home: '/home/dev',
            entries: [
              { name: 'existing-ws', path: '/home/dev/source/existing-ws', hasDb: true },
              { name: 'scratch', path: '/home/dev/source/scratch', hasDb: false },
            ],
          };
        }
        return {
          ok: true,
          path: dirPath,
          parent: '/home/dev/source',
          home: '/home/dev',
          entries: [],
        };
      },
    });

    const browseBtn = button(ob.root, 'Browse');
    assert.ok(browseBtn, 'Browse button is rendered on Screen 1');
    browseBtn.dispatchEvent('click');
    await tick();

    assert.deepEqual(browseCalls, ['/home/dev/source/relie-workspace']);
    const browserBox = byClass(ob.root, 'onboarding-browser')[0];
    assert.equal(browserBox.hidden, false);
    const folderItems = byClass(ob.root, 'onboarding-browser-item');
    assert.equal(folderItems.length, 2);
    assert.match(text(folderItems[0]), /existing-ws/);
    assert.match(text(folderItems[0]), /relie\.db/);

    // Clicking a folder with relie.db updates workspacePath and switches to open mode
    folderItems[0].dispatchEvent('click');
    await tick();
    assert.equal(ob.getState().workspacePath, '/home/dev/source/existing-ws');
    assert.equal(ob.getState().mode, 'open');

    // Escape closes the browser without leaving Screen 1
    win.dispatchKey('Escape');
    assert.equal(browserBox.hidden, true);
    assert.equal(ob.getState().step, 'workspace');

    // Re-open and click Use this folder
    button(ob.root, 'Browse').dispatchEvent('click');
    await tick();
    button(ob.root, 'Up').dispatchEvent('click');
    await tick();
    button(ob.root, 'Use this folder').dispatchEvent('click');
    assert.equal(ob.getState().workspacePath, '/home/dev/source');
    assert.equal(browserBox.hidden, true);
  });
});
