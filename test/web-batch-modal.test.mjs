import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';

const MODAL_PATH = new URL('../web/public/components/modal.mjs', import.meta.url);
if (!existsSync(MODAL_PATH)) {
  const stubSource = `
    import { h } from '../lib/h.mjs';
    export function openModal({
      title = '', category = '', subtitle = '', body = null, actions = null,
      onClose = null, container = null, doc = globalThis.document,
    } = {}) {
      const categoryEl = h('span', { class: 'modal-category' }, category ?? '');
      const titleEl = h('h3', { class: 'modal-title' }, title ?? '');
      const subtitleEl = h('span', { class: 'modal-subtitle' }, subtitle ?? '');
      const bodyEl = h('div', { class: 'modal-body' });
      const actionsEl = h('div', { class: 'modal-actions' });
      const header = h('div', { class: 'modal-header' }, h('div', { class: 'modal-header-text' }, categoryEl, titleEl, subtitleEl));
      const dialog = h('div', { class: 'modal-dialog', role: 'dialog', 'aria-modal': 'true' }, header, bodyEl, actionsEl);
      const backdrop = h('div', { class: 'modal-backdrop', role: 'presentation' }, dialog);
      const toNodes = (c) => c == null || c === false ? [] : Array.isArray(c) ? c.flatMap(toNodes) : (typeof c === 'object' && typeof c.nodeType === 'number') ? [c] : [doc.createTextNode(String(c))];
      const setCategory = (v) => categoryEl.replaceChildren(...toNodes(v ?? ''));
      const setTitle = (v) => titleEl.replaceChildren(...toNodes(v ?? ''));
      const setSubtitle = (v) => subtitleEl.replaceChildren(...toNodes(v ?? ''));
      const setBody = (v) => bodyEl.replaceChildren(...toNodes(v));
      const setActions = (list) => {
        const arr = list == null ? [] : Array.isArray(list) ? list : [list];
        const btns = arr.filter(Boolean).map((a) => typeof a === 'object' && typeof a.nodeType === 'number'
          ? a
          : h('button', {
              type: 'button',
              class: ['btn', a.variant === 'primary' ? 'btn-primary' : a.variant === 'danger' ? 'btn-danger' : ''],
              disabled: Boolean(a.disabled),
              onClick: a.onClick,
            }, a.label ?? ''));
        actionsEl.replaceChildren(...btns);
      };
      setBody(body);
      setActions(actions);
      const target = container ?? doc.body ?? null;
      target?.appendChild?.(backdrop);
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        backdrop.remove?.();
        onClose?.();
      };
      return { el: backdrop, backdrop, dialog, header, bodyEl, actionsEl, close, isClosed: () => closed, setCategory, setTitle, setSubtitle, setBody, setActions };
    }
  `;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './modal.mjs' && context.parentURL?.endsWith('/batch-modal.mjs')) {
        return { url: MODAL_PATH.href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === MODAL_PATH.href) {
        return { format: 'module', source: stubSource, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

const {
  batchBadgeInfo,
  buildBatchManifest,
  buildLaunchPayload,
  describeRepoTarget,
  formatDiffLineClass,
  groupTasksByWave,
  isPushGate,
  normalizeModelsCatalog,
  openBatchModal,
  openGateModal,
  resolveTaskEngineModel,
  taskBadgeInfo,
} = await import('../web/public/components/batch-modal.mjs');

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
      this.disabled = false;
      this.hidden = false;
      this.autofocus = false;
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

function hasClass(node, cls) {
  return String(node?.className ?? '').split(/\s+/).includes(cls);
}

function findButton(root, labelText) {
  return findAll(
    root,
    (n) => n.tagName === 'BUTTON' && collectText(n).replace(/\s+/g, ' ').trim().includes(labelText),
  )[0] ?? null;
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

describe('batch-modal pure helpers', () => {
  it('computes Aether-aligned batch and task badges', () => {
    assert.deepEqual(batchBadgeInfo({ status: 'draft' }, { isPlan: true }), {
      kind: 'batch_approval',
      tone: 'approval',
      label: 'Approve Batch',
      category: 'Human Approval Gate',
    });
    assert.equal(batchBadgeInfo({ status: 'merged' }).label, 'Merged ✓');
    assert.equal(batchBadgeInfo({ status: 'merged' }).tone, 'approved');
    assert.equal(
      batchBadgeInfo({ status: 'running', tasks: [{ status: 'done' }, { status: 'running' }] }).label,
      'Running • 50%',
    );
    assert.equal(batchBadgeInfo({ status: 'conflict' }).tone, 'failed');
    assert.equal(taskBadgeInfo({ status: 'done' }).label, '100% ✓');
    assert.equal(taskBadgeInfo({ status: 'running' }).tone, 'running');
    assert.equal(taskBadgeInfo({ status: 'planned' }, { isPlan: true }).label, 'Planned');
  });

  it('groups tasks by wave ascending and builds manifest + launch payload', () => {
    const tasks = [
      { proposalId: 20, wave: 2, title: 'Wire UI', expectedOutcome: 'Wired', verification: 'npm test', ownedFiles: ['a.mjs'] },
      { proposalId: 10, wave: 1, title: 'Build API', expectedOutcome: 'API ready', verification: 'node --test', ownedFiles: ['b.mjs'] },
      { proposalId: 30, wave: 1, title: 'Skipped', skip: true },
    ];
    const waves = groupTasksByWave(tasks);
    assert.deepEqual(waves.map((w) => w.wave), [1, 2]);
    assert.equal(waves[0].tasks.length, 2);

    const manifest = buildBatchManifest({ expectedResult: '- First outcome\n- Second outcome', tasks }, { isPlan: true });
    assert.deepEqual(manifest, ['First outcome', 'Second outcome']);

    const payload = buildLaunchPayload({
      goalId: 7,
      sourceSessionId: 'sess-1',
      title: 'Web Batch',
      concurrency: 2,
      autonomy: 'auto',
      finish: 'pr',
      expectedResult: 'All green',
      tasks,
    });
    assert.equal(payload.goalId, 7);
    assert.equal(payload.sourceSessionId, 'sess-1');
    assert.equal(payload.maxConcurrency, 2);
    assert.equal(payload.autonomy, 'auto');
    assert.equal(payload.finish, 'pr');
    assert.deepEqual(payload.proposalIdsToConsume, [20, 10]);
    assert.equal(payload.tasks.length, 2);
    assert.equal(payload.tasks[0].expectedOutcome, 'Wired');
    assert.equal(payload.tasks[0].verification, 'npm test');
  });

  it('normalizes /api/models catalogs and resolves batch-default vs per-task overrides in buildLaunchPayload', () => {
    const catalog = normalizeModelsCatalog(
      {
        claude: [{ id: 'sonnet', label: 'Sonnet' }, 'opus'],
        agy: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }],
        agyRefreshedAt: '2026-12-08T12:00:00Z',
      },
      { tasks: [{ engine: 'custom-eng', model: 'custom-mod' }] },
    );
    assert.deepEqual(catalog.engines, ['claude', 'agy', 'custom-eng']);
    assert.deepEqual(catalog.models.claude, [
      { id: 'sonnet', label: 'Sonnet' },
      { id: 'opus', label: 'opus' },
    ]);
    assert.deepEqual(catalog.models.agy, [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }]);
    assert.deepEqual(catalog.models['custom-eng'], [{ id: 'custom-mod', label: 'custom-mod' }]);

    const fallback = normalizeModelsCatalog(null);
    assert.deepEqual(fallback.engines, ['claude', 'agy', 'codex', 'deepseek']);

    const plan = {
      goalId: 9,
      sourceSessionId: 'sess-2',
      title: 'Override Plan',
      autonomy: 'manual',
      finish: 'merge',
      tasks: [
        { id: 't1', proposalId: 101, wave: 1, title: 'Task 1', engine: 'claude', model: 'sonnet' },
        { id: 't2', proposalId: 102, wave: 1, title: 'Skipped Task', skip: true, engine: 'claude' },
        { id: 't3', proposalId: 103, wave: 2, title: 'Task 3', engine: 'claude', model: 'haiku' },
        { id: 't4', proposalId: 104, wave: 2, title: 'Task 4', engine: 'claude', model: 'sonnet' },
      ],
    };

    const payload = buildLaunchPayload(plan, {
      engine: 'agy',
      model: 'gemini-2.5-pro',
      autonomy: 'auto',
      finish: 'pr',
      taskOverrides: {
        t3: { engine: 'claude', model: 'opus' },
        t4: { engine: 'deepseek', model: '' },
      },
    });

    assert.equal(payload.autonomy, 'auto');
    assert.equal(payload.finish, 'pr');
    assert.deepEqual(payload.proposalIdsToConsume, [101, 103, 104]);
    assert.equal(payload.tasks.length, 3);
    // t1 inherits batch default agy:gemini-2.5-pro
    assert.equal(payload.tasks[0].engine, 'agy');
    assert.equal(payload.tasks[0].model, 'gemini-2.5-pro');
    // t3 uses per-task claude:opus
    assert.equal(payload.tasks[1].engine, 'claude');
    assert.equal(payload.tasks[1].model, 'opus');
    // t4 switched engine to deepseek with default model (drops agy's gemini-2.5-pro and claude's sonnet)
    assert.equal(payload.tasks[2].engine, 'deepseek');
    assert.equal('model' in payload.tasks[2], false);

    // Changing batch default engine with empty batch model drops stale task model from previous engine.
    const changedEng = resolveTaskEngineModel(
      { id: 't1', engine: 'claude', model: 'sonnet' },
      { engine: 'deepseek', model: '' },
      0,
    );
    assert.equal(changedEng.engine, 'deepseek');
    assert.equal(changedEng.model, '');

    // Overriding finish back to merge omits finish: 'pr'.
    const mergedPayload = buildLaunchPayload({ ...plan, finish: 'pr' }, { finish: 'merge' });
    assert.equal('finish' in mergedPayload, false);

    // Defaults to plan.landing when finish is absent and sends finish: 'stack' for stacked.
    const stackedFromLanding = buildLaunchPayload({ ...plan, finish: undefined, landing: 'stacked' });
    assert.equal(stackedFromLanding.finish, 'stack');
    const prFromLanding = buildLaunchPayload({ ...plan, finish: undefined, landing: 'pr' });
    assert.equal(prFromLanding.finish, 'pr');
    const stackOverride = buildLaunchPayload({ ...plan, finish: 'merge' }, { finish: 'stack' });
    assert.equal(stackOverride.finish, 'stack');
  });

  it('classifies push gates and unified diff lines', () => {
    assert.equal(isPushGate({ id: 1, text: '[Gate] Push feature/x to origin' }), true);
    assert.equal(isPushGate({ id: 2, text: '[Gate] Commit changes in web/' }), false);
    assert.equal(formatDiffLineClass('+added'), 'gate-diff-line gate-diff-line--add');
    assert.equal(formatDiffLineClass('-removed'), 'gate-diff-line gate-diff-line--del');
    assert.equal(formatDiffLineClass('@@ -1,2 +1,3 @@'), 'gate-diff-line gate-diff-line--hunk');
    assert.equal(formatDiffLineClass('diff --git a/x b/x'), 'gate-diff-line gate-diff-line--meta');
  });
});

describe('openBatchModal', () => {
  it('renders plan manifest, Approve & Launch Sessions row, wave tasks, and launches via call', async () => {
    const doc = createMockDocument();
    const calls = [];
    const actionsLog = [];

    const plan = {
      id: 'plan:sess-9',
      sessionId: 'sess-9',
      goalId: 12,
      status: 'draft',
      title: 'Batch 02: Web Modals',
      autonomy: 'manual',
      manifest: ['Build batch modal component', 'Add gate diff preview'],
      tasks: [
        {
          id: 'plan-task-1',
          proposalId: 51,
          wave: 1,
          title: 'Create batch-modal.mjs',
          ownedFiles: ['web/public/components/batch-modal.mjs'],
          expectedOutcome: 'Batch & gate modals render cleanly',
          verification: 'node --test test/web-batch-modal.test.mjs',
          status: 'planned',
        },
        {
          id: 'plan-task-2',
          proposalId: 52,
          wave: 2,
          title: 'Add batch-modal.css',
          expectedOutcome: 'CSS tokens match Aether',
          verification: 'Inspect styles',
          status: 'planned',
        },
      ],
    };

    const modal = openBatchModal({
      plan,
      doc,
      call: async (path, body, method) => {
        if (path === '/api/batches/preview-repo') {
          return {
            repoRoot: 'C:/repos/relie-core',
            name: 'relie-core',
            baseBranch: 'main',
            source: 'plan',
            ambiguous: false,
            candidates: [{ name: 'relie-core', repoRoot: 'C:/repos/relie-core', baseBranch: 'main' }],
          };
        }
        calls.push({ path, body, method });
        return {
          batch: {
            id: 44,
            repoRoot: 'C:/repos/relie-core',
            baseBranch: 'main',
            integrationBranch: 'feature/web-modals',
            goalId: 12,
            title: 'Batch 02: Web Modals',
            status: 'running',
            tasks: [
              { id: 101, wave: 1, title: 'Create batch-modal.mjs', status: 'running', expectedOutcome: 'Batch & gate modals render cleanly' },
              { id: 102, wave: 2, title: 'Add batch-modal.css', status: 'queued', expectedOutcome: 'CSS tokens match Aether' },
            ],
          },
        };
      },
      onAction: (name, res) => actionsLog.push({ name, id: res?.batch?.id }),
    });

    assert.ok(hasClass(modal.backdrop, 'modal-backdrop'));
    assert.ok(hasClass(modal.dialog, 'modal-dialog'));
    assert.ok(hasClass(modal.bodyEl, 'modal-body'));
    assert.ok(hasClass(modal.actionsEl, 'modal-actions'));

    const text = collectText(modal.dialog);
    assert.match(text, /Expected Results/);
    // Overview must not repeat task titles — they live in the wave cards only.
    const overviewText = collectText(modal.elements.manifest);
    for (const t of plan.tasks) assert.doesNotMatch(overviewText, new RegExp(String(t.title).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(overviewText, /2 planned/);
    assert.match(text, /Build batch modal component/);
    assert.match(text, /Approve Batch/);
    assert.match(text, /Wave 1/);
    assert.match(text, /Wave 2/);
    assert.match(text, /Batch &amp; gate modals render cleanly/);
    assert.match(text, /node --test test\/web-batch-modal\.test\.mjs/);

    await modal.ready;
    assert.match(collectText(modal.dialog), /relie-core.*main/);
    assert.match(collectText(modal.dialog), /from plan/);

    assert.equal(findAll(modal.dialog, n => hasClass(n, 'batch-approval-btn')).length, 0);
    findButton(modal.actionsEl, 'Review launch').listeners.click[0]();
    assert.equal(calls.length, 0);
    const approveBtn = findAll(modal.dialog, (n) => hasClass(n, 'batch-approval-btn'))[0];
    assert.ok(approveBtn, 'Approve & Launch Sessions button should exist');
    assert.ok(findButton(modal.actionsEl, 'Edit plan settings'));

    approveBtn.listeners.click[0]();
    await flush();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].path, '/api/batches');
    assert.equal(calls[0].body.goalId, 12);
    assert.deepEqual(calls[0].body.proposalIdsToConsume, [51, 52]);
    assert.equal(calls[0].body.repoRoot, 'C:/repos/relie-core', 'launch must use the previewed repository');
    assert.equal(calls[0].body.tasks.length, 2);
    assert.deepEqual(actionsLog, [{ name: 'launch', id: 44 }]);

    // After launch, modal updates to show the running batch controls.
    assert.ok(findButton(modal.actionsEl, 'Cancel'));
    assert.ok(findButton(modal.actionsEl, 'Merge'));
    assert.match(collectText(modal.dialog), /Launched Batch #44/);
    // Launched batches show the repo they actually branched.
    assert.match(collectText(modal.elements.manifest), /relie-core/);
    assert.match(collectText(modal.header), /relie-core/);

    modal.close();
  });

  it('supports Merge, PR, Cancel, Resolve actions and surfaces errors', async () => {
    const doc = createMockDocument();
    const calls = [];

    const completedBatch = {
      id: 77,
      goalId: 3,
      title: 'Completed Batch',
      status: 'completed',
      integrationBranch: 'relie/batch-77',
      baseBranch: 'main',
      preflight: { changedFiles: ['a.mjs', 'b.mjs'], insertions: 12, deletions: 4, verifyPassed: true },
      reviews: [{ profile: 'two-stage', verdict: 'approved', summary: 'Clean diff' }],
      tasks: [
        { id: 1, wave: 1, title: 'Task A', status: 'done', expectedOutcome: 'A works', verification: 'test A' },
      ],
    };

    const m1 = openBatchModal({
      batch: completedBatch,
      doc,
      call: async (path, body, method) => {
        calls.push({ path, body, method });
        if (path.endsWith('/merge')) return { ok: true };
        if (path.endsWith('/pr')) return { ok: true, url: 'https://github.com/org/repo/pull/9' };
        return { ok: true };
      },
    });

    const text1 = collectText(m1.dialog);
    assert.match(text1, /2 file\(s\)/);
    assert.match(text1, /verify ✓/);
    assert.match(text1, /Clean diff/);

    const prBtn = findButton(m1.actionsEl, 'PR');
    assert.equal(prBtn.disabled, false);
    prBtn.listeners.click[0]();
    await flush();

    assert.equal(calls[0].path, '/api/batches/77/pr');
    assert.match(collectText(m1.dialog), /https:\/\/github\.com\/org\/repo\/pull\/9/);
    assert.equal(findButton(m1.actionsEl, 'Merge').disabled, true);
    m1.close();

    // Test Merge on another completed batch
    const m2 = openBatchModal({
      batch: completedBatch,
      doc,
      fetchJson: async (path, init) => {
        calls.push({ path, init });
        return { batch: { ...completedBatch, status: 'merged' } };
      },
    });
    findButton(m2.actionsEl, 'Merge').listeners.click[0]();
    await flush();
    assert.equal(calls.at(-1).path, '/api/batches/77/merge');
    assert.match(collectText(m2.dialog), /Merged ✓/);
    m2.close();

    // Test Resolve + Cancel + error handling on a blocked batch
    const blockedBatch = {
      id: 88,
      title: 'Blocked Batch',
      status: 'blocked',
      tasks: [
        { id: 2, wave: 1, title: 'Failing task', status: 'failed', error: 'Assertion failed' },
      ],
    };
    const m3 = openBatchModal({
      batch: blockedBatch,
      doc,
      call: async (path) => {
        calls.push({ path });
        if (path.endsWith('/resolve')) throw new Error('Resolver offline');
        return { ok: true };
      },
    });
    assert.match(collectText(m3.dialog), /Assertion failed/);
    assert.equal(findButton(m3.actionsEl, 'Merge').disabled, true);
    assert.equal(findButton(m3.actionsEl, 'Resolve').disabled, false);
    assert.equal(findButton(m3.actionsEl, 'Cancel').disabled, false);

    findButton(m3.actionsEl, 'Resolve').listeners.click[0]();
    await flush();
    assert.match(collectText(m3.elements.error), /Resolver offline/);
    assert.equal(m3.isClosed(), false);

    findButton(m3.actionsEl, 'Cancel').listeners.click[0]();
    await flush();
    assert.equal(calls.at(-1).path, '/api/batches/88/cancel');
    assert.match(collectText(m3.dialog), /Cancelled/);
    m3.close();
  });

  it('auto-fetches batch details when opened with an id stub and fetchJson', async () => {
    const doc = createMockDocument();
    const fetched = [];
    const modal = openBatchModal({
      batch: { id: 91, title: 'Stub' },
      doc,
      fetchJson: async (path) => {
        fetched.push(path);
        return {
          batch: {
            id: 91,
            title: 'Hydrated Batch',
            status: 'done',
            tasks: [
              { id: 5, wave: 1, title: 'Hydrated Task', status: 'done', engine: 'claude', model: 'opus', expectedOutcome: 'Loaded' },
              { id: 6, wave: 1, title: 'Model Only Task', status: 'done', model: 'deepseek-v4-pro' },
            ],
          },
        };
      },
    });
    await modal.ready;
    assert.deepEqual(fetched, ['/api/batches/91']);
    const text = collectText(modal.dialog);
    assert.match(text, /Hydrated Task/);
    assert.match(text, /Loaded/);
    assert.match(text, /claude:opus/);
    assert.match(text, /deepseek-v4-pro/);
    // Existing batches do not show plan configuration controls or per-task selects.
    assert.equal(findAll(modal.dialog, (n) => hasClass(n, 'batch-plan-controls')).length, 0);
    assert.equal(findAll(modal.dialog, (n) => hasClass(n, 'batch-task-controls')).length, 0);
    modal.close();
  });

  it('loads /api/models for plans, displays per-task engine/model, edits defaults/per-task/toggles, and submits overrides', async () => {
    const doc = createMockDocument();
    const fetched = [];
    const posts = [];

    const plan = {
      id: 'plan:sess-42',
      sessionId: 'sess-42',
      goalId: 79,
      status: 'draft',
      title: 'Batch 79: Model & Plan Controls',
      autonomy: 'manual',
      tasks: [
        {
          id: 'plan-task-1',
          proposalId: 201,
          wave: 1,
          title: 'Update batch modal',
          engine: 'claude',
          model: 'sonnet',
          status: 'planned',
        },
        {
          id: 'plan-task-2',
          proposalId: 202,
          wave: 2,
          title: 'Style modal controls',
          engine: 'claude',
          status: 'planned',
        },
      ],
    };

    const modal = openBatchModal({
      plan,
      doc,
      fetchJson: async (path) => {
        fetched.push(path);
        if (path === '/api/batches/preview-repo') return { candidates: [], name: 'relie-core' };
        if (path === '/api/models') {
          return {
            claude: [
              { id: 'sonnet', label: 'Sonnet' },
              { id: 'opus', label: 'Opus' },
            ],
            agy: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }],
            deepseek: [{ id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' }],
            agyRefreshedAt: '2026-12-08T10:00:00Z',
          };
        }
        return {};
      },
      call: async (path, body, method) => {
        posts.push({ path, body, method });
        return { id: 80 };
      },
    });

    await modal.ready;
    assert.deepEqual(fetched.sort(), ['/api/batches/preview-repo', '/api/models']);

    // Initial task route badges reflect planned engine/model.
    // While editing, each task shows a joined engine│model picker (route on its dataset);
    // after launch, the read-only route badge takes over.
    const routeBadges = () =>
      findAll(modal.dialog, (n) => hasClass(n, 'batch-task-route') || hasClass(n, 'batch-route-picker')).map((n) =>
        hasClass(n, 'batch-route-picker')
          ? [n.dataset.engine, n.dataset.model].filter(Boolean).join(':')
          : collectText(n).trim(),
      );
    assert.deepEqual(routeBadges(), ['claude:sonnet', 'claude']);

    // Batch-default engine select contains engines from /api/models (without metadata keys).
    const getBatchEngineSelect = () => findAll(modal.dialog, (n) => hasClass(n, 'batch-default-engine-select'))[0];
    const getBatchModelSelect = () => findAll(modal.dialog, (n) => hasClass(n, 'batch-default-model-select'))[0];
    const optionValues = (sel) => (sel?.childNodes ?? []).map((o) => o.value);

    assert.deepEqual(optionValues(getBatchEngineSelect()), ['', 'claude', 'agy', 'deepseek']);
    assert.deepEqual(optionValues(getBatchModelSelect()), ['', 'sonnet', 'opus']);

    // Set batch default engine to 'agy' -> model select switches to agy models, both tasks show 'agy'.
    const engSel = getBatchEngineSelect();
    engSel.value = 'agy';
    engSel.listeners.change[0]({ target: engSel });

    assert.deepEqual(optionValues(getBatchModelSelect()), ['', 'gemini-2.5-pro']);
    assert.deepEqual(routeBadges(), ['agy', 'agy']);

    // Set batch default model to 'gemini-2.5-pro' -> both tasks reflect 'agy:gemini-2.5-pro'.
    const modSel = getBatchModelSelect();
    modSel.value = 'gemini-2.5-pro';
    modSel.listeners.change[0]({ target: modSel });
    assert.deepEqual(routeBadges(), ['agy:gemini-2.5-pro', 'agy:gemini-2.5-pro']);

    // Override task 2 engine to 'claude' and model to 'opus'.
    const getTaskEngineSelect = (taskKey) =>
      findAll(modal.dialog, (n) => hasClass(n, 'batch-task-engine-select') && n.dataset.taskKey === taskKey)[0];
    const getTaskModelSelect = (taskKey) =>
      findAll(modal.dialog, (n) => hasClass(n, 'batch-task-model-select') && n.dataset.taskKey === taskKey)[0];

    const t2Eng = getTaskEngineSelect('plan-task-2');
    assert.ok(t2Eng);
    t2Eng.value = 'claude';
    t2Eng.listeners.change[0]({ target: t2Eng });
    assert.deepEqual(routeBadges(), ['agy:gemini-2.5-pro', 'claude']);
    assert.deepEqual(optionValues(getTaskModelSelect('plan-task-2')), ['', 'sonnet', 'opus']);

    const t2Mod = getTaskModelSelect('plan-task-2');
    t2Mod.value = 'opus';
    t2Mod.listeners.change[0]({ target: t2Mod });
    assert.deepEqual(routeBadges(), ['agy:gemini-2.5-pro', 'claude:opus']);

    // Toggle Autonomy to Auto and Landing to One PR / Stacked.
    const findToggle = (control, value) =>
      findAll(modal.dialog, (n) => hasClass(n, 'batch-toggle-btn') && n.dataset.control === control && n.dataset.value === value)[0];

    assert.match(collectText(modal.dialog), /Landing/);
    assert.equal(collectText(findToggle('finish', 'merge')).trim(), 'Merge');
    assert.equal(collectText(findToggle('finish', 'pr')).trim(), 'One PR');
    assert.equal(collectText(findToggle('finish', 'stack')).trim(), 'Stacked');

    const autoBtn = findToggle('autonomy', 'auto');
    const prBtn = findToggle('finish', 'pr');
    assert.ok(autoBtn && prBtn);
    autoBtn.listeners.click[0]();
    prBtn.listeners.click[0]();

    assert.equal(findToggle('autonomy', 'auto').getAttribute('aria-pressed'), 'true');
    assert.equal(findToggle('autonomy', 'manual').getAttribute('aria-pressed'), 'false');
    assert.equal(findToggle('finish', 'pr').getAttribute('aria-pressed'), 'true');
    assert.equal(findToggle('finish', 'merge').getAttribute('aria-pressed'), 'false');
    assert.equal(findToggle('finish', 'stack').getAttribute('aria-pressed'), 'false');
    assert.match(collectText(modal.header), /auto/);
    assert.match(collectText(modal.header), /PR finish/);

    const stackBtn = findToggle('finish', 'stack');
    stackBtn.listeners.click[0]();
    assert.equal(findToggle('finish', 'stack').getAttribute('aria-pressed'), 'true');
    assert.match(collectText(modal.header), /Stacked PRs/);

    prBtn.listeners.click[0]();
    assert.equal(findToggle('finish', 'pr').getAttribute('aria-pressed'), 'true');
    assert.match(collectText(modal.header), /PR finish/);

    // Submit plan and verify POST /api/batches payload carries all overrides.
    findButton(modal.actionsEl, 'Review launch').listeners.click[0]();
    findAll(modal.dialog, n => hasClass(n, 'batch-approval-btn'))[0].listeners.click[0]();
    await flush();

    assert.equal(posts.length, 1);
    assert.equal(posts[0].method, 'POST');
    assert.equal(posts[0].path, '/api/batches');
    assert.equal(posts[0].body.autonomy, 'auto');
    assert.equal(posts[0].body.finish, 'pr');
    assert.deepEqual(posts[0].body.proposalIdsToConsume, [201, 202]);
    assert.equal(posts[0].body.tasks[0].engine, 'agy');
    assert.equal(posts[0].body.tasks[0].model, 'gemini-2.5-pro');
    assert.equal(posts[0].body.tasks[1].engine, 'claude');
    assert.equal(posts[0].body.tasks[1].model, 'opus');

    // After launch, plan controls disappear and task route badges remain visible.
    assert.equal(findAll(modal.dialog, (n) => hasClass(n, 'batch-plan-controls')).length, 0);
    assert.equal(findAll(modal.dialog, (n) => hasClass(n, 'batch-task-controls')).length, 0);
    assert.deepEqual(routeBadges(), ['agy:gemini-2.5-pro', 'claude:opus']);
    modal.close();
  });

  it('falls back to built-in model options if /api/models fails', async () => {
    const doc = createMockDocument();
    const modal = openBatchModal({
      plan: {
        id: 'plan:sess-err',
        status: 'draft',
        title: 'Fallback Plan',
        tasks: [{ id: 'pt-1', wave: 1, title: 'Task 1', status: 'planned' }],
      },
      doc,
      fetchJson: async () => {
        throw new Error('models offline');
      },
      call: async () => ({ id: 99 }),
    });

    await modal.ready;
    assert.equal(collectText(modal.elements.error).trim(), '');
    const engSel = findAll(modal.dialog, (n) => hasClass(n, 'batch-default-engine-select'))[0];
    const modSel = findAll(modal.dialog, (n) => hasClass(n, 'batch-default-model-select'))[0];
    assert.deepEqual((engSel?.childNodes ?? []).map((o) => o.value), ['', 'claude', 'agy', 'codex', 'deepseek']);
    assert.deepEqual((modSel?.childNodes ?? []).map((o) => o.value), ['', 'sonnet', 'opus', 'haiku']);
    modal.close();
  });

  it('defaults Landing toggle to plan.landing=stacked and submits finish: stack', async () => {
    const doc = createMockDocument();
    const posts = [];
    const modal = openBatchModal({
      plan: {
        id: 'plan:sess-stack',
        status: 'draft',
        title: 'Stacked Plan',
        landing: 'stacked',
        tasks: [{ id: 'pt-1', proposalId: 301, wave: 1, title: 'Wave 1 task', status: 'planned' }],
      },
      doc,
      call: async (path, body) => {
        if (path === '/api/batches/preview-repo') {
          return { name: 'relie-core', repoRoot: 'C:/repos/relie-core', baseBranch: 'main', source: 'plan', candidates: [] };
        }
        posts.push({ path, body });
        return { id: 95 };
      },
    });
    await modal.ready;
    const findToggle = (control, value) =>
      findAll(modal.dialog, (n) => hasClass(n, 'batch-toggle-btn') && n.dataset.control === control && n.dataset.value === value)[0];
    assert.equal(findToggle('finish', 'stack').getAttribute('aria-pressed'), 'true');
    assert.equal(findToggle('finish', 'merge').getAttribute('aria-pressed'), 'false');
    assert.equal(findToggle('finish', 'pr').getAttribute('aria-pressed'), 'false');
    assert.match(collectText(modal.header), /Stacked PRs/);

    findButton(modal.actionsEl, 'Review launch').listeners.click[0]();
    findAll(modal.dialog, n => hasClass(n, 'batch-approval-btn'))[0].listeners.click[0]();
    await flush();
    assert.equal(posts[0].path, '/api/batches');
    assert.equal(posts[0].body.finish, 'stack');
    modal.close();
  });

  it('renders Stack layers (wave -> branch -> PR link and state) and Update stack button when pr_open or blocked', async () => {
    const doc = createMockDocument();
    const calls = [];
    const stackedBatch = {
      id: 105,
      title: 'Stacked Batch',
      status: 'pr_open',
      finish: 'stack',
      layers: [
        { wave: 2, branch: 'feature/stack-w2', base: 'feature/stack-w1', prUrl: 'https://github.com/org/repo/pull/22', prState: 'OPEN' },
        { wave: 1, branch: 'feature/stack-w1', base: 'main', prUrl: 'https://github.com/org/repo/pull/21', prState: 'MERGED' },
      ],
      tasks: [
        { id: 1, wave: 1, title: 'Layer 1', status: 'done' },
        { id: 2, wave: 2, title: 'Layer 2', status: 'done' },
      ],
    };

    const m1 = openBatchModal({
      batch: stackedBatch,
      doc,
      call: async (path, body, method) => {
        calls.push({ path, body, method });
        return {
          ok: true,
          batch: {
            ...stackedBatch,
            layers: [
              { wave: 1, branch: 'feature/stack-w1', base: 'main', prUrl: 'https://github.com/org/repo/pull/21', prState: 'MERGED' },
              { wave: 2, branch: 'feature/stack-w2', base: 'main', prUrl: 'https://github.com/org/repo/pull/22', prState: 'OPEN' },
            ],
          },
        };
      },
    });

    const stackText = collectText(m1.elements.stack);
    assert.match(stackText, /Stack/);
    assert.match(stackText, /Wave 1/);
    assert.match(stackText, /feature\/stack-w1/);
    assert.match(stackText, /https:\/\/github\.com\/org\/repo\/pull\/21/);
    assert.match(stackText, /MERGED/);
    assert.match(stackText, /Wave 2/);
    assert.match(stackText, /feature\/stack-w2/);
    assert.match(stackText, /https:\/\/github\.com\/org\/repo\/pull\/22/);
    assert.match(stackText, /OPEN/);
    // Layers are ordered ascending by wave (Wave 1 before Wave 2).
    assert.ok(stackText.indexOf('Wave 1') < stackText.indexOf('Wave 2'));

    const updateBtn = findButton(m1.actionsEl, 'Update stack');
    assert.ok(updateBtn, 'Update stack button should render on pr_open stacked batch');
    assert.equal(updateBtn.disabled, false);
    updateBtn.listeners.click[0]();
    await flush();

    assert.deepEqual(calls, [{ path: '/api/batches/105/restack', body: {}, method: 'POST' }]);
    assert.match(collectText(m1.elements.status), /Stack updated/);
    m1.close();

    // Also renders and enables Update stack when blocked.
    const blockedStack = { ...stackedBatch, id: 106, status: 'blocked' };
    const m2 = openBatchModal({
      batch: blockedStack,
      doc,
      call: async (path) => {
        calls.push({ path });
        return { ok: true };
      },
    });
    const blockedBtn = findButton(m2.actionsEl, 'Update stack');
    assert.ok(blockedBtn);
    assert.equal(blockedBtn.disabled, false);
    blockedBtn.listeners.click[0]();
    await flush();
    assert.equal(calls.at(-1).path, '/api/batches/106/restack');
    m2.close();

    // Does not render Update stack when batch is merged.
    const mergedStack = { ...stackedBatch, id: 107, status: 'merged' };
    const m3 = openBatchModal({ batch: mergedStack, doc });
    assert.equal(findButton(m3.actionsEl, 'Update stack'), null);
    m3.close();
  });
});

describe('openGateModal', () => {
  it('fetches /api/gates/:id/diff, renders diff & files, and commits with optional message', async () => {
    const doc = createMockDocument();
    const requests = [];
    const committed = [];

    const modal = openGateModal(
      { id: 15, session: 'sess-4', text: '[Gate] Commit batch modal files', createdAt: '2026-12-08T08:30:00Z' },
      {
        doc,
        fetchJson: async (path) => {
          requests.push(path);
          return {
            files: ['web/public/components/batch-modal.mjs', 'web/public/batch-modal.css'],
            diff: 'diff --git a/x b/x\n@@ -1,2 +1,3 @@\n-old line\n+new line',
          };
        },
        call: async (path, body, method) => {
          requests.push({ path, body, method });
          return { ok: true };
        },
        onAction: (action) => committed.push(action),
      },
    );

    await modal.ready;
    assert.equal(requests[0], '/api/gates/15/diff');

    const text = collectText(modal.dialog);
    assert.match(text, /Commit batch modal files/);
    assert.match(text, /web\/public\/components\/batch-modal\.mjs/);
    assert.match(text, /\+new line/);
    assert.match(text, /-old line/);

    modal.elements.commitInput.value = 'feat(web): add batch modal';
    findButton(modal.actionsEl, 'Commit').listeners.click[0]();
    await flush();

    assert.deepEqual(requests[1], {
      path: '/api/gates/15/commit',
      body: { message: 'feat(web): add batch modal' },
      method: 'POST',
    });
    assert.deepEqual(committed, ['commit']);
    assert.equal(modal.isClosed(), true);
  });

  it('supports Approve on commit and push gates and handles diff errors', async () => {
    const doc = createMockDocument();
    const calls = [];

    const pushModal = openGateModal({
      gate: { id: 22, text: '[Gate] Push feature/relie-web to origin' },
      doc,
      fetchJson: async () => {
        throw new Error('Diff unavailable');
      },
      call: async (path, body, method) => {
        calls.push({ path, body, method });
        return { ok: true };
      },
    });

    await pushModal.ready;
    assert.match(collectText(pushModal.elements.error), /Diff unavailable/);
    assert.equal(findButton(pushModal.actionsEl, 'Commit'), null);

    const approveBtn = findButton(pushModal.actionsEl, 'Approve');
    assert.ok(approveBtn);
    approveBtn.listeners.click[0]();
    await flush();

    assert.deepEqual(calls, [{ path: '/api/proposals/22/approve', body: {}, method: 'POST' }]);
    assert.equal(pushModal.isClosed(), true);
  });
});

describe('batch-modal.css', () => {
  it('defines Aether manifest, approval row, badge, wave, and gate diff classes', () => {
    const css = readFileSync(join(process.cwd(), 'web/public/batch-modal.css'), 'utf8');
    for (const selector of [
      '.batch-manifest',
      '.batch-approval-row',
      '.batch-approval-btn',
      '.batch-plan-controls',
      '.batch-controls-grid',
      '.batch-select',
      '.batch-toggle-group',
      '.batch-toggle-btn',
      '.batch-stack',
      '.batch-stack-layer',
      '.batch-stack-branch',
      '.batch-stack-state',
      '.batch-task-controls',
      '.batch-task-route',
      '.batch-badge--approved',
      '.batch-badge--approval',
      '.batch-badge--running',
      '.batch-badge--pending',
      '.batch-badge--failed',
      '.batch-wave',
      '.batch-task',
      '.gate-diff-view',
      '.gate-diff-line--add',
      '.gate-diff-line--del',
    ]) {
      assert.ok(css.includes(selector), `Expected ${selector} in web/public/batch-modal.css`);
    }
  });
});

describe('batch modal target repository', () => {
  const plan = () => ({
    id: 'plan:sess-r',
    status: 'draft',
    title: 'Goal #161: Relie core - web',
    tasks: [{ id: 'pt-1', proposalId: 9, wave: 1, title: 'Task 1', status: 'planned' }],
  });
  const candidates = [
    { name: 'relie', repoRoot: 'C:/repos/relie', baseBranch: 'main' },
    { name: 'relie-core', repoRoot: 'C:/repos/relie-core', baseBranch: 'main' },
  ];

  it('describeRepoTarget blocks ambiguous guesses and preview errors, not plan-declared repos', () => {
    assert.equal(describeRepoTarget({ loading: true }).blocking, true);
    assert.equal(describeRepoTarget({ failed: true }).blocking, false);
    const fromPlan = describeRepoTarget({ preview: { ...candidates[1], source: 'plan', candidates } });
    assert.equal(fromPlan.name, 'relie-core');
    assert.equal(fromPlan.blocking, false);
    const guess = describeRepoTarget({ preview: { ...candidates[0], source: 'default', ambiguous: true, candidates } });
    assert.equal(guess.blocking, true);
    assert.match(guess.warning, /pick the right one/);
    const picked = describeRepoTarget({ preview: { ...candidates[0], source: 'default', ambiguous: true, candidates }, selectedRoot: 'C:/repos/relie-core' });
    assert.equal(picked.blocking, false);
    assert.equal(picked.name, 'relie-core');
    assert.equal(picked.source, 'selected');
    const err = describeRepoTarget({ preview: { error: 'Plan targets repo "x"', source: 'error', candidates } });
    assert.equal(err.blocking, true);
  });

  it('disables launch on an ambiguous guess until a repo is picked, then sends repoRoot', async () => {
    const doc = createMockDocument();
    const posts = [];
    const modal = openBatchModal({
      plan: plan(),
      doc,
      fetchJson: async (path) => {
        if (path === '/api/batches/preview-repo') {
          return { ...candidates[0], source: 'default', ambiguous: true, candidates };
        }
        return {};
      },
      call: async (path, body) => {
        posts.push({ path, body });
        return { id: 5 };
      },
    });
    await modal.ready;
    assert.equal(findButton(modal.actionsEl, 'Review launch').disabled, true);
    assert.equal(findAll(modal.dialog, (n) => hasClass(n, 'batch-approval-btn')).length, 0);
    assert.match(collectText(modal.dialog), /Guessed among 2 repos/);

    const sel = findAll(modal.dialog, (n) => hasClass(n, 'batch-repo-select'))[0];
    assert.deepEqual(sel.childNodes.map((o) => o.value), ['', 'C:/repos/relie', 'C:/repos/relie-core']);
    sel.value = 'C:/repos/relie-core';
    sel.listeners.change[0]({ target: sel });

    assert.equal(findButton(modal.actionsEl, 'Review launch').disabled, false);
    assert.match(collectText(modal.dialog), /relie-core.*main/);
    findButton(modal.actionsEl, 'Review launch').listeners.click[0]();
    findAll(modal.dialog, n => hasClass(n, 'batch-approval-btn'))[0].listeners.click[0]();
    await flush();
    assert.equal(posts[0].path, '/api/batches');
    assert.equal(posts[0].body.repoRoot, 'C:/repos/relie-core');
    modal.close();
  });

  it('blocks launch and offers retry when the preview endpoint is unavailable', async () => {
    const doc = createMockDocument();
    const modal = openBatchModal({
      plan: plan(),
      doc,
      fetchJson: async (path) => {
        if (path === '/api/batches/preview-repo') throw new Error('404');
        return {};
      },
      call: async () => ({ id: 6 }),
    });
    await modal.ready;
    assert.equal(findButton(modal.actionsEl, 'Review launch').disabled, true);
    assert.match(collectText(modal.dialog), /Retry preview/);
    modal.close();
  });

  it('relaunches failed tasks or the resolver on a picked engine', async () => {
    const doc = createMockDocument();
    const calls = [];
    const modal = openBatchModal({
      batch: {
        id: 87,
        title: 'Broke batch',
        status: 'blocked',
        tasks: [
          { id: 1, wave: 1, title: 'Done task', status: 'done', engine: 'deepseek' },
          { id: 2, wave: 1, title: 'Credit task', status: 'failed', engine: 'deepseek', error: 'API Error: 402 Insufficient Balance' },
          { id: 3, wave: 1, title: '[Resolve & Unblock] Audit', status: 'failed', engine: 'deepseek' },
        ],
      },
      doc,
      call: async (path, body) => {
        calls.push({ path, body });
        return { ok: true, retried: [2] };
      },
    });
    const controls = modal.elements.controls;
    assert.equal(findAll(controls, (n) => hasClass(n, 'batch-relaunch-controls')).length, 1);
    const retryBtn = findButton(controls, 'Retry 1 failed');
    assert.ok(retryBtn, 'retry button counts only failed work tasks');
    assert.equal(retryBtn.disabled, false);

    const engSel = findAll(controls, (n) => n.tagName === 'SELECT' && n.attributes.name === 'relaunch-engine')[0];
    engSel.value = 'claude';
    engSel.listeners.change[0]({ target: engSel });
    findButton(modal.elements.controls, 'Retry 1 failed on claude').listeners.click[0]();
    await flush();
    assert.deepEqual(calls.at(-1), { path: '/api/batches/87/retry', body: { engine: 'claude' } });
    assert.match(collectText(modal.dialog), /Relaunched 1 failed task\(s\) on claude/);

    findButton(modal.elements.controls, 'Resolve on claude').listeners.click[0]();
    await flush();
    assert.deepEqual(calls.at(-1), { path: '/api/batches/87/resolve', body: { engine: 'claude' } });
    modal.close();
  });
});

it('keeps invalid drafts inspectable and prevents approval', async () => {
  const doc = createMockDocument();
  const modal = openBatchModal({
    doc, plan: {title:'Test', expectedResult:'- [R1] **Inspect** apps', tasks:[{title:'Display'}]},
    call: async () => ({candidates:[], review:{error:'Unmapped [U7]', request:'[U7] All engines', plan:'<risks>Missing transport</risks>'}}),
  });
  await modal.ready;
  const text = collectText(modal.dialog);
  assert.match(text, /Unmapped \[U7\]/);
  assert.match(text, /All engines/);
  assert.match(text, /Missing transport/);
  assert.match(text, /<strong>Inspect<\/strong>/);
  assert.equal(findButton(modal.actionsEl, 'Review launch').disabled,true);
  modal.close();
});

it('shows failed evidence and runs a fresh acceptance review in place', async () => {
  const doc = createMockDocument();
  const sent = [];
  const batch = { id:33,status:'completed',preflight:{acceptance:{requirements:['[R1]']}},
    reviews:[{id:7,profile:'acceptance',verdict:'needs_fix',status:'completed',summary:'[R1] FAIL - missing live evidence'}],
    tasks:[{title:'Inspect',status:'done'}] };
  const modal = openBatchModal({doc,batch,call:async (path,body)=>{sent.push([path,body]);return {batch};}});
  assert.match(collectText(modal.dialog), /missing live evidence/);
  assert.equal(findButton(modal.actionsEl,'Merge').disabled,true);
  findButton(modal.dialog,'Run acceptance').listeners.click[0]();
  await flush();
  assert.deepEqual(sent, [['/api/batches/33/reviews',{profile:'acceptance'}]]);
  modal.close();
});
