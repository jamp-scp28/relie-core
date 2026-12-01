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
    const plain = stripAnsi(renderBoardView({ goals: [], proposals: [], tasks: [], parked: [], cursor: 0 }));
    assert.match(plain, /\(no goals\)/);
    assert.match(plain, /\(no pending proposals\)/);
    assert.match(plain, /\(no priorities\)/);
    assert.match(plain, /\(no parked ideas\)/);
  });

  it('renders Priorities (tasks) section and highlights selected priority or parked item', () => {
    const tasks = [
      { id: 5, title: 'Ship board view', priority: 1, project: 'Relie', goal: 2, due: '2026-01-10', due_time: '09:00' },
      { id: 6, title: 'Clean logs' },
    ];
    const parked = [{ id: 9, text: 'Explore caching', project: 'Relie' }];

    const frameTask = renderBoardView({ goals: [], proposals: [{ id: 1, text: 'Step 1' }], tasks, parked, cursor: 1 });
    assert.match(frameTask, /\x1b\[7m/);
    const plainTask = stripAnsi(frameTask);
    assert.match(plainTask, /Priorities/);
    assert.match(plainTask, /> #5 \[P1\] Ship board view \(Relie\) goal:#2 due:2026-01-10 09:00/);
    assert.match(plainTask, /    #6 Clean logs/);

    const frameParked = renderBoardView({ goals: [], proposals: [{ id: 1, text: 'Step 1' }], tasks, parked, cursor: 3 });
    const plainParked = stripAnsi(frameParked);
    assert.match(plainParked, /> #9 Explore caching \(Relie\)/);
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
    const empty = { goals: [], proposals: [], tasks: [], parked: [], cursor: 0 };
    assert.deepEqual(boardKey(empty, 'a'), { state: empty, intent: null });
    assert.deepEqual(boardKey({ ...state, cursor: -1 }, 'a'), {
      state: { ...state, cursor: -1 },
      intent: null,
    });
  });

  it('boardKey navigates across proposals, tasks, and parked and emits G/x/d intents per section', () => {
    const state = {
      goals: [],
      proposals: [{ id: 10 }],
      tasks: [{ id: 20 }],
      parked: [{ id: 30 }],
      cursor: 0,
    };

    // Proposal selected (cursor 0): G promotes to goal, x is ignored
    assert.deepEqual(boardKey(state, 'G'), {
      state,
      intent: { type: 'promote', id: 10 },
    });
    assert.deepEqual(boardKey(state, 'x'), { state, intent: null });

    // Move down to Priorities/tasks (cursor 1): x completes, G/d/a/p ignored
    const sTask = boardKey(state, 'down').state;
    assert.equal(sTask.cursor, 1);
    assert.deepEqual(boardKey(sTask, 'x'), {
      state: sTask,
      intent: { type: 'complete', id: 20 },
    });
    assert.deepEqual(boardKey(sTask, 'd'), { state: sTask, intent: null });
    assert.deepEqual(boardKey(sTask, 'G'), { state: sTask, intent: null });

    // Move down to Parked (cursor 2): d or x dismisses, a/p/G ignored
    const sParked = boardKey(sTask, 'j').state;
    assert.equal(sParked.cursor, 2);
    assert.deepEqual(boardKey(sParked, 'd'), {
      state: sParked,
      intent: { type: 'dismiss', id: 30 },
    });
    assert.deepEqual(boardKey(sParked, 'x'), {
      state: sParked,
      intent: { type: 'dismiss', id: 30 },
    });
    assert.deepEqual(boardKey(sParked, 'G'), { state: sParked, intent: null });

    // Wrapping from parked (2) down goes back to proposal (0), and up from 0 goes to 2
    assert.equal(boardKey(sParked, 'down').state.cursor, 0);
    assert.equal(boardKey(state, 'up').state.cursor, 2);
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
