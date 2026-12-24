import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFixture } from './fixtures/schema.mjs';
import { createConfigRoutes } from '../web/server/config-routes.mjs';
import { createRetroRoutes } from '../web/server/retro-routes.mjs';
import { CONFIG_SECTIONS } from '../web/public/lib/config-sections.mjs';
import { openConfigModal } from '../web/public/components/config-modal.mjs';

function createMockDocument() {
  class MockNode {
    constructor(nodeType, tagName = null) {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.parentNode = null;
      this.childNodes = [];
      this.attributes = {};
      this.style = {};
      this.dataset = {};
      this.listeners = {};
      this.className = '';
      this.innerHTML = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.autofocus = false;
      this.type = '';
    }
    appendChild(child) {
      if (child.nodeType === 11) {
        for (const c of [...child.childNodes]) {
          c.parentNode = this;
          this.childNodes.push(c);
        }
      } else {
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
    remove() {
      this.parentNode?.removeChild(this);
    }
    replaceChildren(...nodes) {
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === 'type') this.type = String(v);
      if (k === 'disabled') this.disabled = true;
    }
    removeAttribute(k) {
      delete this.attributes[k];
      if (k === 'disabled') this.disabled = false;
    }
    getAttribute(k) {
      return this.attributes[k] ?? null;
    }
    addEventListener(type, fn) {
      this.listeners[type] = this.listeners[type] ?? [];
      this.listeners[type].push(fn);
    }
    removeEventListener(type, fn) {
      if (!this.listeners[type]) return;
      this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
    }
    dispatch(type, event = {}) {
      const ev = {
        target: this,
        preventDefault() {},
        stopPropagation() {},
        ...event,
      };
      for (const fn of [...(this.listeners[type] ?? [])]) {
        fn(ev);
      }
      return ev;
    }
    click() {
      if (this.disabled) return;
      return this.dispatch('click');
    }
    focus() {
      doc.activeElement = this;
    }
    contains(other) {
      if (other === this) return true;
      return this.childNodes.some((c) => c.contains?.(other));
    }
  }

  const doc = {
    activeElement: null,
    listeners: {},
    body: null,
    addEventListener(type, fn) {
      this.listeners[type] = this.listeners[type] ?? [];
      this.listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!this.listeners[type]) return;
      this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
    },
    createElement: (tag) => new MockNode(1, tag.toUpperCase()),
    createTextNode: (text) => {
      const n = new MockNode(3);
      n.textContent = String(text);
      return n;
    },
    createDocumentFragment: () => new MockNode(11),
  };
  doc.body = new MockNode(1, 'BODY');
  return doc;
}

function collectText(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent ?? '';
  if (node.innerHTML) return node.innerHTML;
  return (node.childNodes ?? []).map(collectText).join(' ');
}

function findAll(root, pred, out = []) {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const c of root.childNodes ?? []) findAll(c, pred, out);
  return out;
}

function findOne(root, pred) {
  return findAll(root, pred)[0] ?? null;
}

function hasClass(node, cls) {
  return String(node?.className ?? '').split(/\s+/).includes(cls);
}

function findButton(root, text) {
  return findOne(
    root,
    (n) => n.tagName === 'BUTTON' && collectText(n).replace(/\s+/g, ' ').trim().includes(text),
  );
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

function sampleConfigData() {
  return {
    links: [
      { name: 'relie-core', path: '/repos/relie-core', project: 'relie', mapped: true },
      { name: 'docs', path: '/repos/docs', project: null, mapped: false },
    ],
    projects: [
      { name: 'relie', category: 'Work', tools: ['git', 'node'], archived: false },
    ],
    loops: [
      {
        id: 1,
        name: 'release',
        description: 'Ship a release cleanly',
        steps: [
          { id: 'plan', prompt: 'Draft release plan' },
          { id: 'test', prompt: 'Run full test suite' },
        ],
        doneWhen: 'Tag pushed',
        hardStops: ['Do not force push'],
      },
    ],
    settings: [
      {
        key: 'permissionMode',
        label: 'Permission mode',
        kind: 'enum',
        value: 'auto',
        options: ['auto', 'acceptEdits', 'bypassPermissions', 'plan'],
        hint: 'default for claude & agy sessions',
      },
      {
        key: 'claudeModel',
        label: 'Claude model',
        kind: 'string',
        value: 'sonnet',
        hint: 'default model for new claude sessions',
      },
      {
        key: 'deepseekApiKey',
        label: 'DeepSeek API key',
        kind: 'secret',
        value: 'sk-•••1234',
        hint: 'encrypted in secrets/providers.enc.json',
      },
    ],
    notes: [{ id: 10, text: 'Release checklist\nCheck changelog before tagging' }],
    reminders: [
      {
        id: 21,
        title: 'Review PR #42',
        due: '2026-12-10',
        dueTime: '09:30',
        schedule: '2026-12-10 09:30',
        priority: 1,
        project: 'relie',
        doneAt: null,
        enabled: true,
        archived: false,
      },
    ],
    playbook: [
      {
        id: 31,
        title: 'Hung test runner',
        kind: 'pitfall',
        status: 'active',
        body: 'Clean up timers in finally',
        project: 'relie',
        repo: 'relie-core',
        stepKey: 'verify',
        goalId: 7,
        loopId: 1,
      },
    ],
    memories: [
      {
        id: 41,
        key: 'test-cmd',
        content: 'node --test --test-timeout=300000',
        kind: 'memory',
        project: 'relie',
        repo: 'relie-core',
      },
    ],
    plans: [
      {
        id: 'plan:sess-1',
        sessionId: 'sess-1',
        goalId: 5,
        project: 'relie',
        title: 'Ship config modal',
        autonomy: 'auto',
        tasks: [
          { wave: 1, title: 'Create config routes' },
          { wave: 2, title: 'Build config modal' },
        ],
      },
    ],
  };
}

function createRoutesClient(routes) {
  const invoke = async (path, method = 'GET', body = undefined) => {
    let status = 200;
    let ended = false;
    let raw = '';
    const res = {
      writeHead(code) {
        status = code;
      },
      end(payload) {
        raw = payload ? String(payload) : '';
        ended = true;
      },
    };
    const result = await routes({ method, pathname: path, body, res });
    if (ended) {
      const parsed = raw ? JSON.parse(raw) : null;
      if (status >= 400) {
        throw new Error(parsed?.error || `HTTP ${status}`);
      }
      return parsed;
    }
    if (result === false) {
      throw new Error(`Unhandled route: ${method} ${path}`);
    }
    return result;
  };

  return {
    fetchJson: (path, opts = {}) =>
      invoke(path, opts.method || 'GET', opts.body ? JSON.parse(opts.body) : undefined),
    call: (path, body, method = 'POST') => invoke(path, method, body),
  };
}

describe('web/public/components/config-modal.mjs', () => {
  it('stays browser-safe with no node: built-in imports', () => {
    const src = readFileSync(
      join(process.cwd(), 'web', 'public', 'components', 'config-modal.mjs'),
      'utf8',
    );
    assert.doesNotMatch(src, /from\s+['"]node:/);
  });

  it('throws when called without a document', () => {
    assert.throws(() => openConfigModal({ doc: null }), /requires a document/i);
  });

  it('loads /api/config, renders all 9 sidebar sections with counts, switches sections, and supports filtering', async () => {
    const doc = createMockDocument();
    const state = sampleConfigData();
    const gets = [];
    let closedCount = 0;

    const modal = openConfigModal({
      doc,
      initialSection: 'reminders',
      fetchJson: async (path) => {
        gets.push(path);
        return structuredClone(state);
      },
      onClose: () => {
        closedCount += 1;
      },
    });

    assert.equal(modal.getSection(), 'reminders');
    await modal.ready;
    assert.deepEqual(gets, ['/api/config']);

    // Verify all 9 sidebar tabs exist with accurate counts
    const tabs = findAll(modal.elements.sidebar, (n) => hasClass(n, 'config-sidebar-item'));
    assert.equal(tabs.length, CONFIG_SECTIONS.length);
    assert.deepEqual(
      tabs.map((t) => t.getAttribute('data-section')),
      CONFIG_SECTIONS.map((s) => s.id),
    );

    const activeTabs = tabs.filter((t) => hasClass(t, 'is-active'));
    assert.equal(activeTabs.length, 1);
    assert.equal(activeTabs[0].getAttribute('data-section'), 'reminders');
    assert.equal(activeTabs[0].getAttribute('aria-selected'), 'true');

    // Switch across every single one of the 9 sections via sidebar clicks
    for (const sec of CONFIG_SECTIONS) {
      const btn = tabs.find((t) => t.getAttribute('data-section') === sec.id);
      assert.ok(btn, `sidebar button for ${sec.id}`);
      btn.click();
      assert.equal(modal.getSection(), sec.id);
      assert.equal(modal.elements.main.getAttribute('data-section'), sec.id);
      const titleEl = findOne(modal.elements.paneHeader, (n) => hasClass(n, 'config-pane-title'));
      assert.equal(collectText(titleEl).trim(), sec.label);

      const addBtn = findOne(modal.elements.paneHeader, (n) => n.getAttribute('data-action') === 'add');
      if (sec.canAdd && !sec.readOnly) {
        assert.ok(addBtn, `expected Add button in ${sec.id}`);
      } else {
        assert.equal(addBtn, null, `expected no Add button in ${sec.id}`);
      }
    }

    // Verify search filter within links section
    modal.selectSection('links');
    assert.equal(findAll(modal.elements.paneBody, (n) => hasClass(n, 'config-item')).length, 2);
    const searchInput = findOne(modal.elements.paneHeader, (n) => hasClass(n, 'config-search'));
    searchInput.value = 'docs';
    searchInput.dispatch('input');
    const filteredRows = findAll(modal.elements.paneBody, (n) => hasClass(n, 'config-item'));
    assert.equal(filteredRows.length, 1);
    assert.match(collectText(filteredRows[0]), /@docs/);

    // No matches message
    searchInput.value = 'nonexistent-xyz';
    searchInput.dispatch('input');
    assert.match(collectText(modal.elements.paneBody), /No links match/);

    // Close modal triggers onClose and removes from DOM
    const closeBtn = findButton(modal.actionsEl, 'Close');
    closeBtn.click();
    assert.equal(modal.isClosed(), true);
    assert.equal(closedCount, 1);
    assert.equal(doc.body.childNodes.length, 0);
  });

  it('handles initial load error and recovers when clicking Retry', async () => {
    const doc = createMockDocument();
    let attempt = 0;

    const modal = openConfigModal({
      doc,
      fetchJson: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('Server offline');
        return sampleConfigData();
      },
    });

    await modal.ready;
    assert.match(collectText(modal.elements.paneBody), /Server offline/);

    const retryBtn = findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'retry');
    assert.ok(retryBtn);
    retryBtn.click();
    await flush();

    assert.equal(attempt, 2);
    assert.equal(findAll(modal.elements.paneBody, (n) => hasClass(n, 'config-item')).length, 2);
    modal.close();
  });

  it('supports create, client-side validation, edit, and delete with openConfirmModal', async () => {
    const doc = createMockDocument();
    const state = sampleConfigData();
    const requests = [];
    const mutations = [];

    const modal = openConfigModal({
      doc,
      initialSection: 'links',
      fetchJson: async (path) => {
        requests.push({ method: 'GET', path });
        return structuredClone(state);
      },
      call: async (path, body, method = 'POST') => {
        requests.push({ method, path, body });
        if (method === 'POST' && path === '/api/config/links') {
          const created = { ...body, mapped: Boolean(body.project) };
          state.links.push(created);
          return { ok: true, item: created };
        }
        if (method === 'PATCH' && path === '/api/config/links/docs') {
          const idx = state.links.findIndex((l) => l.name === 'docs');
          state.links[idx] = { ...state.links[idx], ...body, mapped: Boolean(body.project) };
          return { ok: true, item: state.links[idx] };
        }
        if (method === 'DELETE' && path === '/api/config/links/docs') {
          state.links = state.links.filter((l) => l.name !== 'docs');
          return { ok: true, id: 'docs' };
        }
        throw new Error(`Unexpected call: ${method} ${path}`);
      },
      onMutate: (info) => mutations.push(info),
    });

    await modal.ready;

    // 1. Create Link — test client-side validation error first
    findOne(modal.elements.paneHeader, (n) => n.getAttribute('data-action') === 'add').click();
    const submitBtn = findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'submit');
    submitBtn.click();
    await flush();
    const errEl = findOne(modal.elements.paneBody, (n) => hasClass(n, 'config-error'));
    assert.match(collectText(errEl), /Link name is required/);
    assert.equal(requests.filter((r) => r.method === 'POST').length, 0);

    // Fill valid fields and submit
    const nameInput = findOne(modal.elements.paneBody, (n) => n.getAttribute('name') === 'name');
    const pathInput = findOne(modal.elements.paneBody, (n) => n.getAttribute('name') === 'path');
    const projectInput = findOne(modal.elements.paneBody, (n) => n.getAttribute('name') === 'project');
    nameInput.value = '@infra';
    pathInput.value = '/repos/infra';
    projectInput.value = 'ops';
    submitBtn.click();
    await flush();

    const postReq = requests.find((r) => r.method === 'POST');
    assert.deepEqual(postReq, {
      method: 'POST',
      path: '/api/config/links',
      body: { name: 'infra', path: '/repos/infra', project: 'ops' },
    });
    assert.equal(mutations.length, 1);
    assert.equal(mutations[0].action, 'create');
    assert.equal(mutations[0].section, 'links');
    assert.equal(findAll(modal.elements.paneBody, (n) => hasClass(n, 'config-item')).length, 3);

    // 2. Edit Link ("docs")
    const editDocsBtn = findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'edit' && n.getAttribute('data-item-key') === 'docs',
    );
    editDocsBtn.click();
    const editPath = findOne(modal.elements.paneBody, (n) => n.getAttribute('name') === 'path');
    const editProj = findOne(modal.elements.paneBody, (n) => n.getAttribute('name') === 'project');
    assert.equal(editPath.value, '/repos/docs');
    editPath.value = '/repos/documentation';
    editProj.value = 'relie';
    findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'submit').click();
    await flush();

    const patchReq = requests.find((r) => r.method === 'PATCH');
    assert.deepEqual(patchReq, {
      method: 'PATCH',
      path: '/api/config/links/docs',
      body: { name: 'docs', path: '/repos/documentation', project: 'relie' },
    });
    assert.equal(mutations.length, 2);
    assert.equal(mutations[1].action, 'update');

    // 3. Delete Link — cancel first, then confirm
    const deleteDocsBtn = findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'delete' && n.getAttribute('data-item-key') === 'docs',
    );
    deleteDocsBtn.click();

    // Two modals mounted in doc.body (config modal + confirm modal)
    assert.equal(doc.body.childNodes.length, 2);
    const confirmBackdrop1 = doc.body.childNodes[1];
    assert.match(collectText(confirmBackdrop1), /Delete Link/);
    findButton(confirmBackdrop1, 'Cancel').click();
    assert.equal(doc.body.childNodes.length, 1);
    assert.equal(requests.filter((r) => r.method === 'DELETE').length, 0);

    // Confirm delete
    deleteDocsBtn.click();
    const confirmBackdrop2 = doc.body.childNodes[1];
    findOne(confirmBackdrop2, (n) => hasClass(n, 'confirm-modal-confirm')).click();
    await flush();

    assert.equal(doc.body.childNodes.length, 1);
    const delReq = requests.find((r) => r.method === 'DELETE');
    assert.equal(delReq.path, '/api/config/links/docs');
    assert.equal(mutations.length, 3);
    assert.equal(mutations[2].action, 'delete');
    assert.equal(findAll(modal.elements.paneBody, (n) => hasClass(n, 'config-item')).length, 2);

    modal.close();
  });

  it('provides a structured loop-step editor supporting add, reorder, remove, validation, and save', async () => {
    const doc = createMockDocument();
    const state = sampleConfigData();
    const calls = [];

    const modal = openConfigModal({
      doc,
      initialSection: 'loops',
      fetchJson: async () => structuredClone(state),
      call: async (path, body, method = 'POST') => {
        calls.push({ method, path, body });
        if (method === 'PATCH' && path === '/api/config/loops/1') {
          state.loops[0] = { ...state.loops[0], ...body };
          return { ok: true, item: state.loops[0] };
        }
        if (method === 'POST' && path === '/api/config/loops') {
          const created = { id: 2, ...body };
          state.loops.push(created);
          return { ok: true, item: created };
        }
        throw new Error(`Unexpected: ${method} ${path}`);
      },
    });

    await modal.ready;

    // Edit existing loop #1
    findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'edit' && n.getAttribute('data-item-key') === '1',
    ).click();

    let stepRows = findAll(modal.elements.paneBody, (n) => hasClass(n, 'config-loop-step'));
    assert.equal(stepRows.length, 2);
    assert.equal(
      findOne(stepRows[0], (n) => n.getAttribute('data-step-field') === 'id').value,
      'plan',
    );
    assert.equal(
      findOne(stepRows[1], (n) => n.getAttribute('data-step-field') === 'prompt').value,
      'Run full test suite',
    );

    // Move first step down so order becomes [test, plan]
    const downBtn0 = findOne(stepRows[0], (n) => n.getAttribute('data-step-action') === 'down');
    const upBtn0 = findOne(stepRows[0], (n) => n.getAttribute('data-step-action') === 'up');
    assert.equal(upBtn0.disabled, true);
    assert.equal(downBtn0.disabled, false);
    downBtn0.click();

    stepRows = findAll(modal.elements.paneBody, (n) => hasClass(n, 'config-loop-step'));
    assert.equal(
      findOne(stepRows[0], (n) => n.getAttribute('data-step-field') === 'id').value,
      'test',
    );
    assert.equal(
      findOne(stepRows[1], (n) => n.getAttribute('data-step-field') === 'id').value,
      'plan',
    );

    // Add a 3rd step, set only id (no prompt) -> should fail validation
    findOne(modal.elements.paneBody, (n) => n.getAttribute('data-step-action') === 'add').click();
    stepRows = findAll(modal.elements.paneBody, (n) => hasClass(n, 'config-loop-step'));
    assert.equal(stepRows.length, 3);
    findOne(stepRows[2], (n) => n.getAttribute('data-step-field') === 'id').value = 'ship';
    findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'submit').click();
    await flush();

    assert.match(
      collectText(findOne(modal.elements.paneBody, (n) => hasClass(n, 'config-error'))),
      /requires a prompt/i,
    );
    assert.equal(calls.length, 0);

    // Fill prompt for 3rd step, then remove 2nd step ("plan"), then move 2nd ("ship") up
    findOne(stepRows[2], (n) => n.getAttribute('data-step-field') === 'prompt').value = 'Tag and publish';
    findOne(stepRows[1], (n) => n.getAttribute('data-step-action') === 'remove').click();

    stepRows = findAll(modal.elements.paneBody, (n) => hasClass(n, 'config-loop-step'));
    assert.equal(stepRows.length, 2);
    findOne(stepRows[1], (n) => n.getAttribute('data-step-action') === 'up').click();

    // Add a 3rd step with blank id (optional id)
    findOne(modal.elements.paneBody, (n) => n.getAttribute('data-step-action') === 'add').click();
    stepRows = findAll(modal.elements.paneBody, (n) => hasClass(n, 'config-loop-step'));
    findOne(stepRows[2], (n) => n.getAttribute('data-step-field') === 'prompt').value = 'Announce release';

    findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'submit').click();
    await flush();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'PATCH');
    assert.equal(calls[0].path, '/api/config/loops/1');
    assert.deepEqual(calls[0].body.steps, [
      { id: 'ship', prompt: 'Tag and publish' },
      { id: 'test', prompt: 'Run full test suite' },
      { prompt: 'Announce release' },
    ]);
    assert.deepEqual(calls[0].body.hardStops, ['Do not force push']);

    modal.close();
  });

  it('toggles reminders via POST /api/config/reminders/:id/toggle and updates UI state', async () => {
    const doc = createMockDocument();
    const state = sampleConfigData();
    const calls = [];
    const mutations = [];

    const modal = openConfigModal({
      doc,
      initialSection: 'reminders',
      fetchJson: async () => structuredClone(state),
      call: async (path, body, method = 'POST') => {
        calls.push({ method, path, body });
        if (method === 'POST' && path === '/api/config/reminders/21/toggle') {
          const r = state.reminders[0];
          const nextDone = r.doneAt == null;
          r.doneAt = nextDone ? '2026-12-08T17:00:00.000Z' : null;
          r.enabled = !nextDone;
          return { ok: true, item: { ...r }, done: nextDone, enabled: !nextDone };
        }
        throw new Error(`Unexpected: ${method} ${path}`);
      },
      onMutate: (info) => mutations.push(info),
    });

    await modal.ready;

    let toggleBtn = findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'toggle' && n.getAttribute('data-item-key') === '21',
    );
    assert.equal(collectText(toggleBtn).trim(), 'Mark done');
    assert.equal(toggleBtn.getAttribute('aria-pressed'), 'false');

    toggleBtn.click();
    await flush();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].path, '/api/config/reminders/21/toggle');
    assert.equal(mutations.length, 1);
    assert.equal(mutations[0].action, 'toggle');

    const row = findOne(modal.elements.paneBody, (n) => n.getAttribute('data-item-key') === '21');
    assert.ok(hasClass(row, 'is-done'));
    toggleBtn = findOne(row, (n) => n.getAttribute('data-action') === 'toggle');
    assert.equal(collectText(toggleBtn).trim(), 'Reopen');
    assert.equal(toggleBtn.getAttribute('aria-pressed'), 'true');

    // Toggle back to open
    toggleBtn.click();
    await flush();
    const row2 = findOne(modal.elements.paneBody, (n) => n.getAttribute('data-item-key') === '21');
    assert.equal(hasClass(row2, 'is-done'), false);

    modal.close();
  });

  it('retires playbook entries via openConfirmModal with optional reason payload', async () => {
    const doc = createMockDocument();
    const state = sampleConfigData();
    const calls = [];
    const mutations = [];

    const modal = openConfigModal({
      doc,
      initialSection: 'playbook',
      fetchJson: async () => structuredClone(state),
      call: async (path, body, method = 'POST') => {
        calls.push({ method, path, body });
        if (method === 'POST' && path === '/api/config/playbook/31/retire') {
          state.playbook[0].status = 'retired';
          if (body?.reason !== undefined) state.playbook[0].retiredReason = body.reason;
          return { ok: true, item: { ...state.playbook[0] } };
        }
        throw new Error(`Unexpected: ${method} ${path}`);
      },
      onMutate: (info) => mutations.push(info),
    });

    await modal.ready;

    findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'retire' && n.getAttribute('data-item-key') === '31',
    ).click();
    assert.equal(doc.body.childNodes.length, 2);
    const confirmBackdrop = doc.body.childNodes[1];
    const reasonEl = findOne(confirmBackdrop, (n) => n.getAttribute('name') === 'reason');
    reasonEl.value = 'Superseded by global timeout rule';
    findOne(confirmBackdrop, (n) => hasClass(n, 'confirm-modal-confirm')).click();
    await flush();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, '/api/config/playbook/31/retire');
    assert.deepEqual(calls[0].body, { reason: 'Superseded by global timeout rule' });
    assert.equal(mutations[0].action, 'retire');

    const row = findOne(modal.elements.paneBody, (n) => n.getAttribute('data-item-key') === '31');
    assert.match(collectText(row), /retired/);
    assert.equal(findOne(row, (n) => n.getAttribute('data-action') === 'retire'), null);

    modal.close();
  });

  it('supports Run retro on Loops and Projects rows and Revisions list/restore on Loops rows', async () => {
    const doc = createMockDocument();
    const state = sampleConfigData();
    state.loops[0].revision = 2;
    const revisions = [
      { id: 2, loopId: 1, revision: 2, origin: 'edit', steps: state.loops[0].steps, summary: 'Added test step', createdAt: '2026-12-10T10:00:00Z' },
      { id: 1, loopId: 1, revision: 1, origin: 'initial', steps: [{ id: 'plan', prompt: 'Draft release plan' }], summary: '', createdAt: '2026-12-09T10:00:00Z' },
    ];
    const requests = [];
    const mutations = [];
    let pollCount = 0;

    const modal = openConfigModal({
      doc,
      initialSection: 'loops',
      retroPollMs: 0,
      fetchJson: async (path, opts = {}) => {
        const method = opts.method || 'GET';
        requests.push({ method, path });
        if (path === '/api/config') return structuredClone(state);
        if (path === '/api/retros/99') {
          pollCount += 1;
          if (pollCount === 1) {
            return { retro: { id: 99, status: 'running', sessionId: 'sess-retro-99' }, idle: false };
          }
          return {
            retro: { id: 99, status: 'ready', loopId: 1, sessionId: 'sess-retro-99' },
            idle: true,
            loop: structuredClone(state.loops[0]),
            playbook: structuredClone(state.playbook),
            proposal: {
              summary: 'Tighten verification step',
              steps: [
                { id: 'plan', prompt: 'Draft release plan' },
                { id: 'test', prompt: 'Run full test suite with timeout' },
              ],
              doneWhen: 'Tag pushed and CI green',
              hardStops: ['Do not force push'],
              entries: {
                add: [{ kind: 'rule', title: 'Always pass timeout', content: 'Use --test-timeout=300000', reason: 'Prevent hangs' }],
                edit: [],
                retire: [],
              },
            },
          };
        }
        if (path === '/api/retros/100') {
          return {
            retro: { id: 100, status: 'ready', project: 'relie', sessionId: 'sess-retro-100' },
            idle: true,
            loop: null,
            playbook: structuredClone(state.playbook),
            proposal: {
              summary: 'Project retro findings',
              entries: { add: [{ kind: 'pitfall', title: 'Keep docs synced', content: 'Update README', reason: 'Stale docs' }], edit: [], retire: [] },
            },
          };
        }
        if (path === '/api/loops/1/revisions') {
          return { loop: structuredClone(state.loops[0]), revisions: structuredClone(revisions) };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      call: async (path, body, method = 'POST') => {
        requests.push({ method, path, body });
        if (method === 'POST' && path === '/api/retros') {
          if (body.loopId === 1) return { ok: true, retro: { id: 99, status: 'running' } };
          if (body.project === 'relie') return { ok: true, retro: { id: 100, status: 'running' } };
        }
        if (method === 'POST' && path === '/api/retros/99/apply') {
          state.loops[0].revision = 3;
          state.loops[0].steps = body.steps;
          state.loops[0].doneWhen = body.doneWhen;
          return { ok: true, retro: { id: 99, status: 'applied' }, loop: structuredClone(state.loops[0]) };
        }
        if (method === 'POST' && path === '/api/loops/1/restore') {
          state.loops[0].revision = 4;
          state.loops[0].steps = revisions[1].steps;
          revisions.unshift({
            id: 3,
            loopId: 1,
            revision: 4,
            origin: 'restore',
            steps: revisions[1].steps,
            summary: `Restored revision ${body.revision}`,
            createdAt: '2026-12-10T11:00:00Z',
          });
          return { ok: true, loop: structuredClone(state.loops[0]) };
        }
        throw new Error(`Unexpected call: ${method} ${path}`);
      },
      onMutate: (info) => mutations.push(info),
    });

    await modal.ready;

    // 1. Run retro on Loop #1 (polls until idle, opens RetroModal, applies changes)
    const loopRetroBtn = findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'run-retro' && n.getAttribute('data-item-key') === '1',
    );
    assert.ok(loopRetroBtn);
    loopRetroBtn.click();
    await flush();

    assert.equal(doc.body.childNodes.length, 2, 'retro modal should open over config modal');
    const retroBackdrop = doc.body.childNodes[1];
    assert.match(collectText(retroBackdrop), /Tighten verification step/);
    assert.match(collectText(retroBackdrop), /Always pass timeout/);
    findOne(retroBackdrop, (n) => hasClass(n, 'retro-primary')).click();
    await flush();

    assert.equal(doc.body.childNodes.length, 1);
    const applyCall = requests.find((r) => r.path === '/api/retros/99/apply');
    assert.ok(applyCall);
    assert.deepEqual(applyCall.body.add, [0]);
    assert.equal(modal.getData().loops[0].revision, 3);
    assert.equal(mutations.some((m) => m.action === 'retro-apply' && m.section === 'loops'), true);

    // 2. Open Revisions on Loop #1, list revisions, and restore r1
    findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'revisions' && n.getAttribute('data-item-key') === '1',
    ).click();
    await flush();

    const revRows = findAll(modal.elements.paneBody, (n) => n.getAttribute('data-revision') != null && n.tagName === 'LI');
    assert.equal(revRows.length, 2);
    const restoreR1Btn = findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'restore-revision' && n.getAttribute('data-revision') === '1',
    );
    assert.ok(restoreR1Btn);
    restoreR1Btn.click();
    await flush();

    const restoreCall = requests.find((r) => r.path === '/api/loops/1/restore');
    assert.deepEqual(restoreCall.body, { revision: 1 });
    assert.equal(modal.getData().loops[0].revision, 4);
    assert.equal(mutations.some((m) => m.action === 'restore' && m.section === 'loops'), true);

    // Back to list
    findOne(modal.elements.paneHeader, (n) => n.getAttribute('data-action') === 'back').click();
    assert.ok(findOne(modal.elements.paneBody, (n) => hasClass(n, 'config-list')));

    // 3. Switch to Projects and click Run retro -> discard
    modal.selectSection('projects');
    const projRetroBtn = findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'run-retro' && n.getAttribute('data-item-key') === 'relie',
    );
    assert.ok(projRetroBtn);
    projRetroBtn.click();
    await flush();

    assert.equal(doc.body.childNodes.length, 2);
    const projRetroBackdrop = doc.body.childNodes[1];
    assert.match(collectText(projRetroBackdrop), /Project retro findings/);
    findOne(projRetroBackdrop, (n) => hasClass(n, 'retro-discard')).click();
    await flush();
    assert.equal(doc.body.childNodes.length, 1);

    modal.close();
  });

  it('supports goal/session count inputs and reopening a past retro from the past-retros list', async () => {
    const doc = createMockDocument();
    const state = sampleConfigData();
    const requests = [];
    const pastRetros = [
      {
        id: 77,
        loopId: 1,
        title: 'Retro: release',
        status: 'ready',
        summary: 'Found missing check',
        createdAt: '2026-12-10T09:00:00Z',
      },
    ];

    const modal = openConfigModal({
      doc,
      initialSection: 'loops',
      retroPollMs: 0,
      fetchJson: async (path, opts = {}) => {
        const method = opts.method || 'GET';
        requests.push({ method, path });
        if (path === '/api/config') return structuredClone(state);
        if (path.startsWith('/api/retros?')) return { retros: structuredClone(pastRetros) };
        if (path === '/api/retros/77') {
          return {
            retro: { ...pastRetros[0], sessionId: 'sess-past-77' },
            idle: true,
            loop: structuredClone(state.loops[0]),
            playbook: structuredClone(state.playbook),
            analysis: {
              gaps: [{ summary: 'No smoke test step', evidence: ['goal:5'] }],
              bugs: [],
              interventions: [{ summary: 'Manual rerun', evidence: ['turn:2'] }],
            },
            proposal: {
              summary: 'Found missing check',
              steps: state.loops[0].steps,
              doneWhen: state.loops[0].doneWhen,
              hardStops: state.loops[0].hardStops,
              entries: { add: [], edit: [], retire: [] },
            },
          };
        }
        if (path === '/api/retros/78') {
          return {
            retro: { id: 78, loopId: 1, status: 'ready', sessionId: 'sess-new-78' },
            idle: true,
            loop: structuredClone(state.loops[0]),
            playbook: structuredClone(state.playbook),
            proposal: { summary: 'Fresh retro', entries: { add: [], edit: [], retire: [] } },
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      call: async (path, body, method = 'POST') => {
        requests.push({ method, path, body });
        if (method === 'POST' && path === '/api/retros') {
          return { ok: true, retro: { id: 78, status: 'running' } };
        }
        throw new Error(`Unexpected call: ${method} ${path}`);
      },
    });

    await modal.ready;
    await flush();

    // 1. Past-retros list is rendered and clicking Open reopens the retro modal with Gaps/Interventions
    const openRetroBtn = findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'open-retro' && n.getAttribute('data-retro-id') === '77',
    );
    assert.ok(openRetroBtn);
    openRetroBtn.click();
    await flush();

    assert.equal(doc.body.childNodes.length, 2);
    const reopenedText = collectText(doc.body.childNodes[1]);
    assert.match(reopenedText, /No smoke test step/);
    assert.match(reopenedText, /Manual rerun/);
    findOne(doc.body.childNodes[1], (n) => hasClass(n, 'retro-discard')).click();
    await flush();
    assert.equal(doc.body.childNodes.length, 1);

    // 2. Goal and session count inputs are sent on POST /api/retros
    const goalsInput = findOne(modal.elements.paneBody, (n) => n.getAttribute('data-retro-field') === 'goals');
    const sessionsInput = findOne(modal.elements.paneBody, (n) => n.getAttribute('data-retro-field') === 'maxSessions');
    assert.ok(goalsInput);
    assert.ok(sessionsInput);
    goalsInput.value = '3';
    goalsInput.dispatch('input');
    sessionsInput.value = '6';
    sessionsInput.dispatch('input');

    findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'run-retro' && n.getAttribute('data-item-key') === '1',
    ).click();
    await flush();

    const startCall = requests.find((r) => r.method === 'POST' && r.path === '/api/retros');
    assert.ok(startCall);
    assert.equal(startCall.body.goals, 3);
    assert.equal(startCall.body.maxSessions, 6);

    modal.close();
  });

  it('edits settings inline (enum select, string input, secret reveal/save/clear) and enforces read-only plans', async () => {
    const doc = createMockDocument();
    const state = sampleConfigData();
    const calls = [];

    const modal = openConfigModal({
      doc,
      initialSection: 'settings',
      fetchJson: async () => structuredClone(state),
      call: async (path, body, method = 'POST') => {
        calls.push({ method, path, body });
        const key = path.split('/').pop();
        const item = state.settings.find((s) => s.key === key);
        if (item) {
          item.value = key === 'deepseekApiKey' ? (body[key] ? 'sk-•••9999' : '') : body[key];
        }
        return { ok: true, item };
      },
    });

    await modal.ready;

    // No Add or Delete buttons in settings
    assert.equal(findOne(modal.elements.paneHeader, (n) => n.getAttribute('data-action') === 'add'), null);
    assert.equal(findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'delete'), null);

    // Change enum setting
    const permSelect = findOne(
      modal.elements.paneBody,
      (n) => n.tagName === 'SELECT' && n.getAttribute('data-setting-key') === 'permissionMode',
    );
    permSelect.value = 'plan';
    permSelect.dispatch('change');
    await flush();
    assert.deepEqual(calls[0], {
      method: 'PATCH',
      path: '/api/config/settings/permissionMode',
      body: { permissionMode: 'plan' },
    });

    // Update string setting
    const modelInput = findOne(
      modal.elements.paneBody,
      (n) => n.tagName === 'INPUT' && n.getAttribute('data-setting-key') === 'claudeModel',
    );
    modelInput.value = 'opus';
    findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'save-setting' && n.getAttribute('data-setting-key') === 'claudeModel',
    ).click();
    await flush();
    assert.deepEqual(calls[1], {
      method: 'PATCH',
      path: '/api/config/settings/claudeModel',
      body: { claudeModel: 'opus' },
    });

    // Secret reveal toggle + clear
    const secretInput = findOne(
      modal.elements.paneBody,
      (n) => n.tagName === 'INPUT' && n.getAttribute('data-setting-key') === 'deepseekApiKey',
    );
    assert.equal(secretInput.getAttribute('type'), 'password');
    const revealBtn = findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'reveal-secret',
    );
    revealBtn.click();
    assert.equal(secretInput.getAttribute('type'), 'text');

    findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'clear-setting' && n.getAttribute('data-setting-key') === 'deepseekApiKey',
    ).click();
    await flush();
    assert.deepEqual(calls[2], {
      method: 'PATCH',
      path: '/api/config/settings/deepseekApiKey',
      body: { deepseekApiKey: '' },
    });

    // Switch to plans: strictly read-only
    modal.selectSection('plans');
    assert.match(collectText(modal.elements.paneBody), /read-only/i);
    assert.match(collectText(modal.elements.paneBody), /Ship config modal/);
    assert.match(collectText(modal.elements.paneBody), /W1 · Create config routes/);
    assert.equal(findOne(modal.elements.paneHeader, (n) => n.getAttribute('data-action') === 'add'), null);
    assert.equal(findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'edit'), null);
    assert.equal(findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'delete'), null);

    modal.close();
  });

  it('integrates end-to-end with real createConfigRoutes and SQLite fixture', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-config-modal-int-'));
    const doc = createMockDocument();
    let modal = null;

    try {
      const routes = createConfigRoutes({ db, workspace });
      const client = createRoutesClient(routes);
      const mutations = [];

      modal = openConfigModal({
        doc,
        fetchJson: client.fetchJson,
        call: client.call,
        initialSection: 'loops',
        onMutate: (m) => mutations.push(m),
      });

      await modal.ready;

      // 1. Create a loop with 2 structured steps
      findOne(modal.elements.paneHeader, (n) => n.getAttribute('data-action') === 'add').click();
      findOne(modal.elements.paneBody, (n) => n.getAttribute('name') === 'name').value = 'qa-pass';
      findOne(modal.elements.paneBody, (n) => n.getAttribute('name') === 'description').value = 'Verify release';
      const addStepBtn = findOne(modal.elements.paneBody, (n) => n.getAttribute('data-step-action') === 'add');
      addStepBtn.click();
      addStepBtn.click();

      const steps = findAll(modal.elements.paneBody, (n) => hasClass(n, 'config-loop-step'));
      findOne(steps[0], (n) => n.getAttribute('data-step-field') === 'id').value = 'lint';
      findOne(steps[0], (n) => n.getAttribute('data-step-field') === 'prompt').value = 'Run linter';
      findOne(steps[1], (n) => n.getAttribute('data-step-field') === 'prompt').value = 'Run tests';

      findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'submit').click();
      await flush();

      assert.equal(modal.getData().loops.length, 1);
      assert.deepEqual(modal.getData().loops[0].steps, [
        { id: 'lint', prompt: 'Run linter' },
        { prompt: 'Run tests' },
      ]);

      // 2. Create a reminder and toggle it done
      modal.selectSection('reminders');
      findOne(modal.elements.paneHeader, (n) => n.getAttribute('data-action') === 'add').click();
      findOne(modal.elements.paneBody, (n) => n.getAttribute('name') === 'title').value = 'Deploy build';
      findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'submit').click();
      await flush();

      assert.equal(modal.getData().reminders.length, 1);
      assert.equal(modal.getData().reminders[0].enabled, true);

      findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'toggle').click();
      await flush();
      assert.equal(modal.getData().reminders[0].enabled, false);

      // 3. Create a playbook entry and retire it
      modal.selectSection('playbook');
      findOne(modal.elements.paneHeader, (n) => n.getAttribute('data-action') === 'add').click();
      findOne(modal.elements.paneBody, (n) => n.getAttribute('name') === 'title').value = 'Missing timeout';
      findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'submit').click();
      await flush();

      assert.equal(modal.getData().playbook.length, 1);
      assert.equal(modal.getData().playbook[0].status, 'active');

      findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'retire').click();
      const confirmBackdrop = doc.body.childNodes[1];
      findOne(confirmBackdrop, (n) => n.getAttribute('name') === 'reason').value = 'Cap waits at 5m';
      findOne(confirmBackdrop, (n) => hasClass(n, 'confirm-modal-confirm')).click();
      await flush();

      assert.equal(modal.getData().playbook[0].status, 'retired');
      assert.equal(modal.getData().playbook[0].retiredReason, 'Cap waits at 5m');

      // 4. Delete the playbook entry via confirm modal
      findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'delete').click();
      const delBackdrop = doc.body.childNodes[1];
      findOne(delBackdrop, (n) => hasClass(n, 'confirm-modal-confirm')).click();
      await flush();

      assert.equal(modal.getData().playbook.length, 0);
      assert.ok(mutations.length >= 6);
    } finally {
      modal?.close();
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('keeps editor/confirm open on server errors, supports checkbox editing, and falls back to fetchJson without call', async () => {
    const doc = createMockDocument();
    const state = sampleConfigData();
    const fetchCalls = [];

    const modal = openConfigModal({
      doc,
      initialSection: 'projects',
      fetchJson: async (path, opts = {}) => {
        const method = opts.method || 'GET';
        const body = opts.body ? JSON.parse(opts.body) : undefined;
        fetchCalls.push({ method, path, body });
        if (method === 'GET') return structuredClone(state);
        if (method === 'PATCH' && path === '/api/config/projects/relie') {
          if (body.name === 'boom') throw new Error('Conflict: duplicate project');
          state.projects[0] = { ...state.projects[0], ...body };
          return { ok: true, item: state.projects[0] };
        }
        if (method === 'DELETE' && path === '/api/config/loops/1') {
          throw new Error('Cannot delete loop: still attached to one or more goals');
        }
        throw new Error(`Unexpected: ${method} ${path}`);
      },
    });

    await modal.ready;

    // Edit project with server error -> stays in editor and shows error
    findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'edit' && n.getAttribute('data-item-key') === 'relie',
    ).click();
    const nameInput = findOne(modal.elements.paneBody, (n) => n.getAttribute('name') === 'name');
    const archivedBox = findOne(modal.elements.paneBody, (n) => n.getAttribute('name') === 'archived');
    nameInput.value = 'boom';
    archivedBox.checked = true;
    archivedBox.dispatch('change');
    findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'submit').click();
    await flush();

    assert.match(
      collectText(findOne(modal.elements.paneBody, (n) => hasClass(n, 'config-error'))),
      /duplicate project/i,
    );
    assert.ok(findOne(modal.elements.paneBody, (n) => hasClass(n, 'config-editor')));

    // Fix name and submit via fetchJson fallback
    nameInput.value = 'relie';
    findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'submit').click();
    await flush();

    const patchCall = fetchCalls.filter((c) => c.method === 'PATCH').at(-1);
    assert.deepEqual(patchCall.body, {
      name: 'relie',
      category: 'Work',
      tools: ['git', 'node'],
      archived: true,
    });

    // Trigger delete error on loop -> confirm modal stays open with error; closing parent closes child confirm modal
    modal.selectSection('loops');
    findOne(
      modal.elements.paneBody,
      (n) => n.getAttribute('data-action') === 'delete' && n.getAttribute('data-item-key') === '1',
    ).click();
    assert.equal(doc.body.childNodes.length, 2);
    const delBackdrop = doc.body.childNodes[1];
    findOne(delBackdrop, (n) => hasClass(n, 'confirm-modal-confirm')).click();
    await flush();

    assert.equal(doc.body.childNodes.length, 2);
    assert.match(collectText(delBackdrop), /still attached to one or more goals/i);

    modal.close();
    assert.equal(doc.body.childNodes.length, 0);
  });
});

describe('config modal: brain re-learn reuses the one Distill button', () => {
  it('adds a single "Learn from" picker; picking a goal relabels the button and posts goalId', async () => {
    const doc = createMockDocument();
    const calls = [];
    const overview = {
      items: [],
      cases: [{ id: 1, correctionText: 'nah, too shallow', category: 'steering' }],
      stats: { approved: 0, pendingCases: 1 },
      goals: [{ id: 7, title: 'Learning platform', cases: 2 }],
    };
    const modal = openConfigModal({
      doc,
      initialSection: 'brain',
      fetchJson: async (path) => (path === '/api/config/brain' ? structuredClone(overview) : sampleConfigData()),
      call: async (path, body, method = 'POST') => {
        calls.push({ method, path, body });
        if (path === '/api/config/brain') return structuredClone(overview);
        if (path === '/api/config/brain/distill') {
          return { ok: true, result: { distilledCases: 1, created: [{}], updated: [], newCases: [], reopenedCases: 1, engine: 'claude' }, ...overview };
        }
        throw new Error(`Unexpected: ${method} ${path}`);
      },
    });
    await modal.ready;
    await flush();
    await flush();

    const controls = findOne(modal.elements.paneBody, (n) => n.getAttribute('data-brain-panel') === 'controls');
    assert.ok(controls, 'brain controls render');
    const buttons = findAll(controls, (n) => n.tagName === 'BUTTON');
    assert.equal(buttons.length, 2, 'still just Distill + Refresh: no extra buttons');
    const scope = findOne(controls, (n) => n.getAttribute('data-brain-field') === 'scope');
    const options = findAll(scope, (n) => n.tagName === 'OPTION').map((o) => collectText(o).trim());
    assert.deepEqual(options, ['Inbox (1)', 'Goal #7: Learning platform (2)']);
    assert.match(collectText(findButton(controls, 'Distill Inbox')), /Distill Inbox \(1\)/);

    scope.value = '7';
    scope.dispatch('change');
    await flush();

    const btn = findButton(modal.elements.paneBody, 'Re-learn goal #7');
    assert.ok(btn, 'button relabels for the goal scope');
    btn.click();
    await flush();
    await flush();
    const distillCall = calls.find((c) => c.path === '/api/config/brain/distill');
    assert.equal(distillCall.body.goalId, 7);
    modal.close();
  });
});

describe('config modal: brain portable export and import', () => {
  it('exports brain with selected scope and downloads relie-brain-YYYY-MM-DD.json', async () => {
    const doc = createMockDocument();
    const calls = [];
    const createdNodes = [];
    const origCreateElement = doc.createElement;
    let downloadAnchor = null;
    doc.createElement = (tag) => {
      const node = origCreateElement(tag);
      createdNodes.push(node);
      if (tag.toLowerCase() === 'a') {
        downloadAnchor = node;
        node.addEventListener('click', () => {
          node._clicked = true;
        });
      }
      return node;
    };

    const origCreateObjectURL = globalThis.URL.createObjectURL;
    const origRevokeObjectURL = globalThis.URL.revokeObjectURL;
    const blobs = [];
    globalThis.URL.createObjectURL = (blob) => {
      blobs.push(blob);
      return 'blob:mock-brain-export';
    };
    globalThis.URL.revokeObjectURL = () => {};

    const overview = {
      items: [{ id: 1, title: 'Verify before claiming', kind: 'principle', status: 'approved' }],
      cases: [],
      stats: { approved: 1, pendingCases: 0 },
      goals: [],
    };
    const exportPayload = {
      schemaVersion: 2,
      exportedAt: '2026-12-14T00:00:00.000Z',
      counts: { global: 1, scoped: 1 },
      entries: [{ title: 'Verify before claiming', kind: 'principle' }],
    };

    try {
      const modal = openConfigModal({
        doc,
        initialSection: 'brain',
        fetchJson: async (path) => (path === '/api/config/brain' ? structuredClone(overview) : sampleConfigData()),
        call: async (path, body, method = 'POST') => {
          calls.push({ method, path, body });
          if (path === '/api/config/brain') return structuredClone(overview);
          if (path === '/api/config/brain/export') return structuredClone(exportPayload);
          throw new Error(`Unexpected: ${method} ${path}`);
        },
      });
      await modal.ready;
      await flush();
      await flush();

      const scopeSelect = findOne(modal.elements.paneBody, (n) => n.getAttribute('data-brain-field') === 'exportScope');
      assert.ok(scopeSelect, 'exportScope select renders');
      const scopeOptions = findAll(scopeSelect, (n) => n.tagName === 'OPTION').map((o) => ({
        value: o.value,
        label: collectText(o).trim(),
      }));
      assert.deepEqual(scopeOptions, [
        { value: 'global', label: 'Global principles' },
        { value: 'all', label: 'Everything' },
      ]);

      scopeSelect.value = 'all';
      scopeSelect.dispatch('change');
      await flush();

      const exportBtn = findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'brain-export');
      assert.ok(exportBtn, 'brain-export button renders');
      exportBtn.click();
      await flush();
      await flush();

      const exportCall = calls.find((c) => c.path === '/api/config/brain/export');
      assert.ok(exportCall, 'POST /api/config/brain/export called');
      assert.equal(exportCall.method, 'POST');
      assert.deepEqual(exportCall.body, { scope: 'all' });

      assert.equal(blobs.length, 1, 'created one Blob');
      const blobText = await blobs[0].text();
      assert.deepEqual(JSON.parse(blobText), exportPayload);

      assert.ok(downloadAnchor, 'created download anchor');
      assert.equal(downloadAnchor._clicked, true, 'triggered anchor click');
      assert.equal(downloadAnchor.getAttribute('href'), 'blob:mock-brain-export');
      const expectedDate = new Date().toISOString().slice(0, 10);
      assert.equal(downloadAnchor.getAttribute('download'), `relie-brain-${expectedDate}.json`);

      modal.close();
    } finally {
      globalThis.URL.createObjectURL = origCreateObjectURL;
      globalThis.URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('imports brain via hidden file input with dryRun:true preview then dryRun:false confirm and refresh', async () => {
    const doc = createMockDocument();
    const calls = [];
    let overviewCalls = 0;
    const overviewBefore = {
      items: [],
      cases: [],
      stats: { approved: 0, pendingCases: 0 },
      goals: [],
    };
    const overviewAfter = {
      items: [{ id: 10, title: 'Imported principle', kind: 'principle', status: 'approved' }],
      cases: [],
      stats: { approved: 1, pendingCases: 0 },
      goals: [],
    };

    const modal = openConfigModal({
      doc,
      initialSection: 'brain',
      fetchJson: async (path) => {
        if (path === '/api/config/brain') {
          overviewCalls += 1;
          return structuredClone(overviewCalls > 1 ? overviewAfter : overviewBefore);
        }
        return sampleConfigData();
      },
      call: async (path, body, method = 'POST') => {
        calls.push({ method, path, body });
        if (path === '/api/config/brain') {
          overviewCalls += 1;
          return structuredClone(overviewCalls > 1 ? overviewAfter : overviewBefore);
        }
        if (path === '/api/config/brain/import') {
          return {
            imported: 1,
            review: 1,
            skipped: 0,
            total: 2,
            preview: [
              { title: 'Imported principle', kind: 'principle', action: 'import' },
              { title: 'Scoped rule', kind: 'workflow', action: 'review' },
            ],
          };
        }
        throw new Error(`Unexpected: ${method} ${path}`);
      },
    });
    await modal.ready;
    await flush();
    await flush();

    const fileInput = findOne(modal.elements.paneBody, (n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'file');
    assert.ok(fileInput, 'hidden file input renders');
    assert.equal(fileInput.hidden, true);

    let fileInputClicked = false;
    fileInput.addEventListener('click', () => {
      fileInputClicked = true;
    });

    const importBtn = findOne(modal.elements.paneBody, (n) => n.getAttribute('data-action') === 'brain-import');
    assert.ok(importBtn, 'brain-import button renders');
    importBtn.click();
    assert.equal(fileInputClicked, true, 'clicking Import triggers hidden file input');

    const importPayload = {
      schemaVersion: 2,
      entries: [
        { title: 'Imported principle', kind: 'principle' },
        { title: 'Scoped rule', kind: 'workflow', scoped: { goalTitle: 'Goal A', loopTitle: null } },
      ],
    };
    fileInput.files = [
      {
        name: 'relie-brain-2026-12-14.json',
        text: async () => JSON.stringify(importPayload),
      },
    ];
    fileInput.dispatch('change');
    await flush();
    await flush();

    const dryRunCall = calls.find((c) => c.path === '/api/config/brain/import' && c.body?.dryRun === true);
    assert.ok(dryRunCall, 'POST /api/config/brain/import called with dryRun: true');
    assert.deepEqual(dryRunCall.body.payload, importPayload);

    const previewPanel = findOne(modal.elements.paneBody, (n) => n.getAttribute('data-brain-panel') === 'import-preview');
    assert.ok(previewPanel, 'import preview panel renders');
    const previewText = collectText(previewPanel);
    assert.match(previewText, /1 import, 1 review, 0 skip \(2 total\)/);
    assert.match(previewText, /Imported principle/);
    assert.match(previewText, /Scoped rule/);

    const confirmBtn = findOne(previewPanel, (n) => n.getAttribute('data-action') === 'brain-import-confirm');
    assert.ok(confirmBtn, 'brain-import-confirm button renders');
    confirmBtn.click();
    await flush();
    await flush();

    const confirmCall = calls.find((c) => c.path === '/api/config/brain/import' && c.body?.dryRun === false);
    assert.ok(confirmCall, 'POST /api/config/brain/import called with dryRun: false');
    assert.deepEqual(confirmCall.body.payload, importPayload);

    const previewAfter = findOne(modal.elements.paneBody, (n) => n.getAttribute('data-brain-panel') === 'import-preview');
    assert.equal(previewAfter, null, 'import preview clears after confirm');
    assert.ok(overviewCalls >= 2, 'panel refreshed /api/config/brain after confirm');
    assert.match(collectText(modal.elements.paneBody), /Imported principle/);

    modal.close();
  });

  it('renders Reopen setup action only in Settings, supports defaultAgent setting, and invokes onReopenSetup', async () => {
    const doc = createMockDocument();
    const state = {
      ...sampleConfigData(),
      settings: [
        ...sampleConfigData().settings,
        {
          key: 'defaultAgent',
          label: 'Default agent',
          kind: 'enum',
          value: 'claude',
          options: ['', 'claude', 'codex', 'agy'],
          hint: 'default coding agent',
        },
      ],
    };
    const calls = [];
    const reopenEvents = [];

    // 1. Without onReopenSetup: button is present in Settings and disabled
    const readOnlySetupModal = openConfigModal({
      doc,
      initialSection: 'settings',
      fetchJson: async () => structuredClone(state),
    });
    await readOnlySetupModal.ready;
    const disabledReopenBtn = findOne(
      readOnlySetupModal.elements.paneHeader,
      (n) => n.getAttribute('data-action') === 'reopen-setup',
    );
    assert.ok(disabledReopenBtn, 'reopen-setup button renders in Settings');
    assert.equal(disabledReopenBtn.disabled, true);
    readOnlySetupModal.selectSection('links');
    assert.equal(
      findOne(readOnlySetupModal.elements.paneHeader, (n) => n.getAttribute('data-action') === 'reopen-setup'),
      null,
      'reopen-setup button does not render outside Settings',
    );
    readOnlySetupModal.close();

    // 2. With onReopenSetup: edits defaultAgent and triggers reopen callback + closes modal
    const modal = openConfigModal({
      doc,
      initialSection: 'settings',
      fetchJson: async () => structuredClone(state),
      call: async (path, body, method = 'POST') => {
        calls.push({ method, path, body });
        if (path === '/api/config/settings/defaultAgent') {
          const item = state.settings.find((s) => s.key === 'defaultAgent');
          item.value = body.defaultAgent;
          return { ok: true, item };
        }
        return { ok: true };
      },
      onReopenSetup: (info) => {
        reopenEvents.push(info);
      },
    });
    await modal.ready;

    const agentSelect = findOne(
      modal.elements.paneBody,
      (n) => n.tagName === 'SELECT' && n.getAttribute('data-setting-key') === 'defaultAgent',
    );
    assert.ok(agentSelect, 'defaultAgent enum select renders');
    agentSelect.value = 'codex';
    agentSelect.dispatch('change');
    await flush();
    assert.deepEqual(calls[0], {
      method: 'PATCH',
      path: '/api/config/settings/defaultAgent',
      body: { defaultAgent: 'codex' },
    });

    const reopenBtn = findOne(
      modal.elements.paneHeader,
      (n) => n.getAttribute('data-action') === 'reopen-setup',
    );
    assert.ok(reopenBtn);
    assert.equal(reopenBtn.disabled, false);
    reopenBtn.click();
    await flush();

    assert.equal(reopenEvents.length, 1);
    assert.equal(reopenEvents[0].section, 'settings');
    assert.equal(modal.isClosed(), true, 'config modal closes after reopening setup');
    assert.equal(doc.body.childNodes.length, 0);
  });
});
