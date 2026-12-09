import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

import {
  EDGE_STYLES,
  KIND_STYLES,
  OrchestratorNode,
  mountFlow,
  normalizeEdges,
  normalizeNodes,
  styleEdge,
} from '../web/public/components/flow.mjs';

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
      this.button = init.button ?? 0;
      this.ctrlKey = Boolean(init.ctrlKey);
      this.shiftKey = Boolean(init.shiftKey);
      this.altKey = Boolean(init.altKey);
      this.metaKey = Boolean(init.metaKey);
      this.clientX = init.clientX ?? 0;
      this.clientY = init.clientY ?? 0;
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
      this.nodeValue = null;
      this._text = '';
      this.disabled = false;
      this.type = '';
      this.tabIndex = 0;
      this.style = {
        setProperty(k, v) {
          this[k] = v;
        },
        removeProperty(k) {
          delete this[k];
        },
        getPropertyValue(k) {
          return this[k] ?? '';
        },
      };
      this.viewBox = { baseVal: { x: 0, y: 0, width: 0, height: 0 } };
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] || null;
    }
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
    get children() {
      return this.childNodes.filter((c) => c.nodeType === 1);
    }
    get textContent() {
      if (this.nodeType === 3 || this.nodeType === 8) return String(this.nodeValue ?? '');
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      const next = String(v ?? '');
      this.nodeValue = next;
      if (this.nodeType === 1) {
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = [];
        if (next) {
          this.appendChild(this.ownerDocument.createTextNode(next));
        }
      }
    }
    appendChild(child) {
      return this.insertBefore(child, null);
    }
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
    replaceChild(next, old) {
      const idx = this.childNodes.indexOf(old);
      if (idx >= 0) {
        this.insertBefore(next, old);
        this.removeChild(old);
      }
      return old;
    }
    setAttribute(k, v) {
      const str = String(v);
      this.attributes[k] = str;
      if (k === 'class') this.className = str;
      if (k === 'id') this.id = str;
      if (k === 'disabled') this.disabled = true;
      if (k === 'type') this.type = str;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = str;
      }
    }
    setAttributeNS(_ns, k, v) {
      this.setAttribute(k, v);
    }
    getAttribute(k) {
      if (k === 'class') return this.className || null;
      return k in this.attributes ? this.attributes[k] : null;
    }
    getAttributeNS(_ns, k) {
      return this.getAttribute(k);
    }
    removeAttribute(k) {
      delete this.attributes[k];
      if (k === 'class') this.className = '';
      if (k === 'disabled') this.disabled = false;
    }
    hasAttribute(k) {
      return k in this.attributes;
    }
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    }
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
        for (const fn of [...(cur.listeners?.[ev.type] || [])]) {
          fn.call(cur, ev);
        }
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
      return {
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
      };
    }
    matches(sel) {
      if (this.nodeType !== 1) return false;
      if (sel.startsWith('.') && sel.indexOf('.', 1) > 0) {
        return sel
          .slice(1)
          .split('.')
          .every((cls) => this.classList.contains(cls));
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
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    getBoundingClientRect() {
      return { x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 600, width: 800, height: 600 };
    }
    get offsetWidth() {
      return 200;
    }
    get offsetHeight() {
      return 64;
    }
    get clientWidth() {
      return 800;
    }
    get clientHeight() {
      return 600;
    }
    focus() {}
    blur() {}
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
    addEventListener(type, fn) {
      (docListeners[type] ||= []).push(fn);
    },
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
    querySelectorAll(sel) {
      return doc.documentElement.querySelectorAll(sel);
    },
    querySelector(sel) {
      return doc.documentElement.querySelector(sel);
    },
  };
  doc.documentElement = doc.createElement('html');
  doc.head = doc.createElement('head');
  doc.body = doc.createElement('body');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const winListeners = Object.create(null);
  const win = {
    document: doc,
    navigator: { userAgent: 'node' },
    location: { href: 'http://localhost/' },
    addEventListener(type, fn) {
      (winListeners[type] ||= []).push(fn);
    },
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

const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

describe('web/public/components/flow.mjs', () => {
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
    for (const [key, val] of Object.entries(prevGlobals)) {
      if (val === undefined) delete globalThis[key];
      else globalThis[key] = val;
    }
  });

  it('exports KIND_STYLES, EDGE_STYLES, and normalizes nodes/edges cleanly', () => {
    assert.deepEqual(Object.keys(KIND_STYLES), [
      'orchestrator',
      'batch_approved',
      'batch_approval',
      'batch_done',
      'session_done',
      'session_running',
      'session_pending',
      'independent',
      'side_session',
      'group',
    ]);
    assert.equal(KIND_STYLES.orchestrator.border, '#8B5CF6');
    assert.equal(KIND_STYLES.side_session.dashed, true);

    const [n] = normalizeNodes([{ id: 'x', position: { x: 0, y: 0 }, data: { title: 'X' } }]);
    assert.equal(n.type, 'orchestratorNode');

    const gated = styleEdge({ id: 'e1', source: 'a', target: 'b', kind: 'gated' }, shim.win.ReactFlow.MarkerType);
    assert.equal(gated.type, 'smoothstep');
    assert.equal(gated.style.stroke, '#64748B');
    assert.equal(gated.style.strokeDasharray, '4 4');
    assert.equal(gated.animated, false);
    assert.equal(gated.markerEnd, undefined, 'connectors end on port dots, no arrowheads');
    assert.equal(gated.labelStyle.fill, 'var(--color-muted, #94A3B8)', 'grey edges get muted label ink');

    const approvalEdges = normalizeEdges(
      [{ id: 'e2', source: 'a', target: 'b', kind: 'batch_approval', label: 'needs approval' }],
      shim.win.ReactFlow.MarkerType,
    );
    assert.equal(approvalEdges[0].animated, true);
    assert.equal(approvalEdges[0].style.stroke, '#F59E0B');
    assert.equal(approvalEdges[0].labelStyle.fill, '#F59E0B', 'label chip text takes the edge colour');
    assert.equal(typeof OrchestratorNode, 'function');
  });

  it('mounts vendored React Flow with OrchestratorNode, handles, badge, progress, Background, and Controls', async () => {
    const host = shim.doc.createElement('div');
    shim.doc.body.appendChild(host);
    let flow;
    try {
      assert.throws(() => mountFlow(null), /host/i);

      const allKinds = Object.keys(KIND_STYLES);
      flow = mountFlow(host, {
        nodes: allKinds.map((kind, idx) => ({
          id: `k-${kind}`,
          position: { x: idx * 20, y: idx * 80 },
          data: {
            kind,
            title: `Title ${kind}`,
            subtitle: `Sub ${kind}`,
            badge: kind === 'side_session' ? undefined : `Badge ${kind}`,
            progress: kind === 'orchestrator' ? 74 : kind === 'session_done' ? 120 : kind === 'session_pending' ? 0 : undefined,
          },
        })),
        edges: [
          { id: 'e-main-side', source: 'k-orchestrator', target: 'k-side_session', kind: 'side_session', label: 'side-question' },
        ],
      });
      await flush();

      const renderedNodes = host.querySelectorAll('.flow-node');
      assert.equal(renderedNodes.length, allKinds.length);

      const mainEl = host.querySelector('[data-node-id="k-orchestrator"]');
      assert.ok(mainEl);
      assert.ok(mainEl.style.border.includes('#8B5CF6'));
      assert.equal(mainEl.querySelector('.flow-node-title').textContent, 'Title orchestrator');
      assert.equal(mainEl.querySelector('.flow-node-subtitle').textContent, 'Sub orchestrator');
      assert.equal(mainEl.querySelector('.flow-node-badge').textContent, 'Badge orchestrator');
      assert.equal(mainEl.querySelector('.flow-node-hint'), null);
      assert.equal(mainEl.querySelector('.flow-node-open').textContent, 'Open', 'cards show an Open affordance');
      assert.ok(mainEl.className.includes('is-lg'), 'root card uses the large size');
      assert.ok(host.querySelector('[data-node-id="k-batch_approved"]').className.includes('is-md'));
      assert.ok(host.querySelector('[data-node-id="k-session_done"]').className.includes('is-sm'));
      assert.equal(mainEl.querySelector('.flow-node-progress-bar').style.width, '74%');
      assert.equal(mainEl.querySelector('.flow-node-icon').getAttribute('data-icon'), 'memory');
      // 4 handles (2 target + 2 source)
      assert.equal(mainEl.querySelectorAll('.react-flow__handle').length, 4);

      assert.equal(host.querySelector('[data-node-id="k-session_done"] .flow-node-progress-bar').style.width, '100%');
      assert.equal(host.querySelector('[data-node-id="k-session_pending"] .flow-node-progress-bar').style.width, '0%');

      const sideEl = host.querySelector('[data-node-id="k-side_session"]');
      assert.ok(sideEl.style.border.includes('dashed'));
      assert.equal(sideEl.querySelector('.flow-node-badge'), null);
      assert.equal(sideEl.querySelector('.flow-node-progress'), null);

      // Dot background & Controls rendered, attribution hidden via proOptions
      assert.ok(host.querySelector('.react-flow__background'));
      assert.ok(host.querySelector('.react-flow__controls'));
      assert.ok(host.querySelector('.flow-minimap-card'), 'minimap card rendered');
      assert.match(host.querySelector('.flow-minimap-head').textContent, /Minimap • 10 nodes/);
      const tierLabels = host.querySelectorAll('.flow-tier-label');
      assert.ok(tierLabels.length >= 2, 'one level label per row');
      assert.match(tierLabels[0].textContent, /^L1 • Root$/);
      assert.equal(host.querySelector('.react-flow__attribution'), null);
    } finally {
      flow?.destroy();
      host.parentNode?.removeChild(host);
    }
  });

  it('renders data.actions buttons calling onAction(ref, id) without firing onNodeClick, and fires onNodeClick on node click', async () => {
    const host = shim.doc.createElement('div');
    shim.doc.body.appendChild(host);
    const actionsCalled = [];
    const nodeClicks = [];
    let flow;

    try {
      flow = mountFlow(host, {
        nodes: [
          {
            id: 'batch-2',
            position: { x: 0, y: 0 },
            data: {
              kind: 'batch_approval',
              ref: { type: 'batch', batchId: 2 },
              title: 'Batch 02: Financial & Risk',
              subtitle: 'Human Approval Gate',
              badge: 'Approve Batch',
              actions: [
                { id: 'approve', label: 'Approve', tone: 'ok' },
                { id: 'deny', label: 'Deny', ref: 'custom-ref', tone: 'danger' },
              ],
            },
          },
          {
            id: 'agent-1',
            position: { x: 0, y: 120 },
            data: {
              kind: 'session_done',
              title: 'Sub-agent 01',
              subtitle: 'Done',
              actions: [{ id: 'open', label: 'Open' }],
            },
          },
        ],
        edges: [{ id: 'e1', source: 'batch-2', target: 'agent-1', kind: 'gated' }],
        onNodeClick: (_ev, node) => nodeClicks.push(node.id),
        onAction: (ref, id) => actionsCalled.push({ ref, id }),
      });
      await flush();

      const approveBtn = host.querySelector('[data-node-id="batch-2"] [data-action-id="approve"]');
      const denyBtn = host.querySelector('[data-node-id="batch-2"] [data-action-id="deny"]');
      const openBtn = host.querySelector('[data-node-id="agent-1"] [data-action-id="open"]');
      assert.ok(approveBtn);
      assert.ok(denyBtn);
      assert.ok(openBtn);
      assert.equal(approveBtn.textContent, 'Approve');

      approveBtn.click();
      denyBtn.click();
      openBtn.click();
      assert.deepEqual(actionsCalled, [
        { ref: { type: 'batch', batchId: 2 }, id: 'approve' },
        { ref: 'custom-ref', id: 'deny' },
        { ref: 'agent-1', id: 'open' },
      ]);
      // Action button clicks must not bubble into onNodeClick
      assert.deepEqual(nodeClicks, []);

      // Clicking the node card itself fires onNodeClick
      host.querySelector('[data-node-id="agent-1"]').click();
      assert.deepEqual(nodeClicks, ['agent-1']);
    } finally {
      flow?.destroy();
      host.parentNode?.removeChild(host);
    }
  });

  it('supports expanded view modal, update(), and idempotent destroy()', async () => {
    const host = shim.doc.createElement('div');
    shim.doc.body.appendChild(host);
    let flow;

    try {
      flow = mountFlow(host, {
        nodes: [
          {
            id: 'n1',
            position: { x: 0, y: 0 },
            data: { kind: 'session_running', title: 'Initial Node', subtitle: 'Step 1' },
          },
        ],
        edges: [],
      });
      await flush();

      assert.equal(host.querySelectorAll('.flow-node').length, 1);
      assert.equal(host.querySelector('.flow-expanded-backdrop'), null);

      // Expand modal opens
      host.querySelector('[data-flow-expand="true"]').click();
      await flush();
      const modal = host.querySelector('.flow-expanded-backdrop');
      assert.ok(modal);
      assert.equal(modal.querySelector('.flow-expanded-title').textContent, 'Orchestration Pipeline — Full Graph');
      assert.ok(modal.querySelector('.flow-canvas.is-expanded'));
      assert.equal(host.querySelectorAll('.flow-node').length, 2);

      // Clicking modal body keeps it open; clicking backdrop closes it
      modal.querySelector('.flow-expanded-modal').click();
      await flush();
      assert.ok(host.querySelector('.flow-expanded-backdrop'));
      host.querySelector('.flow-expanded-backdrop').click();
      await flush();
      assert.equal(host.querySelector('.flow-expanded-backdrop'), null);

      // Re-open and close via Escape
      host.querySelector('[data-flow-expand="true"]').click();
      await flush();
      assert.ok(host.querySelector('.flow-expanded-backdrop'));
      shim.win.dispatchEvent(new shim.DomEvent('keydown', { key: 'Escape' }));
      await flush();
      assert.equal(host.querySelector('.flow-expanded-backdrop'), null);

      // Re-open and close via Close button
      host.querySelector('[data-flow-expand="true"]').click();
      await flush();
      assert.ok(host.querySelector('.flow-expanded-backdrop'));
      host.querySelector('[data-flow-close="true"]').click();
      await flush();
      assert.equal(host.querySelector('.flow-expanded-backdrop'), null);

      // update() replaces nodes/edges
      flow.update({
        nodes: [
          { id: 'n1', position: { x: 0, y: 0 }, data: { kind: 'session_done', title: 'Updated Node', subtitle: 'Done', badge: '100%' } },
          { id: 'n2', position: { x: 200, y: 0 }, data: { kind: 'independent', title: 'Second Node', subtitle: 'Live' } },
        ],
        edges: [{ id: 'e-u', source: 'n1', target: 'n2', kind: 'independent' }],
      });
      await flush();
      assert.equal(host.querySelectorAll('.flow-node').length, 2);
      assert.equal(host.querySelector('[data-node-id="n1"] .flow-node-title').textContent, 'Updated Node');

      // destroy() unmounts cleanly and is idempotent
      flow.destroy();
      await flush();
      assert.equal(host.childNodes.length, 0);
      flow.update({ nodes: [], edges: [] });
      flow.destroy();
      assert.equal(host.childNodes.length, 0);
    } finally {
      flow?.destroy();
      host.parentNode?.removeChild(host);
    }
  });

  it('exports valid CSS and vendored assets', () => {
    const css = readFileSync(join(process.cwd(), 'web', 'public', 'flow.css'), 'utf8');
    assert.match(css, /\.react-flow__controls/);
    assert.match(css, /\.react-flow__edge-textbg/);
    assert.match(css, /\.flow-expanded-backdrop/);

    const licenses = readFileSync(join(process.cwd(), 'web', 'public', 'vendor', 'LICENSES.md'), 'utf8');
    assert.match(licenses, /18\.3\.1/);
    assert.match(licenses, /11\.11\.4/);
  });
});
