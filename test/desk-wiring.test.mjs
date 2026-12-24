import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildTurnNote } from '../src/app/turn-note.mjs';
import { DESK_LOOK_ONLY_METHODS } from '../src/domain/desk.mjs';
import { SESSION_ORIGINS, ensureProvenanceSchema, recordSessionOrigin, getSessionOrigins } from '../src/infra/db/provenance.mjs';
import { openConfigModal } from '../web/public/components/config-modal.mjs';
import { writeDeskApprovedApps } from '../src/infra/settings.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createRoutes } from '../web/server/routes.mjs';
import { createDeskPanel } from '../web/public/components/desk-panel.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'relie-desk-wiring-'));
}

function makeFakeRes() {
  return {
    status: null,
    headers: null,
    body: '',
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(chunk) {
      this.body = chunk == null ? '' : String(chunk);
    },
    json() {
      return this.body ? JSON.parse(this.body) : null;
    },
  };
}

function makeFakeDom() {
  function makeNode(tag) {
    const node = {
      nodeType: tag === '#text' ? 3 : 1,
      tagName: String(tag).toUpperCase(),
      className: '',
      attributes: {},
      dataset: {},
      style: {},
      childNodes: [],
      parentNode: null,
      listeners: {},
      textContent: '',
      value: '',
      disabled: false,
      selected: false,
      classList: {
        toggle(cls, on) {
          const set = new Set(String(node.className || '').split(/\s+/).filter(Boolean));
          if (on === undefined ? !set.has(cls) : Boolean(on)) set.add(cls);
          else set.delete(cls);
          node.className = [...set].join(' ');
        },
        contains(cls) {
          return String(node.className || '').split(/\s+/).filter(Boolean).includes(cls);
        },
      },
      setAttribute(k, v) {
        const val = String(v);
        node.attributes[k] = val;
        if (k === 'class') node.className = val;
        if (k === 'value') node.value = val;
        if (k === 'disabled') node.disabled = val !== 'false';
        if (k === 'selected') node.selected = val !== 'false';
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          node.dataset[camel] = val;
        }
      },
      getAttribute(k) {
        if (k === 'class') return node.className;
        return Object.prototype.hasOwnProperty.call(node.attributes, k) ? node.attributes[k] : null;
      },
      appendChild(child) {
        if (!child) return child;
        if (child.parentNode && Array.isArray(child.parentNode.childNodes)) {
          const prevIdx = child.parentNode.childNodes.indexOf(child);
          if (prevIdx !== -1) child.parentNode.childNodes.splice(prevIdx, 1);
        }
        child.parentNode = node;
        node.childNodes.push(child);
        return child;
      },
      removeChild(child) {
        const idx = node.childNodes.indexOf(child);
        if (idx !== -1) {
          node.childNodes.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      },
      replaceChildren(...nodes) {
        for (const old of node.childNodes) old.parentNode = null;
        node.childNodes = [];
        for (const n of nodes) {
          if (n) node.appendChild(n);
        }
      },
      addEventListener(type, fn) {
        (node.listeners[type] ??= []).push(fn);
      },
      removeEventListener(type, fn) {
        if (!node.listeners[type]) return;
        node.listeners[type] = node.listeners[type].filter((f) => f !== fn);
      },
      querySelector(sel) {
        return findAll(node, sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        return findAll(node, sel);
      },
      contains(other) {
        if (!other) return false;
        if (other === node) return true;
        return node.childNodes.some((c) => typeof c.contains === 'function' && c.contains(other));
      },
      closest() {
        return null;
      },
      focus() {},
      blur() {},
    };
    return node;
  }

  function matches(node, sel) {
    if (!node || node.nodeType !== 1) return false;
    if (sel.startsWith('.')) {
      return String(node.className || '').split(/\s+/).includes(sel.slice(1));
    }
    return node.tagName === sel.toUpperCase();
  }

  function findAll(root, sel, out = []) {
    for (const child of root.childNodes || []) {
      if (child.nodeType === 1) {
        if (matches(child, sel)) out.push(child);
        findAll(child, sel, out);
      }
    }
    return out;
  }

  function textOf(node) {
    if (!node) return '';
    if (node.nodeType === 3) return String(node.textContent || '');
    return (node.childNodes || []).map(textOf).join('');
  }

  const doc = {
    documentElement: makeNode('html'),
    head: makeNode('head'),
    body: makeNode('body'),
    createElement: (tag) => makeNode(tag),
    createTextNode: (t) => {
      const n = makeNode('#text');
      n.textContent = String(t);
      return n;
    },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const prevDoc = globalThis.document;
  globalThis.document = doc;
  return {
    doc,
    textOf,
    findAll,
    restore() {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    },
  };
}

describe('turn-note buildTurnNote({ desk })', () => {
  it('omits desk rules when desk is absent or falsy', () => {
    assert.equal(buildTurnNote({}), '');
    assert.equal(buildTurnNote({ desk: false }), '');
    assert.equal(buildTurnNote({ desk: null }), '');
  });

  it('appends look-only deskNote() when desk is true', () => {
    const note = buildTurnNote({ desk: true });
    assert.match(note, /Desk control \(look-only mode\):/);
    for (const method of DESK_LOOK_ONLY_METHODS) {
      assert.ok(note.includes(method), `expected method ${method} in turn note`);
    }
    assert.match(note, /Approved apps for this session: none yet\./);
  });

  it('passes approvedApps to deskNote() when desk is an object', () => {
    const note = buildTurnNote({ desk: { mode: 'look', approvedApps: ['Notepad'] } });
    assert.match(note, /Approved apps for this session: Notepad\./);
  });

  it('rejects non-look modes via deskNote()', () => {
    assert.throws(() => buildTurnNote({ desk: { mode: 'act' } }), TypeError);
  });
});

describe('standalone-api desk session wiring', () => {
  it('includes desk in SESSION_ORIGINS', () => {
    assert.ok(SESSION_ORIGINS.includes('desk'));
  });

  it('migrates pre-existing session_origins table missing desk origin without losing rows', () => {
    const db = createFixture();
    try {
      const legacyOrigins = "'user','agent','batch_task','batch_review','resolver','loop_step','coordinator','retro','job','followup','unknown'";
      db.exec(`
        CREATE TABLE session_origins (
          session_id TEXT PRIMARY KEY,
          origin TEXT NOT NULL CHECK (origin IN (${legacyOrigins})),
          parent_session_id TEXT,
          batch_id INTEGER,
          step_key TEXT,
          created_at TEXT NOT NULL
        );
        INSERT INTO session_origins (session_id, origin, parent_session_id, batch_id, step_key, created_at)
        VALUES ('old-1', 'user', NULL, NULL, NULL, '2026-01-01T00:00:00.000Z');
      `);
      const beforeVersion = db.prepare('PRAGMA user_version').get().user_version;

      ensureProvenanceSchema(db);
      const afterVersion = db.prepare('PRAGMA user_version').get().user_version;
      assert.equal(afterVersion, beforeVersion);

      recordSessionOrigin(db, { sessionId: 'desk-1', origin: 'desk' });
      const origins = getSessionOrigins(db, ['old-1', 'desk-1']);
      assert.equal(origins.get('old-1')?.origin, 'user');
      assert.equal(origins.get('desk-1')?.origin, 'desk');

      // Idempotent second call keeps rows intact.
      ensureProvenanceSchema(db);
      assert.equal(getSessionOrigins(db, ['old-1', 'desk-1']).get('desk-1')?.origin, 'desk');
    } finally {
      db.close();
    }
  });

  it('passes desk rules with approved apps and reviewCards: off for origin=desk', async () => {
    const dir = makeTempDir();
    const db = createFixture();
    const captured = [];
    try {
      writeDeskApprovedApps(dir, [{ app: 'Notepad', displayName: 'Notepad' }]);
      const runnerStub = {
        send: async () => ({ status: 'running' }),
        stop: async () => {},
        hasSession: () => false,
      };
      const api = createStandaloneApi({
        db,
        workspace: dir,
        runner: runnerStub,
        buildTurnNoteImpl: (args) => {
          captured.push(args);
          return buildTurnNote(args);
        },
        startAutoWorkerImpl: () => {},
      });

      await api.createSession({ prompt: 'Inspect Notepad', engine: 'codex', origin: 'desk' });
      assert.equal(captured.length, 1);
      assert.equal(captured[0].reviewCards, 'off');
      assert.equal(captured[0].includeChatReview, false);
      assert.deepEqual(captured[0].desk, { mode: 'look', approvedApps: ['Notepad'] });

      await api.createSession({ prompt: 'Normal chat', engine: 'codex', origin: 'user' });
      assert.equal(captured.length, 2);
      assert.equal(captured[1].desk, undefined);
      assert.equal(captured[1].includeChatReview, true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forces read-only plan mode for desk sessions, whatever the client asks', async () => {
    const dir = makeTempDir();
    const db = createFixture();
    const sends = [];
    try {
      const api = createStandaloneApi({
        db,
        workspace: dir,
        runner: {
          send: async (_id, _prompt, opts) => { sends.push(opts); return { status: 'running' }; },
          stop: async () => {},
          hasSession: () => false,
        },
        startAutoWorkerImpl: () => {},
      });
      await api.createSession({ prompt: 'Inspect Notepad', engine: 'codex', origin: 'desk', permissionMode: 'bypassPermissions' });
      const desk = db.prepare("SELECT permission_mode FROM sessions WHERE title LIKE 'Inspect Notepad%'").get();
      assert.equal(desk.permission_mode, 'plan');
      assert.equal(sends.at(-1)?.permissionMode, 'plan');
      await api.createSession({ prompt: 'Normal chat', engine: 'codex', origin: 'user', permissionMode: 'acceptEdits' });
      const user = db.prepare("SELECT permission_mode FROM sessions WHERE title LIKE 'Normal chat%'").get();
      assert.equal(user.permission_mode, 'acceptEdits');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('/api/desk routes', () => {
  it('GET /api/desk/status reports missing pipe hint and disables unverified engines', async () => {
    const handler = createRoutes({
      api: {},
      db: null,
      workspace: null,
      probeDeskImpl: async () => ({
        codexHome: 'C:/Users/test/.codex',
        configFound: true,
        plugin: { name: 'computer-use@openai-bundled', present: true, enabled: true },
        nodeRepl: { present: true, command: 'node', skyNativePipe: true, pipeDirectory: '\\\\.\\pipe\\sky' },
        pipe: { path: '\\\\.\\pipe\\sky', reachable: false, status: 'unreachable', error: 'ENOENT' },
        engine: { codex: { configured: true, available: false, reason: 'pipe_unreachable' } },
        ready: false,
      }),
    });

    const res = makeFakeRes();
    const handled = await handler({ method: 'GET' }, res, '/api/desk/status', undefined);
    assert.equal(handled, true);
    assert.equal(res.status, 200);
    const data = res.json();
    assert.equal(data.pipeMissing, true);
    assert.equal(data.hint, 'Start Codex Desktop');
    assert.equal(data.engines.codex.supported, false);
    assert.equal(data.engines.claude.supported, false);
    assert.equal(data.engines.agy.supported, false);
  });

  it('GET /api/desk/status reports ready codex when pipe is reachable', async () => {
    const handler = createRoutes({
      api: {},
      db: null,
      workspace: null,
      probeDeskImpl: async () => ({
        pipe: { path: '\\\\.\\pipe\\sky', reachable: true, status: 'reachable', error: null },
        engine: { codex: { configured: true, available: true, reason: 'ready' } },
        ready: true,
      }),
    });

    const res = makeFakeRes();
    await handler({ method: 'GET' }, res, '/api/desk/status', undefined);
    const data = res.json();
    assert.equal(data.pipeMissing, false);
    assert.equal(data.hint, null);
    assert.equal(data.engines.codex.supported, true);
    assert.equal(data.engines.claude.supported, false);
    assert.equal(data.engines.agy.supported, false);
  });

  it('GET/PATCH /api/desk/apps reads, validates, and persists approved apps', async () => {
    const dir = makeTempDir();
    try {
      const handler = createRoutes({ api: {}, db: null, workspace: dir });

      const get1 = makeFakeRes();
      await handler({ method: 'GET' }, get1, '/api/desk/apps', undefined);
      assert.equal(get1.status, 200);
      assert.deepEqual(get1.json(), { apps: [] });

      const bad = makeFakeRes();
      await handler({ method: 'PATCH' }, bad, '/api/desk/apps', { apps: 'not-an-array' });
      assert.equal(bad.status, 400);

      const patch = makeFakeRes();
      await handler(
        { method: 'PATCH' },
        patch,
        '/api/desk/apps',
        {
          apps: [
            { app: 'Notepad', displayName: 'Notepad' },
            { app: 'notepad', displayName: 'Duplicate' },
          ],
        },
      );
      assert.equal(patch.status, 200);
      const patched = patch.json();
      assert.equal(patched.apps.length, 1);
      assert.equal(patched.apps[0].app, 'Notepad');
      assert.ok(patched.apps[0].addedAt);

      const get2 = makeFakeRes();
      await handler({ method: 'GET' }, get2, '/api/desk/apps', undefined);
      assert.equal(get2.status, 200);
      assert.equal(get2.json().apps.length, 1);
      assert.equal(get2.json().apps[0].app, 'Notepad');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('desk-panel status banner & engine gating', () => {
  it('shows Start Codex Desktop when pipe is missing and disables unverified engines', () => {
    const dom = makeFakeDom();
    const panel = createDeskPanel({
      autoLoadModels: false,
      models: {
        codex: [{ id: 'gpt-5', label: 'GPT-5' }],
        claude: [{ id: 'sonnet', label: 'Sonnet' }],
        agy: [{ id: 'gemini', label: 'Gemini' }],
      },
      deskStatus: {
        pipeMissing: true,
        hint: 'Start Codex Desktop',
        pipe: { reachable: false, status: 'unreachable' },
        engine: { codex: { configured: true, available: false, reason: 'pipe_unreachable' } },
        engines: {
          codex: { engine: 'codex', supported: false, reason: 'pipe_unreachable' },
          claude: { engine: 'claude', supported: false, reason: 'claude unverified' },
          agy: { engine: 'agy', supported: false, reason: 'agy unverified' },
        },
      },
    });
    try {
      const warning = panel.panelEl.querySelector('.desk-pipe-warning');
      assert.ok(warning, 'expected pipe warning banner');
      assert.match(dom.textOf(warning), /Start Codex Desktop/);

      const options = panel.panelEl.querySelector('.desk-engine-select').querySelectorAll('option');
      const byValue = new Map(options.map((o) => [o.getAttribute('value'), o]));
      assert.equal(byValue.get('codex')?.disabled, true);
      assert.equal(byValue.get('claude')?.disabled, true);
      assert.equal(byValue.get('agy')?.disabled, true);

      panel.setDeskStatus({
        pipeMissing: false,
        hint: null,
        pipe: { reachable: true, status: 'reachable' },
        engine: { codex: { configured: true, available: true, reason: 'ready' } },
        engines: {
          codex: { engine: 'codex', supported: true, reason: 'ready' },
          claude: { engine: 'claude', supported: false, reason: 'claude unverified' },
          agy: { engine: 'agy', supported: false, reason: 'agy unverified' },
        },
      });
      assert.equal(panel.panelEl.querySelector('.desk-pipe-warning'), null);
      const updated = new Map(
        panel.panelEl.querySelector('.desk-engine-select').querySelectorAll('option').map((o) => [o.getAttribute('value'), o]),
      );
      assert.equal(updated.get('codex')?.disabled, false);
      assert.equal(updated.get('claude')?.disabled, true);
      assert.equal(updated.get('agy')?.disabled, true);
    } finally {
      panel.destroy();
      dom.restore();
    }
  });
});

describe('main.mjs mounts desk-panel', () => {
  it('mounts desk-panel, loads /api/desk/status, and shows Start Codex Desktop on missing pipe', async () => {
    const dom = makeFakeDom();
    const root = dom.doc.createElement('div');
    const calls = [];
    const store = {
      state: {
        sessions: [],
        goals: [],
        approvals: [],
        pins: [],
        unseen: [],
        selectedGoalId: null,
        selectedSessionId: null,
        goalDetail: null,
        filters: { project: 'all', status: 'active', grouped: true, query: '' },
        collapsed: [],
        draft: { type: 'goal', engine: 'codex', title: '', message: '' },
      },
      listeners: new Set(),
      getState() {
        return this.state;
      },
      setState(patch) {
        const next = typeof patch === 'function' ? patch(this.state) : patch;
        this.state = { ...this.state, ...next };
        for (const fn of this.listeners) fn(this.state);
      },
      subscribe(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
      },
      connect() {},
      disconnect() {},
      async fetchJson(url) {
        calls.push(url);
        if (url === '/api/setup/status') return { needsSetup: false, initialized: true };
        if (url === '/api/desk/status') {
          return {
            pipeMissing: true,
            hint: 'Start Codex Desktop',
            pipe: { reachable: false, status: 'unreachable' },
            engine: { codex: { configured: true, available: false, reason: 'pipe_unreachable' } },
            engines: {
              codex: { engine: 'codex', supported: true, reason: 'ready' },
              claude: { engine: 'claude', supported: false, reason: 'unverified' },
              agy: { engine: 'agy', supported: false, reason: 'unverified' },
            },
          };
        }
        if (url === '/api/models') {
          return { codex: [{ id: 'gpt-5', label: 'GPT-5' }], claude: [{ id: 'sonnet', label: 'Sonnet' }] };
        }
        if (url === '/api/snapshot') return { sessions: [], goals: [], approvals: [], pins: [], unseen: [] };
        return {};
      },
    };

    const { createApp } = await import('../web/public/main.mjs');
    let dispose = () => {};
    try {
      dispose = createApp({
        root,
        store,
        doc: dom.doc,
        win: {
          location: { href: 'http://127.0.0.1:4317/', search: '', hash: '', origin: 'http://127.0.0.1:4317' },
          localStorage: { getItem: () => null, setItem: () => {} },
          history: { replaceState: () => {} },
          addEventListener: () => {},
          removeEventListener: () => {},
        },
      });
      await new Promise((r) => setTimeout(r, 30));

      assert.ok(calls.includes('/api/desk/status'), 'expected /api/desk/status fetch');
      const panelEl = root.querySelector('.desk-panel');
      assert.ok(panelEl, 'expected .desk-panel to be mounted in root');
      const warning = panelEl.querySelector('.desk-pipe-warning');
      assert.ok(warning, 'expected Start Codex Desktop warning');
      assert.match(dom.textOf(warning), /Start Codex Desktop/);

      const options = panelEl.querySelector('.desk-engine-select').querySelectorAll('option');
      const byValue = new Map(options.map((o) => [o.getAttribute('value'), o]));
      assert.equal(byValue.get('codex')?.disabled, false);
      assert.equal(byValue.get('claude')?.disabled, true);
    } finally {
      dispose();
      dom.restore();
    }
  });

  it('syncs updated session status and pending approvals from store into desk-panel', async () => {
    const dom = makeFakeDom();
    const root = dom.doc.createElement('div');
    const store = {
      state: {
        sessions: [],
        goals: [],
        approvals: [],
        pins: [],
        unseen: [],
        selectedGoalId: null,
        selectedSessionId: null,
        goalDetail: null,
        filters: { project: 'all', status: 'active', grouped: true, query: '' },
        collapsed: [],
        draft: { type: 'goal', engine: 'codex', title: '', message: '' },
      },
      listeners: new Set(),
      getState() {
        return this.state;
      },
      setState(patch) {
        const next = typeof patch === 'function' ? patch(this.state) : patch;
        this.state = { ...this.state, ...next };
        for (const fn of this.listeners) fn(this.state);
      },
      subscribe(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
      },
      connect() {},
      disconnect() {},
      async fetchJson(url, init = {}) {
        if (url === '/api/setup/status') return { needsSetup: false, initialized: true };
        if (url === '/api/desk/status') return { pipeMissing: false, hint: null, engines: {} };
        if (url === '/api/models') return { codex: [{ id: 'gpt-5', label: 'GPT-5' }] };
        if (url === '/api/sessions' && init.method === 'POST') {
          return { session: { id: 'desk-sess-1', title: 'Desk Check', status: 'running' } };
        }
        if (url === '/api/snapshot') {
          return {
            sessions: [{ id: 'desk-sess-1', title: 'Desk Check', status: 'running' }],
            goals: [],
            approvals: [],
            pins: [],
            unseen: [],
          };
        }
        return {};
      },
    };

    const { createApp } = await import('../web/public/main.mjs');
    let dispose = () => {};
    try {
      dispose = createApp({
        root,
        store,
        doc: dom.doc,
        win: {
          location: { href: 'http://127.0.0.1:4317/', search: '', hash: '', origin: 'http://127.0.0.1:4317' },
          localStorage: { getItem: () => null, setItem: () => {} },
          history: { replaceState: () => {} },
          addEventListener: () => {},
          removeEventListener: () => {},
        },
      });
      await new Promise((r) => setTimeout(r, 30));

      const panelEl = root.querySelector('.desk-panel');
      const textarea = panelEl.querySelector('.desk-composer-input');
      textarea.value = 'Check Notepad';
      const form = panelEl.querySelector('.desk-composer');
      for (const fn of form.listeners.submit ?? []) {
        await fn({ preventDefault() {} });
      }
      await new Promise((r) => setTimeout(r, 30));

      store.setState({
        sessions: [{ id: 'desk-sess-1', title: 'Desk Check', status: 'waiting' }],
        approvals: [
          { id: 'ap-desk-1', sessionId: 'desk-sess-1', tool: 'mcp__sky__get_window_state', input: { app: 'Notepad' } },
          { id: 'ap-other-1', sessionId: 'other-sess', tool: 'Bash', input: { command: 'ls' } },
        ],
      });

      const approvalsBox = panelEl.querySelector('.desk-approvals');
      assert.ok(approvalsBox, 'expected pending approvals section in desk-panel');
      assert.equal(approvalsBox.dataset.count, '1');
      assert.match(dom.textOf(panelEl.querySelector('.desk-status')), /Waiting for approval \(1\)/);

      store.setState({
        sessions: [{ id: 'desk-sess-1', title: 'Desk Check', status: 'stopped' }],
        approvals: [],
      });
      assert.equal(panelEl.querySelector('.desk-approvals'), null);
      assert.equal(panelEl.dataset.status, 'stopped');
    } finally {
      dispose();
      dom.restore();
    }
  });
});

describe('Settings Desk apps UI', () => {
  it('renders approved desk apps from GET /api/desk/apps and removes via PATCH /api/desk/apps', async () => {
    const dom = makeFakeDom();
    let storedApps = [
      { app: 'Notepad.exe', displayName: 'Notepad', addedAt: '2026-12-24T12:00:00.000Z' },
      { app: 'calc.exe', displayName: 'Calculator', addedAt: '2026-12-24T12:05:00.000Z' },
    ];
    const patchCalls = [];

    const modal = openConfigModal({
      doc: dom.doc,
      container: dom.doc.body,
      initialSection: 'settings',
      fetchJson: async (path, opts = {}) => {
        if (path === '/api/config') {
          return {
            links: [],
            projects: [],
            loops: [],
            jobs: [],
            settings: [{ key: 'defaultAgent', label: 'Default agent', kind: 'enum', value: 'codex', options: [{ value: 'codex', label: 'Codex' }] }],
            notes: [],
            reminders: [],
            playbook: [],
            memories: [],
            brain: [],
            plans: [],
          };
        }
        if (path === '/api/desk/apps' && (!opts.method || opts.method === 'GET')) {
          return { apps: storedApps };
        }
        if (path === '/api/desk/apps' && opts.method === 'PATCH') {
          const body = JSON.parse(opts.body);
          patchCalls.push(body);
          storedApps = body.apps;
          return { apps: storedApps };
        }
        return {};
      },
    });

    try {
      await modal.ready;
      await new Promise((r) => setTimeout(r, 20));

      const section = modal.elements.paneBody.querySelector('.config-desk-apps-section');
      assert.ok(section, 'expected Desk apps section in Settings');
      assert.match(dom.textOf(section), /Notepad/);
      assert.match(dom.textOf(section), /Calculator/);

      const buttons = section.querySelectorAll('button');
      const removeNotepad = buttons.find((b) => b.dataset.deskApp === 'Notepad.exe');
      assert.ok(removeNotepad, 'expected Remove button for Notepad.exe');

      for (const fn of removeNotepad.listeners.click ?? []) {
        await fn({});
      }
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(patchCalls.length, 1);
      assert.deepEqual(patchCalls[0].apps.map((a) => a.app), ['calc.exe']);
      const updated = modal.elements.paneBody.querySelector('.config-desk-apps-section');
      assert.doesNotMatch(dom.textOf(updated), /Notepad/);
      assert.match(dom.textOf(updated), /Calculator/);
    } finally {
      modal.close();
      dom.restore();
    }
  });
});
