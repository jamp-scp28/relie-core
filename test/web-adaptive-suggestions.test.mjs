import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  ensureSuggestionSchema,
  recordSuggestionOutcome,
  relabelSuggestionOutcome,
} from '../src/infra/db/suggestions.mjs';
import { readAdaptiveSummary } from '../web/server/adaptive-routes.mjs';
import { runWeb } from '../web/server/index.mjs';
import { openAdaptiveDashboard } from '../web/public/components/adaptive-dashboard.mjs';
import { SCHEMA_SQL, SCHEMA_VERSION } from './fixtures/schema.mjs';

function createTempWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'relie-adaptive-suggestions-'));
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
    click() {
      if (this.disabled) return;
      this.dispatchEvent(new DomEvent('click'));
    }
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
      const parts = sel.match(/\[[^\]]+\]|\.[A-Za-z0-9_-]+|[A-Za-z0-9_-]+/g) || [sel];
      return parts.every((part) => {
        if (part.startsWith('.')) return this.classList.contains(part.slice(1));
        if (part.startsWith('[')) {
          const inner = part.slice(1, -1);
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
        return String(this.tagName).toLowerCase() === part.toLowerCase();
      });
    }
    querySelectorAll(sel) {
      const tokens = String(sel).trim().split(/\s+/);
      const findDesc = (root, token) => {
        const out = [];
        const visit = (n) => {
          for (const c of n.children) {
            if (c.matches(token)) out.push(c);
            visit(c);
          }
        };
        visit(root);
        return out;
      };
      let current = findDesc(this, tokens[0]);
      for (let i = 1; i < tokens.length; i += 1) {
        const next = [];
        const seen = new Set();
        for (const node of current) {
          for (const match of findDesc(node, tokens[i])) {
            if (!seen.has(match)) {
              seen.add(match);
              next.push(match);
            }
          }
        }
        current = next;
      }
      return current;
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

async function waitFor(fn, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

describe('adaptive dashboard suggestions', () => {
  it('keeps adaptive-dashboard.mjs free of Node built-ins', () => {
    const src = readFileSync('web/public/components/adaptive-dashboard.mjs', 'utf8');
    assert.doesNotMatch(src, /from\s+['"]node:/);
  });

  it('includes suggestionStats in readAdaptiveSummary with and without table', () => {
    const { dir, db } = createTempWorkspace();
    try {
      const empty = readAdaptiveSummary(db);
      assert.ok(empty.suggestionStats);
      assert.equal(empty.suggestionStats.shown, 0);
      assert.equal(empty.suggestionStats.eligible, 0);
      assert.equal(empty.suggestionStats.followRate, null);

      ensureSuggestionSchema(db);
      recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: 10,
        artifactId: 'rev-a',
        rev: 1,
        outcome: 'accepted',
        now: '2026-12-25T10:00:00.000Z',
      });
      recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: 10,
        artifactId: 'rev-a',
        rev: 2,
        outcome: 'answered_in_chat',
        now: '2026-12-25T10:01:00.000Z',
      });
      const r3 = recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: 10,
        artifactId: 'rev-a',
        rev: 3,
        outcome: 'redirect',
        now: '2026-12-25T10:02:00.000Z',
      });
      recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: 10,
        artifactId: 'rev-a',
        rev: 4,
        outcome: 'changed_mind',
        now: '2026-12-25T10:03:00.000Z',
      });

      const before = readAdaptiveSummary(db).suggestionStats;
      assert.equal(before.shown, 4);
      assert.equal(before.neutral, 1);
      assert.equal(before.eligible, 3);
      assert.equal(before.followed, 2);
      assert.equal(before.followRate, 2 / 3);

      // Manual relabel overrides rule classification and excludes neutral from denominator.
      relabelSuggestionOutcome(db, r3.id, 'changed_mind');
      const after = readAdaptiveSummary(db).suggestionStats;
      assert.equal(after.neutral, 2);
      assert.equal(after.eligible, 2);
      assert.equal(after.followed, 2);
      assert.equal(after.relabeled, 1);
      assert.equal(after.followRate, 1);
    } finally {
      try { db.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exposes last 20 outcomes in overview and validates POST /api/adaptive/suggestions/:id/relabel', async () => {
    const { dir, db } = createTempWorkspace();
    let server = null;
    try {
      server = await runWeb({
        db,
        workspace: dir,
        api: { listApprovals: async () => [] },
        port: 0,
        pollMs: 60_000,
      });

      // Missing table -> 404 without creating spurious rows or crashing.
      const missingTable = await apiFetch(server.url, server.token, '/api/adaptive/suggestions/1/relabel', {
        method: 'POST',
        body: { relabel: 'accepted' },
      });
      assert.equal(missingTable.status, 404);

      ensureSuggestionSchema(db);
      const created = [];
      for (let i = 1; i <= 25; i += 1) {
        const outcome = i % 3 === 0 ? 'redirect' : i % 2 === 0 ? 'accepted' : 'other_choice';
        created.push(recordSuggestionOutcome(db, {
          sessionId: `sess-${i}`,
          goalId: 173,
          artifactId: `plan-${i}`,
          rev: 1,
          outcome,
          option: `opt-${i}`,
          now: `2026-12-25T10:${String(i).padStart(2, '0')}:00.000Z`,
        }));
      }

      const overview = await apiFetch(server.url, server.token, '/api/adaptive/overview');
      assert.equal(overview.status, 200);
      assert.ok(overview.json.suggestions);
      assert.equal(overview.json.suggestions.outcomes.length, 20);
      assert.equal(overview.json.suggestions.outcomes[0].sessionId, 'sess-25');
      assert.equal(overview.json.suggestions.outcomes[19].sessionId, 'sess-6');
      assert.equal(overview.json.suggestions.stats.shown, 25);

      const target = created[23]; // sess-24, redirect
      assert.equal(target.outcome, 'redirect');

      // Validation checks
      assert.equal(
        (await apiFetch(server.url, server.token, '/api/adaptive/suggestions/0/relabel', {
          method: 'POST',
          body: { relabel: 'accepted' },
        })).status,
        400,
      );
      assert.equal(
        (await apiFetch(server.url, server.token, '/api/adaptive/suggestions/abc/relabel', {
          method: 'POST',
          body: { relabel: 'accepted' },
        })).status,
        400,
      );
      assert.equal(
        (await apiFetch(server.url, server.token, `/api/adaptive/suggestions/${target.id}/relabel`, {
          method: 'POST',
          body: {},
        })).status,
        400,
      );
      assert.equal(
        (await apiFetch(server.url, server.token, `/api/adaptive/suggestions/${target.id}/relabel`, {
          method: 'POST',
          body: { relabel: 'bogus_value' },
        })).status,
        400,
      );
      assert.equal(
        (await apiFetch(server.url, server.token, `/api/adaptive/suggestions/${target.id}/relabel`, {
          method: 'POST',
          body: { relabel: 123 },
        })).status,
        400,
      );
      assert.equal(
        (await apiFetch(server.url, server.token, '/api/adaptive/suggestions/99999/relabel', {
          method: 'POST',
          body: { relabel: 'accepted' },
        })).status,
        404,
      );

      // Valid relabel to changed_mind
      const relabeled = await apiFetch(server.url, server.token, `/api/adaptive/suggestions/${target.id}/relabel`, {
        method: 'POST',
        body: { relabel: 'changed_mind' },
      });
      assert.equal(relabeled.status, 200);
      assert.equal(relabeled.json.ok, true);
      assert.equal(relabeled.json.outcome.relabel, 'changed_mind');
      assert.equal(relabeled.json.outcome.effectiveOutcome, 'changed_mind');
      assert.equal(relabeled.json.stats.neutral, 1);
      assert.equal(relabeled.json.stats.eligible, 24);
      assert.equal(relabeled.json.stats.relabeled, 1);

      // Clearing relabel with null restores original rule outcome.
      const cleared = await apiFetch(server.url, server.token, `/api/adaptive/suggestions/${target.id}/relabel`, {
        method: 'POST',
        body: { relabel: null },
      });
      assert.equal(cleared.status, 200);
      assert.equal(cleared.json.outcome.relabel, null);
      assert.equal(cleared.json.outcome.effectiveOutcome, 'redirect');
      assert.equal(cleared.json.stats.neutral, 0);
      assert.equal(cleared.json.stats.eligible, 25);
      assert.equal(cleared.json.stats.relabeled, 0);
    } finally {
      await server?.close?.();
      try { db.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders Suggestions panel with follow rate, last 20 rows, and one-click relabel buttons', async () => {
    const { dir, db } = createTempWorkspace();
    const { doc } = createMinimalDom();
    const prevDoc = globalThis.document;
    globalThis.document = doc;
    let server = null;
    let modal = null;
    try {
      ensureSuggestionSchema(db);
      recordSuggestionOutcome(db, {
        sessionId: 'sess-alpha',
        goalId: 173,
        artifactId: 'review-1',
        rev: 1,
        outcome: 'accepted',
        now: '2026-12-25T10:00:00.000Z',
      });
      const redirectRow = recordSuggestionOutcome(db, {
        sessionId: 'sess-beta',
        goalId: 173,
        artifactId: 'review-2',
        rev: 2,
        outcome: 'redirect',
        now: '2026-12-25T10:05:00.000Z',
      });

      server = await runWeb({
        db,
        workspace: dir,
        api: { listApprovals: async () => [] },
        port: 0,
        pollMs: 60_000,
      });

      const fetchJson = async (path, opts = {}) => {
        const res = await fetch(`${server.url}${path}`, {
          ...opts,
          headers: {
            cookie: `relie_token=${server.token}`,
            ...(opts.body ? { 'content-type': 'application/json' } : {}),
            ...(opts.headers ?? {}),
          },
        });
        return res.json();
      };

      modal = openAdaptiveDashboard({
        fetchJson,
        call: (p, b, m) => fetchJson(p, { method: m, body: JSON.stringify(b ?? {}) }),
        doc,
      });

      await waitFor(() => Boolean(doc.body.querySelector('[data-section="suggestions"]')));
      const panel = () => doc.body.querySelector('[data-section="suggestions"]');
      assert.match(panel().querySelector('h3').textContent, /Suggestions/);
      assert.match(panel().querySelector('[data-role="suggestion-follow-rate"]').textContent, /50%/);
      assert.equal(panel().querySelectorAll('tbody tr').length, 2);

      // Click changed_mind relabel button on the redirect row.
      const rowEl = () => panel().querySelector(`tr[data-outcome-id="${redirectRow.id}"]`);
      const cmBtn = rowEl().querySelector('button[data-relabel="changed_mind"]');
      const accBtn = rowEl().querySelector('button[data-relabel="accepted"]');
      const redBtn = rowEl().querySelector('button[data-relabel="redirect"]');
      assert.ok(accBtn && redBtn && cmBtn, 'expected accepted, redirect, and changed_mind buttons');

      cmBtn.click();
      await waitFor(() => {
        const r = rowEl();
        return r && r.querySelector('[data-role="effective-outcome"]')?.textContent === 'changed_mind';
      });

      // Follow rate recalculates from 1/2 (50%) to 1/1 (100%) with 1 neutral.
      assert.match(panel().querySelector('[data-role="suggestion-follow-rate"]').textContent, /100%/);
      assert.match(panel().querySelector('[data-role="suggestion-follow-rate"]').textContent, /1 neutral/);
      assert.match(rowEl().textContent, /was redirect/);
      assert.equal(rowEl().querySelector('button[data-relabel="changed_mind"]').getAttribute('aria-pressed'), 'true');
      assert.equal(rowEl().querySelector('button[data-relabel="changed_mind"]').disabled, true);

      // Switch relabel to accepted -> eligible becomes 2, followed becomes 2, follow rate stays 100%.
      rowEl().querySelector('button[data-relabel="accepted"]').click();
      await waitFor(() => {
        const r = rowEl();
        return r && r.querySelector('[data-role="effective-outcome"]')?.textContent === 'accepted';
      });
      assert.match(panel().querySelector('[data-role="suggestion-follow-rate"]').textContent, /100%/);
      assert.match(panel().querySelector('[data-role="suggestion-follow-rate"]').textContent, /2\/2 eligible/);

      // Persisted in DB
      const persisted = modal.getOverview().suggestions.outcomes.find((o) => o.id === redirectRow.id);
      assert.equal(persisted.relabel, 'accepted');
      assert.equal(persisted.effectiveOutcome, 'accepted');

      // Switch relabel to redirect -> back to 1/2 (50%).
      rowEl().querySelector('button[data-relabel="redirect"]').click();
      await waitFor(() => {
        const r = rowEl();
        return r && r.querySelector('[data-role="effective-outcome"]')?.textContent === 'redirect';
      });
      assert.match(panel().querySelector('[data-role="suggestion-follow-rate"]').textContent, /50%/);
    } finally {
      modal?.close?.();
      await server?.close?.();
      try { db.close(); } catch { /* ignore */ }
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shows empty state and caps rendered rows to 20', async () => {
    const { dir, db } = createTempWorkspace();
    const { doc } = createMinimalDom();
    const prevDoc = globalThis.document;
    globalThis.document = doc;
    let server = null;
    let modal = null;
    try {
      server = await runWeb({
        db,
        workspace: dir,
        api: { listApprovals: async () => [] },
        port: 0,
        pollMs: 60_000,
      });

      const fetchJson = async (path, opts = {}) => {
        const res = await fetch(`${server.url}${path}`, {
          ...opts,
          headers: {
            cookie: `relie_token=${server.token}`,
            ...(opts.body ? { 'content-type': 'application/json' } : {}),
            ...(opts.headers ?? {}),
          },
        });
        return res.json();
      };

      modal = openAdaptiveDashboard({
        fetchJson,
        call: (p, b, m) => fetchJson(p, { method: m, body: JSON.stringify(b ?? {}) }),
        doc,
      });

      await waitFor(() => Boolean(doc.body.querySelector('[data-section="suggestions"]')));
      let panel = doc.body.querySelector('[data-section="suggestions"]');
      assert.match(panel.querySelector('[data-role="suggestion-follow-rate"]').textContent, /—/);
      assert.match(panel.textContent, /No suggestion outcomes recorded yet/);

      // Seed 24 outcomes and refresh modal -> only latest 20 rendered.
      ensureSuggestionSchema(db);
      for (let i = 1; i <= 24; i += 1) {
        recordSuggestionOutcome(db, {
          sessionId: `cap-${i}`,
          artifactId: `rev-${i}`,
          rev: 1,
          outcome: i % 2 === 0 ? 'accepted' : 'redirect',
          now: `2026-12-25T11:${String(i).padStart(2, '0')}:00.000Z`,
        });
      }
      await modal.refresh();
      panel = doc.body.querySelector('[data-section="suggestions"]');
      const rows = panel.querySelectorAll('tbody tr');
      assert.equal(rows.length, 20);
      assert.match(rows[0].textContent, /cap-24/);
      assert.match(rows[19].textContent, /cap-5/);
      assert.match(panel.querySelector('[data-role="suggestion-follow-rate"]').textContent, /50%/);
    } finally {
      modal?.close?.();
      await server?.close?.();
      try { db.close(); } catch { /* ignore */ }
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
