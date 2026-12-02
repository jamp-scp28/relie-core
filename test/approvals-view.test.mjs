import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { approvalsKey, renderApprovalsView, triageBadge } from '../src/app/views/approvals.mjs';

function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

const TOOL_APPROVAL = {
  id: 'apr-1',
  sessionId: 'sess-1',
  sessionTitle: 'Auth refactor',
  tool: 'Bash',
  summary: 'Run unit test suite',
  input: { command: 'npm test --silent' },
};

const QUESTION_APPROVAL = {
  id: 'apr-2',
  sessionId: 'sess-2',
  tool: 'AskUserQuestion',
  questions: [
    {
      header: 'Storage',
      question: 'Which token storage should we use?',
      multiSelect: false,
      options: [
        { label: 'HttpOnly Cookie', description: 'Most secure for browsers' },
        { label: 'Memory', description: 'Cleared on reload' },
      ],
    },
  ],
};

describe('triageBadge', () => {
  it('formats triage state strings and approval items with ANSI and plain modes', () => {
    assert.match(triageBadge('needs_answer'), /\x1b\[/);
    assert.equal(stripAnsi(triageBadge('needs_answer')), '[ANSWER]');
    assert.equal(triageBadge('NeedsApprove', { plain: true }), '[APPROVE]');
    assert.equal(triageBadge('failed', { plain: true }), '[FAILED]');
    assert.equal(triageBadge('stalled', { plain: true }), '[STALLED]');
    assert.equal(triageBadge('running', { plain: true }), '[RUNNING]');
    assert.equal(triageBadge('done', { plain: true }), '[DONE]');
    assert.equal(triageBadge('not_started', { plain: true }), '[IDLE]');
    assert.equal(triageBadge('waiting', { plain: true }), '[ANSWER]');
    assert.equal(triageBadge('error', { plain: true }), '[FAILED]');

    assert.equal(triageBadge(TOOL_APPROVAL, { plain: true }), '[APPROVE]');
    assert.equal(triageBadge(QUESTION_APPROVAL, { plain: true }), '[ANSWER]');
    assert.equal(triageBadge({ triage: 'stalled' }, { plain: true }), '[STALLED]');
  });
});

describe('renderApprovalsView', () => {
  it('renders empty state cleanly', () => {
    const plain = stripAnsi(renderApprovalsView({ approvals: [], cursor: 0 }));
    assert.match(plain, /Pending Approvals/);
    assert.match(plain, /\(no pending approvals\)/);
  });

  it('renders pending tool approvals and AskUserQuestion options with highlight', () => {
    const frame = renderApprovalsView({
      approvals: [TOOL_APPROVAL, QUESTION_APPROVAL],
      cursor: 1,
      optionCursor: 0,
    });
    assert.match(frame, /\x1b\[48;5;237m/);

    const plain = stripAnsi(frame);
    assert.match(plain, /Pending Approvals \(2\)/);
    assert.match(plain, /\[APPROVE\] Run unit test suite \(Auth refactor\)/);
    assert.match(plain, /> \[ANSWER\] Which token storage should we use\? \(sess-2\)/);
    assert.match(plain, /Storage \(sess-2\)/);
    assert.match(plain, /Which token storage should we use\?/);
    assert.match(plain, /> \[1\] HttpOnly Cookie - Most secure for browsers/);
    assert.match(plain, /\[2\] Memory - Cleared on reload/);
    assert.match(plain, /\[r\] Other \(free-text reply\)/);
  });

  it('renders tool details, reply input, and statusMessage', () => {
    const plain = stripAnsi(
      renderApprovalsView({
        approvals: [TOOL_APPROVAL],
        cursor: 0,
        replyMode: true,
        replyText: 'Use --watch=false',
        statusMessage: 'Enter a denial reason',
      })
    );
    assert.match(plain, /Bash \(Auth refactor\)/);
    assert.match(plain, /npm test --silent/);
    assert.match(plain, /Message: Use --watch=false_/);
    assert.match(plain, /Enter a denial reason/);
  });

  it('renders full multi-line and long Bash commands without truncation', () => {
    const longCmd =
      'node --test test/one.test.mjs test/two.test.mjs test/three.test.mjs test/four.test.mjs test/five.test.mjs && echo DONE_LONG_COMMAND_TAIL\nsecond-line --flag';
    const plain = stripAnsi(
      renderApprovalsView({
        approvals: [
          {
            ...TOOL_APPROVAL,
            input: { command: longCmd },
          },
        ],
        cursor: 0,
      })
    );
    assert.match(plain, /DONE_LONG_COMMAND_TAIL/);
    assert.match(plain, /second-line --flag/);
  });
});

describe('approvalsKey', () => {
  it('moves cursor with up/down and wraps around without mutating state', () => {
    const state = {
      approvals: [TOOL_APPROVAL, QUESTION_APPROVAL],
      cursor: 0,
      optionCursor: 1,
    };

    const r1 = approvalsKey(state, 'up');
    assert.equal(r1.intent, null);
    assert.equal(r1.state.cursor, 1);
    assert.equal(r1.state.optionCursor, 0);
    assert.equal(state.cursor, 0);

    const r2 = approvalsKey(r1.state, { name: 'down' });
    assert.equal(r2.intent, null);
    assert.equal(r2.state.cursor, 0);

    const empty = { approvals: [], cursor: 0 };
    assert.equal(approvalsKey(empty, 'down').state.cursor, -1);
  });

  it('emits approve/deny intents and supports free-text denial reply on tool approvals', () => {
    const state = { approvals: [TOOL_APPROVAL], cursor: 0 };

    assert.deepEqual(approvalsKey(state, 'a').intent, {
      type: 'approve',
      id: 'apr-1',
      allow: true,
    });
    assert.deepEqual(approvalsKey(state, 'A').intent, {
      type: 'approve',
      id: 'apr-1',
      allow: true,
      always: true,
    });
    assert.deepEqual(approvalsKey(state, { name: 'a', shift: true }).intent, {
      type: 'approve',
      id: 'apr-1',
      allow: true,
      always: true,
    });
    assert.deepEqual(approvalsKey(state, 'y').intent, {
      type: 'approve',
      id: 'apr-1',
      allow: true,
    });
    assert.deepEqual(approvalsKey(state, { name: 'return' }).intent, {
      type: 'approve',
      id: 'apr-1',
      allow: true,
    });
    assert.deepEqual(approvalsKey(state, 'd').intent, {
      type: 'deny',
      id: 'apr-1',
      allow: false,
    });
    assert.deepEqual(approvalsKey(state, 'n').intent, {
      type: 'deny',
      id: 'apr-1',
      allow: false,
    });

    // Ctrl+a is ignored
    assert.equal(approvalsKey(state, { name: 'a', ctrl: true }).intent, null);

    // Free-text reply for tool denial
    let s = approvalsKey(state, 'r').state;
    assert.equal(s.replyMode, true);
    s = approvalsKey(s, 'n').state;
    s = approvalsKey(s, 'o').state;
    s = approvalsKey(s, 'x').state;
    s = approvalsKey(s, { name: 'backspace' }).state;
    assert.equal(s.replyText, 'no');

    const submitted = approvalsKey(s, { name: 'return' });
    assert.deepEqual(submitted.intent, {
      type: 'deny',
      id: 'apr-1',
      allow: false,
      message: 'no',
    });
    assert.equal(submitted.state.replyMode, false);
    assert.equal(submitted.state.replyText, '');

    // Escape cancels replyMode
    const cancelled = approvalsKey(approvalsKey(state, 'r').state, { name: 'escape' });
    assert.equal(cancelled.state.replyMode, false);
    assert.equal(cancelled.intent, null);
  });

  it('handles AskUserQuestion option selection and free-text reply', () => {
    const state = { approvals: [QUESTION_APPROVAL], cursor: 0, optionCursor: 0 };

    // Direct number pick
    const direct = approvalsKey(state, '2');
    assert.deepEqual(direct.intent, {
      type: 'answer',
      id: 'apr-2',
      allow: true,
      answers: { 'Which token storage should we use?': 'Memory' },
      answer: 'Memory',
    });

    // Arrow navigation + Enter on option 1
    const moved = approvalsKey(state, { name: 'right' });
    assert.equal(moved.state.optionCursor, 1);
    const picked = approvalsKey(moved.state, { name: 'return' });
    assert.equal(picked.intent.answer, 'Memory');

    // Navigate to "Other" slot (index 2) and press Enter to open replyMode
    const toOther = approvalsKey(moved.state, { name: 'right' });
    assert.equal(toOther.state.optionCursor, 2);
    let s = approvalsKey(toOther.state, { name: 'return' }).state;
    assert.equal(s.replyMode, true);

    for (const ch of 'SQLite') {
      s = approvalsKey(s, ch).state;
    }
    const answered = approvalsKey(s, { name: 'return' });
    assert.deepEqual(answered.intent, {
      type: 'answer',
      id: 'apr-2',
      allow: true,
      answers: { 'Which token storage should we use?': 'SQLite' },
      answer: 'SQLite',
    });
  });

  it('supports multiSelect toggling and multi-question AskUserQuestion flows', () => {
    const multiQ = {
      id: 'apr-3',
      tool: 'AskUserQuestion',
      questions: [
        {
          header: 'Targets',
          question: 'Which platforms?',
          multiSelect: true,
          options: [{ label: 'Web' }, { label: 'Desktop' }, { label: 'CLI' }],
        },
        {
          header: 'Confirm',
          question: 'Proceed now?',
          multiSelect: false,
          options: [{ label: 'Yes' }, { label: 'No' }],
        },
      ],
    };

    let s = { approvals: [multiQ], cursor: 0, optionCursor: 0 };
    s = approvalsKey(s, '1').state;
    s = approvalsKey(s, { name: 'right' }).state;
    s = approvalsKey(s, { name: 'right' }).state;
    s = approvalsKey(s, { name: 'space' }).state;

    const rendered = stripAnsi(renderApprovalsView(s));
    assert.match(rendered, /\[1\] \[x\] Web/);
    assert.match(rendered, /\[2\] \[ \] Desktop/);
    assert.match(rendered, /\[3\] \[x\] CLI/);

    // Submit first question -> advances to question 2 without emitting intent yet
    const step1 = approvalsKey(s, { name: 'return' });
    assert.equal(step1.intent, null);
    assert.equal(step1.state.questionIndex, 1);

    // Answer second question -> emits combined answers
    const step2 = approvalsKey(step1.state, '1');
    assert.deepEqual(step2.intent, {
      type: 'answer',
      id: 'apr-3',
      allow: true,
      answers: {
        'Which platforms?': 'Web, CLI',
        'Proceed now?': 'Yes',
      },
      answer: 'Yes',
    });
  });
});
