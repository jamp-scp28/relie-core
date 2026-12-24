import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  chooseRoute,
  recordAttempt,
  setAdaptivePolicy,
} from '../src/app/adaptive-brain.mjs';
import { createAgentSupervisor } from '../src/app/agent-supervisor.mjs';
import { checkpointTask } from '../src/app/recovery.mjs';
import { createBatchRecord, getBatch, insertBatchTask } from '../src/infra/db/batches.mjs';
import { ensureUsageSchema, setPersistedCooldown, upsertReadiness, upsertUsageWindow } from '../src/infra/db/usage.mjs';
import { writeProviderSecrets } from '../src/infra/settings.mjs';
import { SCHEMA_SQL, SCHEMA_VERSION } from './fixtures/schema.mjs';
import { runWeb } from '../web/server/index.mjs';
import { sessionRow } from '../web/public/components/study/sessions.mjs';
import { openAdaptiveDashboard } from '../web/public/components/adaptive-dashboard.mjs';
import { createApp } from '../web/public/main.mjs';
import { createStore } from '../web/public/lib/store.mjs';
import { assertNoNode } from './fixtures/dom-assert.mjs';

function createTempWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'relie-adaptive-web-'));
  const dbPath = join(dir, 'relie.db');
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA_SQL);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return { dir, dbPath, db };
}

function createMinimalDom() {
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
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    stopPropagation() { this.cancelBubble = true; }
  }
  class Node {
    constructor(nodeType, tagName = null) {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.nodeName = tagName;
      this.childNodes = [];
      this.parentNode = null;
      this.attributes = Object.create(null);
      this.dataset = {};
      this.listeners = Object.create(null);
      this.className = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.innerHTML = '';
      this.style = {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; },
        getPropertyValue(k) { return this[k] ?? ''; },
      };
    }
    get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
    get textContent() {
      if (this.nodeType === 3) return String(this.nodeValue ?? '');
      if (this.innerHTML) return this.innerHTML;
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.nodeValue = String(v ?? '');
      if (this.nodeType === 1) {
        this.childNodes = [];
        if (this.nodeValue) this.appendChild(doc.createTextNode(this.nodeValue));
      }
    }
    appendChild(c) {
      if (c.nodeType === 11) {
        for (const ch of [...c.childNodes]) this.appendChild(ch);
        return c;
      }
      if (c.parentNode) c.parentNode.removeChild(c);
      c.parentNode = this;
      this.childNodes.push(c);
      return c;
    }
    removeChild(c) {
      const i = this.childNodes.indexOf(c);
      if (i >= 0) { this.childNodes.splice(i, 1); c.parentNode = null; }
      return c;
    }
    remove() { this.parentNode?.removeChild(this); }
    replaceChildren(...nodes) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    setAttribute(k, v) {
      const s = String(v);
      this.attributes[k] = s;
      if (k === 'class') this.className = s;
      if (k === 'disabled') this.disabled = true;
      if (k === 'hidden') this.hidden = true;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = s;
      }
    }
    setAttributeNS(_ns, k, v) { this.setAttribute(k, v); }
    getAttribute(k) { return k === 'class' ? (this.className || null) : (this.attributes[k] ?? null); }
    removeAttribute(k) {
      delete this.attributes[k];
      if (k === 'disabled') this.disabled = false;
      if (k === 'hidden') this.hidden = false;
    }
    hasAttribute(k) { return k in this.attributes; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener(type, fn) {
      const arr = this.listeners[type];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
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
    click() { this.dispatchEvent(new DomEvent('click')); }
    get classList() {
      const self = this;
      const tokens = () => self.className.split(/\s+/).filter(Boolean);
      return {
        contains: (c) => tokens().includes(c),
        add: (...cs) => { self.className = [...new Set([...tokens(), ...cs])].join(' '); },
        remove: (...cs) => { self.className = tokens().filter((t) => !cs.includes(t)).join(' '); },
        toggle: (c, f) => {
          const next = f === undefined ? !tokens().includes(c) : Boolean(f);
          if (next) self.classList.add(c); else self.classList.remove(c);
          return next;
        },
      };
    }
    matches(sel) {
      if (this.nodeType !== 1) return false;
      if (sel.startsWith('.')) return sel.slice(1).split('.').every((c) => this.classList.contains(c));
      if (sel.startsWith('[')) {
        const inner = sel.slice(1, -1);
        const eq = inner.indexOf('=');
        if (eq < 0) return this.hasAttribute(inner);
        const key = inner.slice(0, eq);
        const val = inner.slice(eq + 1).replace(/^['"]|['"]$/g, '');
        if (key.startsWith('data-')) {
          const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          if (String(this.dataset?.[camel] ?? '') === val) return true;
        }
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
      const out = [];
      const visit = (n) => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c);
          visit(c);
        }
      };
      visit(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
    contains(target) {
      let cur = target;
      while (cur) { if (cur === this) return true; cur = cur.parentNode; }
      return false;
    }
    focus() { doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = null; }
  }
  const doc = {
    body: new Node(1, 'BODY'),
    documentElement: new Node(1, 'HTML'),
    activeElement: null,
    hidden: false,
    createElement: (tag) => new Node(1, String(tag).toUpperCase()),
    createElementNS: (_ns, tag) => new Node(1, String(tag).toUpperCase()),
    createTextNode: (t) => { const n = new Node(3, '#text'); n.nodeValue = String(t); return n; },
    createDocumentFragment: () => new Node(11, '#fragment'),
    addEventListener() {},
    removeEventListener() {},
  };
  return { doc, Node };
}

async function apiFetch(baseUrl, token, path, { method = 'GET', body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      cookie: `relie_token=${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json();
  return { status: res.status, json };
}

describe('adaptive web routes, dashboard UI, and sessionRow', () => {
  it('serves overview, policy updates, usage scopes, cooldown clearing, decision explanations, agents, checkpoints, and keeps secrets out', async () => {
    const { dir, db } = createTempWorkspace();
    let server = null;
    try {
      // Write encrypted provider secret and verify it never leaks through adaptive routes.
      writeProviderSecrets(dir, { anthropicApiKey: 'sk-ant-SUPER-SECRET-VALUE-999' });

      // Seed usage windows: subscription vs context separately + cooldown + readiness.
      ensureUsageSchema(db);
      const nowSec = Math.floor(Date.now() / 1000);
      upsertUsageWindow(db, {
        engine: 'agy',
        accountId: 'default',
        pool: 'gemini',
        win: '5h',
        scope: 'subscription',
        remaining: 0.02,
        status: 'low',
        updatedAt: nowSec,
      });
      upsertUsageWindow(db, {
        engine: 'claude',
        accountId: 'default',
        pool: 'default',
        win: 'context',
        scope: 'context',
        remaining: 0.64,
        status: 'ok',
        updatedAt: nowSec,
      });
      setPersistedCooldown(db, {
        engine: 'agy',
        pool: 'gemini',
        durationMs: 600_000,
        reason: 'rate_limit',
        nowMs: Date.now(),
      });
      upsertReadiness(db, {
        engine: 'claude',
        status: 'ready',
        ready: true,
        summary: 'ok',
      });

      // Seed adaptive attempt + routing decision.
      setAdaptivePolicy(db, { enabled: true, budget: { maxCostUsd: 2.5 } });
      recordAttempt(db, {
        attemptId: 'att-web-1',
        role: 'execute',
        difficulty: 'medium',
        engine: 'claude',
        model: 'sonnet',
        effort: 'medium',
        outcome: 'accepted',
        accepted: true,
        durationMs: 1200,
        costUsd: 0.04,
      });
      const decision = chooseRoute(db, {
        task: { taskId: 't-web', role: 'execute', difficulty: 'medium', title: 'Wire web route' },
      });

      // Seed checkpoint.
      const batchId = createBatchRecord(db, { title: 'Web batch', repoRoot: dir, baseBranch: 'main' });
      insertBatchTask(db, { batchId, title: 'Task 1', prompt: 'Do work' });
      const taskId = getBatch(db, batchId).tasks[0].id;
      checkpointTask(db, {
        batchId,
        taskId,
        reason: 'quota_exhausted',
        gitState: { worktreePath: dir, branch: 'feat/web', head: 'abc123', dirtyPaths: ['a.mjs'] },
        actions: [{ id: 'act-1', kind: 'push', status: 'uncertain', description: 'push branch' }],
      });

      // Seed supervisor agent hierarchy.
      const supervisor = createAgentSupervisor({ limits: { maxDepth: 3, maxConcurrency: 4 } });
      const { agent: parent } = supervisor.registerAgent({
        role: 'lead',
        title: 'Lead Agent',
        engine: 'claude',
        model: 'sonnet',
        effort: 'medium',
        prompt: 'Coordinate',
      });
      const { agent: child } = supervisor.registerAgent({
        parentId: parent.id,
        role: 'reviewer',
        title: 'Review Agent',
        engine: 'claude',
        model: 'sonnet',
        effort: 'low',
        prompt: 'Review changes',
      });

      server = await runWeb({
        db,
        workspace: dir,
        supervisor,
        api: { listApprovals: async () => [], stopSession: async (id) => ({ stopped: id }) },
        port: 0,
        pollMs: 60_000,
      });

      // 1. Snapshot includes lightweight adaptive summary.
      const snap = await apiFetch(server.url, server.token, '/api/snapshot');
      assert.equal(snap.status, 200);
      assert.equal(snap.json.adaptive.enabled, true);
      assert.equal(snap.json.adaptive.activeCooldowns, 1);
      assert.equal(snap.json.adaptive.waitingCheckpoints, 1);
      assert.equal(snap.json.adaptive.activeAgents, 2);

      // 2. Overview returns separated subscription/context windows, posteriors, decisions, agents, checkpoints.
      const ov = await apiFetch(server.url, server.token, '/api/adaptive/overview');
      assert.equal(ov.status, 200);
      assert.equal(ov.json.quota.reserveThreshold, 0.05);
      assert.equal(ov.json.quota.staleQuotaMs, 1_800_000);
      assert.equal(ov.json.quota.subscription.length, 1);
      assert.equal(ov.json.quota.subscription[0].belowReserve, true);
      assert.equal(ov.json.quota.context.length, 1);
      assert.equal(ov.json.totalAttempts, 1);
      assert.equal(ov.json.agents.source, 'supervisor');
      assert.equal(ov.json.agents.total, 2);
      assert.equal(ov.json.checkpoints.checkpoints.length, 1);
      assert.equal(ov.json.checkpoints.checkpoints[0].uncertainCount, 1);

      // Secret boundary: secret value must never appear anywhere in payload.
      assert.equal(JSON.stringify(ov.json).includes('SUPER-SECRET-VALUE-999'), false);

      // 3. Decision explanation lookup.
      const decRes = await apiFetch(server.url, server.token, `/api/adaptive/decisions/${encodeURIComponent(decision.decisionId)}`);
      assert.equal(decRes.status, 200);
      assert.equal(decRes.json.decisionId, decision.decisionId);
      assert.ok(decRes.json.text.length > 0);

      // 4. Policy update (disable + budget update).
      const patchRes = await apiFetch(server.url, server.token, '/api/adaptive/policy', {
        method: 'PATCH',
        body: { enabled: false, budget: { maxCostUsd: 0.75, maxTokens: 5000 } },
      });
      assert.equal(patchRes.status, 200);
      assert.equal(patchRes.json.policy.enabled, false);
      assert.equal(patchRes.json.policy.budget.maxCostUsd, 0.75);
      assert.equal(patchRes.json.policy.budget.maxTokens, 5000);

      // 5. Invalid effort rejected with 400; valid next-turn effort accepted.
      const badEffort = await apiFetch(server.url, server.token, `/api/adaptive/agents/${encodeURIComponent(child.id)}/effort`, {
        method: 'POST',
        body: { engine: 'deepseek', effort: 'xhigh' },
      });
      assert.equal(badEffort.status, 400);

      const goodEffort = await apiFetch(server.url, server.token, `/api/adaptive/agents/${encodeURIComponent(child.id)}/effort`, {
        method: 'POST',
        body: { engine: 'claude', effort: 'high' },
      });
      assert.equal(goodEffort.status, 200);
      assert.equal(goodEffort.json.nextTurn.effort, 'high');

      // 6. Manual reassign.
      const reassign = await apiFetch(server.url, server.token, `/api/adaptive/agents/${encodeURIComponent(child.id)}/reassign`, {
        method: 'POST',
        body: { engine: 'claude', model: 'opus', effort: 'high' },
      });
      assert.equal(reassign.status, 200);
      assert.equal(reassign.json.nextTurn.model, 'opus');

      // 7. Cascading cancel stops both parent and child.
      const cancelRes = await apiFetch(server.url, server.token, `/api/adaptive/agents/${encodeURIComponent(parent.id)}/cancel`, {
        method: 'POST',
        body: { reason: 'operator stop' },
      });
      assert.equal(cancelRes.status, 200);
      assert.equal(supervisor.getAgent(parent.id).status, 'cancelled');
      assert.equal(supervisor.getAgent(child.id).status, 'cancelled');

      // 8. Clear cooldown.
      const clearRes = await apiFetch(server.url, server.token, '/api/adaptive/cooldowns/clear', {
        method: 'POST',
        body: { engine: 'agy', pool: 'gemini' },
      });
      assert.equal(clearRes.status, 200);
      assert.equal(clearRes.json.cooldowns.length, 0);

      // 9. Reconcile uncertain checkpoint action.
      const cpId = ov.json.checkpoints.checkpoints[0].id;
      const recRes = await apiFetch(server.url, server.token, `/api/adaptive/checkpoints/${cpId}/reconcile`, {
        method: 'POST',
        body: { actionId: 'act-1', decision: 'confirmed_not_applied', note: 'verified remote missing' },
      });
      assert.equal(recRes.status, 200);
      assert.equal(recRes.json.checkpoint.actions[0].status, 'reconciled_not_applied');
    } finally {
      await server?.close?.();
      try { db.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders adaptive route metadata in sessionRow and stays backward compatible', () => {
    const { doc } = createMinimalDom();
    const prevDoc = globalThis.document;
    globalThis.document = doc;
    try {
      const K = { stateColor: () => '#38bdf8' };
      const plain = sessionRow({
        session: { id: 's1', status: 'idle', origin: 'user' },
        title: 'Plain session',
        label: 'Idle',
        state: 'idle',
        live: false,
        link: '#1',
        project: 'demo',
        time: Date.now() - 5000,
      }, false, K, () => {});
      assertNoNode(plain.querySelector('.sg-adaptive-badge'));
      assert.equal(plain.classList.contains('is-child'), false);

      const adaptive = sessionRow({
        session: {
          id: 's2',
          parentId: 's1',
          origin: 'delegate',
          role: 'reviewer',
          engine: 'claude',
          model: 'sonnet',
          effort: 'high',
          status: 'running',
        },
        title: 'Child review',
        label: 'Running',
        state: 'running',
        live: true,
        link: '#1',
        project: 'demo',
        time: Date.now() - 1000,
      }, true, K, () => {});
      const badge = adaptive.querySelector('.sg-adaptive-badge');
      assert.ok(badge);
      assert.match(badge.textContent, /reviewer/);
      assert.match(badge.textContent, /claude:sonnet/);
      assert.match(badge.textContent, /high/);
      assert.equal(adaptive.classList.contains('is-child'), true);
      assert.equal(adaptive.dataset.parentId, 's1');
      assert.equal(adaptive.dataset.engine, 'claude');
      assert.equal(adaptive.dataset.effort, 'high');
    } finally {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  });

  it('wires createApp to open the interactive adaptive dashboard modal against live HTTP endpoints', async () => {
    const { dir, db } = createTempWorkspace();
    const { doc } = createMinimalDom();
    const prevDoc = globalThis.document;
    globalThis.document = doc;
    let server = null;
    let destroyApp = null;
    try {
      setAdaptivePolicy(db, { enabled: true });
      server = await runWeb({
        db,
        workspace: dir,
        api: { listApprovals: async () => [] },
        port: 0,
        pollMs: 60_000,
      });

      const root = doc.createElement('div');
      doc.body.appendChild(root);
      const store = createStore();
      const origFetch = globalThis.fetch;
      store.fetchJson = async (path, opts = {}) => {
        const res = await origFetch(`${server.url}${path}`, {
          ...opts,
          headers: {
            cookie: `relie_token=${server.token}`,
            ...(opts.body ? { 'content-type': 'application/json' } : {}),
            ...(opts.headers ?? {}),
          },
        });
        return res.json();
      };
      store.connect = () => {};
      store.disconnect = () => {};

      const win = {
        location: { href: `${server.url}/`, origin: server.url, search: '', hash: '' },
        localStorage: { getItem: () => null, setItem() {} },
        history: { replaceState() {} },
        addEventListener() {},
        removeEventListener() {},
      };

      destroyApp = createApp({ root, store, doc, win });
      await new Promise((r) => setTimeout(r, 40));

      const btn = root.querySelector('[data-key="adaptive-dashboard"]');
      assert.ok(btn, 'Adaptive Brain dashboard button should be rendered in Study left rail');
      btn.click();
      await new Promise((r) => setTimeout(r, 80));

      const dashboard = root.querySelector('.adaptive-dashboard');
      assert.ok(dashboard, 'Adaptive dashboard should mount inside the Study sheet');

      const toggleBtn = dashboard.querySelector('[data-action="toggle-adaptive"]');
      assert.ok(toggleBtn);
      assert.match(toggleBtn.textContent, /Disable Adaptive Routing/);
      toggleBtn.click();
      await new Promise((r) => setTimeout(r, 80));

      const after = await apiFetch(server.url, server.token, '/api/adaptive/policy');
      assert.equal(after.json.policy.enabled, false);

      // Smoke check standalone openAdaptiveDashboard helper too.
      const standalone = openAdaptiveDashboard({
        fetchJson: store.fetchJson,
        call: (p, b, m) => store.fetchJson(p, { method: m, body: JSON.stringify(b ?? {}) }),
        doc,
      });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(standalone.getOverview().policy.enabled, false);
      standalone.close();
    } finally {
      destroyApp?.();
      await server?.close?.();
      try { db.close(); } catch { /* ignore */ }
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
