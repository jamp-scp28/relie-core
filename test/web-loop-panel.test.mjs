import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { h } from '../web/public/lib/h.mjs';
import { renderLoopPanel } from '../web/public/components/loop-panel.mjs';

/** Just enough DOM for `h()`. */
class MockNode {
  constructor(nodeType, tagName = null) {
    Object.assign(this, { nodeType, tagName, childNodes: [], attributes: {}, listeners: {}, className: '', disabled: false, style: {} });
  }
  appendChild(child) {
    this.childNodes.push(child);
    return child;
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
}

const findAll = (node, pred) => [
  ...(pred(node) ? [node] : []),
  ...node.childNodes.flatMap((c) => findAll(c, pred)),
];
const byTag = (root, tag) => findAll(root, (n) => n.tagName === tag);
const byClass = (root, cls) => findAll(root, (n) => n.className.split(' ').includes(cls));
const text = (node) => (node.nodeType === 3 ? node.textContent : node.childNodes.map(text).join(' '));
const button = (root, label) => byTag(root, 'BUTTON').find((b) => text(b) === label);

const LOOP = {
  name: 'Ship',
  currentStep: 1,
  stepsCount: 3,
  state: {},
  ledger: [
    {
      key: 'plan',
      title: 'Plan',
      status: 'done',
      summary: 'Plan agreed',
      refs: { sessions: ['sess-1'], batches: [7], prUrl: 'https://example.test/pr/3' },
    },
    { key: 'build', title: 'Build', status: 'in_progress', refs: { sessions: [], batches: [], prUrl: null } },
    { key: 'review', title: 'Review', status: 'pending', refs: { sessions: [], batches: [], prUrl: 'javascript:alert(1)' } },
  ],
};

describe('web/public/components/loop-panel', () => {
  let previousDocument;
  before(() => {
    previousDocument = globalThis.document;
    globalThis.document = {
      createElement: (tag) => new MockNode(1, tag.toUpperCase()),
      createTextNode: (value) => Object.assign(new MockNode(3), { textContent: String(value) }),
    };
  });
  after(() => {
    globalThis.document = previousDocument;
  });

  it('shows the name, step position, step statuses and links', () => {
    const opened = [];
    const batches = [];
    const el = renderLoopPanel(h, { loop: LOOP }, { onOpenSession: (id) => opened.push(id), onOpenBatch: (id) => batches.push(id) });

    assert.equal(text(byClass(el, 'loop-panel-name')[0]), 'Ship');
    assert.deepEqual(byClass(el, 'loop-panel-count').map(text), ['step 2/3', '1/3 done']);
    assert.deepEqual(byClass(el, 'loop-panel-status').map(text), ['done', 'in progress', 'pending']);
    assert.match(text(el), /Plan agreed/);

    button(el, 'session sess-1').listeners.click();
    button(el, 'batch #7').listeners.click();
    assert.deepEqual(opened, ['sess-1']);
    assert.deepEqual(batches, [7]);

    const anchors = byTag(el, 'A');
    assert.equal(anchors.length, 1, 'the javascript: URL is not linked');
    assert.equal(anchors[0].attributes.href, 'https://example.test/pr/3');
    assert.equal(anchors[0].attributes.rel, 'noopener noreferrer');
    assert.equal(byTag(el, 'SELECT').length, 0);
  });

  it('shows batches as text without onOpenBatch', () => {
    const el = renderLoopPanel(h, { loop: LOOP }, {});
    assert.equal(button(el, 'batch #7'), undefined);
    assert.equal(text(byClass(el, 'loop-panel-ref')[0]), 'batch #7');
  });

  it('offers Pause and Detach while running', () => {
    const calls = [];
    const el = renderLoopPanel(h, { loop: LOOP }, { onPause: () => calls.push('pause'), onDetach: () => calls.push('detach') });
    button(el, 'Pause').listeners.click();
    button(el, 'Detach').listeners.click();
    assert.deepEqual(calls, ['pause', 'detach']);
    assert.equal(button(el, 'Resume'), undefined);
    assert.equal(byClass(el, 'needs-attention').length, 0);
    assert.equal(byClass(el, 'loop-panel-reason').length, 0);
  });

  it('shows the live activity strip between sessions, but not while paused', () => {
    const activity = { state: 'thinking', text: 'Coordinator is choosing the next step…', busy: true };
    const el = renderLoopPanel(h, { loop: LOOP, activity }, {});
    const strip = byClass(el, 'loop-activity')[0];
    assert.ok(strip, 'activity strip rendered');
    assert.equal(strip.attributes.role, 'status');
    assert.equal(text(byClass(el, 'loop-activity-text')[0]), 'Coordinator is choosing the next step…');
    const paused = renderLoopPanel(h, { loop: { ...LOOP, state: { paused: true, pauseReason: 'x' } }, activity }, {});
    assert.equal(byClass(paused, 'loop-activity').length, 0);
  });

  it('pulses, gives the reason and offers only Review pause when paused (it holds Resume)', () => {
    const calls = [];
    const loop = { ...LOOP, state: { paused: true, pauseReason: 'needs review' } };
    const el = renderLoopPanel(h, { loop }, { onReviewPause: () => calls.push('review'), onResume: () => calls.push('resume') });
    assert.equal(byClass(el, 'needs-attention')[0], el);
    assert.equal(text(byClass(el, 'loop-panel-reason')[0]), 'Paused: needs review');
    button(el, 'Review pause').listeners.click();
    assert.deepEqual(calls, ['review']);
    assert.equal(button(el, 'Resume…'), undefined, 'no duplicate Resume button next to Review pause');
    assert.equal(button(el, 'Pause'), undefined);

    // Falls back to onResume when onReviewPause is not provided
    const fallbackCalls = [];
    const elFallback = renderLoopPanel(h, { loop }, { onResume: () => fallbackCalls.push('resume') });
    button(elFallback, 'Review pause').listeners.click();
    assert.deepEqual(fallbackCalls, ['resume']);
  });

  it('keeps pause review accessible while reading another step in Study', () => {
    const calls = [];
    const loop = { ...LOOP, state: { paused: true, pauseReason: 'Confirm release' } };
    const reader = { key: 'plan', onSelect: (key) => { reader.key = key; } };
    const open = () => renderLoopPanel(h, { loop, reader }, { onReviewPause: () => calls.push('review') });
    const plan = open();
    assert.equal(text(byTag(plan, 'H2')[0]), 'Plan');
    assert.match(text(plan), /Plan agreed/);
    button(plan, 'Review pause').listeners.click();
    assert.deepEqual(calls, ['review']);
    button(plan, 'Current step ↗').listeners.click();
    const current = open();
    assert.equal(text(byTag(current, 'H2')[0]), 'Build');
    assert.match(text(current), /Confirm release/);
    assert.equal(byTag(current, 'BUTTON').filter((b) => text(b) === 'Review pause').length, 1);
  });

  it('shows a finished loop as finished with Close goal, not as an amber pause', () => {
    const calls = [];
    const loop = { ...LOOP, state: { paused: true, lastDecision: 'done', pauseReason: 'All steps reached.' } };
    const el = renderLoopPanel(h, { loop }, { onComplete: () => calls.push('complete'), onResume: () => calls.push('resume') });
    assert.ok(el.className.includes('is-finished'));
    assert.equal(byClass(el, 'loop-panel-reason').length, 0);
    assert.match(text(byClass(el, 'loop-panel-finished')[0]), /Loop finished .* All steps reached\./);
    button(el, 'Close goal').listeners.click();
    button(el, 'Resume…').listeners.click();
    assert.deepEqual(calls, ['complete', 'resume']);
  });

  it('shows a closed goal loop as history: no pulse, no controls, no active step', () => {
    const loop = { ...LOOP, state: { paused: true, lastDecision: 'done', pauseReason: 'All steps reached.' } };
    const el = renderLoopPanel(h, { loop, closed: true });
    assert.ok(el.className.includes('is-closed'));
    assert.equal(byClass(el, 'needs-attention').length, 0);
    assert.equal(byTag(el, 'BUTTON').filter((b) => ['Resume…', 'Pause', 'Detach', 'Close goal'].includes(text(b))).length, 0);
    assert.equal(byClass(el, 'is-active').length, 0);
    assert.match(text(el), /Goal closed/);
  });

  it('clamps the step number, accepts a step key and omits it with no steps', () => {
    const count = (loop) => byClass(renderLoopPanel(h, { loop }), 'loop-panel-count').map(text)[0];
    assert.equal(count({ ...LOOP, currentStep: 9 }), 'step 3/3');
    assert.equal(count({ ...LOOP, currentStep: 'review' }), 'step 3/3');
    assert.equal(count({ name: 'Bare', state: null }), undefined);
  });

  it('disables the buttons while busy', () => {
    const el = renderLoopPanel(h, { loop: { ...LOOP, ledger: [] }, busy: true });
    assert.deepEqual(byTag(el, 'BUTTON').map((b) => b.disabled), [true, true]);
  });

  it('marks the active step and shows AI-added steps, subtasks and notes', () => {
    const loop = {
      ...LOOP,
      ledger: [
        LOOP.ledger[0],
        {
          ...LOOP.ledger[1],
          notes: ['Split the API work first'],
          subtasks: [
            { title: 'Add route', status: 'done' },
            { title: 'Add tests', status: 'pending' },
          ],
        },
        { key: 'docs', title: 'Write docs', status: 'pending', source: 'orchestrator', refs: {} },
      ],
    };
    const el = renderLoopPanel(h, { loop });
    const steps = byClass(el, 'loop-panel-step');
    assert.ok(steps[1].className.includes('is-active'), 'the in-progress step is active');
    assert.equal(steps[0].className.includes('is-active'), false);
    assert.equal(text(byClass(steps[1], 'loop-panel-sub-head')[0]), 'Subtasks 1/2');
    assert.deepEqual(byClass(steps[1], 'loop-panel-subtask').map((n) => n.className), [
      'loop-panel-subtask is-done',
      'loop-panel-subtask is-pending',
    ]);
    assert.match(text(byClass(steps[1], 'loop-panel-notes')[0]), /Split the API work first/);
    assert.ok(steps[2].className.includes('is-added'));
    assert.match(text(steps[2]), /added by AI/);
  });

  it('calls the next pending step "next" when nothing is running', () => {
    const loop = { ...LOOP, ledger: [LOOP.ledger[0], { ...LOOP.ledger[1], status: 'pending' }, LOOP.ledger[2]] };
    const el = renderLoopPanel(h, { loop });
    assert.deepEqual(byClass(el, 'loop-panel-status').map(text), ['done', 'next', 'pending']);
  });

  it('offers one Attach button per template when there is no loop', () => {
    const attached = [];
    const el = renderLoopPanel(
      h,
      { loop: null, loops: [{ id: 4, name: 'Ship', steps: 2 }, { id: 5, name: 'Fix' }] },
      { onAttach: (id) => attached.push(id) },
    );
    const buttons = byClass(el, 'loop-panel-attach');
    assert.deepEqual(buttons.map(text), ['＋ Attach Ship (2 steps)', '＋ Attach Fix']);
    assert.equal(buttons[0].disabled, false);
    buttons[1].listeners.click();
    assert.deepEqual(attached, [5]);
    assert.equal(byTag(el, 'SELECT').length, 0);
  });

  it('explains loading and empty template lists and disables attach while busy', () => {
    assert.match(text(renderLoopPanel(h, { loops: null })), /Loading loops/);
    assert.match(text(renderLoopPanel(h, { loops: [] })), /No loop templates yet/);
    const busy = renderLoopPanel(h, { loops: [{ id: 1, name: 'Ship' }], busy: true });
    assert.equal(byClass(busy, 'loop-panel-attach')[0].disabled, true);
  });

  it('shows a Manage loops button when onManageLoops is provided (unattached and attached, but not closed)', () => {
    const calls = [];
    const onManageLoops = () => calls.push('manage');

    const emptyEl = renderLoopPanel(h, { loop: null, loops: [] }, { onManageLoops });
    const emptyBtn = button(emptyEl, 'Manage loops');
    assert.ok(emptyBtn, 'Manage loops shown when no templates exist');
    emptyBtn.listeners.click();

    const attachEl = renderLoopPanel(h, { loop: null, loops: [{ id: 1, name: 'Ship', steps: 2 }] }, { onManageLoops });
    const attachBtn = button(attachEl, 'Manage loops');
    assert.ok(attachBtn, 'Manage loops shown alongside attach buttons');
    attachBtn.listeners.click();

    const activeEl = renderLoopPanel(h, { loop: LOOP }, { onManageLoops });
    const activeBtn = button(activeEl, 'Manage loops');
    assert.ok(activeBtn, 'Manage loops shown when loop is attached');
    activeBtn.listeners.click();

    assert.deepEqual(calls, ['manage', 'manage', 'manage']);

    const withoutHandler = renderLoopPanel(h, { loop: null, loops: [] }, {});
    assert.equal(button(withoutHandler, 'Manage loops'), undefined);

    const closedEl = renderLoopPanel(h, { loop: LOOP, closed: true }, { onManageLoops });
    assert.equal(button(closedEl, 'Manage loops'), undefined);
  });

  it('never fetches and ships its styles', () => {
    const source = readFileSync(new URL('../web/public/components/loop-panel.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /fetch/);
    const css = readFileSync(new URL('../web/public/layout.css', import.meta.url), 'utf8');
    assert.match(css, /\.loop-panel \{/);
  });
});
