import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { goalViewKey, renderGoalView } from '../src/app/views/goal.mjs';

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

  it('renders goal metadata, autopilot, gates, claims, sessions, events, and footer', () => {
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
    assert.match(plain, /> ● Worker 1 \[claude\] \(running\) · 5m/);
    assert.match(plain, /  ○ Worker 2 \[codex\] \(idle\) · 2h/);

    assert.match(plain, /Events \(2\)/);
    assert.match(plain, /2m status open→working \(started batch\)/);
    assert.match(plain, /1h note Added gates and claims/);

    assert.match(plain, /Saved note/);
    assert.match(plain, /s status · c close · r reopen · A autopilot · N note · G gate/);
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
});
