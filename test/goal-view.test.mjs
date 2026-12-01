import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { goalViewKey, renderGoalView } from '../src/app/views/goal.mjs';
import { isEscapeKey, KEYPRESS_OPTS } from '../src/app/input.mjs';

function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

const BASE_GOAL = {
  id: 104,
  project: 'Engineering',
  status: 'working',
  title: 'Improve cockpit goal detail view',
  doneWhen: 'All sections and actions render and emit intents',
  nonGoals: 'Server endpoints',
  autopilot: true,
};

describe('renderGoalView', () => {
  it('renders placeholder when no goal is selected', () => {
    const plain = stripAnsi(renderGoalView({ goal: null }));
    assert.equal(plain, '(no goal selected)');
  });

  it('renders goal metadata, autopilot, gates, claims, sessions, and footer (no events list)', () => {
    const now = Date.parse('2026-12-01T12:10:00Z');
    const frame = renderGoalView({
      goal: BASE_GOAL,
      sessions: [
        {
          id: 'sess-1',
          title: 'Worker 1',
          engine: 'claude',
          status: 'running',
          updatedAt: '2026-12-01T12:05:00Z',
        },
        {
          id: 'sess-2',
          shortTitle: 'Worker 2',
          engine: 'codex',
          status: 'idle',
          updatedAt: '2026-12-01T10:10:00Z',
        },
      ],
      gates: [
        { id: 7, text: '[Gate] Commit the 2 file(s) changed in relie-core' },
        'Push relie-core: 1 commit ahead',
      ],
      claims: [
        { path: 'src/app/views/goal.mjs', sessionId: 'sess-1' },
        { path: 'test/goal-view.test.mjs', session_id: 'sess-2' },
      ],
      events: [
        {
          id: 12,
          at: '2026-12-01T12:08:00Z',
          kind: 'status',
          data: 'from: open to: working reason: started batch',
        },
        {
          id: 11,
          at: '2026-12-01T11:10:00Z',
          kind: 'note',
          data: 'Added gates and claims',
        },
      ],
      cursor: 0,
      now,
      statusMessage: 'Saved note',
    });

    assert.match(frame, /\x1b\[7m/); // selected session highlighted
    const plain = stripAnsi(frame);

    assert.match(plain, /Goal #104 \[working\] \(Engineering\) autopilot:on/);
    assert.match(plain, /Improve cockpit goal detail view/);
    assert.match(plain, /Done when: All sections and actions render/);
    assert.match(plain, /Out of scope: Server endpoints/);
    assert.match(plain, /1 running · 2 session\(s\)/);

    assert.match(plain, /Gates \(2\)/);
    assert.match(plain, /#7 Commit the 2 file\(s\) changed in relie-core/);
    assert.match(plain, /Push relie-core: 1 commit ahead/);

    assert.match(plain, /Claims \(2\)/);
    assert.match(plain, /src\/app\/views\/goal\.mjs \(sess-1\)/);
    assert.match(plain, /test\/goal-view\.test\.mjs \(sess-2\)/);

    assert.match(plain, /Related sessions/);
    assert.match(plain, /> ⠋ Worker 1 \[claude\] \(running\) · 5m/);
    assert.match(plain, /  ○ Worker 2 \[codex\] \(idle\) · 2h/);

    assert.doesNotMatch(plain, /Events/);
    assert.doesNotMatch(plain, /started batch|Added gates and claims/);

    assert.match(plain, /Saved note/);
    assert.match(plain, /s status · c close · r reopen · A autopilot · N note · G gate/);
    assert.match(plain, /X close session · Enter chat · R raw CLI · Esc back/);
  });

  it('renders spinner frame and dim activity line cut to width for running sessions', () => {
    const activity = new Map([
      ['sess-1', { activeStep: 'Running unit tests across modules', files: ['a.mjs', 'b.mjs', 'c.mjs'] }],
      ['sess-2', { activeStep: 'Should not show when idle', files: 2 }],
    ]);
    const frame = renderGoalView({
      goal: BASE_GOAL,
      sessions: [
        { id: 'sess-1', title: 'Worker 1', engine: 'claude', status: 'running' },
        { id: 'sess-2', title: 'Worker 2', engine: 'codex', status: 'idle' },
      ],
      activity,
      frame: 3,
      width: 32,
    });
    assert.match(frame, /\x1b\[32m⠸\x1b\[0m/);
    assert.match(frame, /\x1b\[2m {4}↳ Running unit tests across…\x1b\[0m/);
    const plain = stripAnsi(frame);
    assert.doesNotMatch(plain, /Should not show when idle/);
    const actLine = plain.split('\n').find((l) => l.includes('↳'));
    assert.equal(Array.from(actLine).length, 32);
  });

  it('renders autopilot:off and empty sessions cleanly', () => {
    const plain = stripAnsi(
      renderGoalView({
        goal: { ...BASE_GOAL, autopilot: false, doneWhen: '', nonGoals: '' },
        sessions: [],
      }),
    );
    assert.match(plain, /autopilot:off/);
    assert.match(plain, /\(no sessions linked to this goal yet — press n to start one\)/);
    assert.doesNotMatch(plain, /Gates \(/);
    assert.doesNotMatch(plain, /Claims \(/);
    assert.doesNotMatch(plain, /Events \(/);
  });

  it('truncates long session lists when height is constrained', () => {
    const sessions = Array.from({ length: 12 }, (_, i) => ({
      id: `s-${i}`,
      title: `Session ${i}`,
      engine: 'claude',
      status: 'idle',
    }));
    const plain = stripAnsi(
      renderGoalView({
        goal: BASE_GOAL,
        sessions,
        cursor: 6,
        height: 14,
      }),
    );
    assert.match(plain, /↑ \d+ more/);
    assert.match(plain, /↓ \d+ more/);
    assert.match(plain, /> ○ Session 6/);
  });
});

describe('goalViewKey', () => {
  it('emits goal-level actions even when sessions list is empty', () => {
    const state = {
      goal: { ...BASE_GOAL, autopilot: false },
      sessions: [],
      gates: [{ id: 1, text: 'Commit files' }],
      cursor: 0,
    };

    assert.deepEqual(goalViewKey(state, 's').intent, { type: 'setStatus', goal: state.goal });
    assert.deepEqual(goalViewKey(state, 'c').intent, { type: 'closeGoal', goal: state.goal });
    assert.deepEqual(goalViewKey(state, 'r').intent, { type: 'reopenGoal', goal: state.goal });
    assert.deepEqual(goalViewKey(state, 'A').intent, {
      type: 'toggleAutopilot',
      goal: state.goal,
      autopilot: true,
    });
    assert.deepEqual(
      goalViewKey(state, { name: 'a', sequence: 'A', shift: true }).intent,
      { type: 'toggleAutopilot', goal: state.goal, autopilot: true },
    );
    assert.deepEqual(goalViewKey(state, 'n').intent, { type: 'newSession' });
    assert.deepEqual(goalViewKey(state, 'N').intent, { type: 'addNote', goal: state.goal });
    assert.deepEqual(
      goalViewKey(state, { name: 'n', sequence: 'N', shift: true }).intent,
      { type: 'addNote', goal: state.goal },
    );
    assert.deepEqual(goalViewKey(state, 'G').intent, {
      type: 'gateAction',
      goal: state.goal,
      gates: state.gates,
    });
    assert.deepEqual(
      goalViewKey(state, { name: 'g', sequence: 'G', shift: true }).intent,
      { type: 'gateAction', goal: state.goal, gates: state.gates },
    );

    // Lowercase a / g should not trigger autopilot / gate
    assert.equal(goalViewKey(state, 'a').intent, null);
    assert.equal(goalViewKey(state, 'g').intent, null);
  });

  it('returns null intent for goal actions when no goal is present', () => {
    const state = { goal: null, sessions: [], cursor: 0 };
    assert.equal(goalViewKey(state, 's').intent, null);
    assert.equal(goalViewKey(state, 'c').intent, null);
    assert.equal(goalViewKey(state, 'r').intent, null);
    assert.equal(goalViewKey(state, 'A').intent, null);
    assert.equal(goalViewKey(state, 'N').intent, null);
    assert.equal(goalViewKey(state, 'G').intent, null);
    assert.deepEqual(goalViewKey(state, 'escape').intent, { type: 'back' });
  });

  it('navigates sessions and emits session actions without mutating state', () => {
    const s0 = { id: 's0', title: 'Zero' };
    const s1 = { id: 's1', title: 'One' };
    const state = { goal: BASE_GOAL, sessions: [s0, s1], cursor: 0 };

    const up = goalViewKey(state, 'up');
    assert.equal(up.intent, null);
    assert.equal(up.state.cursor, 1);
    assert.equal(state.cursor, 0);

    const down = goalViewKey(up.state, 'j');
    assert.equal(down.state.cursor, 0);

    assert.deepEqual(goalViewKey(state, 'v').intent, { type: 'viewTranscript', session: s0 });
    assert.deepEqual(goalViewKey(state, 'w').intent, {
      type: 'openWindow',
      session: s0,
      resume: false,
    });
    assert.deepEqual(goalViewKey(state, 'W').intent, {
      type: 'openWindow',
      session: s0,
      resume: true,
    });
    assert.deepEqual(goalViewKey(state, { name: 'return', sequence: '\r' }).intent, {
      type: 'resume',
      session: s0,
    });
  });

  it('X closes the selected session; lowercase x does nothing', () => {
    const s0 = { id: 's0', title: 'Zero' };
    const s1 = { id: 's1', title: 'One' };
    const state = { goal: BASE_GOAL, sessions: [s0, s1], cursor: 1 };

    assert.deepEqual(goalViewKey(state, 'X').intent, { type: 'closeSession', session: s1 });
    assert.deepEqual(
      goalViewKey(state, { name: 'x', sequence: 'X', shift: true }).intent,
      { type: 'closeSession', session: s1 },
    );
    assert.equal(goalViewKey(state, 'x').intent, null);
    assert.equal(goalViewKey({ ...state, sessions: [] }, 'X').intent, null);
  });

  it('treats every form of bare Esc as back, and ignores other escape sequences', () => {
    const state = { goal: BASE_GOAL, sessions: [{ id: 's0' }], cursor: 0 };
    const back = { type: 'back' };
    assert.deepEqual(goalViewKey(state, '\x1b').intent, back);
    assert.deepEqual(goalViewKey(state, '\x1b\x1b').intent, back);
    assert.deepEqual(goalViewKey(state, { name: 'escape', sequence: '\x1b' }).intent, back);
    assert.deepEqual(goalViewKey(state, { name: 'escape', sequence: '\x1b\x1b', meta: true }).intent, back);
    assert.deepEqual(goalViewKey(state, { sequence: '\x1b' }).intent, back);

    // SS3 arrows navigate; unknown sequences and Alt+letter are no-ops.
    assert.equal(goalViewKey({ ...state, sessions: [{ id: 'a' }, { id: 'b' }] }, '\x1bOB').state.cursor, 1);
    assert.equal(goalViewKey(state, '\x1bc').intent, null);
    assert.equal(goalViewKey(state, '\x1b[1;5C').intent, null);
    assert.equal(goalViewKey(state, { name: 'c', sequence: '\x1bc', meta: true }).intent, null);
  });
});

describe('isEscapeKey / KEYPRESS_OPTS', () => {
  it('recognises bare Esc only', () => {
    assert.equal(isEscapeKey('\x1b', {}), true);
    assert.equal(isEscapeKey('\x1b\x1b', undefined), true);
    assert.equal(isEscapeKey(undefined, { name: 'escape', meta: true }), true);
    assert.equal(isEscapeKey(undefined, { sequence: '\x1b' }), true);
    assert.equal(isEscapeKey('\x1b[A', { name: 'up', sequence: '\x1b[A' }), false);
    assert.equal(isEscapeKey('\x1bOA', {}), false);
    assert.equal(isEscapeKey('x', { name: 'x', sequence: 'x' }), false);
    assert.equal(isEscapeKey(undefined, undefined), false);
  });

  it('uses a short escape timeout', () => {
    assert.equal(KEYPRESS_OPTS.escapeCodeTimeout, 50);
  });
});
