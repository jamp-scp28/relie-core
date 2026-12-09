import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { h } from '../web/public/lib/h.mjs';
import { renderMarkdown, stripHiddenTags } from '../web/public/lib/markdown.mjs';
import { openPauseReviewModal, renderPauseQuestions } from '../web/public/components/pause-review.mjs';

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

const SAMPLE_PAUSE = {
  goalId: 42,
  goalTitle: 'Ship Pause Review',
  loopName: 'Delivery Loop',
  stepTitle: 'Architecture Review',
  reason: 'Waiting for human answers before continuing.',
  sessionId: 'sess-abc-123456',
  isCauseSession: true,
  summary: 'Two quick decisions needed to unblock the next wave.',
  lastReply: [
    'Here is my **analysis**:',
    '',
    '- Option A keeps zero dependencies',
    '',
    '<loop-questions>{"questions":[]}</loop-questions>',
  ].join('\n'),
  followUp: [
    { role: 'user', text: 'Can we keep the existing schema?', time: '2026-12-08T18:10:00Z' },
    { role: 'assistant', text: 'Yes, `existing_schema` stays intact.', time: '2026-12-08T18:11:00Z' },
  ],
  questions: [
    {
      id: 'storage',
      header: 'Storage',
      question: 'Which storage backend should we use?',
      options: [
        { label: 'SQLite', description: 'Zero setup local file' },
        { label: 'Postgres', description: 'Shared server database' },
      ],
    },
    {
      question: 'Should we run migration automatically?',
      options: ['Yes', 'No'],
    },
  ],
};

describe('web/public/components/pause-review.mjs — renderPauseQuestions', () => {
  let prevDoc;
  before(() => {
    prevDoc = globalThis.document;
    globalThis.document = createMockDocument();
  });
  after(() => {
    globalThis.document = prevDoc;
  });

  it('renders summary, radio groups + Other input, discuss box, resume checkbox defaulting to isCauseSession, and sends payload', () => {
    const sent = [];
    const el = renderPauseQuestions(h, SAMPLE_PAUSE, { onAnswer: (p) => sent.push(p) });

    assert.equal(text(byClass(el, 'pause-questions-summary')[0]), SAMPLE_PAUSE.summary);
    const groups = byClass(el, 'pause-question');
    assert.equal(groups.length, 2);

    // Checkbox defaults to pause.isCauseSession (true here)
    const resumeCheckbox = byClass(el, 'pause-resume-after-checkbox')[0];
    assert.equal(resumeCheckbox.checked, true);
    assert.match(text(byClass(el, 'pause-resume-after')[0]), /Resume loop when this reply finishes/);

    // Select regular radio on question 1, type "Other" on question 2
    const q1Radios = byClass(groups[0], 'pause-question-radio');
    assert.equal(q1Radios.length, 3); // SQLite, Postgres, Other
    q1Radios[0].dispatchEvent('change');

    const q2OtherInput = byClass(groups[1], 'pause-question-other-input')[0];
    const q2OtherRadio = byClass(groups[1], 'pause-question-other-radio')[0];
    q2OtherInput.value = 'Only in dry-run mode';
    q2OtherInput.dispatchEvent('input', { target: q2OtherInput });
    assert.equal(q2OtherRadio.checked, true);

    // Discuss box
    const discuss = byClass(el, 'pause-discuss-input')[0];
    discuss.value = 'Please add a test for rollback.';

    button(el, 'Send').dispatchEvent('click');

    assert.deepEqual(sent, [
      {
        answers: {
          storage: 'SQLite',
          'Should we run migration automatically?': 'Only in dry-run mode',
        },
        message: 'Please add a test for rollback.',
        resumeAfter: true,
      },
    ]);
  });

  it('defaults resume checkbox to false when pause.isCauseSession is false and switches cleanly from Other back to option', () => {
    const sent = [];
    const pause = {
      isCauseSession: false,
      questions: [{ id: 'mode', question: 'Mode?', options: ['Fast', 'Safe'] }],
    };
    const el = renderPauseQuestions(h, pause, { onAnswer: (p) => sent.push(p) }, { compact: true });

    assert.ok(el.className.includes('is-compact'));
    assert.ok(button(el, 'Send').className.includes('btn-small'));
    assert.equal(byClass(el, 'pause-discuss-label').length, 0);

    const resumeCheckbox = byClass(el, 'pause-resume-after-checkbox')[0];
    assert.equal(resumeCheckbox.checked, false);

    const otherInput = byClass(el, 'pause-question-other-input')[0];
    otherInput.value = 'Custom';
    otherInput.dispatchEvent('input', { target: otherInput });

    // Now switch back to "Safe"
    const radios = byClass(el, 'pause-question-radio');
    radios[1].dispatchEvent('change');

    // Toggle resume checkbox on and submit via Ctrl+Enter
    resumeCheckbox.checked = true;
    const discuss = byClass(el, 'pause-discuss-input')[0];
    discuss.value = 'Go ahead';
    discuss.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, preventDefault() {} });

    assert.deepEqual(sent, [
      {
        answers: { mode: 'Safe' },
        message: 'Go ahead',
        resumeAfter: true,
      },
    ]);
  });
});

describe('web/public/components/pause-review.mjs — openPauseReviewModal', () => {
  it('displays reason, markdown lastReply (hiding <loop-questions>), followUp turns, and handles onOpenSession, onAnswer, and onResume', async () => {
    const doc = createMockDocument();
    const answered = [];
    const resumed = [];
    const openedSessions = [];

    const modal = openPauseReviewModal({
      pause: SAMPLE_PAUSE,
      onAnswer: async (payload) => {
        answered.push(payload);
        return {
          followUp: [
            ...SAMPLE_PAUSE.followUp,
            { role: 'user', text: payload.message || 'Answered' },
          ],
        };
      },
      onResume: async (payload) => {
        resumed.push(payload);
      },
      onOpenSession: (sid) => openedSessions.push(sid),
      doc,
    });

    try {
      // Reason
      const reasonText = text(byClass(modal.dialog, 'pause-review-reason')[0]);
      assert.match(reasonText, /Waiting for human answers before continuing\./);

      // Last reply as markdown with <loop-questions> hidden
      const replyEl = byClass(modal.dialog, 'pause-review-markdown')[0];
      assert.ok(replyEl.innerHTML.includes('<strong>analysis</strong>'));
      assert.ok(replyEl.innerHTML.includes('<li>Option A keeps zero dependencies</li>'));
      assert.ok(!replyEl.innerHTML.includes('loop-questions'));

      // Follow-up turns
      const turns = byClass(modal.dialog, 'pause-review-turn');
      assert.equal(turns.length, 2);
      assert.ok(turns[0].className.includes('pause-review-turn--user'));
      assert.ok(turns[1].className.includes('pause-review-turn--agent'));
      assert.ok(byClass(turns[1], 'pause-review-turn-body')[0].innerHTML.includes('<code>existing_schema</code>'));

      // Open session button
      button(modal.dialog, 'Open session').dispatchEvent('click');
      assert.deepEqual(openedSessions, ['sess-abc-123456']);

      // Answer questions via Send
      const discuss = byClass(modal.dialog, 'pause-discuss-input')[0];
      discuss.value = 'Looks good';
      button(modal.dialog, 'Send').dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 10));

      assert.equal(answered.length, 1);
      assert.equal(answered[0].message, 'Looks good');
      assert.equal(answered[0].resumeAfter, true);
      assert.equal(modal.isClosed(), false);
      assert.equal(byClass(modal.dialog, 'pause-review-turn').length, 3);

      // Resume with instructions & markStepDone
      modal.elements.instructionsInput.value = 'Proceed with step 3';
      modal.elements.markDoneCheckbox.checked = true;
      button(modal.dialog, 'Resume loop').dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 10));

      assert.deepEqual(resumed, [{ instructions: 'Proceed with step 3', markStepDone: true }]);
      assert.equal(modal.isClosed(), true);
    } finally {
      modal.close();
    }
  });

  it('keeps modal open and shows error if onResume or onAnswer rejects', async () => {
    const doc = createMockDocument();
    const modal = openPauseReviewModal({
      pause: { reason: 'Paused', questions: [] },
      onAnswer: async () => {
        throw new Error('Failed to post reply');
      },
      onResume: async () => {
        throw new Error('Failed to resume loop');
      },
      doc,
    });

    try {
      button(modal.dialog, 'Send').dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(text(modal.elements.error), 'Failed to post reply');
      assert.equal(modal.isClosed(), false);

      button(modal.dialog, 'Resume loop').dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(text(modal.elements.error), 'Failed to resume loop');
      assert.equal(modal.isClosed(), false);
    } finally {
      modal.close();
    }
  });
});

describe('web/public/lib/markdown.mjs — loop-questions hidden tag', () => {
  it('strips <loop-questions> blocks while preserving them inside code fences and inline code', () => {
    const md = [
      'Before question.',
      '',
      '<loop-questions>',
      '{"summary":"Pick one","questions":[{"question":"A or B?"}]}',
      '</loop-questions>',
      '',
      'Inline `<loop-questions>kept</loop-questions>` stays.',
      '',
      '```xml',
      '<loop-questions>also kept</loop-questions>',
      '```',
    ].join('\n');

    const stripped = stripHiddenTags(md);
    assert.ok(stripped.includes('Before question.'));
    assert.ok(!stripped.includes('"Pick one"'));
    assert.ok(stripped.includes('`<loop-questions>kept</loop-questions>`'));
    assert.ok(stripped.includes('<loop-questions>also kept</loop-questions>'));

    const html = renderMarkdown('Hi\n<loop-questions>{"x":1}');
    assert.ok(html.includes('<p>Hi</p>'));
    assert.ok(!html.includes('loop-questions'));
  });
});

describe('pause-review.css and index.html integration', () => {
  it('links pause-review.css in index.html and defines pause-review styles', () => {
    const html = readFileSync(join(process.cwd(), 'web/public/index.html'), 'utf8');
    assert.equal(html.split('./pause-review.css').length - 1, 1);

    const css = readFileSync(join(process.cwd(), 'web/public/pause-review.css'), 'utf8');
    for (const selector of [
      '.pause-review-root',
      '.pause-review-reason',
      '.pause-review-markdown',
      '.pause-review-turn',
      '.pause-questions',
      '.pause-questions.is-compact',
      '.pause-question-other-input',
      '.pause-discuss-input',
      '.pause-resume-after',
    ]) {
      assert.ok(css.includes(selector), `Expected ${selector} in web/public/pause-review.css`);
    }
  });
});
