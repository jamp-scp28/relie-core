import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { openRetroModal } from '../web/public/components/retro-modal.mjs';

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
      this.textContent = '';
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
    replaceChildren(...nodes) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      this.parentNode?.removeChild(this);
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === 'value') this.value = String(v);
      if (k === 'checked') this.checked = true;
    }
    removeAttribute(k) {
      delete this.attributes[k];
      if (k === 'checked') this.checked = false;
    }
    getAttribute(k) {
      return this.attributes[k] ?? null;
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
      for (const fn of [...(this.listeners[type] ?? [])]) {
        fn({ target: this, currentTarget: this, ...ev });
      }
    }
    focus() {
      doc.activeElement = this;
    }
    contains(other) {
      if (this === other) return true;
      return this.childNodes.some((c) => c.contains?.(other));
    }
  }

  const doc = {
    body: new MockNode(1, 'BODY'),
    activeElement: null,
    listeners: {},
    createElement: (tag) => new MockNode(1, tag.toUpperCase()),
    createTextNode: (value) => Object.assign(new MockNode(3), { textContent: String(value) }),
    createDocumentFragment: () => new MockNode(11),
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!this.listeners[type]) return;
      this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
    },
  };
  return doc;
}

const findAll = (node, pred) => [
  ...(pred(node) ? [node] : []),
  ...(node.childNodes ?? []).flatMap((c) => findAll(c, pred)),
];
const byTag = (root, tag) => findAll(root, (n) => n.tagName === tag);
const byClass = (root, cls) => findAll(root, (n) => (n.className || '').split(/\s+/).includes(cls));
const text = (node) =>
  node.nodeType === 3 ? node.textContent : (node.childNodes ?? []).map(text).join(' ').replace(/\s+/g, ' ').trim();
const button = (root, label) => byTag(root, 'BUTTON').find((b) => text(b) === label);

const SAMPLE_CURRENT = {
  goalId: 18,
  goalTitle: 'Harden loop retro',
  loopName: 'Delivery Loop',
  sessionId: 'sess-retro-999',
  steps: [
    { id: 'scout', prompt: 'Inspect files' },
    { id: 'implement', prompt: 'Write changes' },
    { id: 'verify', prompt: 'Run tests' },
  ],
  doneWhen: 'Unit tests pass.',
  hardStops: ['Never push to main', 'Ask before schema drop'],
  playbook: [
    { id: 'pb-1', title: 'Mock DOM cleanup', content: 'Always close modals in finally.' },
    { id: 'pb-2', title: 'Legacy grep note', content: 'Prefer rg over grep on Linux.' },
  ],
};

const SAMPLE_PROPOSAL = {
  summary: 'Add a dedicated lint step, tighten hard stops, and capture 3 playbook learnings.',
  steps: [
    { id: 'scout', prompt: 'Inspect files' },
    { id: 'implement', prompt: 'Write changes and JSDoc' },
    { id: 'lint', prompt: 'Run lint checks' },
    { id: 'verify', prompt: 'Run tests' },
  ],
  doneWhen: 'Unit tests and linter pass.',
  hardStops: ['Never push to main', 'Never skip test timeout'],
  add: [
    { title: 'Check Windows pwsh syntax', content: 'Avoid bash-only flags in pwsh.', reason: 'Failed command due to pwsh parameter binding.' },
    { title: 'Scope modal CSS', content: 'Prefix dialog styles with modal class.', reason: 'Prevents leakage into inline views.' },
  ],
  edit: [
    { id: 'pb-1', after: 'Always call modal.close() in try/finally.', reason: 'Cleaner teardown on test failure.' },
  ],
  retire: [
    { id: 'pb-2', reason: 'Superseded by cross-platform git grep guidance.' },
  ],
};

describe('web/public/components/retro-modal.mjs — openRetroModal', () => {
  it('throws when no document is available', () => {
    assert.throws(() => openRetroModal({ doc: null }), /requires a document/);
  });

  it('renders before/after steps, doneWhen, red-flagged hard stops, and playbook items with checkboxes and reasons', () => {
    const doc = createMockDocument();
    const modal = openRetroModal({ current: SAMPLE_CURRENT, proposal: SAMPLE_PROPOSAL, doc });

    try {
      assert.match(text(modal.header), /Loop retro • Delivery Loop/);
      assert.match(text(modal.header), /Hard stops changed/);
      assert.match(text(modal.header), /Retro review — Goal #18/);
      assert.match(text(modal.elements.reason), /Add a dedicated lint step/);

      // Before / after step lists
      const beforeList = byClass(modal.elements.steps, 'is-before')[0];
      const afterList = byClass(modal.elements.steps, 'is-after')[0];
      assert.match(text(beforeList), /Before \(3\)/);
      assert.match(text(afterList), /After \(4\)/);
      assert.ok(byClass(modal.elements.steps, 'is-modified').length >= 2);
      const addedSteps = byClass(afterList, 'retro-step-item').filter((el) => el.className.includes('is-added'));
      assert.equal(addedSteps.length, 1);
      assert.match(text(addedSteps[0]), /lint/);

      // doneWhen before / after
      assert.match(text(modal.elements.doneWhen), /Unit tests pass\./);
      assert.match(text(modal.elements.doneWhen), /Unit tests and linter pass\./);

      // Hard stops flagged in red
      assert.ok(modal.elements.hardStops.className.includes('is-danger'));
      const dangerStopItems = byClass(modal.elements.hardStops, 'retro-stop-item').filter((el) =>
        el.className.includes('is-danger'),
      );
      assert.equal(dangerStopItems.length, 2); // 'Ask before schema drop' removed, 'Never skip test timeout' added
      assert.match(text(dangerStopItems[0]), /Ask before schema drop/);
      assert.match(text(dangerStopItems[0]), /Removed/);
      assert.match(text(dangerStopItems[1]), /Never skip test timeout/);
      assert.match(text(dangerStopItems[1]), /Added/);

      // Playbook adds, edits, retires — each with a checkbox and reason why
      const addItems = byClass(modal.elements.playbook, 'is-add').filter((n) => n.tagName === 'LABEL');
      const editItems = byClass(modal.elements.playbook, 'is-edit').filter((n) => n.tagName === 'LABEL');
      const retireItems = byClass(modal.elements.playbook, 'is-retire').filter((n) => n.tagName === 'LABEL');
      assert.equal(addItems.length, 2);
      assert.equal(editItems.length, 1);
      assert.equal(retireItems.length, 1);

      assert.match(text(addItems[0]), /Check Windows pwsh syntax/);
      assert.match(text(addItems[0]), /Why: Failed command due to pwsh parameter binding\./);
      assert.match(text(editItems[0]), /Always close modals in finally\./);
      assert.match(text(editItems[0]), /Always call modal\.close\(\) in try\/finally\./);
      assert.match(text(editItems[0]), /Why: Cleaner teardown on test failure\./);
      assert.match(text(retireItems[0]), /Legacy grep note/);
      assert.match(text(retireItems[0]), /Why: Superseded by cross-platform git grep guidance\./);
    } finally {
      modal.close();
    }
  });

  it('calls onApply with selected steps, doneWhen, hardStops, add:[i], edit:[id], retire:[id] and respects unchecked items', async () => {
    const doc = createMockDocument();
    const applied = [];
    const modal = openRetroModal({
      current: SAMPLE_CURRENT,
      proposal: SAMPLE_PROPOSAL,
      onApply: async (payload) => {
        applied.push(payload);
      },
      doc,
    });

    try {
      // Uncheck first add item (index 0) and the retire item ('pb-2') and hardStops section toggle
      const addCheckboxes = byClass(modal.dialog, 'retro-add-checkbox');
      assert.equal(addCheckboxes.length, 2);
      addCheckboxes[0].checked = false;
      addCheckboxes[0].dispatchEvent('change');

      const retireCheckboxes = byClass(modal.dialog, 'retro-retire-checkbox');
      retireCheckboxes[0].checked = false;
      retireCheckboxes[0].dispatchEvent('change');

      const hardStopsToggle = byClass(modal.dialog, 'retro-hard-stops-toggle')[0];
      hardStopsToggle.checked = false;
      hardStopsToggle.dispatchEvent('change');

      assert.equal(text(modal.elements.decision), 'steps • doneWhen • +1 add • 1 edit');

      button(modal.dialog, 'Apply').dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 10));

      assert.deepEqual(applied, [
        {
          steps: SAMPLE_PROPOSAL.steps,
          doneWhen: SAMPLE_PROPOSAL.doneWhen,
          hardStops: SAMPLE_CURRENT.hardStops,
          add: [1],
          edit: ['pb-1'],
          retire: [],
        },
      ]);
      assert.equal(modal.isClosed(), true);
    } finally {
      modal.close();
    }
  });

  it('calls onDiscard and closes, and keeps modal open on async rejection', async () => {
    const doc = createMockDocument();
    let discarded = 0;
    const modal = openRetroModal({
      current: SAMPLE_CURRENT,
      proposal: SAMPLE_PROPOSAL,
      onDiscard: async () => {
        discarded += 1;
      },
      doc,
    });
    try {
      button(modal.dialog, 'Discard').dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(discarded, 1);
      assert.equal(modal.isClosed(), true);
    } finally {
      modal.close();
    }

    const failing = openRetroModal({
      current: SAMPLE_CURRENT,
      proposal: SAMPLE_PROPOSAL,
      onApply: async () => {
        throw new Error('Failed to apply retro');
      },
      doc,
    });
    try {
      button(failing.dialog, 'Apply').dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(text(failing.elements.error), 'Failed to apply retro');
      assert.equal(failing.isClosed(), false);
      assert.equal(failing.getState().busy, false);
    } finally {
      failing.close();
    }
  });

  it('supports nested proposal.playbook and calm unchanged rendering when hard stops do not change', () => {
    const doc = createMockDocument();
    const applied = [];
    const modal = openRetroModal({
      current: {
        steps: ['Scout', 'Verify'],
        doneWhen: 'All green',
        hardStops: ['No force push'],
      },
      proposal: {
        playbook: {
          add: [{ content: 'Run full suite', reason: 'Catch regressions', checked: false }],
          edit: [{ id: 0, before: 'Old', after: 'New', reason: 'Clarify' }],
          retire: [{ id: 'old-1', title: 'Stale rule', reason: 'No longer relevant' }],
        },
      },
      onApply: (payload) => applied.push(payload),
      doc,
    });

    try {
      assert.equal(modal.elements.hardStops.className.includes('is-danger'), false);
      assert.equal(byClass(modal.elements.hardStops, 'retro-stop-item').filter((el) => el.className.includes('is-danger')).length, 0);
      assert.equal(byClass(modal.dialog, 'retro-add-checkbox')[0].checked, false);

      button(modal.dialog, 'Apply').dispatchEvent('click');
      assert.deepEqual(applied, [
        {
          steps: ['Scout', 'Verify'],
          doneWhen: 'All green',
          hardStops: ['No force push'],
          add: [],
          edit: [0],
          retire: ['old-1'],
        },
      ]);
    } finally {
      modal.close();
    }
  });

  it('renders Gaps, Bugs, and Interventions sections above changes and supports readOnly mode', () => {
    const doc = createMockDocument();
    const modal = openRetroModal({
      current: SAMPLE_CURRENT,
      proposal: SAMPLE_PROPOSAL,
      analysis: {
        gaps: [{ summary: 'Missing retry budget', evidence: ['goal:18', 'session:s-1'] }],
        bugs: [{ summary: 'Null deref on empty diff', evidence: ['session:s-2'] }],
        interventions: [{ summary: 'Operator restarted stalled worker', evidence: ['turn:4'] }],
      },
      readOnly: true,
      doc,
    });

    try {
      assert.match(text(modal.elements.gaps), /Missing retry budget/);
      assert.match(text(modal.elements.gaps), /goal:18/);
      assert.match(text(modal.elements.bugs), /Null deref on empty diff/);
      assert.match(text(modal.elements.interventions), /Operator restarted stalled worker/);

      // Verify Gaps, Bugs, Interventions appear above Steps/doneWhen/hardStops/Playbook
      const children = modal.elements.root.childNodes;
      assert.ok(children.indexOf(modal.elements.gaps) < children.indexOf(modal.elements.steps));
      assert.ok(children.indexOf(modal.elements.bugs) < children.indexOf(modal.elements.steps));
      assert.ok(children.indexOf(modal.elements.interventions) < children.indexOf(modal.elements.steps));

      assert.equal(modal.elements.primary.disabled, true);
      assert.equal(text(modal.elements.primary), 'Applied');
      assert.equal(text(modal.elements.discard), 'Close');
    } finally {
      modal.close();
    }
  });
});

describe('retro.css and index.html integration', () => {
  it('links retro.css in index.html and defines retro styles including red hard-stop flags', () => {
    const html = readFileSync(join(process.cwd(), 'web/public/index.html'), 'utf8');
    assert.equal(html.split('./retro.css').length - 1, 1);

    const css = readFileSync(join(process.cwd(), 'web/public/retro.css'), 'utf8');
    for (const selector of [
      '.retro-dialog',
      '.retro-root',
      '.retro-analysis-list',
      '.retro-analysis-item',
      '.retro-diff-cols',
      '.retro-step-item',
      '.retro-section.is-danger',
      '.retro-stop-item.is-danger',
      '.retro-playbook-item',
      '.retro-item-reason',
      '--color-danger',
    ]) {
      assert.ok(css.includes(selector), `Expected ${selector} in web/public/retro.css`);
    }
  });
});
