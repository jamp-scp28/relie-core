import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { h } from '../web/public/lib/h.mjs';
import { renderLoopPanel } from '../web/public/components/loop-panel.mjs';

/** Just enough DOM for `h()`. */
class MockNode {
  constructor(nodeType, tagName = null) {
    Object.assign(this, { nodeType, tagName, childNodes: [], attributes: {}, listeners: {}, className: '', disabled: false });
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
    assert.equal(text(byClass(el, 'loop-panel-count')[0]), 'step 2/3');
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

  it('pulses, gives the reason and offers Resume when paused', () => {
    const calls = [];
    const loop = { ...LOOP, state: { paused: true, pauseReason: 'needs review' } };
    const el = renderLoopPanel(h, { loop }, { onResume: () => calls.push('resume') });
    assert.equal(byClass(el, 'needs-attention')[0], el);
    assert.equal(text(byClass(el, 'loop-panel-reason')[0]), 'Paused: needs review');
    button(el, 'Resume').listeners.click();
    assert.deepEqual(calls, ['resume']);
    assert.equal(button(el, 'Pause'), undefined);
  });

  it('clamps the step number, accepts a step key and omits it with no steps', () => {
    const count = (loop) => byClass(renderLoopPanel(h, { loop }), 'loop-panel-count').map(text);
    assert.deepEqual(count({ ...LOOP, currentStep: 9 }), ['step 3/3']);
    assert.deepEqual(count({ ...LOOP, currentStep: 'review' }), ['step 3/3']);
    assert.deepEqual(count({ name: 'Bare', state: null }), []);
  });

  it('disables the buttons while busy', () => {
    const el = renderLoopPanel(h, { loop: { ...LOOP, ledger: [] }, busy: true });
    assert.deepEqual(byTag(el, 'BUTTON').map((b) => b.disabled), [true, true]);
  });

  it('attaches the chosen template when there is no loop', () => {
    const attached = [];
    const el = renderLoopPanel(h, { loop: null, loops: [{ id: 4, name: 'Ship', steps: 2 }] }, { onAttach: (id) => attached.push(id) });
    const [select] = byTag(el, 'SELECT');
    assert.equal(select.disabled, false);
    assert.deepEqual(byTag(select, 'OPTION').map(text), ['Attach a loop…', 'Ship (2 steps)']);
    select.listeners.change({ target: { value: '' } });
    select.listeners.change({ target: { value: '4' } });
    assert.deepEqual(attached, [4]);
    assert.equal(byTag(el, 'BUTTON').length, 0);
  });

  it('disables the picker while loading, empty or busy', () => {
    const select = (data) => byTag(renderLoopPanel(h, data), 'SELECT')[0];
    for (const [data, label] of [
      [{ loops: null }, 'Loading loops…'],
      [{ loops: [] }, 'No loop templates'],
      [{ loops: [{ id: 1, name: 'Ship' }], busy: true }, 'Attach a loop… Ship'],
    ]) {
      assert.equal(select(data).disabled, true, label);
      assert.equal(text(select(data)), label);
    }
  });

  it('never fetches and ships its styles', () => {
    const source = readFileSync(new URL('../web/public/components/loop-panel.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /fetch/);
    const css = readFileSync(new URL('../web/public/layout.css', import.meta.url), 'utf8');
    assert.match(css, /\.loop-panel \{/);
  });
});
