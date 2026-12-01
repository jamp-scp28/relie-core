import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFixture } from './fixtures/schema.mjs';
import { addGoal, listGoals, setGoalStatus } from '../src/infra/db/goals.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import { addParked, listParked, listProposals } from '../src/infra/db/board.mjs';
import { boardKey, renderBoardView } from '../src/app/views/board.mjs';

function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

describe('board view', () => {
  it('renders goals grouped by status, selectable proposals, and parked items from DB shapes', () => {
    const db = createFixture();
    const gOpen = addGoal(db, { project: 'Relie', title: 'Open goal', now: '2026-01-01T10:00:00Z' });
    const gWork = addGoal(db, { project: 'Relie', title: 'Working goal', now: '2026-01-01T10:01:00Z' });
    setGoalStatus(db, gWork, 'working', { now: '2026-01-01T10:02:00Z' });

    createSession(db, {
      id: 's1',
      title: 'Session 1',
      engine: 'claude',
      project: 'Relie',
      goalId: gWork,
      now: '2026-01-01T10:03:00Z',
    });

    db.prepare(
      "INSERT INTO proposals (session_id, text, goal_id, kind, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run('s1', 'Run integration tests', gWork, 'step', '2026-01-01T10:04:00Z');
    db.prepare(
      "INSERT INTO proposals (session_id, text, goal_id, kind, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run('s1', 'Approve release gate', gWork, 'gate', '2026-01-01T10:05:00Z');

    addParked(db, {
      project: 'Relie',
      goal: gOpen,
      session: 's1',
      text: 'Later refactor',
      now: '2026-01-01T10:06:00Z',
    });

    const goals = listGoals(db);
    const proposals = listProposals(db);
    const parked = listParked(db);

    const frame = renderBoardView({ goals, proposals, parked, cursor: 1 });
    assert.match(frame, /\x1b\[7m/); // selected row highlighted

    const plain = stripAnsi(frame);
    assert.match(plain, /Goals/);
    assert.match(plain, /\[open\]/);
    assert.match(plain, new RegExp(`#${gOpen} Open goal \\(Relie\\)`));
    assert.match(plain, /\[working\]/);
    assert.match(plain, new RegExp(`#${gWork} Working goal \\(Relie\\)`));

    assert.match(plain, /Proposals/);
    // Cursor 1 selects second proposal (older created_at)
    assert.match(plain, new RegExp(`  #${proposals[0].id} \\[gate\\] Approve release gate`));
    assert.match(plain, new RegExp(`> #${proposals[1].id} \\[step\\] Run integration tests`));

    assert.match(plain, /Parked/);
    assert.match(plain, new RegExp(`#${parked[0].id} Later refactor \\(Relie\\) goal:#${gOpen}`));
  });

  it('renders empty state cleanly', () => {
    const plain = stripAnsi(renderBoardView({ goals: [], proposals: [], parked: [], cursor: 0 }));
    assert.match(plain, /\(no goals\)/);
    assert.match(plain, /\(no pending proposals\)/);
    assert.match(plain, /\(no parked ideas\)/);
  });

  it('boardKey moves cursor with up/down and wraps around without mutating state', () => {
    const state = {
      goals: [],
      proposals: [{ id: 10 }, { id: 20 }, { id: 30 }],
      parked: [],
      cursor: 0,
    };

    const r1 = boardKey(state, 'up');
    assert.equal(r1.intent, null);
    assert.equal(r1.state.cursor, 2);
    assert.equal(state.cursor, 0);

    const r2 = boardKey(r1.state, { name: 'down' });
    assert.equal(r2.intent, null);
    assert.equal(r2.state.cursor, 0);

    const r3 = boardKey(r2.state, '\x1b[B');
    assert.equal(r3.intent, null);
    assert.equal(r3.state.cursor, 1);

    const r4 = boardKey(r3.state, '\x1b[A');
    assert.equal(r4.intent, null);
    assert.equal(r4.state.cursor, 0);
  });

  it('boardKey returns decide intent for a/d/p on selected proposal and null otherwise', () => {
    const state = {
      goals: [],
      proposals: [{ id: 101 }, { id: 202 }],
      parked: [],
      cursor: 1,
    };

    assert.deepEqual(boardKey(state, 'a'), {
      state,
      intent: { type: 'decide', id: 202, action: 'accept' },
    });
    assert.deepEqual(boardKey(state, { name: 'd' }), {
      state,
      intent: { type: 'decide', id: 202, action: 'decline' },
    });
    assert.deepEqual(boardKey(state, 'p'), {
      state,
      intent: { type: 'decide', id: 202, action: 'park' },
    });

    // Ctrl+a or unknown key does not emit intent
    assert.deepEqual(boardKey(state, { name: 'a', ctrl: true }), { state, intent: null });
    assert.deepEqual(boardKey(state, 'x'), { state, intent: null });

    // Empty proposals or out-of-bounds cursor returns null intent
    const empty = { goals: [], proposals: [], parked: [], cursor: 0 };
    assert.deepEqual(boardKey(empty, 'a'), { state: empty, intent: null });
    assert.deepEqual(boardKey({ ...state, cursor: -1 }, 'a'), {
      state: { ...state, cursor: -1 },
      intent: null,
    });
  });

  it('boardKey switches focus to goals with g, navigates goals, and emits openGoal/newForGoal', () => {
    const goals = [
      { id: 1, title: 'Open one', status: 'open', project: 'Relie' },
      { id: 2, title: 'Work one', status: 'working', project: 'Relie', liveSessions: 2 },
    ];
    let state = { goals, proposals: [{ id: 10 }], parked: [], cursor: 0, focus: 'proposals', goalCursor: 0 };
    state = boardKey(state, 'g').state;
    assert.equal(state.focus, 'goals');

    state = boardKey(state, 'down').state;
    assert.equal(state.goalCursor, 1);

    const frame = stripAnsi(renderBoardView(state));
    assert.match(frame, /> #2 Work one \(Relie\) 2 running/);

    assert.deepEqual(boardKey(state, { name: 'return' }).intent, { type: 'openGoal', goal: goals[1] });
    assert.deepEqual(boardKey(state, 'n').intent, { type: 'newForGoal', goal: goals[1] });
  });
});
