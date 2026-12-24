import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { main as relieWebMain } from '../bin/relie-web.mjs';
import { findWorkspace } from '../src/domain/paths.mjs';
import { initializeWorkspace } from '../src/infra/db/bootstrap.mjs';
import { readOnboarding, saveOnboarding } from '../src/infra/onboarding.mjs';
import { readWorkspaceSettings } from '../src/infra/settings.mjs';
import { createApp } from '../web/public/main.mjs';
import { createStore } from '../web/public/lib/store.mjs';
import { assertNoNode } from './fixtures/dom-assert.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const flush = (ms = 25) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 3000, stepMs = 15, message = 'Timed out waiting for condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await flush(stepMs);
  }
  const finalVal = await fn();
  if (finalVal) return finalVal;
  throw new Error(message);
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'relie-onboarding-e2e-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    });
}

function createSilentStream() {
  let text = '';
  return {
    write(chunk) {
      text += String(chunk);
      return true;
    },
    text() {
      return text;
    },
  };
}

function createFakeSpawn(handlers) {
  return (cmd, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};

    queueMicrotask(() => {
      const handler = handlers[cmd] ?? handlers['*'];
      const res = typeof handler === 'function' ? handler(cmd, args) : handler;
      if (!res || res.enoent) {
        child.emit('error', Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' }));
        return;
      }
      if (res.stdout) child.stdout.emit('data', Buffer.from(res.stdout, 'utf8'));
      if (res.stderr) child.stderr.emit('data', Buffer.from(res.stderr, 'utf8'));
      child.emit('close', res.exitCode ?? 0, null);
    });

    return child;
  };
}

function createDomShim() {
  class DomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = init.bubbles ?? true;
      this.cancelable = init.cancelable ?? true;
      this.defaultPrevented = false;
      this.cancelBubble = false;
      this.target = null;
      this.currentTarget = null;
      this.key = init.key ?? '';
      this.code = init.code ?? '';
      this.ctrlKey = Boolean(init.ctrlKey);
      this.shiftKey = Boolean(init.shiftKey);
      this.altKey = Boolean(init.altKey);
      this.metaKey = Boolean(init.metaKey);
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    }
    stopPropagation() {
      this.cancelBubble = true;
    }
    stopImmediatePropagation() {
      this.cancelBubble = true;
    }
  }

  let docRef;
  class DomNode {
    constructor(nodeType, nodeName = null, namespaceURI = null) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.tagName = nodeName;
      this.namespaceURI = namespaceURI;
      this.childNodes = [];
      this.parentNode = null;
      this.ownerDocument = null;
      this.attributes = Object.create(null);
      this.dataset = {};
      this.listeners = Object.create(null);
      this.className = '';
      this.id = '';
      this.innerHTML = '';
      this.nodeValue = null;
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.autofocus = false;
      this.type = '';
      this.tabIndex = 0;
      this.style = {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; },
        getPropertyValue(k) { return this[k] ?? ''; },
      };
      this.viewBox = { baseVal: { x: 0, y: 0, width: 0, height: 0 } };
    }
    get firstChild() { return this.childNodes[0] || null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
    get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
    get textContent() {
      if (this.nodeType === 3 || this.nodeType === 8) return String(this.nodeValue ?? '');
      if (this.innerHTML) return this.innerHTML;
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      const next = String(v ?? '');
      this.nodeValue = next;
      if (this.nodeType === 1) {
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = [];
        if (next) this.appendChild(this.ownerDocument.createTextNode(next));
      }
    }
    appendChild(child) { return this.insertBefore(child, null); }
    insertBefore(child, ref) {
      if (child.nodeType === 11) {
        for (const c of [...child.childNodes]) this.insertBefore(c, ref);
        return child;
      }
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      if (idx >= 0) this.childNodes.splice(idx, 0, child);
      else this.childNodes.push(child);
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
    remove() { this.parentNode?.removeChild(this); }
    replaceChildren(...nodes) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    setAttribute(k, v) {
      const str = String(v);
      this.attributes[k] = str;
      if (k === 'class') this.className = str;
      if (k === 'id') this.id = str;
      if (k === 'disabled') this.disabled = true;
      if (k === 'hidden') this.hidden = true;
      if (k === 'checked') this.checked = true;
      if (k === 'type') this.type = str;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = str;
      }
    }
    setAttributeNS(_ns, k, v) { this.setAttribute(k, v); }
    getAttribute(k) {
      if (k === 'class') return this.className || null;
      return k in this.attributes ? this.attributes[k] : null;
    }
    removeAttribute(k) {
      delete this.attributes[k];
      if (k === 'class') this.className = '';
      if (k === 'disabled') this.disabled = false;
      if (k === 'hidden') this.hidden = false;
      if (k === 'checked') this.checked = false;
    }
    hasAttribute(k) { return k in this.attributes; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener(type, fn) {
      const arr = this.listeners[type];
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }
    dispatchEvent(ev) {
      if (!ev.target) ev.target = this;
      let cur = this;
      while (cur) {
        ev.currentTarget = cur;
        for (const fn of [...(cur.listeners?.[ev.type] || [])]) fn.call(cur, ev);
        if (ev.cancelBubble || !ev.bubbles) break;
        cur = cur.parentNode;
      }
      return !ev.defaultPrevented;
    }
    click() {
      this.dispatchEvent(new DomEvent('click', { bubbles: true, cancelable: true }));
    }
    get classList() {
      const self = this;
      const tokens = () => self.className.split(/\s+/).filter(Boolean);
      const api = {
        contains: (c) => tokens().includes(c),
        add: (...cs) => {
          const set = new Set(tokens());
          for (const c of cs) set.add(c);
          self.className = [...set].join(' ');
        },
        remove: (...cs) => {
          const set = new Set(tokens());
          for (const c of cs) set.delete(c);
          self.className = [...set].join(' ');
        },
        toggle: (c, force) => {
          const has = tokens().includes(c);
          const next = force === undefined ? !has : Boolean(force);
          if (next) api.add(c);
          else api.remove(c);
          return next;
        },
      };
      return api;
    }
    matches(sel) {
      if (this.nodeType !== 1) return false;
      if (sel.startsWith('.') && sel.indexOf('.', 1) > 0) {
        return sel.slice(1).split('.').every((cls) => this.classList.contains(cls));
      }
      if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      if (sel.startsWith('[') && sel.endsWith(']')) {
        const inner = sel.slice(1, -1);
        const eq = inner.indexOf('=');
        if (eq < 0) return this.hasAttribute(inner);
        const key = inner.slice(0, eq);
        const val = inner.slice(eq + 1).replace(/^['"]|['"]$/g, '');
        return this.getAttribute(key) === val;
      }
      return String(this.tagName).toLowerCase() === sel.toLowerCase();
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.nodeType === 1 && cur.matches(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(sel) {
      const parts = sel.trim().split(/\s+/);
      const matchTail = (node, idx) => {
        if (!node.matches(parts[idx])) return false;
        if (idx === 0) return true;
        let p = node.parentNode;
        while (p) {
          if (p.nodeType === 1 && matchTail(p, idx - 1)) return true;
          p = p.parentNode;
        }
        return false;
      };
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1 && matchTail(c, parts.length - 1)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    getBoundingClientRect() { return { x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 600, width: 800, height: 600 }; }
    get offsetWidth() { return 200; }
    get offsetHeight() { return 64; }
    get clientWidth() { return 800; }
    get clientHeight() { return 600; }
    focus() { if (docRef) docRef.activeElement = this; }
    blur() { if (docRef && docRef.activeElement === this) docRef.activeElement = null; }
    scrollIntoView() {}
  }

  const docListeners = Object.create(null);
  const doc = {
    nodeType: 9,
    activeElement: null,
    createElement(tag) {
      const n = new DomNode(1, tag.toUpperCase(), 'http://www.w3.org/1999/xhtml');
      n.ownerDocument = doc;
      return n;
    },
    createElementNS(ns, tag) {
      const n = new DomNode(1, tag, ns);
      n.ownerDocument = doc;
      return n;
    },
    createTextNode(t) {
      const n = new DomNode(3, '#text');
      n.ownerDocument = doc;
      n.nodeValue = String(t ?? '');
      return n;
    },
    createComment(t) {
      const n = new DomNode(8, '#comment');
      n.ownerDocument = doc;
      n.nodeValue = String(t ?? '');
      return n;
    },
    createDocumentFragment() {
      const n = new DomNode(11, '#document-fragment');
      n.ownerDocument = doc;
      return n;
    },
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      const arr = docListeners[type];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel); },
    querySelector(sel) { return doc.documentElement.querySelector(sel); },
  };
  docRef = doc;
  doc.documentElement = doc.createElement('html');
  doc.head = doc.createElement('head');
  doc.body = doc.createElement('body');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const winListeners = Object.create(null);
  const storageMap = new Map();
  const win = {
    document: doc,
    navigator: { userAgent: 'node' },
    location: { href: 'http://127.0.0.1/', origin: 'http://127.0.0.1', hash: '' },
    history: { replaceState(_s, _t, next) { win.location.href = `http://127.0.0.1${next}`; } },
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
    addEventListener(type, fn) { (winListeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      const arr = winListeners[type];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatchEvent(ev) {
      for (const fn of [...(winListeners[ev.type] || [])]) fn.call(win, ev);
      return !ev.defaultPrevented;
    },
    requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    Event: DomEvent,
    SVGElement: class {},
    HTMLElement: class {},
    HTMLIFrameElement: class {},
    Element: class {},
    Node: class {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    Math,
    Date,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Error,
    TypeError,
    Map,
    Set,
    WeakMap,
    Promise,
    JSON,
    Symbol,
    RegExp,
    parseFloat,
    parseInt,
    isNaN,
    isFinite,
  };
  win.window = win;
  win.self = win;
  win.globalThis = win;
  doc.defaultView = win;

  return { doc, win, DomEvent };
}

async function withDom(fn) {
  const shim = createDomShim();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = shim.doc;
  globalThis.window = shim.win;
  try {
    return await fn(shim);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
}

function makeLiveFetch(baseUrl, token) {
  return (path, init = {}) => {
    const url = path.startsWith('http') ? path : `${baseUrl}${path}`;
    const headers = { ...(init.headers ?? {}), 'x-relie-token': token };
    return fetch(url, { ...init, headers });
  };
}

class NoopES {
  constructor(url) {
    this.url = url;
  }
  close() {}
}

async function spawnRelieWeb(args, { cwd, env }) {
  const child = spawn(
    process.execPath,
    [join(REPO_ROOT, 'bin', 'relie-web.mjs'), ...args],
    {
      cwd,
      env: {
        ...process.env,
        RELIE_WORKSPACE: '',
        RELIE_ONBOARDING_PATH: '',
        RELIE_WEB_PORT: '',
        RELIE_WEB_TOKEN: '',
        RELIE_SETUP: '',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';
  const loginUrl = await new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      rejectPromise(new Error(`Timed out waiting for relie-web banner.\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 15_000);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const m = /Open:\s*(http:\/\/127\.0\.0\.1:\d+\/\?t=[^\s\r\n]+)/.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolvePromise(m[1]);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectPromise(new Error(`relie-web exited early (${code}).\nstdout: ${stdout}\nstderr: ${stderr}`));
    });
  });

  const parsed = new URL(loginUrl);
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise((done) => {
        const t = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          done();
        }, 3000);
        t.unref?.();
        child.once('exit', () => {
          clearTimeout(t);
          done();
        });
      });
    }
  };

  return {
    child,
    url: parsed.origin,
    token: parsed.searchParams.get('t'),
    loginUrl,
    stdout: () => stdout,
    stderr: () => stderr,
    close,
  };
}

describe('onboarding end-to-end (subprocess -> setup API -> Study UI -> persistence)', () => {
  it('runs fresh subprocess setup, skips agents, creates a goal via Study UI, persists across subprocess restart, and runs non-interactive CLI', async () => {
    await withTempDir(async (dir) => {
      const homeDir = join(dir, 'home');
      const emptyCwd = join(dir, 'empty-cwd');
      const workspaceDir = join(dir, 'workspaces', 'fresh-study');
      const missingBinDir = join(dir, 'no-agents');
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(emptyCwd, { recursive: true });
      mkdirSync(missingBinDir, { recursive: true });

      const env = {
        USERPROFILE: homeDir,
        HOME: homeDir,
        RELIE_CLAUDE_BIN: join(missingBinDir, 'missing-claude'),
        RELIE_CODEX_BIN: join(missingBinDir, 'missing-codex'),
        RELIE_AGY_BIN: join(missingBinDir, 'missing-agy'),
      };

      // 1. Fresh launch via real bin/relie-web.mjs subprocess
      const proc1 = await spawnRelieWeb(['--port', '0'], { cwd: emptyCwd, env });
      let destroy1 = null;
      let root1 = null;
      try {
        await withDom(async (shim) => {
          const unauth = await fetch(`${proc1.url}/api/setup/status`);
          assert.equal(unauth.status, 401);
          await unauth.arrayBuffer();

          const preStatus = await fetch(`${proc1.url}/api/setup/status`, {
            headers: { 'x-relie-token': proc1.token },
          });
          assert.equal(preStatus.status, 200);
          const preStatusJson = await preStatus.json();
          assert.equal(preStatusJson.needsSetup, true);
          assert.equal(preStatusJson.reason, 'fresh');
          assert.equal(preStatusJson.initialized, false);
          assert.equal(preStatusJson.workerStarted, false);

          const preSnapshot = await fetch(`${proc1.url}/api/snapshot`, {
            headers: { 'x-relie-token': proc1.token },
          });
          assert.equal(preSnapshot.status, 503);
          await preSnapshot.arrayBuffer();

          root1 = shim.doc.createElement('div');
          shim.doc.body.appendChild(root1);
          const esUrls = [];
          class TrackingES extends NoopES {
            constructor(u) {
              super(u);
              esUrls.push(u);
            }
          }
          const store1 = createStore({
            fetchImpl: makeLiveFetch(proc1.url, proc1.token),
            EventSourceImpl: TrackingES,
          });
          destroy1 = createApp({ root: root1, store: store1, doc: shim.doc, win: shim.win, defaultLayout: 'study' });

          await waitFor(() => root1.querySelector('.onboarding-root'), { message: 'onboarding UI mounted' });
          assert.equal(esUrls.length, 0, 'SSE does not connect before setup completes');

          // Screen 1: verify Browse button queries /api/setup/browse and can be dismissed
          const browseBtn = root1.querySelectorAll('button').find((b) => b.textContent === 'Browse');
          assert.ok(browseBtn, 'Browse button is present on Screen 1');
          browseBtn.click();
          await waitFor(
            () => {
              const box = root1.querySelector('.onboarding-browser');
              return box && !box.hidden && root1.querySelector('.onboarding-browser-path')?.textContent === homeDir;
            },
            { message: 'Browse panel loaded home directory from /api/setup/browse' },
          );
          root1.querySelectorAll('button').find((b) => b.textContent === 'Close').click();
          await waitFor(() => root1.querySelector('.onboarding-browser')?.hidden === true, {
            message: 'Browse panel closed',
          });

          // Screen 1: create workspace via POST /api/setup/workspace
          root1.querySelectorAll('.onboarding-mode-btn').find((b) => b.dataset.mode === 'create').click();
          const wsInputs = root1.querySelectorAll('.onboarding-input');
          wsInputs[0].value = workspaceDir;
          wsInputs[0].dispatchEvent(new shim.DomEvent('input'));
          wsInputs[1].value = 'Fresh Study';
          wsInputs[1].dispatchEvent(new shim.DomEvent('input'));
          root1.querySelectorAll('button').find((b) => b.textContent === 'Create workspace & continue').click();

          await waitFor(
            () => {
              const cards = root1.querySelectorAll('.onboarding-agent');
              return cards.length === 3 && cards.every((el) => /Not installed/.test(el.textContent));
            },
            { message: 'Screen 2 agent cards probed and reported Not installed' },
          );
          assert.equal(existsSync(join(workspaceDir, 'relie.db')), true, 'POST /api/setup/workspace initialized relie.db');

          // Screen 2: missing agents reported -> skip agent setup ("Continue without an agent")
          const agentCards = root1.querySelectorAll('.onboarding-agent');
          assert.equal(agentCards.length, 3);

          const skipBtn = root1.querySelectorAll('button').find((b) => b.textContent === 'Continue without an agent');
          assert.ok(skipBtn, 'Continue without an agent button is available');
          skipBtn.click();

          await waitFor(() => !root1.querySelector('.onboarding-root') && esUrls.length === 1, {
            message: 'onboarding closed and SSE connected',
          });
          assert.deepEqual(esUrls, ['/api/events'], 'SSE connects after Study boots');
          assert.equal(store1.getState().defaultAgent, null);

          const savedOnboarding = readOnboarding({ env, homeDir });
          assert.equal(savedOnboarding.version, 1);
          assert.equal(savedOnboarding.workspace, workspaceDir);
          assert.equal(savedOnboarding.skipped, true);
          assert.equal(savedOnboarding.defaultAgent, null);
          assert.equal(findWorkspace({ env, cwd: emptyCwd, homeDir }), workspaceDir);

          // Open Study omnibar via Ctrl+K and create a goal through HTTP POST /api/sessions -> standaloneApi -> SQLite
          shim.win.dispatchEvent(new shim.DomEvent('keydown', { key: 'k', ctrlKey: true }));
          const createGoalBtn = await waitFor(() => root1.querySelector('.omni-foot-row .btn-primary'), {
            message: 'Study omnibar opened with Create goal button',
          });
          const titleInput = root1.querySelector('.omni-title');
          const msgInput = root1.querySelector('.omni-message');
          assert.ok(titleInput && msgInput, 'Study omnibar inputs are mounted');
          titleInput.value = 'Onboarded Goal';
          titleInput.dispatchEvent(new shim.DomEvent('input'));
          msgInput.value = 'Verify goal created through Study UI persists across restart';
          msgInput.dispatchEvent(new shim.DomEvent('input'));
          createGoalBtn.click();

          await waitFor(
            () => (store1.getState().goals ?? []).some((g) => g.title === 'Onboarded Goal'),
            { message: 'Study UI created goal through HTTP and refreshed snapshot' },
          );
          await waitFor(
            async () => {
              const res = await fetch(`${proc1.url}/api/snapshot`, {
                headers: { 'x-relie-token': proc1.token },
              });
              const snap = await res.json();
              return (snap.sessions ?? []).every((s) => s.status !== 'running');
            },
            { message: 'background session settled before closing subprocess 1' },
          );
        });
      } finally {
        destroy1?.();
        root1?.remove();
        await proc1.close();
      }

      // 2. Restart real subprocess without CLI flags -> bypasses onboarding and loads goal from SQLite
      const proc2 = await spawnRelieWeb(['--port', '0'], { cwd: emptyCwd, env });
      let destroy2 = null;
      let root2 = null;
      try {
        await withDom(async (shim2) => {
          const statusRes = await fetch(`${proc2.url}/api/setup/status`, {
            headers: { 'x-relie-token': proc2.token },
          });
          const statusJson = await statusRes.json();
          assert.equal(statusJson.needsSetup, false, 'restart bypasses onboarding');
          assert.equal(statusJson.source, 'onboarding');
          assert.equal(statusJson.initialized, true);

          root2 = shim2.doc.createElement('div');
          shim2.doc.body.appendChild(root2);
          const store2 = createStore({
            fetchImpl: makeLiveFetch(proc2.url, proc2.token),
            EventSourceImpl: NoopES,
          });
          destroy2 = createApp({ root: root2, store: store2, doc: shim2.doc, win: shim2.win, defaultLayout: 'study' });

          await waitFor(
            () => (store2.getState().goals ?? []).some((g) => g.title === 'Onboarded Goal'),
            { message: 'goal created via Study UI persisted across subprocess restart' },
          );
          await waitFor(() => !root2.querySelector('.onboarding-root'), { message: 'returning user skips onboarding UI' });
        });
      } finally {
        destroy2?.();
        root2?.remove();
        await proc2.close();
      }

      // 3. Automation CLI continues working without interactive prompts using saved onboarding workspace
      const cliOut = execFileSync(
        process.execPath,
        [join(REPO_ROOT, 'bin', 'relie.mjs'), 'goal', 'list', '--json'],
        {
          cwd: emptyCwd,
          env: {
            ...process.env,
            RELIE_WORKSPACE: '',
            RELIE_ONBOARDING_PATH: '',
            ...env,
          },
          encoding: 'utf8',
        },
      );
      const cliGoals = JSON.parse(cliOut);
      assert.ok(
        Array.isArray(cliGoals) && cliGoals.some((g) => g.title === 'Onboarded Goal'),
        'non-interactive CLI reads goal from onboarded workspace',
      );
    });
  });

  it('recovers from a missing saved workspace (stale_workspace) in a real subprocess', async () => {
    await withTempDir(async (dir) => {
      const homeDir = join(dir, 'home');
      const emptyCwd = join(dir, 'empty-cwd');
      const deletedWs = join(dir, 'workspaces', 'moved-or-deleted');
      const recoveredWs = join(dir, 'workspaces', 'recovered-study');
      const missingBinDir = join(dir, 'no-agents');
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(emptyCwd, { recursive: true });
      mkdirSync(missingBinDir, { recursive: true });

      const env = {
        USERPROFILE: homeDir,
        HOME: homeDir,
        RELIE_CLAUDE_BIN: join(missingBinDir, 'missing-claude'),
        RELIE_CODEX_BIN: join(missingBinDir, 'missing-codex'),
        RELIE_AGY_BIN: join(missingBinDir, 'missing-agy'),
      };

      saveOnboarding(
        { workspace: deletedWs, defaultAgent: 'codex', skipped: false },
        { env, homeDir, cwd: emptyCwd },
      );

      const proc = await spawnRelieWeb(['--port', '0'], { cwd: emptyCwd, env });
      let destroy = null;
      let root = null;
      try {
        await withDom(async (shim) => {
          const statusRes = await fetch(`${proc.url}/api/setup/status`, {
            headers: { 'x-relie-token': proc.token },
          });
          const statusJson = await statusRes.json();
          assert.equal(statusJson.needsSetup, true);
          assert.equal(statusJson.reason, 'stale_workspace');
          assert.equal(statusJson.stale, true);
          assert.equal(statusJson.staleWorkspace, deletedWs);

          const preSnap = await fetch(`${proc.url}/api/snapshot`, {
            headers: { 'x-relie-token': proc.token },
          });
          assert.equal(preSnap.status, 503);
          await preSnap.arrayBuffer();

          root = shim.doc.createElement('div');
          shim.doc.body.appendChild(root);
          const store = createStore({
            fetchImpl: makeLiveFetch(proc.url, proc.token),
            EventSourceImpl: NoopES,
          });
          destroy = createApp({ root, store, doc: shim.doc, win: shim.win, defaultLayout: 'study' });

          await flush(100);
          assert.ok(root.querySelector('.onboarding-root'), 'stale_workspace opens onboarding recovery');
          const wsInputs = root.querySelectorAll('.onboarding-input');
          assert.equal(wsInputs[0].value, deletedWs);

          root.querySelectorAll('.onboarding-mode-btn').find((b) => b.dataset.mode === 'create').click();
          wsInputs[0].value = recoveredWs;
          wsInputs[0].dispatchEvent(new shim.DomEvent('input'));
          root.querySelectorAll('button').find((b) => b.textContent === 'Create workspace & continue').click();

          await flush(140);
          assert.equal(existsSync(join(recoveredWs, 'relie.db')), true);
          root.querySelectorAll('button').find((b) => b.textContent === 'Continue without an agent').click();

          await flush(150);
          await waitFor(() => !root.querySelector('.onboarding-root'), { message: 'onboarding unmounted' });
          assert.equal(readOnboarding({ env, homeDir }).workspace, recoveredWs);

          const postSnap = await fetch(`${proc.url}/api/snapshot`, {
            headers: { 'x-relie-token': proc.token },
          });
          assert.equal(postSnap.status, 200);
          await postSnap.arrayBuffer();
        });
      } finally {
        destroy?.();
        root?.remove();
        await proc.close();
      }
    });
  });

  it('updates live status on Re-check agents, auto-selects a single ready agent, and persists defaultAgent across restart', async () => {
    await withTempDir(async (dir) => {
      const homeDir = join(dir, 'home');
      const emptyCwd = join(dir, 'empty-cwd');
      const workspaceDir = join(dir, 'workspaces', 'recheck-study');
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(emptyCwd, { recursive: true });

      const env = {
        USERPROFILE: homeDir,
        HOME: homeDir,
        RELIE_CLAUDE_BIN: 'claude',
        RELIE_CODEX_BIN: 'codex',
        RELIE_AGY_BIN: 'agy',
      };
      let claudeAuthenticated = false;
      let workerStarts = 0;
      const agentSpawn = createFakeSpawn({
        claude: () =>
          claudeAuthenticated
            ? { exitCode: 0, stdout: '{"loggedIn":true}' }
            : { exitCode: 1, stderr: 'Not logged in. Run claude auth login.' },
        codex: { enoent: true },
        agy: { enoent: true },
      });

      let readyCtx1 = null;
      const ac1 = new AbortController();
      const runPromise1 = relieWebMain(['--port', '0'], {
        env,
        cwd: emptyCwd,
        homeDir,
        stdout: createSilentStream(),
        stderr: createSilentStream(),
        signal: ac1.signal,
        agentSpawn,
        hostWorker: () => {
          workerStarts += 1;
          return async () => {};
        },
        onReady: async (ctx) => {
          readyCtx1 = ctx;
        },
      });
      while (!readyCtx1) await flush(10);

      let destroy1 = null;
      let root1 = null;
      try {
        await withDom(async (shim) => {
          root1 = shim.doc.createElement('div');
          shim.doc.body.appendChild(root1);
          const store1 = createStore({
            fetchImpl: makeLiveFetch(readyCtx1.web.url, readyCtx1.web.token),
            EventSourceImpl: NoopES,
          });
          destroy1 = createApp({ root: root1, store: store1, doc: shim.doc, win: shim.win, defaultLayout: 'study' });

          await waitFor(() => root1.querySelector('.onboarding-root'), { message: 'onboarding mounted' });
          root1.querySelectorAll('.onboarding-mode-btn').find((b) => b.dataset.mode === 'create').click();
          const wsInputs = root1.querySelectorAll('.onboarding-input');
          wsInputs[0].value = workspaceDir;
          wsInputs[0].dispatchEvent(new shim.DomEvent('input'));
          root1.querySelectorAll('button').find((b) => b.textContent === 'Create workspace & continue').click();

          await waitFor(
            () => {
              const claudeCard = root1.querySelectorAll('.onboarding-agent').find((el) => el.dataset.agent === 'claude');
              return claudeCard && /Needs sign-in/.test(claudeCard.textContent);
            },
            { message: 'claude probe reported Needs sign-in' },
          );
          const finishBtn = root1.querySelectorAll('button').find((b) => b.textContent === 'Finish & open Study');
          assert.equal(finishBtn.disabled, true, 'Finish disabled before any agent is ready');

          // Simulate user authenticating Claude Code and clicking "Re-check agents"
          claudeAuthenticated = true;
          root1.querySelectorAll('button').find((b) => b.textContent === 'Re-check agents').click();
          await waitFor(
            () => {
              const card = root1.querySelectorAll('.onboarding-agent').find((el) => el.dataset.agent === 'claude');
              return card && /Ready/.test(card.textContent);
            },
            { message: 'Re-check updated claude to Ready' },
          );
          assert.equal(finishBtn.disabled, false, 'single ready agent auto-selected and enabled Finish');

          finishBtn.click();
          await waitFor(
            () => !root1.querySelector('.onboarding-root') && store1.getState().defaultAgent === 'claude',
            { message: 'onboarding finished and Study booted with claude defaultAgent' },
          );

          assert.equal(workerStarts, 1);
          assert.equal(store1.getState().draft.engine, 'claude');
          assert.equal(readOnboarding({ env, homeDir }).defaultAgent, 'claude');
          assert.equal(readWorkspaceSettings(workspaceDir).defaultAgent, 'claude');

          // Open Study omnibar via Ctrl+K and create goal
          shim.win.dispatchEvent(new shim.DomEvent('keydown', { key: 'k', ctrlKey: true }));
          const createBtn = await waitFor(() => root1.querySelector('.omni-foot-row .btn-primary'), {
            message: 'omnibar opened',
          });
          const titleInput = root1.querySelector('.omni-title');
          const msgInput = root1.querySelector('.omni-message');
          titleInput.value = 'Rechecked Goal';
          titleInput.dispatchEvent(new shim.DomEvent('input'));
          msgInput.value = 'Created after Re-check agents';
          msgInput.dispatchEvent(new shim.DomEvent('input'));
          createBtn.click();
          await waitFor(
            () => (store1.getState().goals ?? []).some((g) => g.title === 'Rechecked Goal'),
            { message: 'Rechecked Goal created via Study omnibar' },
          );
          for (const s of store1.getState().sessions ?? []) {
            if (s.status === 'running') {
              await fetch(`${readyCtx1.web.url}/api/sessions/${encodeURIComponent(s.id)}/stop`, {
                method: 'POST',
                headers: { 'x-relie-token': readyCtx1.web.token },
              });
            }
          }
          await waitFor(
            async () => {
              const res = await fetch(`${readyCtx1.web.url}/api/snapshot`, {
                headers: { 'x-relie-token': readyCtx1.web.token },
              });
              const snap = await res.json();
              return (snap.sessions ?? []).every((s) => s.status !== 'running');
            },
            { message: 'background session settled before closing runtime DB' },
          );
        });
      } finally {
        destroy1?.();
        root1?.remove();
        ac1.abort();
        await runPromise1;
      }

      // Restart with same homeDir: verify ?reopen=1 browser query param reopens setup and Back to Study boots Study
      let readyCtx2 = null;
      const ac2 = new AbortController();
      const runPromise2 = relieWebMain(['--port', '0'], {
        env,
        cwd: emptyCwd,
        homeDir,
        stdout: createSilentStream(),
        stderr: createSilentStream(),
        signal: ac2.signal,
        agentSpawn,
        hostWorker: () => async () => {},
        onReady: async (ctx) => {
          readyCtx2 = ctx;
        },
      });
      while (!readyCtx2) await flush(10);

      let destroy2 = null;
      let root2 = null;
      try {
        await withDom(async (shim2) => {
          shim2.win.location = {
            href: `${readyCtx2.web.url}/?t=${readyCtx2.web.token}&reopen=1`,
            origin: readyCtx2.web.url,
            search: `?t=${readyCtx2.web.token}&reopen=1`,
            hash: '',
          };
          root2 = shim2.doc.createElement('div');
          shim2.doc.body.appendChild(root2);
          const store2 = createStore({
            fetchImpl: makeLiveFetch(readyCtx2.web.url, readyCtx2.web.token),
            EventSourceImpl: NoopES,
          });
          destroy2 = createApp({ root: root2, store: store2, doc: shim2.doc, win: shim2.win, defaultLayout: 'study' });

          await flush(120);
          assert.ok(root2.querySelector('.onboarding-root.is-reopened'), 'URL ?reopen=1 reopens setup in browser');
          const backBtn = root2.querySelector('.onboarding-close');
          assert.ok(backBtn && !backBtn.hidden);
          backBtn.click();

          await flush(120);
          await waitFor(() => !root2.querySelector('.onboarding-root'), { message: 'onboarding unmounted' });
          assert.equal(store2.getState().defaultAgent, 'claude');
          assert.ok((store2.getState().goals ?? []).some((g) => g.title === 'Rechecked Goal'));
        });
      } finally {
        destroy2?.();
        root2?.remove();
        ac2.abort();
        await runPromise2;
      }
    });
  });

  it('supports legacy workspace detection, Settings reopen + defaultAgent live updates, and --setup CLI gating', async () => {
    await withTempDir(async (dir) => {
      const homeDir = join(dir, 'home');
      const emptyCwd = join(dir, 'empty-cwd');
      const legacyWs = join(homeDir, 'source', 'relie-workspace');
      mkdirSync(emptyCwd, { recursive: true });
      const init = initializeWorkspace(legacyWs);
      assert.equal(init.workspace, legacyWs);

      const env = {
        USERPROFILE: homeDir,
        HOME: homeDir,
        RELIE_CLAUDE_BIN: 'claude',
        RELIE_CODEX_BIN: 'codex',
        RELIE_AGY_BIN: 'agy',
      };
      const agentSpawn = createFakeSpawn({
        claude: { exitCode: 0, stdout: 'Authenticated' },
        codex: { exitCode: 0, stdout: 'Logged in using ChatGPT' },
        agy: { enoent: true },
      });

      // 1. Legacy workspace launches straight into Study, then Config -> Settings -> Reopen setup works end-to-end
      let readyLegacy = null;
      const ac1 = new AbortController();
      const runPromise1 = relieWebMain(['--port', '0'], {
        env,
        cwd: emptyCwd,
        homeDir,
        stdout: createSilentStream(),
        stderr: createSilentStream(),
        signal: ac1.signal,
        agentSpawn,
        hostWorker: () => async () => {},
        onReady: async (ctx) => {
          readyLegacy = ctx;
        },
      });
      while (!readyLegacy) await flush(10);

      let destroy1 = null;
      let root1 = null;
      try {
        await withDom(async (shim) => {
          assert.equal(readyLegacy.setupRequired, false);
          assert.equal(readyLegacy.setupStatus.source, 'legacy');
          assert.equal(readyLegacy.setupStatus.workspace, legacyWs);

          root1 = shim.doc.createElement('div');
          shim.doc.body.appendChild(root1);
          const store = createStore({
            fetchImpl: makeLiveFetch(readyLegacy.web.url, readyLegacy.web.token),
            EventSourceImpl: NoopES,
          });
          destroy1 = createApp({ root: root1, store, doc: shim.doc, win: shim.win, defaultLayout: 'study' });

          await flush(100);
          await waitFor(() => !root1.querySelector('.onboarding-root'), { message: 'onboarding unmounted' });

          // Open Config -> Settings -> change defaultAgent via real /api/config/settings/defaultAgent
          shim.win.dispatchEvent(new shim.DomEvent('keydown', { key: ',', ctrlKey: true }));
          await flush(80);
          shim.doc.body.querySelectorAll('.config-sidebar-item').find((el) => el.dataset.section === 'settings').click();
          await flush(20);

          const select = shim.doc.body.querySelectorAll('select').find((el) => el.getAttribute('data-setting-key') === 'defaultAgent');
          assert.ok(select, 'real /api/config includes defaultAgent setting');
          select.value = 'claude';
          select.dispatchEvent(new shim.DomEvent('change'));
          await flush(80);
          assert.equal(readWorkspaceSettings(legacyWs).defaultAgent, 'claude');
          assert.equal(store.getState().defaultAgent, 'claude');

          // Reopen setup -> dismiss with Back to Study -> reopen -> switch defaultAgent to codex -> finish
          shim.doc.body.querySelector('.config-pane-actions [data-action="reopen-setup"]').click();
          await waitFor(() => root1.querySelector('.onboarding-root.is-reopened'), {
            message: 'onboarding reopened from Config Settings',
          });
          const backBtn = root1.querySelector('.onboarding-close');
          assert.ok(backBtn && !backBtn.hidden, 'Back to Study is available when reopened from Study');
          backBtn.click();
          await waitFor(() => !root1.querySelector('.onboarding-root'), {
            message: 'onboarding closed on Back to Study',
          });

          // Reopen again and finish with codex
          shim.win.dispatchEvent(new shim.DomEvent('keydown', { key: ',', ctrlKey: true }));
          const settingsTab2 = await waitFor(
            () => shim.doc.body.querySelectorAll('.config-sidebar-item').find((el) => el.dataset.section === 'settings'),
            { message: 'Config modal reopened' },
          );
          settingsTab2.click();
          const reopenBtn2 = await waitFor(
            () => shim.doc.body.querySelector('.config-pane-actions [data-action="reopen-setup"]'),
            { message: 'Reopen setup button rendered' },
          );
          reopenBtn2.click();
          await waitFor(() => root1.querySelector('.onboarding-root.is-reopened'), {
            message: 'onboarding reopened second time',
          });

          root1.querySelectorAll('button').find((b) => b.textContent === 'Continue to agents').click();
          const codexAgent = await waitFor(
            () => {
              const card = root1.querySelectorAll('.onboarding-agent').find((el) => el.dataset.agent === 'codex');
              return card && /Ready/.test(card.textContent) ? card : null;
            },
            { message: 'codex agent card probed as Ready' },
          );
          codexAgent.click();
          await flush(20);
          root1.querySelectorAll('button').find((b) => b.textContent === 'Finish & open Study').click();
          await waitFor(
            () => !root1.querySelector('.onboarding-root') && store.getState().defaultAgent === 'codex',
            { message: 'finished with codex' },
          );

          await waitFor(() => !root1.querySelector('.onboarding-root'), { message: 'onboarding unmounted' });
          assert.equal(store.getState().defaultAgent, 'codex');
          assert.equal(readWorkspaceSettings(legacyWs).defaultAgent, 'codex');
          assert.equal(readOnboarding({ env, homeDir }).defaultAgent, 'codex');
        });
      } finally {
        destroy1?.();
        root1?.remove();
        ac1.abort();
        await runPromise1;
      }

      // 2. --setup flag on CLI opens onboarding before DB/worker and disallows closing without completing
      let readyCliSetup = null;
      let setupWorkerStarted = false;
      const ac2 = new AbortController();
      const runPromise2 = relieWebMain(['--setup', '--port', '0'], {
        env,
        cwd: emptyCwd,
        homeDir,
        stdout: createSilentStream(),
        stderr: createSilentStream(),
        signal: ac2.signal,
        agentSpawn,
        hostWorker: () => {
          setupWorkerStarted = true;
          return async () => {};
        },
        onReady: async (ctx) => {
          readyCliSetup = ctx;
        },
      });
      while (!readyCliSetup) await flush(10);

      let destroy2 = null;
      let root2 = null;
      try {
        await withDom(async (shim2) => {
          assert.equal(readyCliSetup.setupRequired, true);
          assert.equal(setupWorkerStarted, false);
          root2 = shim2.doc.createElement('div');
          shim2.doc.body.appendChild(root2);
          const store2 = createStore({
            fetchImpl: makeLiveFetch(readyCliSetup.web.url, readyCliSetup.web.token),
            EventSourceImpl: NoopES,
          });
          destroy2 = createApp({ root: root2, store: store2, doc: shim2.doc, win: shim2.win, defaultLayout: 'study' });

          await flush(80);
          assert.ok(root2.querySelector('.onboarding-root'));
          const closeBtn = root2.querySelector('.onboarding-close');
          assert.ok(!closeBtn || closeBtn.hidden, 'cannot dismiss onboarding before a workspace runtime is initialized');
        });
      } finally {
        destroy2?.();
        root2?.remove();
        ac2.abort();
        await runPromise2;
      }
    });
  });
});
