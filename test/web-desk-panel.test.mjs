import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createDeskPanel } from '../web/public/components/desk-panel.mjs';
import { resetApprovalCards } from '../web/public/components/approval-card.mjs';

class MockNode {
  constructor(nodeType, tagName = null) {
    Object.assign(this, {
      nodeType,
      tagName,
      childNodes: [],
      attributes: {},
      listeners: {},
      dataset: {},
      className: '',
      style: {},
      value: '',
      disabled: false,
    });
    this.classList = {
      toggle: (cls, on) => {
        const set = new Set(String(this.className).split(/\s+/).filter(Boolean));
        if (on) set.add(cls);
        else set.delete(cls);
        this.className = [...set].join(' ');
      },
      contains: (cls) => String(this.className).split(/\s+/).includes(cls),
    };
  }
  appendChild(child) {
    this.childNodes.push(child);
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) this.childNodes.splice(idx, 1);
    return child;
  }
  replaceChildren(...children) {
    this.childNodes.length = 0;
    for (const c of children) {
      if (c != null && c !== false) this.childNodes.push(c);
    }
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k === 'value') this.value = String(v);
  }
  getAttribute(k) {
    return this.attributes[k];
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
}

const findAll = (node, pred) => [
  ...(pred(node) ? [node] : []),
  ...(node.childNodes ?? []).flatMap((c) => findAll(c, pred)),
];
const byClass = (root, cls) => findAll(root, (n) => String(n.className).split(/\s+/).includes(cls));
const text = (node) => (node.nodeType === 3 ? node.textContent : (node.childNodes ?? []).map(text).join(''));
const flush = () => new Promise((resolve) => setImmediate(resolve));

function createMockPipWindow() {
  const listeners = new Map();
  let closed = false;
  const head = new MockNode(1, 'HEAD');
  const body = new MockNode(1, 'BODY');
  return {
    get closed() {
      return closed;
    },
    document: {
      head,
      body,
      createElement: (tag) => new MockNode(1, tag.toUpperCase()),
    },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
    close: () => {
      closed = true;
      for (const fn of [...(listeners.get('pagehide') ?? [])]) fn();
    },
    emit: (type) => {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
  };
}

describe('web/public/components/desk-panel', () => {
  let previousDocument;
  let previousWindow;

  before(() => {
    previousDocument = globalThis.document;
    previousWindow = globalThis.window;
    globalThis.document = {
      createElement: (tag) => new MockNode(1, tag.toUpperCase()),
      createTextNode: (value) => Object.assign(new MockNode(3), { textContent: String(value) }),
      querySelectorAll: (sel) => {
        if (sel === 'link[rel="stylesheet"]') {
          return [{ href: '/study.css', getAttribute: () => '/study.css' }];
        }
        return [];
      },
    };
  });

  after(() => {
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  });

  beforeEach(() => {
    resetApprovalCards();
  });

  it('loads models from GET /api/models and updates engine/model selects', async () => {
    const calls = [];
    const api = {
      get: async (url) => {
        calls.push(['GET', url]);
        return {
          claude: [{ id: 'sonnet', label: 'Sonnet' }, { id: 'opus', label: 'Opus' }],
          codex: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }],
          agyRefreshedAt: '2026-12-24T00:00:00Z',
        };
      },
      post: async () => ({}),
    };

    const panel = createDeskPanel({ api, window: {} });
    try {
      await flush();
      assert.deepEqual(calls, [['GET', '/api/models']]);

      const engineSel = byClass(panel.panelEl, 'desk-engine-select')[0];
      const engineValues = engineSel.childNodes.map((o) => o.value);
      assert.deepEqual(engineValues, ['', 'claude', 'codex']);

      // Default engine list resolves to claude's models.
      const modelSel = byClass(panel.panelEl, 'desk-model-select')[0];
      assert.equal(modelSel.disabled, false);
      assert.deepEqual(modelSel.childNodes.map((o) => o.value), ['', 'sonnet', 'opus']);

      // Pick opus, then switch engine to codex -> model resets because opus is not in codex.
      modelSel.listeners.change({ target: { value: 'opus' } });
      assert.equal(panel.getState().model, 'opus');

      const nextEngineSel = byClass(panel.panelEl, 'desk-engine-select')[0];
      nextEngineSel.listeners.change({ target: { value: 'codex' } });
      assert.equal(panel.getState().engine, 'codex');
      assert.equal(panel.getState().model, '');

      const codexModelSel = byClass(panel.panelEl, 'desk-model-select')[0];
      assert.deepEqual(codexModelSel.childNodes.map((o) => o.value), ['', 'gpt-5-codex']);
    } finally {
      panel.destroy();
    }
  });

  it('submits composer prompts via POST /api/sessions and follow-ups via /messages', async () => {
    const posts = [];
    const api = {
      get: async () => ({ claude: [{ id: 'sonnet', label: 'Sonnet' }] }),
      post: async (url, body) => {
        posts.push([url, body]);
        if (url === '/api/sessions') {
          return { session: { id: 'sess-42', title: 'Desk run', status: 'running' } };
        }
        return { ok: true, status: 'running' };
      },
    };

    const panel = createDeskPanel({
      api,
      window: {},
      engine: 'claude',
      model: 'sonnet',
    });
    try {
      await flush();

      const textarea = byClass(panel.panelEl, 'desk-composer-input')[0];
      textarea.value = '   ';
      textarea.listeners.input({ target: { value: '   ' } });
      assert.equal(await panel.submit(), null);
      assert.equal(posts.length, 0);

      textarea.value = 'List open PRs';
      textarea.listeners.input({ target: { value: 'List open PRs' } });
      const form = byClass(panel.panelEl, 'desk-composer')[0];
      form.listeners.submit({ preventDefault: () => {} });
      await flush();

      assert.deepEqual(posts[0], [
        '/api/sessions',
        { prompt: 'List open PRs', origin: 'desk', engine: 'claude', model: 'sonnet' },
      ]);
      assert.equal(panel.getState().sessionId, 'sess-42');
      assert.equal(panel.getState().status, 'running');
      assert.equal(panel.getState().prompt, '');

      // Follow-up via Ctrl+Enter posts to /api/sessions/:id/messages.
      const followUp = byClass(panel.panelEl, 'desk-composer-input')[0];
      followUp.value = 'Summarize top item';
      followUp.listeners.input({ target: { value: 'Summarize top item' } });
      followUp.listeners.keydown({ ctrlKey: true, key: 'Enter', preventDefault: () => {} });
      await flush();

      assert.deepEqual(posts[1], ['/api/sessions/sess-42/messages', { prompt: 'Summarize top item' }]);
    } finally {
      panel.destroy();
    }
  });

  it('renders approval cards via approval-card.mjs and answers them', async () => {
    const posts = [];
    const api = {
      get: async () => ({ claude: [] }),
      post: async (url, body) => {
        posts.push([url, body]);
        return { ok: true };
      },
    };

    const panel = createDeskPanel({
      api,
      window: {},
      sessionId: 'sess-7',
      sessionLabel: 'Desk 7',
      status: 'waiting',
      approvals: [
        { id: 'ap-10', tool: 'Bash', input: { command: 'npm test' } },
      ],
    });
    try {
      await flush();

      assert.match(text(byClass(panel.panelEl, 'desk-status')[0]), /Waiting for approval \(1\)/);
      const cards = byClass(panel.panelEl, 'approval-card');
      assert.equal(cards.length, 1);
      assert.match(text(cards[0]), /Run command/);
      assert.match(text(cards[0]), /npm test/);

      // Click "Allow for session" (second button in approval-card-actions).
      const actions = byClass(cards[0], 'approval-card-actions')[0];
      const allowSessionBtn = actions.childNodes[1];
      allowSessionBtn.listeners.click();
      await flush();

      assert.deepEqual(posts, [['/api/approvals/ap-10', { allow: true, always: true }]]);
      assert.equal(panel.getState().approvals.length, 0);
      assert.equal(panel.getState().status, 'running');
      assert.equal(byClass(panel.panelEl, 'approval-card').length, 0);
    } finally {
      panel.destroy();
    }
  });

  it('stops active session via POST /api/sessions/:id/stop and disables Stop when idle', async () => {
    const posts = [];
    const api = {
      get: async () => ({ claude: [] }),
      post: async (url) => {
        posts.push(url);
        return { ok: true };
      },
    };

    const panel = createDeskPanel({ api, window: {} });
    try {
      await flush();
      assert.equal(byClass(panel.panelEl, 'desk-stop-btn')[0].disabled, true);

      panel.setSession({ id: 'sess/99', title: 'Active', status: 'running' });
      const stopBtn = byClass(panel.panelEl, 'desk-stop-btn')[0];
      assert.equal(stopBtn.disabled, false);

      stopBtn.listeners.click();
      await flush();

      assert.deepEqual(posts, ['/api/sessions/sess%2F99/stop']);
      assert.equal(panel.getState().status, 'stopped');
      assert.match(text(byClass(panel.panelEl, 'desk-status')[0]), /Stopped/);
    } finally {
      panel.destroy();
    }
  });

  it('pops out using documentPictureInPicture.requestWindow() and docks back on pagehide', async () => {
    const pipWin = createMockPipWindow();
    const requestArgs = [];
    const mockWin = {
      documentPictureInPicture: {
        requestWindow: async (opts) => {
          requestArgs.push(opts);
          return pipWin;
        },
      },
    };

    const panel = createDeskPanel({
      api: { get: async () => ({ claude: [] }), post: async () => ({}) },
      window: mockWin,
      pipWidth: 380,
      pipHeight: 560,
    });
    try {
      await flush();
      const popoutBtn = byClass(panel.panelEl, 'desk-popout-btn')[0];
      assert.equal(text(popoutBtn), 'Pop out');

      const mode = await panel.togglePopout();
      assert.equal(mode, 'pip');
      assert.deepEqual(requestArgs, [{ width: 380, height: 560 }]);
      assert.ok(pipWin.document.body.childNodes.includes(panel.panelEl));
      assert.ok(!panel.el.childNodes.includes(panel.panelEl));
      assert.ok(pipWin.document.head.childNodes.some((l) => l.href === '/study.css'));
      assert.ok(pipWin.document.head.childNodes.some((l) => l.href === './desk.css'));
      assert.equal(text(byClass(panel.panelEl, 'desk-popout-btn')[0]), 'Dock');

      // Closing PiP window fires pagehide and docks the panel back automatically.
      pipWin.emit('pagehide');
      assert.equal(panel.getState().popoutMode, 'docked');
      assert.ok(panel.el.childNodes.includes(panel.panelEl));
      assert.equal(text(byClass(panel.panelEl, 'desk-popout-btn')[0]), 'Pop out');
    } finally {
      panel.destroy();
    }
  });

  it('falls back to an inline panel when documentPictureInPicture is unavailable or rejects', async () => {
    const panelMissing = createDeskPanel({
      api: { get: async () => ({ claude: [] }), post: async () => ({}) },
      window: {},
    });
    try {
      await flush();
      const mode = await panelMissing.popOut();
      assert.equal(mode, 'inline');
      assert.ok(panelMissing.panelEl.classList.contains('is-inline-fallback'));
      assert.match(text(byClass(panelMissing.panelEl, 'desk-composer-hint')[0]), /inline panel/i);
      assert.equal(text(byClass(panelMissing.panelEl, 'desk-popout-btn')[0]), 'Dock');

      panelMissing.dock();
      assert.equal(panelMissing.getState().popoutMode, 'docked');
      assert.ok(!panelMissing.panelEl.classList.contains('is-inline-fallback'));
    } finally {
      panelMissing.destroy();
    }

    const panelReject = createDeskPanel({
      api: { get: async () => ({ claude: [] }), post: async () => ({}) },
      window: {
        documentPictureInPicture: {
          requestWindow: async () => {
            throw new Error('NotAllowedError');
          },
        },
      },
    });
    try {
      await flush();
      const mode = await panelReject.popOut();
      assert.equal(mode, 'inline');
      assert.ok(panelReject.panelEl.classList.contains('is-inline-fallback'));
    } finally {
      panelReject.destroy();
    }
  });
});
