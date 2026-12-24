import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { h } from '../web/public/lib/h.mjs';
import { renderMarkdown, stripHiddenTags } from '../web/public/lib/markdown.mjs';
import { openPauseReviewModal, renderPauseQuestions } from '../web/public/components/pause-review.mjs';
import { openModal } from '../web/public/components/modal.mjs';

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
    const q1Choices = byClass(groups[0], 'pause-card');
    assert.equal(q1Choices.length, 3); // SQLite, Postgres, custom card
    q1Choices[0].dispatchEvent('click');
    assert.equal(q1Choices[0].getAttribute('aria-checked'), 'true');

    const q2Other = byClass(groups[1], 'pause-seg-opt').find((b) => text(b) === 'Other');
    q2Other.dispatchEvent('click');
    const q2OtherInput = byClass(groups[1], 'pause-question-other-input')[0];
    q2OtherInput.value = 'Only in dry-run mode';
    q2OtherInput.dispatchEvent('input', { target: q2OtherInput });
    assert.equal(q2Other.getAttribute('aria-checked'), 'true');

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

    const segs = byClass(el, 'pause-seg-opt');
    segs.find((b) => text(b) === 'Other').dispatchEvent('click');
    const otherInput = byClass(el, 'pause-question-other-input')[0];
    otherInput.value = 'Custom';
    otherInput.dispatchEvent('input', { target: otherInput });

    // Now switch back to "Safe"
    segs.find((b) => text(b) === 'Safe').dispatchEvent('click');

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
  const CHECKPOINT = {
    ...SAMPLE_PAUSE,
    stepLabel: 'step 2/4',
    lastDoneStep: 'Scout (read-only)',
    questions: [
      {
        id: 'flag',
        text: 'What should the feature flag name be?',
        options: ['enablePauseReviewSmoke', 'pauseReviewEnabled', 'smokeTestFlag'],
        optionDescriptions: ['Matches loop & action verb', 'Boolean suffix convention', 'Short test-scoped name'],
        recommended: 'enablePauseReviewSmoke',
        hint: 'camelCase identifier',
        allowOther: true,
      },
      { id: 'default', text: 'Default value', options: ['false', 'true'], allowOther: true },
      { id: 'scope', text: 'Flag scope', options: ['workspace', 'global'], allowOther: true },
    ],
  };

  it('renders the checkpoint header, calm context strip, cards + segmented controls and a live decision', () => {
    const doc = createMockDocument();
    const opened = [];
    const modal = openPauseReviewModal({ pause: CHECKPOINT, onAnswer: async () => ({}), onOpenSession: (sid) => opened.push(sid), doc });
    try {
      assert.match(text(modal.header), /Loop checkpoint • step 2\/4/);
      assert.match(text(modal.header), /Awaiting input/);
      assert.match(text(modal.header), /Pause review — Goal #42/);
      assert.match(text(modal.header), /Ship Pause Review • Delivery Loop • sess-abc-1234/);

      const strip = text(byClass(modal.dialog, 'pause-review-reason')[0]);
      assert.match(strip, /Two quick decisions needed/);
      assert.equal(modal.elements.reason.getAttribute('title'), 'Paused: Waiting for human answers before continuing.');
      assert.match(strip, /3 decisions/);

      // Q1 as option cards with the recommended one suggested + preselected, plus a custom card
      const cards = byClass(modal.dialog, 'pause-card');
      assert.equal(cards.length, 4);
      assert.match(text(cards[0]), /enablePauseReviewSmoke Matches loop & action verb Suggested/);
      assert.equal(cards[0].getAttribute('aria-checked'), 'true');
      assert.ok(byClass(modal.dialog, 'pause-card-custom')[0]);

      // Q2/Q3 as segmented controls side by side, each with Other
      assert.equal(byClass(modal.dialog, 'pause-seg').length, 2);
      assert.equal(byClass(modal.dialog, 'pause-q-row').length, 1);
      assert.equal(text(modal.elements.decision), 'enablePauseReviewSmoke');

      const segs = byClass(modal.dialog, 'pause-seg-opt');
      segs.find((b) => text(b) === 'false').dispatchEvent('click');
      segs.find((b) => text(b) === 'workspace').dispatchEvent('click');
      assert.equal(text(modal.elements.decision), 'enablePauseReviewSmoke • false • workspace');

      // Typing a custom flag name selects the custom card
      const customInput = byClass(byClass(modal.dialog, 'pause-card-custom')[0], 'pause-question-other-input')[0];
      customInput.value = 'pauseSmokeFlag';
      customInput.dispatchEvent('input', { target: customInput });
      assert.equal(cards[0].getAttribute('aria-checked'), 'false');
      assert.equal(text(modal.elements.decision), 'pauseSmokeFlag • false • workspace');

      // Segmented Other reveals its input
      const scopeOther = byClass(modal.dialog, 'pause-seg-custom')[1];
      assert.equal(scopeOther.hidden, true);
      segs.filter((b) => text(b) === 'Other')[1].dispatchEvent('click');
      assert.equal(scopeOther.hidden, false);

      button(modal.dialog, 'Open session').dispatchEvent('click');
      assert.deepEqual(opened, ['sess-abc-123456']);
    } finally {
      modal.close();
    }
  });

  it('shows the reply and follow-up, sends without resuming, then Resume loop sends answers with resumeAfter and closes', async () => {
    const doc = createMockDocument();
    const answered = [];
    const modal = openPauseReviewModal({
      pause: CHECKPOINT,
      onAnswer: async (payload) => {
        answered.push(payload);
        return { followUp: [...SAMPLE_PAUSE.followUp, { role: 'user', text: payload.message || 'Answered' }] };
      },
      doc,
    });

    try {
      const replyEl = byClass(modal.dialog, 'pause-review-markdown')[0];
      assert.ok(replyEl.innerHTML.includes('<strong>analysis</strong>'));
      assert.ok(!replyEl.innerHTML.includes('loop-questions'));
      const turns = byClass(modal.dialog, 'pause-review-turn');
      assert.equal(turns.length, 2);
      assert.ok(turns[0].className.includes('pause-review-turn--user'));
      assert.ok(byClass(turns[1], 'pause-review-turn-body')[0].innerHTML.includes('<code>existing_schema</code>'));

      // More options: note + send without resuming keeps the modal open
      modal.elements.discussInput.value = 'Looks good';
      button(modal.dialog, 'Send without resuming').dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(answered[0], { answers: { flag: 'enablePauseReviewSmoke' }, message: 'Looks good', resumeAfter: false });
      assert.equal(modal.isClosed(), false);
      assert.equal(byClass(modal.dialog, 'pause-review-turn').length, 3);
      assert.equal(modal.elements.discussInput.value, '');

      // Selections survive the re-render; primary sends answers and resumes after the reply
      const segs = byClass(modal.dialog, 'pause-seg-opt');
      segs.find((b) => text(b) === 'true').dispatchEvent('click');
      button(modal.dialog, 'Resume loop').dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(answered[1], { answers: { flag: 'enablePauseReviewSmoke', default: 'true' }, message: '', resumeAfter: true });
      assert.equal(modal.isClosed(), true);
    } finally {
      modal.close();
    }
  });

  it('resumes without answering from More options, and resumes directly when there is nothing to answer', async () => {
    const doc = createMockDocument();
    const resumed = [];
    const answered = [];
    const modal = openPauseReviewModal({
      pause: CHECKPOINT,
      onAnswer: async (p) => answered.push(p),
      onResume: async (p) => resumed.push(p),
      doc,
    });
    modal.elements.instructionsInput.value = 'Proceed with step 3';
    modal.elements.markDoneCheckbox.checked = true;
    button(modal.dialog, 'Resume without answering').dispatchEvent('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(resumed, [{ instructions: 'Proceed with step 3', markStepDone: true }]);
    assert.deepEqual(answered, []);
    assert.equal(modal.isClosed(), true);

    const plain = openPauseReviewModal({ pause: { goalId: 7, reason: 'Budget reached', questions: [] }, onResume: async (p) => resumed.push(p), doc });
    assert.equal(byClass(plain.dialog, 'pause-card').length, 0);
    assert.equal(plain.elements.more.hidden, true);
    assert.equal(plain.elements.resume.hidden, false);
    assert.match(text(plain.elements.reason), /Budget reached/);
    const done = openPauseReviewModal({ pause: { reason: 'Need a call', lastDoneStep: 'Scout', questions: [] }, doc });
    assert.match(text(done.elements.reason), /Scout completed\. Need a call/);
    done.close();
    assert.equal(text(plain.elements.decision), 'Resume as is');
    plain.elements.instructionsInput.value = 'Raise the budget';
    button(plain.dialog, 'Resume loop').dispatchEvent('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(resumed[1], { instructions: 'Raise the budget', markStepDone: false });
    assert.equal(plain.isClosed(), true);
  });

  it('keeps the modal open and shows the error if onResume or onAnswer rejects', async () => {
    const doc = createMockDocument();
    const plain = openPauseReviewModal({
      pause: { reason: 'Paused', questions: [] },
      onResume: async () => {
        throw new Error('Failed to resume loop');
      },
      doc,
    });
    try {
      button(plain.dialog, 'Resume loop').dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(text(plain.elements.error), 'Failed to resume loop');
      assert.equal(plain.isClosed(), false);
    } finally {
      plain.close();
    }

    const withQuestions = openPauseReviewModal({
      pause: CHECKPOINT,
      onAnswer: async () => {
        throw new Error('Failed to post reply');
      },
      doc,
    });
    try {
      button(withQuestions.dialog, 'Resume loop').dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(text(withQuestions.elements.error), 'Failed to post reply');
      assert.equal(withQuestions.isClosed(), false);
      assert.equal(withQuestions.getState().busy, false);
    } finally {
      withQuestions.close();
    }
  });

  it('keeps confirmation explicit across modal refreshes and isolates drafts by session', () => {
    const pause = {
      sessionId: 's1',
      questions: [
        { id: 'mode', text: 'Mode?', options: ['Fast', 'Full'], recommended: 'Fast' },
        { id: 'publish', type: 'confirm', text: 'Publish?', default: 'Yes', impact: 'Public' },
      ],
    };
    const modal = openPauseReviewModal({ pause, onAnswer: async () => ({}), doc: createMockDocument() });
    try {
      assert.deepEqual(modal.getAnswers(), { mode: 'Fast' });
      assert.equal(modal.elements.primary.disabled, true);
      button(modal.dialog, 'Full').dispatchEvent('click');
      button(modal.dialog, 'No').dispatchEvent('click');
      assert.deepEqual(modal.getAnswers(), { mode: 'Full', publish: 'No' });
      assert.equal(modal.elements.primary.disabled, false);
      modal.setPause({ ...pause, questions: [pause.questions[0], { ...pause.questions[1], impact: 'New terms' }] });
      assert.deepEqual(modal.getAnswers(), { mode: 'Full' });
      assert.equal(modal.elements.primary.disabled, true);
      modal.setPause({ ...pause, sessionId: 's2' });
      assert.deepEqual(modal.getAnswers(), { mode: 'Fast' });
    } finally {
      modal.close();
    }
  });

  it('disables Resume loop until an answer or note exists when nothing is preselected', () => {
    const doc = createMockDocument();
    const modal = openPauseReviewModal({
      pause: { goalId: 1, sessionId: 's1', questions: [{ id: 'q', text: 'Pick?', options: ['A', 'B'] }] },
      onAnswer: async () => ({}),
      doc,
    });
    try {
      assert.equal(modal.elements.primary.disabled, true);
      assert.equal(text(modal.elements.decision), 'Pick an answer to continue');
      byClass(modal.dialog, 'pause-seg-opt')[0].dispatchEvent('click');
      assert.equal(modal.elements.primary.disabled, false);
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
    for (const name of ['question-input.css', 'review-artifact.css']) {
      assert.ok(!html.includes(name));
      assert.equal(css.split('@import "./' + name + '";').length - 1, 1);
      assert.ok(readFileSync(join(process.cwd(), 'web/public', name), 'utf8').trim());
    }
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

describe('inline sheet (Study workspace)', () => {
  it('mounts the pause review in a container without a backdrop, page-wide keys or focus trap', () => {
    const doc = createMockDocument();
    const sheet = doc.createElement('div');
    const modal = openPauseReviewModal({
      pause: { goalId: 7, goalTitle: 'Goal', reason: 'Paused', questions: [], followUp: [] },
      onAnswer: async () => ({}),
      doc,
      openModal: (opts) => openModal({ ...opts, container: sheet, inline: true }),
    });
    assert.equal(sheet.childNodes.length, 1);
    assert.equal(sheet.childNodes[0].className, 'modal-inline', 'not .modal-backdrop, so global shortcuts stay on');
    assert.equal(doc.body.childNodes.length, 0);
    assert.equal(modal.dialog.getAttribute('role'), 'region');
    assert.equal(modal.dialog.getAttribute('aria-modal'), null);
    assert.equal((doc.listeners.keydown ?? []).length, 0, 'no document keydown listener');
    let prevented = false;
    modal.dialog.dispatchEvent('keydown', { key: 'Tab', preventDefault: () => { prevented = true; } });
    assert.equal(prevented, false, 'Tab is not trapped');
    modal.dialog.dispatchEvent('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
    assert.equal(modal.isClosed(), true);
    assert.equal(sheet.childNodes.length, 0);
  });

  it('keeps the overlay modal by default', () => {
    const doc = createMockDocument();
    const modal = openModal({ title: 'x', doc });
    assert.equal(doc.body.childNodes[0].className, 'modal-backdrop');
    assert.equal(modal.dialog.getAttribute('aria-modal'), 'true');
    assert.equal(doc.listeners.keydown.length, 1);
    modal.close();
  });
});

describe('pause review — rich questions and shared artifact', () => {
  it('renders inline rich multi + confirm questions and the review artifact with lazy evidence in the modal', async () => {
    const prev = globalThis.document;
    const doc = createMockDocument();
    globalThis.document = doc;
    try {
      const sent = [];
      const questions = [
        { id: 'scope', type: 'multi', question: 'Scopes?', options: ['a', 'b'] },
        { id: 'ok', type: 'confirm', question: 'Proceed?' },
      ];
      const el = renderPauseQuestions(h, { questions }, { onAnswer: (p) => sent.push(p) });
      byClass(el, 'pause-card').find((b) => text(b) === 'a').dispatchEvent('click');
      byClass(el, 'pause-card').find((b) => text(b) === 'b').dispatchEvent('click');
      button(el, 'Send').dispatchEvent('click');
      assert.deepEqual(sent[0].answers, { scope: ['a', 'b'] }); // confirm needs explicit consent

      const review = {
        id: 'r1', rev: 1, thesis: 'Ship it', provenance: 'test', blocks: [], risks: [],
        disclosures: [{ target_id: 't1', title: 'Evidence', summary: 's' }],
      };
      const modal = openPauseReviewModal({
        pause: { sessionId: 's1', review, questions }, doc, container: doc.body, onAnswer: async () => ({}),
        loadDetail: async () => 'detail',
      });
      assert.equal(modal.elements.artifact.hidden, false);
      assert.match(text(modal.elements.artifact), /Ship it/);
      modal.close();
    } finally {
      globalThis.document = prev;
    }
  });

  it('hides the artifact section on first render when the pause has no review (G8)', () => {
    const modal = openPauseReviewModal({
      pause: { sessionId: 's1', questions: [{ id: 'q', text: 'Pick?', options: ['A', 'B'] }] },
      onAnswer: async () => ({}),
      doc: createMockDocument(),
    });
    try {
      assert.equal(modal.elements.artifact.hidden, true);
    } finally {
      modal.close();
    }
  });

  it('Accept defaults & resume fills safe defaults, waits for explicit consent, then resumes (G5)', async () => {
    const doc = createMockDocument();
    const answered = [];
    const modal = openPauseReviewModal({
      pause: {
        goalId: 1,
        sessionId: 's1',
        questions: [
          { id: 'mode', type: 'single', question: 'Mode?', options: ['fast', 'safe'], recommended: 'safe' },
          { id: 'areas', type: 'multi', question: 'Areas?', options: ['api', 'ui', 'db'], recommended: ['api', 'ui'] },
          { id: 'ok', type: 'confirm', question: 'Write to prod?' },
        ],
      },
      onAnswer: async (p) => { answered.push(p); return {}; },
      doc,
    });
    try {
      const defaults = () => button(modal.dialog, 'Accept defaults & resume');
      assert.ok(defaults());
      // Typed questions are not preselected, and consent can never be defaulted.
      assert.equal(defaults().disabled, true);
      const choices = () => [...byClass(modal.dialog, 'pause-card'), ...byClass(modal.dialog, 'pause-seg-opt')];
      choices().find((b) => text(b) === 'Yes').dispatchEvent('click');
      assert.equal(defaults().disabled, false);
      defaults().dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(answered.length, 1);
      assert.equal(answered[0].resumeAfter, true);
      assert.deepEqual(answered[0].answers, { mode: 'safe', areas: ['api', 'ui'], ok: 'Yes' });
    } finally {
      if (!modal.isClosed()) modal.close();
    }
  });
});
