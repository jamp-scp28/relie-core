import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

import {
  buildActivityStream,
  buildMilestones,
  computeGoalProgress,
  describeGoalProgress,
  createApp,
  paletteItems,
} from '../web/public/main.mjs';
import { createStore } from '../web/public/lib/store.mjs';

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
      this.button = init.button ?? 0;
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
      this._text = '';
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
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] || null : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] || null : null;
    }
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
    replaceChild(next, old) {
      const idx = this.childNodes.indexOf(old);
      if (idx >= 0) {
        this.insertBefore(next, old);
        this.removeChild(old);
      }
      return old;
    }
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
      if (k === 'autofocus') this.autofocus = true;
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
    getAttributeNS(_ns, k) { return this.getAttribute(k); }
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
    setPointerCapture() {}
    releasePointerCapture() {}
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
      n._text = String(t ?? '');
      n.nodeValue = n._text;
      return n;
    },
    createComment(t) {
      const n = new DomNode(8, '#comment');
      n.ownerDocument = doc;
      n._text = String(t ?? '');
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
    dispatchEvent(ev) {
      for (const fn of [...(docListeners[ev.type] || [])]) fn.call(doc, ev);
      return !ev.defaultPrevented;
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
    location: { href: 'http://localhost/', hash: '' },
    history: { replaceState() {} },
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
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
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

  vm.createContext(win);
  const vendorDir = join(process.cwd(), 'web', 'public', 'vendor');
  vm.runInContext(readFileSync(join(vendorDir, 'react.production.min.js'), 'utf8'), win);
  vm.runInContext(readFileSync(join(vendorDir, 'react-dom.production.min.js'), 'utf8'), win);
  vm.runInContext(readFileSync(join(vendorDir, 'reactflow.umd.js'), 'utf8'), win);

  return { doc, win, DomEvent };
}

const flush = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

describe('web/public/index.html Aether assets', () => {
  it('links all Aether CSS sheets cleanly without duplicates and loads React Flow UMD + main.mjs', () => {
    const html = readFileSync(join(process.cwd(), 'web/public/index.html'), 'utf8');
    const sheets = ['./app.css', './layout.css', './vendor/style.css', './flow.css', './modal.css', './batch-modal.css', './config-modal.css', './onboarding.css'];
    for (const s of sheets) {
      const count = html.split(s).length - 1;
      assert.equal(count, 1, `expected ${s} once in index.html, saw ${count}`);
    }
    for (const js of ['./vendor/react.production.min.js', './vendor/react-dom.production.min.js', './vendor/reactflow.umd.js', './main.mjs']) {
      assert.ok(html.includes(js), `missing ${js}`);
    }
    for (const iconRef of ['./icons/app-badge.svg', './icons/32x32.png', './icons/128x128.png', './icons/icon.ico', './icons/128x128@2x.png', './manifest.json']) {
      assert.ok(html.includes(iconRef), `missing ${iconRef} in index.html`);
    }
    const manifest = JSON.parse(readFileSync(join(process.cwd(), 'web/public/manifest.json'), 'utf8'));
    assert.equal(manifest.name, 'Relie');
    assert.equal(manifest.display, 'standalone');
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);
    for (const ic of manifest.icons) {
      const diskPath = join(process.cwd(), 'web', 'public', ic.src.replace(/^\.\//, ''));
      assert.equal(existsSync(diskPath), true, `missing icon file ${diskPath}`);
    }
    assert.equal(existsSync(join(process.cwd(), 'web/public/icons/logo.svg')), true);
    assert.equal(existsSync(join(process.cwd(), 'web/public/onboarding.css')), true);
  });
});

describe('web/public/main.mjs pure helpers', () => {
  it('computes goal progress, milestones, and activity stream', () => {
    const goal = { id: 7, title: 'Ship Aether UI', status: 'working' };
    const detail = {
      goal,
      batches: [{ id: 1, title: 'Batch 01', status: 'running', tasks: [{ status: 'done' }, { status: 'running' }] }],
      plans: [{ id: 'plan:s1', sessionId: 's1', title: 'Batch 02 Plan', tasks: [{ id: 1 }] }],
      gates: [{ id: 9, text: 'Approve push' }],
      tasks: [],
      sessions: [{ id: 's1', title: 'Main Session', status: 'running', updatedAt: '2026-12-08T10:43:18Z' }],
      notes: [{ text: 'First checkpoint', at: '2026-12-08T10:42:00Z' }],
    };

    assert.equal(computeGoalProgress(goal, detail), 50);
    assert.deepEqual(describeGoalProgress(goal, detail), { percent: 50, basis: '1/2 tasks' });

    // With a loop, progress follows the loop steps even when every batch task is done.
    const allBatchDone = { ...detail, batches: [{ id: 1, status: 'merged', tasks: [{ status: 'done' }, { status: 'done' }] }] };
    assert.equal(computeGoalProgress(goal, allBatchDone), 100);
    const looped = {
      ...allBatchDone,
      loop: {
        name: 'Ship',
        ledger: [
          { key: 'plan', status: 'done' },
          { key: 'build', status: 'in_progress' },
          { key: 'old', status: 'done', retired: true },
          { key: 'ship', status: 'pending' },
          { key: 'docs', status: 'skipped' },
        ],
      },
    };
    assert.deepEqual(describeGoalProgress(goal, looped), { percent: 50, basis: '2/4 loop steps' });
    // An empty ledger falls back to tasks; a closed goal is complete.
    assert.equal(computeGoalProgress(goal, { ...allBatchDone, loop: { ledger: [] } }), 100);
    assert.deepEqual(describeGoalProgress({ ...goal, status: 'done' }, looped), { percent: 100, basis: 'goal closed' });
    const milestones = buildMilestones(goal, detail);
    assert.deepEqual(milestones.map((m) => m.id), ['batch-1', 'plan-plan:s1', 'gate-9']);
    const stream = buildActivityStream({ detail, approvals: [{ id: 'a1', tool: 'Bash', summary: 'npm test' }] });
    assert.ok(stream.some((e) => e.tone === 'amber' && e.text.includes('Bash')));
    assert.ok(stream.some((e) => e.text.includes('Main Session')));
    assert.ok(Array.isArray(paletteItems({ goals: [goal], sessions: detail.sessions, pins: [7] }, '')));
  });
});

describe('web/public/main.mjs createApp command center', () => {
  let prevGlobals;
  let shim;

  before(() => {
    prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      React: globalThis.React,
      ReactDOM: globalThis.ReactDOM,
      ReactFlow: globalThis.ReactFlow,
      ResizeObserver: globalThis.ResizeObserver,
    };
    shim = createDomShim();
    globalThis.window = shim.win;
    globalThis.document = shim.doc;
    globalThis.React = shim.win.React;
    globalThis.ReactDOM = shim.win.ReactDOM;
    globalThis.ReactFlow = shim.win.ReactFlow;
    globalThis.ResizeObserver = shim.win.ResizeObserver;
  });

  after(() => {
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  });

  it('filters the study rail, keeps pins above collapsed projects and navigates only visible goals', async () => {
    const { createGoalRail } = await import('../web/public/components/study/goals.mjs');
    const { doc, DomEvent } = shim;
    const actions = { loadGoalHistory: async () => [
      { id: 1, title: 'Already reopened', project: 'A', status: 'done' },
      { id: 3, title: 'Finish', project: 'B', status: 'done' },
      { id: 4, title: 'Older work', project: 'C', status: 'done' },
    ] };
    const rail = createGoalRail({ doc, actions, act() {} });
    const st = {
      goals: [
        { id: 1, title: 'Index', project: 'A', status: 'open' },
        { id: 2, title: 'Deploy', project: 'A', status: 'blocked', liveSessions: 1 },
        { id: 3, title: 'Finish', project: 'B', status: 'done' },
      ],
      pins: [2], collapsed: ['study-project:A'], sessions: [], theme: 'navy',
    };
    const kit = { stateColor: () => 'blue' };
    rail.render(st, kit);
    const ids = () => rail.visible.map((r) => r.goal.id);
    const trigger = rail.root.querySelector('[aria-haspopup="menu"]');
    const menu = rail.root.querySelector('.sg-menu');
    const choose = (status) => {
      trigger.click();
      assert.equal(menu.hidden, false);
      menu.querySelectorAll('button').find((el) => el.dataset.value === status).click();
      assert.equal(menu.hidden, true);
      assert.equal(doc.activeElement, trigger);
    };
    assert.deepEqual(ids(), [2]);
    const pin = rail.root.querySelector('.sg-pins').querySelector('.sg-row');
    assert.equal(pin.dataset.state, 'blocked');
    assert.equal(pin.classList.contains('is-running'), true);
    assert.match(pin.querySelector('.sg-link').getAttribute('aria-label'), /Blocked · Session running/);
    trigger.click();
    assert.equal(doc.activeElement.dataset.value, 'active');
    doc.activeElement.dispatchEvent(new DomEvent('keydown', { key: 'ArrowDown' }));
    assert.equal(doc.activeElement.dataset.value, 'all');
    doc.activeElement.dispatchEvent(new DomEvent('keydown', { key: 'Escape' }));
    assert.equal(menu.hidden, true);
    choose('done');
    assert.deepEqual(ids(), [3]);
    await Promise.resolve();
    rail.render({ ...st }, kit);
    assert.deepEqual(ids(), [3, 4]);
    choose('running');
    assert.deepEqual(ids(), [2]);
    rail.root.querySelector('.sg-reset').click();
    const input = rail.root.querySelector('.sg-search');
    input.value = 'Index';
    input.dispatchEvent(new DomEvent('input'));
    assert.deepEqual(ids(), [1]);
    rail.closeSearch();
    assert.deepEqual(ids(), [2]);
    trigger.blur();
  });

  it('keeps live sessions on history failure and searches beyond the first page after retry', async () => {
    const { createGoalRail } = await import('../web/public/components/study/goals.mjs');
    let attempts = 0;
    const actions = { loadSessionIndex: async () => {
      if (++attempts === 1) throw new Error('Offline');
      return Array.from({ length: 100 }, (_, i) => ({
        id: 'old-' + i, firstPrompt: 'Run check ' + i, status: 'idle', createdAt: '2024-01-01',
      }));
    } };
    const rail = createGoalRail({ act() {}, doc: shim.doc, actions });
    const kit = { stateColor: () => 'blue' };
    const live = { id: 'live', status: 'running', updatedAt: '2026-12-01' };
    const st = { leftMode: 'sessions', sessions: [live] };
    rail.render(st, kit);
    await flush();
    assert.deepEqual(rail.visible.map((r) => r.session.id), ['live']);
    rail.root.querySelector('.sg-more').click();
    await flush();
    assert.ok(rail.visible.length < 101);
    rail.root.querySelector('.sg-more').click();
    assert.equal(rail.visible.length, 101);
    rail.render({ ...st, sessions: [{ ...live, last: 'streaming' }] }, kit);
    assert.equal(attempts, 2);
    const input = rail.root.querySelector('.sg-search');
    input.value = 'check 99';
    input.dispatchEvent(new shim.DomEvent('input'));
    assert.deepEqual(rail.visible.map((r) => r.session.id), ['old-99']);
  });

  it('browses all sessions by latest activity, combines filters and opens standalone and historical chats', async () => {
    const { doc, DomEvent } = shim;
    const win = { ...shim.win, localStorage: createDomShim().win.localStorage };
    const goal = { id: 1, title: 'Ship', status: 'working' };
    const linked = { id: 'lead', title: 'Coordinator', goalId: 1, status: 'running', updatedAt: '2026-12-01' };
    const job = { id: 'job', title: 'Report', goalId: null, status: 'idle', updatedAt: '2026-12-03' };
    const old = { id: 'old', title: 'Older', goalId: 1, status: 'closed', updatedAt: '2026-11-01' };
    const index = [old, linked, { ...job, status: 'running', origin: 'job' },
      { id: 'free', goalId: null, firstPrompt: 'Check results', status: 'error', updatedAt: '2026-12-02' }];
    const fetchImpl = async (url) => ({ ok: true, text: async () => JSON.stringify(
      url === '/api/snapshot' ? { goals: [goal], sessions: [linked, job] } :
      url === '/api/session-index' ? { sessions: index } :
      url === '/api/goals/1/detail' ? { goal, sessions: [linked, old] } :
      { session: index.find((s) => url.endsWith('/' + s.id)), turns: [] }) });
    const store = createStore({ fetchImpl, EventSourceImpl: class { close() {} } });
    const root = doc.createElement('div');
    doc.body.appendChild(root);
    const destroy = createApp({ root, store, doc, win, defaultLayout: 'study' });
    try {
      await flush();
      const rail = root.querySelector('.study-goals');
      const [goals, sessions] = rail.querySelectorAll('.sg-switch button');
      const ids = () => rail.querySelectorAll('.sg-link').map((el) => el.dataset.key);
      const choose = (value) => {
        rail.querySelector('.sg-filter button').click();
        rail.querySelectorAll('.sg-menu button').find((el) => el.dataset.value === value).click();
      };
      sessions.click();
      await flush();
      assert.deepEqual(ids(), ['session-job', 'session-free', 'session-lead']);
      const [noGoal, jobs] = rail.querySelectorAll('.sg-sources button');
      noGoal.click();
      assert.deepEqual(ids(), ['session-job', 'session-free']);
      choose('running');
      assert.deepEqual(ids(), []);
      choose('active');
      jobs.click();
      assert.deepEqual(ids(), ['session-job']);
      rail.querySelector('.sg-link').click();
      assert.equal(store.getState().study.chatId, 'job');
      assert.equal(store.getState().selectedGoalId, null);
      assert.equal(root.querySelector('.sc-nav').hidden, true);
      jobs.click();
      noGoal.click();
      store.setState({ approvals: [{ id: 'a', sessionId: 'lead' }] });
      choose('review');
      assert.deepEqual(ids(), ['session-lead']);
      choose('closed');
      assert.deepEqual(ids(), ['session-old']);
      choose('active');
      store.setState({ approvals: [] });
      store.setState({ sessions: [{ ...linked, updatedAt: '2026-12-05' }, job] });
      assert.equal(ids()[0], 'session-lead');
      win.dispatchEvent(new DomEvent('keydown', { key: '1' }));
      assert.equal(store.getState().study.chatId, 'lead');
      choose('all');
      const input = rail.querySelector('.sg-search');
      input.value = 'older';
      input.dispatchEvent(new DomEvent('input'));
      assert.deepEqual(ids(), ['session-old']);
      input.dispatchEvent(new DomEvent('keydown', { key: 'Enter' }));
      assert.equal(store.getState().study.chatId, 'old');
      assert.equal(store.getState().selectedGoalId, 1);
      goals.click();
      assert.deepEqual(ids(), ['goal-1']);
      sessions.click();
      assert.equal(ids().length, 4);
      rail.querySelectorAll('.sg-head .sg-tool')[1].click();
      assert.equal(store.getState().draft.type, 'chat');
      assert.equal(store.getState().draft.goalId, null);
    } finally { destroy(); root.remove(); }
  });

  it('keeps j/k on the Study goal rail from chat view, [ ] step sessions and d completes', async () => {
    const { doc, DomEvent } = shim;
    const win = { ...shim.win, location: { hash: '#g=1' }, localStorage: createDomShim().win.localStorage };
    const goals = [1, 2].map((id) => ({ id, title: 'Goal ' + id, status: 'working', project: 'P' }));
    const sessions = ['one', 'two', 'three'].map((id, i) => ({ id, title: id, goalId: i < 2 ? 1 : 2, status: 'idle' }));
    const fetchImpl = async (url) => ({ ok: true, text: async () => {
      const goal = goals.find((g) => url === '/api/goals/' + g.id + '/detail');
      return JSON.stringify(goal ? { goal, sessions: sessions.filter((s) => s.goalId === goal.id) }
        : { goals, sessions, approvals: [], session: sessions.find((s) => url.endsWith('/' + s.id)) });
    } });
    const store = createStore({ fetchImpl, EventSourceImpl: class { close() {} } });
    const root = doc.createElement('div');
    doc.body.appendChild(root);
    const destroy = createApp({ root, store, doc, win, defaultLayout: 'study' });
    const press = (key) => win.dispatchEvent(new DomEvent('keydown', { key }));
    try {
      await flush();
      root.querySelectorAll('.study-toolbar .study-views button')[1].click();
      await flush();
      assert.equal(store.getState().study.view, 'chat');
      const first = store.getState().study.chatId;
      press(']');
      await flush();
      assert.equal(store.getState().selectedGoalId, 1, '] stays inside the goal');
      assert.notEqual(store.getState().study.chatId, first, '] steps to another session of the goal');
      press('j');
      await flush();
      assert.equal(store.getState().selectedGoalId, 2, 'j moves the goal rail from chat view');
      press('k');
      await flush();
      assert.equal(store.getState().selectedGoalId, 1, 'k moves the goal rail back');
      press('d');
      await flush();
      assert.ok(doc.body.querySelector('.confirm-modal-input'), 'd asks to complete the selected goal');
    } finally { destroy(); root.remove(); doc.body.querySelectorAll('.confirm-modal, .modal-overlay').forEach((el) => el.remove()); }
  });

  it('lists registered projects in the composer, not only those of loaded goals', async () => {
    const { doc } = shim;
    const win = { ...shim.win, localStorage: createDomShim().win.localStorage };
    const fetchImpl = async (url) => ({ ok: true, text: async () => JSON.stringify(
      url === '/api/projects' ? { projects: [{ name: 'Alpha' }, { name: 'Old', archived: true }, { name: 'Eng' }] } :
      url === '/api/snapshot' ? { goals: [{ id: 1, title: 'G', status: 'working', project: 'eng' }], sessions: [] } : {}) });
    const store = createStore({ fetchImpl, EventSourceImpl: class { close() {} } });
    const root = doc.createElement('div');
    doc.body.appendChild(root);
    const destroy = createApp({ root, store, doc, win, defaultLayout: 'study' });
    try {
      await flush();
      assert.deepEqual(store.getState().projects.map((p) => p.name), ['Alpha', 'Old', 'Eng']);
      root.querySelectorAll('.sg-head .sg-tool')[1].click();
      await flush();
      const chip = () => root.querySelectorAll('.omni-chip').find((c) => c.textContent.startsWith('Project'));
      const seen = [];
      for (let i = 0; i < 3; i++) { seen.push(chip().querySelector('.omni-chip-value').textContent); chip().click(); }
      assert.deepEqual(seen, ['none', 'Alpha', 'Eng']);
    } finally { destroy(); root.remove(); }
  });

  it('animates only the changing Study surface and keeps the view switch across rapid navigation', async () => {
    const { doc } = shim;
    const win = { ...shim.win, location: { hash: '#g=1' }, localStorage: createDomShim().win.localStorage };
    const goals = [1, 2].map((id) => ({ id, title: 'Goal ' + id, status: 'working' }));
    const sessions = ['one', 'two', 'three'].map((id, i) => ({
      id, title: id, goalId: i < 2 ? 1 : 2, status: 'idle',
    }));
    const fetchImpl = async (url) => ({ ok: true, text: async () => {
      const goal = goals.find((g) => url === '/api/goals/' + g.id + '/detail');
      return JSON.stringify(goal ? { goal, sessions: sessions.filter((s) => s.goalId === goal.id) }
        : { goals, sessions, approvals: [], session: sessions.find((s) => url.endsWith('/' + s.id)) });
    } });
    const store = createStore({ fetchImpl, EventSourceImpl: class { close() {} } });
    const root = doc.createElement('div');
    doc.body.appendChild(root);
    const destroy = createApp({ root, store, doc, win, defaultLayout: 'study' });
    try {
      await flush();
      const played = [], cancelled = [];
      for (const name of ['study-headings', 'study-page', 'study-chat', 'sc-topic', 'sg-list']) {
        root.querySelector('.' + name).animate = () => {
          played.push(name);
          return { cancel: () => cancelled.push(name) };
        };
      }
      const [map, chat] = root.querySelectorAll('.study-toolbar .study-views button');
      const open = (id) => root.querySelectorAll('.sg-link').find((el) => el.dataset.key === id).click();
      assert.equal(store.getState().selectedGoalId, 1);
      open('goal-2');
      assert.equal(store.getState().goalLoading, true);
      assert.equal(root.querySelector('.study-workspace').getAttribute('aria-busy'), 'true');
      assert.equal(root.querySelector('.study-loading'), null);
      assert.deepEqual(played, []);
      await flush();
      assert.equal(store.getState().goalLoading, false);
      assert.deepEqual(played.splice(0), ['study-headings', 'study-page']);
      root.querySelectorAll('.sg-switch button')[1].click();
      open('session-one');
      assert.deepEqual(played.splice(0), ['sg-list', 'study-chat']);
      await flush();
      open('session-two');
      await flush();
      assert.deepEqual(played.splice(0), ['sc-topic']);
      open('session-one');
      await flush();
      assert.deepEqual(played.splice(0), ['sc-topic']);
      open('session-three');
      await flush();
      assert.deepEqual(played.splice(0), ['sc-topic']);
      assert.equal(store.getState().selectedGoalId, 2);
      store.setState({ sessions: [...sessions], goalDetail: { ...store.getState().goalDetail } });
      assert.equal(root.querySelectorAll('.study-toolbar .study-views button')[1], chat);
      assert.equal(chat.getAttribute('aria-pressed'), 'true');
      assert.deepEqual(played, []);
      map.click();
      assert.deepEqual(played, ['study-page']);
    } finally { destroy(); root.remove(); }
  });

  it('opens the latest batch and preserves the selected loop step across refreshes', async () => {
    const goal = { id: 1, title: 'Ship', status: 'working' };
    const ledger = [
      { key: 'old', title: 'Legacy', retired: true, status: 'done' },
      { key: 'plan', title: 'Plan', status: 'done', summary: 'Ready', prompt: 'Get ready', refs: { sessions: ['lead'] } },
      { key: 'build', title: 'Build', status: 'running', notes: ['One', 'Two', 'Three', 'Four', 'Five', 'Six'] },
    ];
    const detail = { goal, loop: { name: 'Release', ledger }, sessions: [
      { id: 'lead', goalId: 1, title: 'Coordinator', status: 'idle', updatedAt: '2026-12-10T11:00:00Z' },
    ], batches: [{ id: 7, title: 'Packaging', status: 'running', updatedAt: '2026-12-11T11:00:00Z', tasks: [] }] };
    const fetchImpl = async (url) => ({ ok: true, text: async () => JSON.stringify(
      url === '/api/snapshot' ? { goals: [goal], sessions: detail.sessions } :
        url === '/api/goals/1/detail' ? detail : { loops: [] }) });
    const store = createStore({ fetchImpl, EventSourceImpl: class { close() {} } });
    const root = shim.doc.createElement('div');
    shim.doc.body.appendChild(root);
    const destroy = createApp({ root, store, doc: shim.doc, win: shim.win, defaultLayout: 'study' });
    try {
      await flush();
      assert.match(root.querySelector('.study-latest').textContent, /Batch #7 · Packaging/);
      root.querySelector('.study-latest').click();
      assert.equal(store.getState().study.node, 'b:7');
      store.setState({ study: { view: 'map' } });
      // The shim stores SVG as markup. Dispatch the same delegated action as the first peak.
      const bar = root.querySelector('.study-loopbar');
      assert.match(bar.querySelector('.study-loopdraw').innerHTML, /data-do="stage0"/);
      const peak = shim.doc.createElement('g');
      peak.setAttribute('data-do', 'stage0');
      bar.appendChild(peak);
      peak.click();
      const sheet = root.querySelector('.loop-sheet');
      const reading = () => sheet.querySelector('.sl-detail');
      assert.equal(reading().querySelector('h2').textContent, 'Plan');
      assert.equal(reading().querySelector('.loop-panel-link').textContent, 'Coordinator');
      reading().scrollTop = 42;
      reading().querySelector('.sl-prompt').open = true;
      store.setState({ goalDetail: { ...detail, loop: { ...detail.loop, ledger: [...ledger, { key: 'qa', title: 'Test' }] } } });
      assert.equal(reading().scrollTop, 42);
      assert.equal(reading().querySelector('.sl-prompt').open, true);
      sheet.querySelector('.sl-current').click();
      assert.equal(reading().querySelector('h2').textContent, 'Build');
      assert.equal(reading().querySelectorAll('li').length, 6);
      assert.equal(sheet.querySelectorAll('.sl-step').at(-1).textContent.includes('Legacy'), true);
    } finally { destroy(); root.remove(); }
  });

  it('shows live work independently of pinning and preserves higher-priority goal states', async () => {
    const { renderSelector } = await import('../web/public/components/cockpit/selector.mjs');
    const dock = shim.doc.createElement('nav');
    // Search and filters live in the goal tools rail, the goal cards in the dock.
    const tools = shim.doc.createElement('nav');
    const goals = [
      { id: 1, title: 'Index', status: 'working', liveSessions: 0 },
      { id: 2, title: 'Deploy', status: 'working', liveSessions: 2 },
      { id: 3, title: 'Review', status: 'blocked', liveSessions: 1 },
      { id: 4, title: 'Prepare', status: 'waiting', liveSessions: 0 },
    ];
    const update = () => renderSelector({ filters: { project: 'all' }, pins: [1] },
      { regions: { dock, goalTools: tools } }, goals, goals[2], new Set([2]));
    update();
    const states = () => dock.querySelectorAll('.mission').map(row => row.dataset.status);
    assert.deepEqual(states(), ['active', 'approval', 'blocked', 'waiting']);
    assert.equal(dock.querySelectorAll('.also-running').length, 2);
    assert.equal(dock.querySelector('.current').dataset.status, 'blocked');
    goals[0].liveSessions = 1;
    goals[2].liveSessions = 0;
    update();
    assert.equal(dock.querySelector('.deck-pins .mission-state').textContent, 'Running');
    assert.equal(dock.querySelectorAll('.also-running').length, 1);
    tools.querySelectorAll('.deck-filters button')[1].click();
    assert.deepEqual(states(), ['approval', 'blocked']);
  });

  it('keeps pinning distinct from attention and preserves inline search across snapshots', async () => {
    const { renderSelector } = await import('../web/public/components/cockpit/selector.mjs');
    const dock = shim.doc.createElement('nav');
    const tools = shim.doc.createElement('nav');
    const actions = [];
    const ctx = {
      regions: { dock, goalTools: tools },
      goalAction: (action, g) => actions.push([action, g.id]),
      selectGoal: id => actions.push(['select', id]),
    };
    const goals = [
      { id: 1, title: 'Verify refunds', project: 'API', status: 'blocked' },
      { id: 2, title: 'Index records', project: 'Mobile', status: 'working' },
      { id: 3, title: 'Old project', status: 'done' },
    ];
    const update = pins => renderSelector({ filters: { project: 'all' }, pins }, ctx, goals, goals[0], new Set());
    update([2]);
    assert.deepEqual(dock.goalOrder.map(g => g.id), [2, 1]);
    assert.ok(dock.querySelector('.deck-rest .current'));
    dock.querySelector('.deck-rest .pin-goal').click();
    assert.deepEqual(actions, [['pin', 1]]);
    update([2, 1]);
    assert.equal(dock.querySelectorAll('.deck-pins .mission').length, 2);
    assert.equal(dock.querySelector('.deck-rest'), null);
    const input = tools.querySelector('input');
    input.value = 'mobile records';
    input.dispatchEvent(new shim.DomEvent('input'));
    update([]);
    assert.equal(tools.querySelector('input'), input);
    assert.deepEqual(dock.goalOrder.map(g => g.id), [2]);
    input.dispatchEvent(new shim.DomEvent('keydown', { key: 'Enter' }));
    assert.deepEqual(actions.at(-1), ['select', 2]);
    input.dispatchEvent(new shim.DomEvent('keydown', { key: 'Escape' }));
    const buttons = tools.querySelectorAll('.deck-filters button');
    buttons[1].click();
    assert.deepEqual(dock.goalOrder.map(g => g.id), [1]);
    buttons[3].click();
    assert.deepEqual(dock.goalOrder.map(g => g.id), [3]);
  });

  it('mounts header, left goal card/milestones, center React Flow + toolbar, right outputs/activity, and opens modals for nodes & actions', async () => {
    const requests = [];
    const goal = { id: 75, title: 'Aether Workspace', project: 'relie', status: 'working', autopilot: true, kind: 'goal' };
    const detail = {
      goal,
      sessions: [
        { id: 'sess-main', title: 'Main Orchestrator', status: 'running', engine: 'claude', model: 'sonnet', goalId: 75 },
        { id: 'sess-sub', title: 'Research Worker', status: 'idle', engine: 'claude', parentId: 'sess-main', goalId: 75 },
      ],
      batches: [
        {
          id: 11,
          sourceSessionId: 'sess-main',
          title: 'Batch 11: UI Build',
          status: 'running',
          integrationBranch: 'relie/b11',
          tasks: [{ id: 1, title: 'Task 1', status: 'done', sessionId: 'sess-sub' }],
        },
      ],
      plans: [
        {
          id: 'plan:sess-main',
          sessionId: 'sess-main',
          title: 'Batch 12: Verification',
          status: 'draft',
          tasks: [{ id: 'p1', title: 'Run tests', status: 'planned', wave: 1 }],
        },
      ],
      batchPlans: 1,
      gates: [{ id: 33, session: 'sess-main', text: 'Commit web changes' }],
      tasks: [],
      notes: [{ text: 'Started integration', at: '2026-12-08T10:00:00Z' }],
      totalNotes: 1,
    };

    const fetchImpl = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ method, url, body });
      const respond = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });

      if (url === '/api/snapshot') {
        return respond({
          goals: [goal],
          sessions: detail.sessions,
          approvals: [{ id: 'app-1', sessionId: 'sess-main', tool: 'Bash', summary: 'node --test' }],
          pins: [75],
          unseen: [],
        });
      }
      if (url === '/api/goals/75/detail') return respond(detail);
      if (url === '/api/sessions/sess-main') {
        return respond({ session: detail.sessions[0], turns: [{ role: 'user', text: 'Run pipeline' }], approvals: [] });
      }
      if (url === '/api/batches/11') return respond({ batch: detail.batches[0] });
      if (url === '/api/gates/33/diff') return respond({ diff: '+hello\n', files: ['web/public/main.mjs'] });
      if (url === '/api/goals/75/start' && method === 'POST') return respond({ id: 'sess-side-1' });
      if (url === '/api/sessions/sess-side-1') {
        return respond({ session: { id: 'sess-side-1', title: 'Side Q', status: 'running' }, turns: [], approvals: [] });
      }
      if (url === '/api/goals/75/plans/sess-main/launch' && method === 'POST') return respond({ id: 12 });
      if (url === '/api/batches' && method === 'POST') return respond({ id: 12 });
      if (url === '/api/approvals/app-1' && method === 'POST') return respond({ ok: true });
      if (url === '/api/sessions/sess-main/seen') return respond({ ok: true });
      if (url === '/api/models') {
        return respond({
          claude: [{ id: 'sonnet', label: 'Sonnet' }, { id: 'opus', label: 'Opus' }],
          deepseek: [{ id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' }],
        });
      }
      if (url === '/api/loops') return respond({ loops: [] });
      return respond({ ok: true });
    };

    class MockES {
      constructor() {}
      close() {}
    }

    const root = shim.doc.createElement('div');
    shim.doc.body.appendChild(root);
    const store = createStore({ fetchImpl, EventSourceImpl: MockES });
    const destroy = createApp({ root, store, doc: shim.doc, win: shim.win });

    try {
      await flush(40);

      // Pinned goal deck, quick actions and optional panels
      // Goal rail (selector.mjs): actions column with the Relie beacon (new session).
      assert.ok(root.querySelector('.deck-actions'));
      assert.equal(root.querySelector('.beacon img')?.getAttribute('src'), './icons/app-badge.svg');
      assert.equal(shim.doc.title, '(1) Relie — #75 Aether Workspace');
      assert.match(root.querySelector('.beacon').getAttribute('aria-label'), /New session/);
      assert.ok(root.querySelector('.deck-pins .current'));
      assert.ok(root.querySelector('.current .pin-goal'));
      assert.ok(root.querySelector('.project-filter select'));
      assert.match(root.querySelector('.deck-connection')?.dataset.state ?? '', /^(online|offline)$/);
      assert.ok(root.querySelector('.pane-left .left-list'));
      assert.equal(root.querySelector('.pane-left .left-goal-panel'), null);
      assert.ok(root.querySelector('.flow-pane .flow-toolbar'));
      assert.equal(root.querySelector('.flow-pane .flow-legend'), null, 'no legend strip; rows carry level labels instead');
      assert.ok(root.querySelector('.side-out .activity'));
      assert.ok(root.querySelectorAll('.side-out .activity-item').length >= 2);

      // Flow nodes mounted from buildFlowGraph
      assert.ok(root.querySelector('[data-node-id="main"]'));
      assert.ok(root.querySelector('[data-node-id="batch-11"]'));
      assert.ok(root.querySelector('[data-node-id="plan-sess-main"]'));
      assert.ok(root.querySelector('[data-node-id="gate-33"]'));

      // 1. Clicking session node opens openChatModal
      root.querySelector('[data-node-id="main"]').click();
      await flush(30);
      assert.ok(shim.doc.body.querySelector('.chat-modal-root'));
      assert.ok(requests.some((r) => r.url === '/api/sessions/sess-main'));
      shim.doc.body.querySelector('.modal-close').click();
      await flush(15);

      // 2. Clicking batch node opens openBatchModal
      root.querySelector('[data-node-id="batch-11"]').click();
      await flush(30);
      assert.ok(shim.doc.body.querySelector('.batch-modal-root'));
      assert.ok(shim.doc.body.querySelector('.modal-title').textContent.includes('Batch 11'));
      shim.doc.body.querySelector('.modal-close').click();
      await flush(15);

      // 3. Clicking plan node opens openBatchModal with Batch Work Manifest
      root.querySelector('[data-node-id="plan-sess-main"]').click();
      await flush(30);
      assert.ok(shim.doc.body.querySelector('.batch-manifest'));
      shim.doc.body.querySelector('.modal-close').click();
      await flush(15);

      // 4. Clicking gate node opens openGateModal
      root.querySelector('[data-node-id="gate-33"]').click();
      await flush(30);
      assert.ok(shim.doc.body.querySelector('.gate-modal-root'));
      assert.ok(requests.some((r) => r.url === '/api/gates/33/diff'));
      shim.doc.body.querySelector('.modal-close').click();
      await flush(15);

      // 5. Header 'Side session' -> openSpawnModal -> POST /api/goals/75/start with parentId
      const attachBtn = root.querySelectorAll('.flow-head-actions button').find((b) => b.getAttribute('aria-label') === 'Attach Side Session');
      attachBtn.click();
      await flush(20);
      const spawnSelect = shim.doc.body.querySelector('.spawn-modal-select');
      const spawnInput = shim.doc.body.querySelector('.spawn-modal-input');
      assert.ok(spawnSelect && spawnInput);
      spawnSelect.value = 'sess-main';
      spawnInput.value = 'Check side edge';
      shim.doc.body.querySelector('.modal-actions .btn-primary').click();
      await flush(30);
      assert.ok(requests.some((r) => r.method === 'POST' && r.url === '/api/goals/75/start' && r.body.parentId === 'sess-main' && r.body.prompt === 'Check side edge'));
      shim.doc.body.querySelector('.modal-close')?.click();
      await flush(15);

      // 6. Plan clicks (toolbar 'Launch Plan', quick bar, and flow node 'Approve & Launch') open openBatchModal for engine/model review
      const launchBtn = root.querySelectorAll('.flow-head-actions button').find((b) => b.textContent.includes('Launch Plan'));
      launchBtn.click();
      await flush(30);
      assert.equal(requests.some((r) => r.url === '/api/goals/75/plans/sess-main/launch'), false, 'should not bypass batch modal');
      assert.ok(shim.doc.body.querySelector('.batch-modal-root'), 'toolbar Launch Plan opens batch modal');
      assert.ok(shim.doc.body.querySelector('.batch-plan-controls'), 'engine/model launch controls rendered');
      shim.doc.body.querySelector('.modal-close').click();
      await flush(15);

      const quickPlanBtn = root.querySelectorAll('.flow-quick-bar button').find((b) => b.textContent.includes('Review & Launch'));
      assert.ok(quickPlanBtn, 'quick bar Review & Launch button rendered');
      quickPlanBtn.click();
      await flush(30);
      assert.ok(shim.doc.body.querySelector('.batch-plan-controls'), 'quick bar opens batch modal');
      shim.doc.body.querySelector('.modal-close').click();
      await flush(15);

      const approveNodeBtn = root.querySelector('[data-node-id="plan-sess-main"] [data-action-id="approve_batch"]');
      assert.ok(approveNodeBtn, 'plan node Approve & Launch button rendered');
      approveNodeBtn.click();
      await flush(30);
      assert.ok(shim.doc.body.querySelector('.batch-plan-controls'), 'flow node Approve & Launch opens batch modal');
      const engineSelect = shim.doc.body.querySelector('.batch-default-engine-select');
      assert.ok(engineSelect, 'default engine select rendered');
      engineSelect.value = 'deepseek';
      engineSelect.dispatchEvent(new shim.DomEvent('change'));
      await flush(15);
      const modelSelect = shim.doc.body.querySelector('.batch-default-model-select');
      modelSelect.value = 'deepseek-v4-pro';
      modelSelect.dispatchEvent(new shim.DomEvent('change'));
      await flush(15);
      const confirmLaunchBtn = shim.doc.body.querySelectorAll('.modal-actions button').find((b) => b.textContent.includes('Launch Plan'));
      assert.ok(confirmLaunchBtn, 'modal Launch Plan button rendered');
      confirmLaunchBtn.click();
      await flush(30);
      const batchPost = requests.find((r) => r.method === 'POST' && r.url === '/api/batches');
      assert.ok(batchPost, 'submits POST /api/batches after engine/model review');
      assert.equal(batchPost.body.goalId, 75);
      assert.equal(batchPost.body.tasks[0].engine, 'deepseek');
      assert.equal(batchPost.body.tasks[0].model, 'deepseek-v4-pro');
      shim.doc.body.querySelector('.modal-close')?.click();
      await flush(15);

      // 7. Quick approval 'Allow' in flow quick bar calls POST /api/approvals/app-1
      const allowBtn = root.querySelectorAll('.flow-quick-bar button').find((b) => b.textContent === 'Allow');
      allowBtn.click();
      await flush(25);
      assert.ok(requests.some((r) => r.method === 'POST' && r.url === '/api/approvals/app-1' && r.body.allow === true));

      // 8. Toolbar 'Auto layout' & 'Expand Diagram'
      const autoLayoutBtn = root.querySelectorAll('.flow-toolbar-actions button').find((b) => b.getAttribute('aria-label') === 'Auto layout');
      autoLayoutBtn.click();
      await flush(20);
      const expandBtn = root.querySelectorAll('.flow-toolbar-actions button').find((b) => b.getAttribute('aria-label') === 'Expand Diagram');
      expandBtn.click();
      await flush(25);
      assert.ok(root.querySelector('.flow-expanded-backdrop'));
      root.querySelector('[data-flow-close="true"]').click();
      await flush(20);
      assert.equal(root.querySelector('.flow-expanded-backdrop'), null);

      // 8b. Compact header: secondary goal actions live in the overflow menu
      const headBtnLabels = root
        .querySelectorAll('.flow-head-actions button')
        .filter((b) => !String(b.className).includes('flow-menu-item'))
        .map((b) => b.textContent || b.getAttribute('title') || '');
      assert.ok(headBtnLabels.some((t) => /new session/i.test(t)), 'icon-only New session button');
      assert.equal(headBtnLabels.some((t) => t === 'Drop' || t === 'Pin'), false, 'Drop/Pin moved into overflow menu');
      const menuTrigger = root.querySelector('.flow-menu-trigger');
      assert.ok(menuTrigger);
      menuTrigger.click();
      assert.equal(root.querySelector('.flow-menu').className, 'flow-menu is-open');
      const pinItem = root.querySelectorAll('.flow-menu-item').find((b) => b.textContent === 'Unpin');
      assert.ok(pinItem, 'Unpin item in overflow menu (goal 75 is pinned)');
      assert.ok(root.querySelectorAll('.flow-menu-item').some((b) => b.textContent === 'Drop goal'));
      pinItem.click();
      await flush(20);
      assert.ok(requests.some((r) => r.url === '/api/pins/75'), 'menu Pin calls /api/pins');
      assert.equal(root.querySelector('.flow-menu').className, 'flow-menu', 'menu closes after selecting');

      // 9. Ctrl+K opens omnibar, Ctrl+P opens palette, Ctrl+B toggles left sidebar
      shim.win.dispatchEvent(new shim.DomEvent('keydown', { key: 'k', ctrlKey: true }));
      assert.equal(store.getState().omniOpen, true);
      shim.win.dispatchEvent(new shim.DomEvent('keydown', { key: 'p', ctrlKey: true }));
      assert.equal(store.getState().omniOpen, false);
      assert.equal(store.getState().paletteOpen, true);
      shim.win.dispatchEvent(new shim.DomEvent('keydown', { key: 'p', ctrlKey: true }));
      assert.equal(store.getState().paletteOpen, false);
      shim.win.dispatchEvent(new shim.DomEvent('keydown', { key: 'b', ctrlKey: true }));
      assert.equal(store.getState().leftOpen, true);
      shim.win.dispatchEvent(new shim.DomEvent('keydown', { key: 'b', ctrlKey: true }));
      assert.equal(store.getState().leftOpen, false);

      // Ctrl+J opens a plain chat (no goal); Ctrl+K afterwards goes back to its own mode.
      const key = (k) => shim.win.dispatchEvent(new shim.DomEvent('keydown', { key: k, ctrlKey: true }));
      const before = store.getState().draft.type;
      assert.notEqual(before, 'chat');
      key('j');
      assert.equal(store.getState().omniOpen, true);
      assert.equal(store.getState().draft.type, 'chat');
      assert.equal(store.getState().draft.goalId, null);
      key('j');
      assert.equal(store.getState().omniOpen, false, 'Ctrl+J again closes the quick chat');
      key('k');
      assert.equal(store.getState().omniOpen, true);
      assert.notEqual(store.getState().draft.type, 'chat', 'Ctrl+K does not stay on the quick chat');
      key('j');
      assert.equal(store.getState().draft.type, 'chat', 'Ctrl+J switches an open composer to chat');
      store.setState({ omniOpen: false });
      root.querySelector('.beacon').click();
      assert.equal(store.getState().omniOpen, true);
    } finally {
      destroy();
      root.remove();
    }
  });

  it('pulses goal rows with pending approvals and labels idle working goals "active" instead of "running"', async () => {
    const goalPending = { id: 10, title: 'Needs Approval', project: 'relie', status: 'working', autopilot: false, kind: 'goal', liveSessions: 0, lastActiveAt: '2026-12-08T10:00:00Z' };
    const goalQuiet = { id: 11, title: 'Quiet Goal', project: 'relie', status: 'working', autopilot: false, kind: 'goal', liveSessions: 0, lastActiveAt: '2026-12-08T09:00:00Z' };
    const goalRunning = { id: 12, title: 'Running Goal', project: 'relie', status: 'working', autopilot: false, kind: 'goal', liveSessions: 1, lastActiveAt: '2026-12-08T11:00:00Z' };
    const sessions = [
      { id: 's1', title: 'Worker', status: 'running', goalId: 10 },
      { id: 's2', title: 'Active Worker', status: 'running', goalId: 12 },
    ];
    const fetchImpl = async (url) => {
      const respond = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
      if (url === '/api/snapshot') {
        return respond({
          goals: [goalPending, goalQuiet, goalRunning],
          sessions,
          approvals: [{ id: 'app-1', sessionId: 's1', tool: 'Bash', summary: 'npm test' }],
          pins: [],
          unseen: [],
        });
      }
      if (url.startsWith('/api/goals/')) {
        const id = Number(url.split('/')[3]);
        const goal = [goalPending, goalQuiet, goalRunning].find((g) => g.id === id);
        return respond({ goal, sessions: sessions.filter((s) => s.goalId === id), batches: [], plans: [], gates: [], tasks: [], notes: [] });
      }
      return respond({});
    };

    class MockES {
      constructor() {}
      close() {}
    }

    const root = shim.doc.createElement('div');
    shim.doc.body.appendChild(root);
    const store = createStore({ fetchImpl, EventSourceImpl: MockES });
    const destroy = createApp({ root, store, doc: shim.doc, win: shim.win });

    try {
      await flush(40);

      const rows = root.querySelectorAll('.goal-row');
      const pendingRow = rows.find((r) => r.textContent.includes('Needs Approval'));
      const quietRow = rows.find((r) => r.textContent.includes('Quiet Goal'));
      const runningRow = rows.find((r) => r.textContent.includes('Running Goal'));
      assert.ok(pendingRow, 'pending goal row rendered');
      assert.ok(quietRow, 'quiet goal row rendered');
      assert.ok(runningRow, 'running goal row rendered');

      // Pending approval maps to the goal and pulses + shows a "needs you" chip.
      assert.equal(pendingRow.classList.contains('needs-attention'), true);
      assert.ok(pendingRow.textContent.includes('needs you'));
      assert.equal(quietRow.classList.contains('needs-attention'), false);
      assert.ok(!quietRow.textContent.includes('needs you'));

      // A "working" goal with no live sessions reads "active", not "running".
      assert.ok(pendingRow.textContent.includes('● active'), pendingRow.textContent);
      assert.ok(!pendingRow.textContent.includes('running'), pendingRow.textContent);

      // A "working" goal with a live session still reads "running".
      assert.ok(runningRow.textContent.includes('● running'), runningRow.textContent);
      assert.ok(runningRow.textContent.includes('1 live'), runningRow.textContent);
    } finally {
      destroy();
      root.remove();
    }
  });

  it('shows goal status & progress on the right panel and answers a pending approval inline', async () => {
    const requests = [];
    const goal = { id: 20, title: 'Blocked Loop', project: 'relie', status: 'working', autopilot: true, kind: 'goal', liveSessions: 1, lastActiveAt: '2026-12-08T10:00:00Z' };
    const detail = {
      goal,
      sessions: [{ id: 's-main', title: 'Main Orchestrator', status: 'running', goalId: 20, engine: 'claude' }],
      batches: [{ id: 1, title: 'Batch 1', status: 'running', tasks: [{ status: 'done' }, { status: 'running' }] }],
      plans: [],
      gates: [],
      tasks: [],
      notes: [],
    };
    const fetchImpl = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ method, url, body });
      const respond = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
      if (url === '/api/snapshot') {
        return respond({
          goals: [goal],
          sessions: detail.sessions,
          approvals: [{ id: 'app-1', sessionId: 's-main', tool: 'Bash', summary: 'Run npm test?' }],
          pins: [],
          unseen: [],
        });
      }
      if (url === '/api/goals/20/detail') return respond(detail);
      if (url === '/api/approvals/app-1' && method === 'POST') return respond({ ok: true });
      return respond({});
    };

    class MockES {
      constructor() {}
      close() {}
    }

    const root = shim.doc.createElement('div');
    shim.doc.body.appendChild(root);
    const store = createStore({ fetchImpl, EventSourceImpl: MockES });
    const destroy = createApp({ root, store, doc: shim.doc, win: shim.win });

    try {
      await flush(40);

      // Status & progress card with a progress track/fill and percent.
      const statusCard = root.querySelector('.side-out .side-out-card');
      assert.ok(statusCard, 'status card rendered');
      assert.ok(statusCard.textContent.includes('Status & Progress'), statusCard.textContent);
      assert.ok(root.querySelector('.goal-progress-track'), 'progress track rendered');
      assert.ok(root.querySelector('.goal-progress-fill'), 'progress fill rendered');
      assert.ok(statusCard.textContent.includes('50%'), statusCard.textContent);

      // Needs-you card lists the approval and pulses.
      const needsCard = root.querySelector('.side-out-needs');
      assert.ok(needsCard, 'needs-you card rendered');
      assert.equal(needsCard.classList.contains('needs-attention'), true);
      assert.ok(needsCard.textContent.includes('Bash'), needsCard.textContent);
      assert.ok(needsCard.textContent.includes('Run npm test?'), needsCard.textContent);

      // Inline Allow answers the approval.
      const allowBtn = [...needsCard.querySelectorAll('button')].find((b) => b.textContent === 'Allow');
      assert.ok(allowBtn, 'Allow button rendered');
      allowBtn.click();
      await flush(30);
      assert.ok(requests.some((r) => r.method === 'POST' && r.url === '/api/approvals/app-1' && r.body?.allow === true));
    } finally {
      destroy();
      root.remove();
    }
  });

  it('attaches, pauses, resumes and detaches a goal loop and labels the goal row with its step', async () => {
    const requests = [];
    const goal = { id: 30, title: 'Loop Goal', project: 'relie', status: 'working', autopilot: true, kind: 'goal' };
    let loop = null;
    const fetchImpl = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ method, url, body });
      const respond = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
      if (url === '/api/snapshot') {
        const summary = loop ? { loop: { currentStep: loop.currentStep, stepsCount: loop.stepsCount } } : {};
        return respond({ goals: [{ ...goal, ...summary }], sessions: [], approvals: [], pins: [], unseen: [] });
      }
      if (url === '/api/goals/30/detail') {
        return respond({ goal, loop, sessions: [], batches: [], plans: [], gates: [], tasks: [], notes: [] });
      }
      if (url === '/api/loops') return respond({ loops: [{ id: 4, name: 'Ship it', steps: 3 }] });
      if (url === '/api/goals/30/loop' && method === 'POST') {
        loop = { templateId: 4, name: 'Ship it', currentStep: 1, stepsCount: 3, state: {}, ledger: [] };
      }
      if (url === '/api/goals/30/loop' && method === 'DELETE') loop = null;
      if (url === '/api/goals/30/pause') loop = { ...loop, state: { paused: true, pauseReason: 'paused from relie-web' } };
      if (url === '/api/goals/30/resume') loop = { ...loop, state: {} };
      return respond({ ok: true });
    };

    class MockES {
      close() {}
    }

    const root = shim.doc.createElement('div');
    shim.doc.body.appendChild(root);
    const store = createStore({ fetchImpl, EventSourceImpl: MockES });
    const destroy = createApp({ root, store, doc: shim.doc, win: shim.win });
    const rowText = () => root.querySelector('.goal-row').textContent;
    const panelButton = (label) => root.querySelectorAll('.loop-panel button').find((b) => b.textContent === label);
    const sent = (method, url) => requests.filter((r) => r.method === method && r.url === url);

    try {
      await flush(40);

      // No loop: attach buttons sit right under Status & Progress and the row has no step label.
      const attach = root.querySelector('.loop-panel-attach');
      assert.ok(attach, 'attach button rendered');
      const stack = root.querySelector('.loop-panel').parentNode.children;
      const panelAt = stack.indexOf(root.querySelector('.loop-panel'));
      assert.ok(stack[panelAt - 1].textContent.includes('Status & Progress'));
      assert.ok(attach.textContent.includes('Attach Ship it (3 steps)'), attach.textContent);
      assert.ok(!rowText().includes('step '), rowText());

      attach.click();
      await flush(40);
      assert.deepEqual(sent('POST', '/api/goals/30/loop').map((r) => r.body), [{ templateId: 4 }]);
      assert.equal(root.querySelector('.loop-panel-name').textContent, 'Ship it');
      assert.ok(rowText().includes('step 2/3'), rowText());

      panelButton('Pause').click();
      await flush(40);
      assert.equal(sent('POST', '/api/goals/30/pause').length, 1);
      assert.ok(root.querySelector('.loop-panel-reason'), 'detail reloaded after pause');
      assert.ok(panelButton('Review pause'), 'Review pause button shown when paused');

      assert.equal(panelButton('Resume…'), undefined, 'no duplicate Resume button next to Review pause');
      panelButton('Review pause').click();
      await flush(20);
      assert.equal(sent('POST', '/api/goals/30/resume').length, 0, 'Review pause opens the modal first');
      const instructions = shim.doc.querySelector('.pause-resume-instructions');
      assert.ok(instructions, 'pause review instructions field');
      instructions.value = '  Skip docs, focus on tests  ';
      const resumeBtn = shim.doc.querySelectorAll('.modal-actions button').find((b) => b.textContent === 'Resume loop');
      assert.ok(resumeBtn, 'Resume loop button rendered');
      resumeBtn.click();
      await flush(40);
      assert.deepEqual(sent('POST', '/api/goals/30/resume').map((r) => r.body), [
        { instructions: 'Skip docs, focus on tests', markStepDone: false },
      ]);
      assert.equal(root.querySelector('.loop-panel-reason'), null);

      panelButton('Detach').click();
      await flush(10);
      assert.equal(sent('DELETE', '/api/goals/30/loop').length, 0, 'detach asks first');
      shim.doc.querySelector('.confirm-modal-confirm').click();
      await flush(40);
      assert.equal(sent('DELETE', '/api/goals/30/loop').length, 1);
      assert.ok(root.querySelector('.loop-panel-attach'), 'attach buttons are back after detach');
      assert.ok(!rowText().includes('step '), rowText());
    } finally {
      destroy();
      root.remove();
    }
  });

  it('edits References & Release, edits Goal Spec, and renders/toggles/edits/deletes goal notes', async () => {
    const requests = [];
    let goal = {
      id: 40,
      title: 'QA Promotion',
      project: 'relie',
      status: 'working',
      kind: 'goal',
      doneWhen: 'Old done criteria',
      rules: 'Old rule',
      context: '',
    };
    let notes = [
      { id: 105, at: '2026-12-08T10:05:00Z', text: '**QA v5** ready at https://qa.example/5' },
      { id: 104, at: '2026-12-08T10:04:00Z', text: 'Note 4' },
      { id: 103, at: '2026-12-08T10:03:00Z', text: 'Note 3' },
      { id: 102, at: '2026-12-08T10:02:00Z', text: 'Note 2' },
      { id: 101, at: '2026-12-08T10:01:00Z', text: 'Oldest note 1' },
    ];
    const fetchImpl = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ method, url, body });
      const respond = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
      if (url === '/api/snapshot') {
        return respond({ goals: [goal], sessions: [], approvals: [], pins: [], unseen: [] });
      }
      if (url === '/api/goals/40/detail') {
        return respond({ goal, sessions: [], batches: [], plans: [], gates: [], tasks: [], notes, totalNotes: notes.length });
      }
      if (url === '/api/goals/40' && method === 'PATCH') {
        goal = { ...goal, ...body };
        return respond({ ok: true });
      }
      if (url === '/api/goals/40/notes/105' && method === 'PATCH') {
        notes = notes.map((n) => (n.id === 105 ? { ...n, text: body.text } : n));
        return respond({ ok: true });
      }
      if (url === '/api/goals/40/notes/105' && method === 'DELETE') {
        notes = notes.filter((n) => n.id !== 105);
        return respond({ ok: true });
      }
      return respond({ ok: true });
    };

    class MockES {
      constructor() {}
      close() {}
    }

    const root = shim.doc.createElement('div');
    shim.doc.body.appendChild(root);
    const store = createStore({ fetchImpl, EventSourceImpl: MockES });
    const destroy = createApp({ root, store, doc: shim.doc, win: shim.win });
    const sent = (method, url) => requests.filter((r) => r.method === method && r.url === url);

    try {
      await flush(40);

      // 1. References & Release card: Add -> Save -> rendered markdown link
      const refsCard = () => root.querySelector('.side-out-refs');
      assert.ok(refsCard(), 'References & Release card rendered');
      assert.ok(refsCard().textContent.includes('No references or release links yet'), refsCard().textContent);
      const addRefsBtn = [...refsCard().querySelectorAll('button')].find((b) => b.textContent === 'Add');
      addRefsBtn.click();
      await flush(10);
      const refsTextarea = refsCard().querySelector('textarea');
      assert.ok(refsTextarea, 'refs editor textarea shown');
      refsTextarea.value = 'QA Build: https://qa.example/v2\n- Smoke pass';
      const saveRefsBtn = [...refsCard().querySelectorAll('button')].find((b) => b.textContent === 'Save');
      saveRefsBtn.click();
      await flush(40);
      assert.deepEqual(sent('PATCH', '/api/goals/40').map((r) => r.body), [{ context: 'QA Build: https://qa.example/v2\n- Smoke pass' }]);
      assert.ok(refsCard().querySelector('.side-out-refs-body').innerHTML.includes('href="https://qa.example/v2"'));

      // 2. Goal Spec: Edit spec -> Save doneWhen & rules
      const specCard = () => root.querySelector('.side-out-spec');
      assert.ok(specCard(), 'Goal Spec & Notes card rendered');
      const editSpecBtn = [...specCard().querySelectorAll('button')].find((b) => b.textContent === 'Edit spec');
      editSpecBtn.click();
      await flush(10);
      const specTextareas = specCard().querySelectorAll('.side-out-editor textarea');
      assert.equal(specTextareas.length, 2);
      specTextareas[0].value = 'New done criteria';
      specTextareas[1].value = 'New strict rule';
      const saveSpecBtn = [...specCard().querySelectorAll('.side-out-editor button')].find((b) => b.textContent === 'Save');
      saveSpecBtn.click();
      await flush(40);
      assert.deepEqual(sent('PATCH', '/api/goals/40').at(-1).body, { doneWhen: 'New done criteria', rules: 'New strict rule' });
      assert.ok(specCard().querySelector('.side-out-spec-body').textContent.includes('New done criteria'));

      // 3. Notes: markdown rendering + Show all toggle + Edit + Delete
      assert.equal(specCard().querySelectorAll('.side-out-note').length, 4);
      const firstNoteBody = specCard().querySelector('.side-out-note-body');
      assert.ok(firstNoteBody.innerHTML.includes('<strong>QA v5</strong>'));
      assert.ok(firstNoteBody.innerHTML.includes('href="https://qa.example/5"'));

      const toggleBtn = specCard().querySelector('.side-out-note-toggle');
      assert.ok(toggleBtn.textContent.includes('Show all 5 notes'), toggleBtn.textContent);
      toggleBtn.click();
      await flush(10);
      assert.equal(specCard().querySelectorAll('.side-out-note').length, 5);
      assert.ok(specCard().textContent.includes('Oldest note 1'));

      // Edit first note
      const editNoteBtn = [...specCard().querySelector('.side-out-note').querySelectorAll('button')].find((b) => b.textContent === 'Edit');
      editNoteBtn.click();
      await flush(10);
      const editNoteTextarea = specCard().querySelector('.side-out-note .side-out-editor textarea');
      editNoteTextarea.value = 'QA v5 updated';
      const saveNoteBtn = [...specCard().querySelectorAll('.side-out-note .side-out-editor button')].find((b) => b.textContent === 'Save');
      saveNoteBtn.click();
      await flush(40);
      assert.deepEqual(sent('PATCH', '/api/goals/40/notes/105').map((r) => r.body), [{ text: 'QA v5 updated' }]);
      assert.ok(specCard().querySelector('.side-out-note-body').innerHTML.includes('QA v5 updated'));

      // Delete first note (confirms via modal)
      const deleteNoteBtn = [...specCard().querySelector('.side-out-note').querySelectorAll('button')].find((b) => b.textContent === 'Delete');
      deleteNoteBtn.click();
      await flush(10);
      assert.equal(sent('DELETE', '/api/goals/40/notes/105').length, 0, 'delete asks first');
      shim.doc.querySelector('.confirm-modal-confirm').click();
      await flush(40);
      assert.equal(sent('DELETE', '/api/goals/40/notes/105').length, 1);
      assert.equal(specCard().querySelectorAll('.side-out-note').length, 4);
    } finally {
      destroy();
      root.remove();
    }
  });

  it('opens Config modal via header button and Ctrl+, hotkey, and refreshes snapshot/loops/completions/goal on mutation', async () => {
    const requests = [];
    const goal = { id: 50, title: 'Config Wiring', project: 'relie', status: 'working', kind: 'goal' };
    let links = [{ name: 'core', path: '/repos/core', project: 'relie', mapped: true }];
    let loops = [{ id: 1, name: 'Ship', steps: [{ id: 'plan', prompt: 'Make a plan' }] }];

    const fetchImpl = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ method, url, body });
      const respond = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });

      if (url === '/api/snapshot') {
        return respond({ goals: [goal], sessions: [], approvals: [], pins: [], unseen: [] });
      }
      if (url === '/api/goals/50/detail') {
        return respond({ goal, sessions: [], batches: [], plans: [], gates: [], tasks: [], notes: [] });
      }
      if (url === '/api/loops') {
        return respond({ loops: loops.map((l) => ({ id: l.id, name: l.name, steps: l.steps.length })) });
      }
      if (url === '/api/skills') return respond({ skills: [{ name: 'test', description: 'Run tests' }] });
      if (url === '/api/links') return respond({ links });
      if (url === '/api/plugins') return respond({ plugins: [] });
      if (url === '/api/projects') return respond({ projects: [{ name: 'relie' }] });
      if (url === '/api/config' && method === 'GET') {
        return respond({
          links,
          projects: [{ name: 'relie', description: 'Relie core' }],
          loops,
          settings: [],
          notes: [],
          reminders: [],
          playbook: [],
          memories: [],
          plans: [],
        });
      }
      if (url === '/api/config/links' && method === 'POST') {
        const created = { name: body.name, path: body.path, project: body.project ?? null, mapped: Boolean(body.project) };
        links = [...links, created];
        return respond({ item: created });
      }
      return respond({ ok: true });
    };

    class MockES {
      close() {}
    }

    const root = shim.doc.createElement('div');
    shim.doc.body.appendChild(root);
    const store = createStore({ fetchImpl, EventSourceImpl: MockES });
    const destroy = createApp({ root, store, doc: shim.doc, win: shim.win });

    try {
      await flush(40);

      // 1. Header Config button opens openConfigModal
      const configBtn = root.querySelector('.deck-actions [data-action="open-config"]');
      assert.ok(configBtn, 'header Config button rendered');
      assert.match(configBtn.getAttribute('aria-label'), /configuration/i);
      assert.equal(configBtn.getAttribute('aria-keyshortcuts'), 'Control+,');
      configBtn.click();
      await flush(40);

      assert.ok(shim.doc.body.querySelector('.config-modal'), 'config modal opened from header button');
      assert.equal(shim.doc.body.querySelector('.config-main')?.getAttribute('data-section'), 'links');
      assert.ok(requests.some((r) => r.method === 'GET' && r.url === '/api/config'));

      shim.doc.body.querySelector('.modal-close').click();
      await flush(15);
      assert.equal(shim.doc.body.querySelector('.config-modal'), null, 'config modal closed');

      // 2. Ctrl+, hotkey closes omnibar and opens Config modal
      shim.win.dispatchEvent(new shim.DomEvent('keydown', { key: 'k', ctrlKey: true }));
      assert.equal(store.getState().omniOpen, true);
      const commaEv = new shim.DomEvent('keydown', { key: ',', ctrlKey: true });
      shim.win.dispatchEvent(commaEv);
      await flush(40);

      assert.equal(commaEv.defaultPrevented, true, 'Ctrl+, prevents default');
      assert.equal(store.getState().omniOpen, false, 'Ctrl+, closes omnibar');
      assert.ok(shim.doc.body.querySelector('.config-modal'), 'Ctrl+, opens config modal');

      // 3. Mutating an item triggers onMutate -> refreshes snapshot, loops, completions, and goal detail
      const beforeCount = requests.length;
      shim.doc.body.querySelector('.config-pane-actions [data-action="add"]').click();
      await flush(15);

      const nameInput = shim.doc.body.querySelector('.config-form [name="name"]');
      const pathInput = shim.doc.body.querySelector('.config-form [name="path"]');
      assert.ok(nameInput && pathInput, 'link add form inputs rendered');
      nameInput.value = 'web';
      pathInput.value = '/repos/web';
      shim.doc.body.querySelector('.config-form [data-action="submit"]').click();
      await flush(50);

      const after = requests.slice(beforeCount);
      assert.ok(after.some((r) => r.method === 'POST' && r.url === '/api/config/links' && r.body.name === 'web'));
      assert.ok(after.some((r) => r.method === 'GET' && r.url === '/api/snapshot'), 'onMutate refreshed snapshot');
      assert.ok(after.some((r) => r.method === 'GET' && r.url === '/api/loops'), 'onMutate refreshed loops');
      assert.ok(after.some((r) => r.method === 'GET' && r.url === '/api/skills'), 'onMutate refreshed completion skills');
      assert.ok(after.some((r) => r.method === 'GET' && r.url === '/api/links'), 'onMutate refreshed completion links');
      assert.ok(after.some((r) => r.method === 'GET' && r.url === '/api/plugins'), 'onMutate refreshed completion plugins');
      assert.ok(after.some((r) => r.method === 'GET' && r.url === '/api/projects'), 'onMutate refreshed completion projects');
      assert.ok(after.some((r) => r.method === 'GET' && r.url === '/api/goals/50/detail'), 'onMutate refreshed selected goal');
      assert.ok(
        store.getState().completionSources?.at?.some((item) => item.name === 'web'),
        'completionSources updated with newly created link',
      );
    } finally {
      destroy();
      root.remove();
    }
  });

  it('opens Config modal on loops section from Loop panel Manage loops button and refreshes attachable loops', async () => {
    const requests = [];
    const goal = { id: 60, title: 'Manage Loops Goal', project: 'relie', status: 'working', kind: 'goal' };
    let loops = [];
    let attachedLoop = null;

    const fetchImpl = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ method, url, body });
      const respond = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });

      if (url === '/api/snapshot') {
        return respond({ goals: [goal], sessions: [], approvals: [], pins: [], unseen: [] });
      }
      if (url === '/api/goals/60/detail') {
        return respond({ goal, loop: attachedLoop, sessions: [], batches: [], plans: [], gates: [], tasks: [], notes: [] });
      }
      if (url === '/api/loops') {
        return respond({ loops: loops.map((l) => ({ id: l.id, name: l.name, steps: l.steps.length })) });
      }
      if (url === '/api/config' && method === 'GET') {
        return respond({
          links: [],
          projects: [],
          loops,
          settings: [],
          notes: [],
          reminders: [],
          playbook: [],
          memories: [],
          plans: [],
        });
      }
      if (url === '/api/config/loops' && method === 'POST') {
        const created = { id: 7, name: body.name, description: body.description ?? '', steps: body.steps ?? [] };
        loops = [...loops, created];
        return respond({ item: created });
      }
      if (url === '/api/goals/60/loop' && method === 'POST') {
        const tmpl = loops.find((l) => l.id === body.templateId);
        attachedLoop = { templateId: tmpl.id, name: tmpl.name, currentStep: 0, stepsCount: tmpl.steps.length, state: {}, ledger: [] };
        return respond({ loop: attachedLoop });
      }
      return respond({ ok: true });
    };

    class MockES {
      close() {}
    }

    const root = shim.doc.createElement('div');
    shim.doc.body.appendChild(root);
    const store = createStore({ fetchImpl, EventSourceImpl: MockES });
    const destroy = createApp({ root, store, doc: shim.doc, win: shim.win });

    try {
      await flush(40);

      // 1. Unattached loop panel offers Manage loops button that opens Config -> loops
      const manageBtn = root.querySelector('.loop-panel [data-action="manage-loops"]');
      assert.ok(manageBtn, 'Manage loops button rendered when no loop templates exist');
      manageBtn.click();
      await flush(40);

      assert.ok(shim.doc.body.querySelector('.config-modal'), 'config modal opened');
      assert.equal(shim.doc.body.querySelector('.config-main')?.getAttribute('data-section'), 'loops');

      // 2. Create a loop template inside Config modal -> Loop panel refreshes with Attach button
      shim.doc.body.querySelector('.config-pane-actions [data-action="add"]').click();
      await flush(15);
      const nameInput = shim.doc.body.querySelector('.config-form [name="name"]');
      assert.ok(nameInput, 'loop name input rendered');
      nameInput.value = 'Deploy';
      shim.doc.body.querySelector('.config-form [data-step-action="add"]').click();
      await flush(10);
      const promptInput = shim.doc.body.querySelector('.config-form [data-step-field="prompt"]');
      assert.ok(promptInput, 'loop step prompt rendered');
      promptInput.value = 'Run deployment checks';
      shim.doc.body.querySelector('.config-form [data-action="submit"]').click();
      await flush(50);

      assert.ok(requests.some((r) => r.method === 'POST' && r.url === '/api/config/loops' && r.body.name === 'Deploy'));
      shim.doc.body.querySelector('.modal-close').click();
      await flush(15);

      const attachBtn = root.querySelector('.loop-panel-attach');
      assert.ok(attachBtn, 'new loop template appears in Loop panel after mutation');
      assert.ok(attachBtn.textContent.includes('Attach Deploy (1 steps)'), attachBtn.textContent);

      // 3. Attach the loop and verify Manage loops button remains available on attached loop panel
      attachBtn.click();
      await flush(40);
      assert.equal(root.querySelector('.loop-panel-name')?.textContent, 'Deploy');
      const attachedManageBtn = root.querySelector('.loop-panel [data-action="manage-loops"]');
      assert.ok(attachedManageBtn, 'Manage loops button rendered on attached loop panel');
      attachedManageBtn.click();
      await flush(40);
      assert.equal(shim.doc.body.querySelector('.config-main')?.getAttribute('data-section'), 'loops');
    } finally {
      destroy();
      root.remove();
    }
  });

  it('opens openPauseReviewModal from Review pause, answers via /pause/answer, resumes with markStepDone, and passes pauseContext to chat modal', async () => {
    const requests = [];
    const goal = { id: 80, title: 'Pause Review Flow', project: 'relie', status: 'working', autopilot: true, kind: 'goal' };
    let loop = {
      templateId: 1,
      name: 'Delivery',
      currentStep: 1,
      stepsCount: 3,
      coordinatorSessionId: 'sess-cause',
      state: { paused: true, pauseReason: 'Waiting on architecture answers' },
      ledger: [],
    };
    const sessions = [
      { id: 'sess-cause', title: 'Coordinator', status: 'idle', goalId: 80 },
      { id: 'sess-side', title: 'Side Session', status: 'idle', goalId: 80 },
    ];
    let pausePayload = {
      goalId: 80,
      goalTitle: 'Pause Review Flow',
      loopName: 'Delivery',
      reason: 'Waiting on architecture answers',
      sessionId: 'sess-cause',
      summary: 'Need a quick answer to continue.',
      lastReply: 'Should we use **SQLite**?',
      followUp: [],
      questions: [{ id: 'db', question: 'Database?', options: ['SQLite', 'Postgres'] }],
    };

    const fetchImpl = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ method, url, body });
      const respond = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });

      if (url === '/api/snapshot') {
        return respond({ goals: [goal], sessions, approvals: [], pins: [], unseen: [] });
      }
      if (url === '/api/goals/80/detail') {
        return respond({ goal, loop, sessions, batches: [], plans: [], gates: [], tasks: [], notes: [] });
      }
      if (url === '/api/goals/80/pause' && method === 'GET') {
        return respond(pausePayload);
      }
      if (url === '/api/goals/80/pause/answer' && method === 'POST') {
        pausePayload = {
          ...pausePayload,
          followUp: [...pausePayload.followUp, { role: 'user', text: body.message || 'Answered' }],
        };
        return respond({ ok: true, pause: pausePayload });
      }
      if (url === '/api/goals/80/resume' && method === 'POST') {
        loop = { ...loop, state: {} };
        return respond({ ok: true });
      }
      if (url.startsWith('/api/sessions/') && !url.endsWith('/seen')) {
        const sid = decodeURIComponent(url.split('/')[3]);
        return respond({ session: sessions.find((s) => s.id === sid), turns: [], approvals: [] });
      }
      return respond({ ok: true });
    };

    class MockES {
      close() {}
    }

    const root = shim.doc.createElement('div');
    shim.doc.body.appendChild(root);
    const store = createStore({ fetchImpl, EventSourceImpl: MockES });
    const destroy = createApp({ root, store, doc: shim.doc, win: shim.win });
    const sent = (method, url) => requests.filter((r) => r.method === method && r.url === url);

    try {
      await flush(40);

      // 1. Click "Review pause" in loop panel -> loads GET /api/goals/80/pause
      const reviewBtn = root.querySelectorAll('.loop-panel button').find((b) => b.textContent === 'Review pause');
      assert.ok(reviewBtn, 'Review pause button rendered');
      reviewBtn.click();
      await flush(30);

      assert.equal(sent('GET', '/api/goals/80/pause').length, 1);
      assert.ok(shim.doc.body.querySelector('.pause-review-root'), 'pause review modal opened');
      assert.ok(shim.doc.body.querySelector('.pause-review-reason').textContent.includes('Need a quick answer'));
      assert.ok(shim.doc.body.querySelector('.pause-review-kicker').textContent.includes('step 2/3'), 'checkpoint step in header');

      // Answer question (segmented control) + note, send without resuming -> POST /api/goals/80/pause/answer
      shim.doc.body.querySelectorAll('.pause-seg-opt').find((b) => b.textContent === 'SQLite').click();
      const discuss = shim.doc.body.querySelector('.pause-discuss-input');
      discuss.value = 'Keep it simple';
      shim.doc.body.querySelector('.pause-review-send-only').click();
      await flush(40);

      const answerPost = sent('POST', '/api/goals/80/pause/answer')[0];
      assert.ok(answerPost, 'POST /api/goals/80/pause/answer called');
      assert.deepEqual(answerPost.body.answers, { db: 'SQLite' });
      assert.equal(answerPost.body.message, 'Keep it simple');
      assert.equal(answerPost.body.resumeAfter, false);
      assert.equal(shim.doc.body.querySelectorAll('.pause-review-turn').length, 1);

      // Close pause review modal, then open chat modal for cause session vs side session
      shim.doc.body.querySelector('.modal-close').click();
      await flush(15);

      const sessionRows = root.querySelectorAll('.side-out-item');
      // Cause session: shows neat review button instead of inline questions, and clicking it opens pause review
      sessionRows.find((r) => r.textContent.includes('Coordinator')).click();
      await flush(40);
      const causeReviewBtn = shim.doc.body.querySelector('.chat-modal-pause .chat-modal-pause-review');
      assert.ok(causeReviewBtn, 'review button rendered in cause session chat modal');
      assert.equal(shim.doc.body.querySelector('.chat-modal-pause .pause-questions'), null);
      assert.ok(causeReviewBtn.textContent.includes('Answer 1 question'));
      causeReviewBtn.click();
      await flush(40);
      assert.ok(shim.doc.body.querySelector('.pause-review-root'), 'clicking review button opens pause review modal');
      shim.doc.body.querySelector('.modal-close').click();
      await flush(15);

      // Side session: also shows neat review button
      sessionRows.find((r) => r.textContent.includes('Side Session')).click();
      await flush(40);
      const sideReviewBtn = shim.doc.body.querySelector('.chat-modal-pause .chat-modal-pause-review');
      assert.ok(sideReviewBtn, 'review button rendered in side session chat modal');
      assert.ok(sideReviewBtn.textContent.includes('Answer 1 question'));
      shim.doc.body.querySelector('.modal-close').click();
      await flush(15);

      // Reopen Review pause and resume with instructions + markStepDone
      reviewBtn.click();
      await flush(30);
      shim.doc.body.querySelector('.pause-resume-instructions').value = 'Move to step 3';
      shim.doc.body.querySelector('.pause-resume-mark-done').checked = true;
      // With open questions, resuming without answering lives under More options
      shim.doc.body.querySelector('.pause-review-skip').click();
      await flush(40);

      assert.deepEqual(sent('POST', '/api/goals/80/resume').map((r) => r.body), [
        { instructions: 'Move to step 3', markStepDone: true },
      ]);
      assert.equal(root.querySelector('.loop-panel-reason'), null);
    } finally {
      destroy();
      root.remove();
    }
  });

  it('renders s.backgroundAgents count on session rows in the Sessions tab and side panel', async () => {
    const goal = { id: 90, title: 'Background Agents', project: 'relie', status: 'working', kind: 'goal' };
    const sessions = [
      { id: 's-bg-2', title: 'Main Coordinator', status: 'idle', goalId: 90, engine: 'claude', backgroundAgents: 2, updatedAt: '2026-12-08T10:00:00Z' },
      { id: 's-bg-1', title: 'Single Agent', status: 'idle', goalId: 90, engine: 'claude', backgroundAgents: 1, updatedAt: '2026-12-08T09:00:00Z' },
      { id: 's-bg-0', title: 'Plain Idle', status: 'idle', goalId: 90, engine: 'claude', backgroundAgents: 0, updatedAt: '2026-12-08T08:00:00Z' },
    ];
    const fetchImpl = async (url) => {
      const respond = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
      if (url === '/api/snapshot') return respond({ goals: [goal], sessions, approvals: [], pins: [], unseen: [] });
      if (url === '/api/goals/90/detail') return respond({ goal, sessions, batches: [], plans: [], gates: [], tasks: [], notes: [] });
      return respond({});
    };

    class MockES {
      close() {}
    }

    const root = shim.doc.createElement('div');
    shim.doc.body.appendChild(root);
    const store = createStore({ fetchImpl, EventSourceImpl: MockES });
    const destroy = createApp({ root, store, doc: shim.doc, win: shim.win });

    try {
      await flush(40);

      // Right side panel session rows show background agents
      const sideSubs = root.querySelectorAll('.side-out-session .side-out-item-sub').map((el) => el.textContent);
      assert.ok(sideSubs.some((t) => t.includes('◦ idle · 2 agents running')));
      assert.ok(sideSubs.some((t) => t.includes('◦ idle · 1 agent running')));
      assert.ok(sideSubs.some((t) => t.startsWith('◦ idle •')));

      // Left sidebar Sessions tab shows background agents via statusChip
      const sessionsTab = root.querySelectorAll('.left-tabs .tab').find((b) => b.textContent.includes('Sessions'));
      sessionsTab.click();
      await flush(15);

      const leftStatuses = root.querySelectorAll('.pane-left .goal-row .status').map((el) => el.textContent);
      assert.ok(leftStatuses.includes('◦ idle · 2 agents running'));
      assert.ok(leftStatuses.includes('◦ idle · 1 agent running'));
      assert.ok(leftStatuses.includes('◦ idle'));
    } finally {
      destroy();
      root.remove();
    }
  });

  it('runs first-run setup via /api/setup/{status,workspace,agents,complete}, retries agents, persists defaultAgent, and transitions to Study', async () => {
    const requests = [];
    const esConnections = [];
    let setupCompleted = false;
    let savedDefaultAgent = null;
    let agentChecks = 0;
    const goal = { id: 101, title: 'First Goal', project: 'relie', status: 'working', kind: 'goal' };

    const fetchImpl = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ method, url, body });
      const respond = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });

      if (url === '/api/setup/status') {
        return respond({
          needsSetup: !setupCompleted,
          ready: setupCompleted,
          reason: setupCompleted ? 'completed' : 'fresh',
          suggestedPath: '/tmp/new-study-ws',
          legacyWorkspace: '/legacy/relie-ws',
          defaultAgent: savedDefaultAgent,
        });
      }
      if (url === '/api/setup/workspace' && method === 'POST') {
        return respond({ ok: true, workspace: { path: body.path, name: body.name || 'Study WS' } });
      }
      if (url === '/api/setup/agents' && method === 'GET') {
        agentChecks += 1;
        if (agentChecks === 1) {
          return respond({
            checkedAt: '2026-12-24T10:00:00Z',
            anyReady: false,
            readyAgents: [],
            agents: {
              claude: { engine: 'claude', label: 'Claude Code', status: 'missing', ready: false, summary: 'Claude Code CLI not found.', action: 'Install Claude Code CLI.' },
              codex: { engine: 'codex', label: 'Codex', status: 'login-required', ready: false, summary: 'Codex CLI is installed but not authenticated.', action: 'Run `codex login` and retry.' },
              agy: { engine: 'agy', label: 'Antigravity (agy)', status: 'missing', ready: false, summary: 'Antigravity CLI not found.', action: 'Install agy.' },
            },
          });
        }
        return respond({
          checkedAt: '2026-12-24T10:00:05Z',
          anyReady: true,
          readyAgents: ['claude', 'codex'],
          agents: {
            claude: { engine: 'claude', label: 'Claude Code', status: 'ready', ready: true, summary: 'Ready' },
            codex: { engine: 'codex', label: 'Codex', status: 'ready', ready: true, summary: 'Ready', command: '/usr/local/bin/codex' },
            agy: { engine: 'agy', label: 'Antigravity (agy)', status: 'missing', ready: false, summary: 'Missing' },
          },
        });
      }
      if (url === '/api/setup/complete' && method === 'POST') {
        setupCompleted = true;
        savedDefaultAgent = body.defaultAgent ?? null;
        return respond({ ok: true, completed: true, workspace: body.workspace, defaultAgent: savedDefaultAgent });
      }
      if (url === '/api/settings' && method === 'PATCH') {
        if ('defaultAgent' in (body ?? {})) savedDefaultAgent = body.defaultAgent || null;
        return respond({ ok: true, settings: { defaultAgent: savedDefaultAgent ?? '' } });
      }
      if (url === '/api/settings' && method === 'GET') {
        return respond({ defaultAgent: savedDefaultAgent ?? '' });
      }
      if (url === '/api/snapshot') {
        return respond({ goals: [goal], sessions: [], approvals: [], pins: [], unseen: [] });
      }
      if (url === '/api/goals/101/detail') {
        return respond({ goal, sessions: [], batches: [], plans: [], gates: [], tasks: [], notes: [] });
      }
      return respond({ ok: true });
    };

    class TrackingES {
      constructor(url) { esConnections.push(url); }
      close() {}
    }

    const win = { ...shim.win, localStorage: createDomShim().win.localStorage };
    const root = shim.doc.createElement('div');
    shim.doc.body.appendChild(root);
    const store = createStore({ fetchImpl, EventSourceImpl: TrackingES });
    const destroy = createApp({ root, store, doc: shim.doc, win, defaultLayout: 'study' });

    try {
      await flush(40);

      // 1. Fresh install enters onboarding before Study loads snapshot or connects SSE
      const obRoot = root.querySelector('.onboarding-root');
      assert.ok(obRoot, 'onboarding mounted on needsSetup: true');
      assert.equal(requests.some((r) => r.url === '/api/snapshot'), false, 'Study snapshot deferred during setup');
      assert.equal(esConnections.length, 0, 'SSE deferred during setup');

      // Global Study shortcuts do not hijack while onboarding is open
      win.dispatchEvent(new shim.DomEvent('keydown', { key: 'k', ctrlKey: true }));
      assert.equal(store.getState().omniOpen, false);

      // Legacy workspace is offered as a recent/detected workspace
      const recentItems = root.querySelectorAll('.onboarding-recent-item');
      assert.equal(recentItems.length, 1);
      assert.ok(recentItems[0].textContent.includes('/legacy/relie-ws'));

      // 2. Switch to Create new and submit workspace creation -> POST /api/setup/workspace
      root.querySelectorAll('.onboarding-mode-btn').find((b) => b.dataset.mode === 'create').click();
      const wsInputs = root.querySelectorAll('.onboarding-input');
      assert.equal(wsInputs[0].value, '/tmp/new-study-ws');
      wsInputs[1].value = 'My Study';
      wsInputs[1].dispatchEvent(new shim.DomEvent('input'));
      const createBtn = root.querySelectorAll('button').find((b) => b.textContent === 'Create workspace & continue');
      createBtn.click();
      await flush(40);

      const wsPost = requests.find((r) => r.method === 'POST' && r.url === '/api/setup/workspace');
      assert.deepEqual(wsPost.body, { mode: 'create', path: '/tmp/new-study-ws', name: 'My Study' });

      // 3. Screen 2 shows login-required mapped to Needs sign-in with remediation hint
      const agentCards1 = root.querySelectorAll('.onboarding-agent');
      assert.equal(agentCards1.length, 3);
      assert.match(agentCards1[1].textContent, /Needs sign-in/);
      assert.match(agentCards1[1].textContent, /Run `codex login` and retry\./);
      const finishBtn = root.querySelectorAll('button').find((b) => b.textContent === 'Finish & open Study');
      assert.equal(finishBtn.disabled, true, 'Finish disabled when no agents are ready');

      // 4. Retry checks /api/setup/agents again and discovers Codex & Claude ready
      const retryBtn = root.querySelectorAll('button').find((b) => b.textContent === 'Re-check agents');
      retryBtn.click();
      await flush(40);
      assert.equal(agentChecks, 2);

      const codexCard = root.querySelectorAll('.onboarding-agent').find((el) => el.dataset.agent === 'codex');
      assert.ok(codexCard);
      assert.match(codexCard.textContent, /\/usr\/local\/bin\/codex/);
      codexCard.click();
      await flush(15);

      // 5. Complete setup -> /api/setup/complete + /api/settings + transition into Study
      finishBtn.click();
      await flush(50);

      const completeReq = requests.find((r) => r.method === 'POST' && r.url === '/api/setup/complete');
      assert.deepEqual(completeReq.body, { workspace: '/tmp/new-study-ws', defaultAgent: 'codex', skipped: false });
      const settingsPatch = requests.find((r) => r.method === 'PATCH' && r.url === '/api/settings');
      assert.deepEqual(settingsPatch.body, { defaultAgent: 'codex' });

      assert.equal(root.querySelector('.onboarding-root'), null, 'onboarding unmounted after completion');
      assert.deepEqual(esConnections, ['/api/events'], 'SSE connected after transitioning to Study');
      assert.ok(requests.some((r) => r.url === '/api/snapshot'), 'Study snapshot loaded after completion');
      assert.equal(store.getState().defaultAgent, 'codex');
      assert.equal(store.getState().draft.engine, 'codex');
      assert.equal(store.getState().selectedGoalId, 101);
      assert.equal(JSON.parse(win.localStorage.getItem('relie-web-prefs')).defaultAgent, 'codex');
      assert.equal(JSON.parse(win.localStorage.getItem('relie-web-omnibar')).engine, 'codex');
    } finally {
      destroy();
      root.remove();
    }
  });

  it('allows continuing without an agent during setup and bypasses onboarding for returning users with persisted defaultAgent', async () => {
    const requests = [];
    const fetchSkip = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ method, url, body });
      const respond = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });

      if (url === '/api/setup/status') {
        return respond({ needsSetup: true, reason: 'fresh', suggestedPath: '/tmp/skip-ws' });
      }
      if (url === '/api/setup/workspace' && method === 'POST') {
        return respond({ ok: true, workspace: { path: body.path } });
      }
      if (url === '/api/setup/agents') {
        return respond({
          agents: [
            { id: 'claude', installed: false },
            { id: 'codex', installed: false },
            { id: 'agy', installed: false },
          ],
        });
      }
      if (url === '/api/setup/complete' && method === 'POST') {
        return respond({ ok: true, completed: true, defaultAgent: null });
      }
      if (url === '/api/snapshot') {
        return respond({ goals: [], sessions: [], approvals: [], pins: [], unseen: [] });
      }
      return respond({});
    };

    const win1 = { ...shim.win, localStorage: createDomShim().win.localStorage };
    const root1 = shim.doc.createElement('div');
    shim.doc.body.appendChild(root1);
    const store1 = createStore({ fetchImpl: fetchSkip, EventSourceImpl: class { close() {} } });
    const destroy1 = createApp({ root: root1, store: store1, doc: shim.doc, win: win1, defaultLayout: 'study' });

    try {
      await flush(40);
      root1.querySelectorAll('button').find((b) => b.textContent === 'Create workspace & continue').click();
      await flush(40);
      root1.querySelectorAll('button').find((b) => b.textContent === 'Continue without an agent').click();
      await flush(40);

      const completeCalls = requests.filter((r) => r.method === 'POST' && r.url === '/api/setup/complete');
      assert.equal(completeCalls.length, 1, 'does not double-post /api/setup/complete on skip');
      assert.deepEqual(completeCalls[0].body, { workspace: '/tmp/skip-ws', defaultAgent: null, skipped: true });
      assert.equal(root1.querySelector('.onboarding-root'), null);
      assert.equal(store1.getState().defaultAgent, null);
      assert.ok(requests.some((r) => r.url === '/api/snapshot'));
    } finally {
      destroy1();
      root1.remove();
    }

    // Returning user on a fresh browser session bypasses onboarding and inherits persisted defaultAgent
    const returningReqs = [];
    const fetchReturning = async (url) => {
      returningReqs.push(url);
      const respond = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
      if (url === '/api/setup/status') {
        return respond({ needsSetup: false, ready: true, reason: 'completed', workspace: '/ws/returning' });
      }
      if (url === '/api/settings') {
        return respond({ defaultAgent: 'agy' });
      }
      if (url === '/api/snapshot') {
        return respond({ goals: [{ id: 5, title: 'Existing Goal', status: 'working' }], sessions: [], approvals: [], pins: [], unseen: [] });
      }
      if (url === '/api/goals/5/detail') {
        return respond({ goal: { id: 5, title: 'Existing Goal', status: 'working' }, sessions: [], batches: [], plans: [], gates: [], tasks: [], notes: [] });
      }
      return respond({});
    };

    const win2 = { ...shim.win, localStorage: createDomShim().win.localStorage };
    const root2 = shim.doc.createElement('div');
    shim.doc.body.appendChild(root2);
    const store2 = createStore({ fetchImpl: fetchReturning, EventSourceImpl: class { close() {} } });
    const destroy2 = createApp({ root: root2, store: store2, doc: shim.doc, win: win2, defaultLayout: 'study' });

    try {
      await flush(40);
      assert.equal(root2.querySelector('.onboarding-root'), null, 'returning user bypasses onboarding');
      assert.equal(returningReqs.includes('/api/setup/agents'), false, 'returning user does not probe agents on boot');
      assert.equal(store2.getState().selectedGoalId, 5);
      assert.equal(store2.getState().defaultAgent, 'agy');
      assert.equal(store2.getState().draft.engine, 'agy');
    } finally {
      destroy2();
      root2.remove();
    }
  });

  it('reopens setup from Config Settings, supports Back to Study dismissal, and persists updated default agent', async () => {
    const requests = [];
    let savedDefaultAgent = 'claude';
    const goal = { id: 70, title: 'Reopen Setup Goal', project: 'relie', status: 'working', kind: 'goal' };

    const fetchImpl = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ method, url, body });
      const respond = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });

      if (url === '/api/setup/status') {
        return respond({
          needsSetup: false,
          ready: true,
          workspace: '/ws/active',
          defaultAgent: savedDefaultAgent,
        });
      }
      if (url === '/api/setup/agents') {
        return respond({
          defaultAgent: savedDefaultAgent,
          agents: [
            { id: 'claude', ready: true },
            { id: 'codex', ready: true },
            { id: 'agy', installed: false },
          ],
        });
      }
      if (url === '/api/setup/complete' && method === 'POST') {
        savedDefaultAgent = body.defaultAgent ?? null;
        return respond({ ok: true, completed: true, defaultAgent: savedDefaultAgent });
      }
      if (url === '/api/settings' && method === 'GET') {
        return respond({ defaultAgent: savedDefaultAgent });
      }
      if (url === '/api/settings' && method === 'PATCH') {
        savedDefaultAgent = body.defaultAgent ?? savedDefaultAgent;
        return respond({ ok: true, settings: { defaultAgent: savedDefaultAgent } });
      }
      if (url === '/api/config' && method === 'GET') {
        return respond({
          links: [],
          projects: [],
          loops: [],
          jobs: [],
          settings: [
            {
              key: 'defaultAgent',
              label: 'Default agent',
              kind: 'enum',
              value: savedDefaultAgent,
              options: ['', 'claude', 'codex', 'agy'],
              hint: 'default coding agent for Study',
            },
          ],
          notes: [],
          reminders: [],
          playbook: [],
          memories: [],
          brain: [],
          plans: [],
        });
      }
      if (url === '/api/config/settings/defaultAgent' && method === 'PATCH') {
        savedDefaultAgent = body.defaultAgent;
        return respond({ ok: true, item: { key: 'defaultAgent', value: savedDefaultAgent } });
      }
      if (url === '/api/snapshot') {
        return respond({ goals: [goal], sessions: [], approvals: [], pins: [], unseen: [] });
      }
      if (url === '/api/goals/70/detail') {
        return respond({ goal, sessions: [], batches: [], plans: [], gates: [], tasks: [], notes: [] });
      }
      return respond({ ok: true });
    };

    const win = { ...shim.win, localStorage: createDomShim().win.localStorage };
    const root = shim.doc.createElement('div');
    shim.doc.body.appendChild(root);
    const store = createStore({ fetchImpl, EventSourceImpl: class { close() {} } });
    const destroy = createApp({ root, store, doc: shim.doc, win, defaultLayout: 'study' });

    try {
      await flush(40);
      assert.equal(root.querySelector('.onboarding-root'), null);
      assert.equal(store.getState().defaultAgent, 'claude');

      // 1. Open Config modal via Ctrl+, -> Settings tab -> edit defaultAgent inline -> syncs main.mjs
      win.dispatchEvent(new shim.DomEvent('keydown', { key: ',', ctrlKey: true }));
      await flush(40);
      assert.ok(shim.doc.body.querySelector('.config-modal'));
      shim.doc.body.querySelectorAll('.config-sidebar-item').find((el) => el.getAttribute('data-section') === 'settings').click();
      await flush(15);

      const agentSelect = shim.doc.body.querySelectorAll('select').find((el) => el.getAttribute('data-setting-key') === 'defaultAgent');
      assert.ok(agentSelect, 'defaultAgent select rendered in Config Settings');
      agentSelect.value = 'codex';
      agentSelect.dispatchEvent(new shim.DomEvent('change'));
      await flush(40);
      assert.equal(store.getState().defaultAgent, 'codex');
      assert.equal(store.getState().draft.engine, 'codex');

      // 2. Click Reopen setup in Settings -> Config closes and reopened onboarding opens
      const reopenBtn = shim.doc.body.querySelector('.config-pane-actions [data-action="reopen-setup"]');
      assert.ok(reopenBtn, 'Reopen setup button rendered in Settings header');
      reopenBtn.click();
      await flush(40);

      assert.equal(shim.doc.body.querySelector('.config-modal'), null, 'config modal closes on reopen setup');
      const obRoot = root.querySelector('.onboarding-root');
      assert.ok(obRoot, 'onboarding reopened');
      assert.ok(obRoot.classList.contains('is-reopened'));

      // Dismiss via Back to Study returns to Study without altering state
      const backBtn = root.querySelector('.onboarding-close');
      assert.ok(backBtn && !backBtn.hidden, 'Back to Study button visible when reopened');
      backBtn.click();
      await flush(20);
      assert.equal(root.querySelector('.onboarding-root'), null);
      assert.equal(store.getState().defaultAgent, 'codex');

      // 3. Reopen again, continue to agents, switch default agent back to claude, and finish
      win.dispatchEvent(new shim.DomEvent('keydown', { key: ',', ctrlKey: true }));
      await flush(40);
      shim.doc.body.querySelectorAll('.config-sidebar-item').find((el) => el.getAttribute('data-section') === 'settings').click();
      await flush(15);
      shim.doc.body.querySelector('.config-pane-actions [data-action="reopen-setup"]').click();
      await flush(40);

      root.querySelectorAll('button').find((b) => b.textContent === 'Continue to agents').click();
      await flush(40);
      root.querySelectorAll('.onboarding-agent').find((el) => el.dataset.agent === 'claude').click();
      await flush(15);
      root.querySelectorAll('button').find((b) => b.textContent === 'Finish & open Study').click();
      await flush(40);

      assert.equal(root.querySelector('.onboarding-root'), null);
      assert.equal(store.getState().defaultAgent, 'claude');
      assert.equal(store.getState().draft.engine, 'claude');
      assert.equal(store.getState().selectedGoalId, 70);
    } finally {
      destroy();
      root.remove();
    }
  });

  it('forwards ?reopen=1 and ?setup=1 query params to /api/setup/status and boots Study when dismissed', async () => {
    const requests = [];
    const esConnections = [];
    const replaceStates = [];
    const goal = { id: 88, title: 'Query Reopen Goal', project: 'relie', status: 'working', kind: 'goal' };

    const fetchImpl = async (url) => {
      requests.push(url);
      const respond = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
      if (url === '/api/setup/status?reopen=1' || url === '/api/setup/status?setup=1') {
        return respond({
          needsSetup: true,
          reopened: true,
          initialized: true,
          reason: 'reopened',
          workspace: '/ws/existing',
          defaultAgent: 'codex',
        });
      }
      if (url === '/api/settings') {
        return respond({ defaultAgent: 'codex' });
      }
      if (url === '/api/snapshot') {
        return respond({ goals: [goal], sessions: [], approvals: [], pins: [], unseen: [] });
      }
      if (url === '/api/goals/88/detail') {
        return respond({ goal, sessions: [], batches: [], plans: [], gates: [], tasks: [], notes: [] });
      }
      return respond({});
    };

    class TrackingES {
      constructor(url) { esConnections.push(url); }
      close() {}
    }

    const win1 = {
      ...shim.win,
      location: { href: 'http://127.0.0.1:4317/?t=secret&reopen=1', origin: 'http://127.0.0.1:4317', search: '?t=secret&reopen=1', hash: '' },
      history: { replaceState: (_s, _t, next) => replaceStates.push(next) },
      localStorage: createDomShim().win.localStorage,
    };
    const root1 = shim.doc.createElement('div');
    shim.doc.body.appendChild(root1);
    const store1 = createStore({ fetchImpl, EventSourceImpl: TrackingES });
    const destroy1 = createApp({ root: root1, store: store1, doc: shim.doc, win: win1, defaultLayout: 'study' });

    try {
      await flush(40);
      assert.ok(requests.includes('/api/setup/status?reopen=1'), 'forwards reopen=1 without leaking token t');
      const obRoot = root1.querySelector('.onboarding-root');
      assert.ok(obRoot && obRoot.classList.contains('is-reopened'));
      const backBtn = root1.querySelector('.onboarding-close');
      assert.ok(backBtn && !backBtn.hidden, 'Back to Study available when workspace is initialized');
      assert.equal(esConnections.length, 0, 'SSE waits while reopened onboarding is open');

      backBtn.click();
      await flush(40);
      assert.equal(root1.querySelector('.onboarding-root'), null);
      assert.deepEqual(esConnections, ['/api/events']);
      assert.equal(store1.getState().defaultAgent, 'codex');
      assert.equal(store1.getState().selectedGoalId, 88);
      assert.equal(replaceStates[0], '/');
    } finally {
      destroy1();
      root1.remove();
    }

    // Also verify ?setup=1 extracted from location.href when location.search is absent
    requests.length = 0;
    const win2 = {
      ...shim.win,
      location: { href: 'http://127.0.0.1:4317/?setup=1', origin: 'http://127.0.0.1:4317', hash: '' },
      history: { replaceState: () => {} },
      localStorage: createDomShim().win.localStorage,
    };
    const root2 = shim.doc.createElement('div');
    shim.doc.body.appendChild(root2);
    const store2 = createStore({ fetchImpl, EventSourceImpl: class { close() {} } });
    const destroy2 = createApp({ root: root2, store: store2, doc: shim.doc, win: win2, defaultLayout: 'study' });

    try {
      await flush(40);
      assert.ok(requests.includes('/api/setup/status?setup=1'), 'forwards setup=1 from location.href');
      assert.ok(root2.querySelector('.onboarding-root.is-reopened'));
    } finally {
      destroy2();
      root2.remove();
    }
  });
});
