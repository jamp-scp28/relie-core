import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFixture } from './fixtures/schema.mjs';
import {
  GOAL_STATUSES,
  canAutoTransition,
  canReopen,
  canTransition,
  isClosed,
  isOpen,
} from '../src/domain/goals.mjs';
import {
  addEvent,
  addGoal,
  addNote,
  autoStatus,
  closeGoal,
  deleteGoalNote,
  getGoal,
  goalEvents,
  goalNotes,
  lastGoalDefaults,
  lessons,
  listGoalClaims,
  listGoalGates,
  listGoals,
  MAX_GOAL_CONTEXT_CHARS,
  recentUserNotes,
  reopenGoal,
  setGoalStatus,
  updateGoal,
  updateGoalNote,
} from '../src/infra/db/goals.mjs';

describe('domain/goals', () => {
  it('defines all statuses and open/closed/transition rules', () => {
    assert.deepEqual(GOAL_STATUSES, [
      'open',
      'working',
      'waiting',
      'blocked',
      'reopened',
      'done',
      'dropped',
    ]);
    assert.equal(isClosed('done'), true);
    assert.equal(isClosed('dropped'), true);
    assert.equal(isClosed('open'), false);
    assert.equal(isClosed('reopened'), false);

    assert.equal(isOpen({ kind: 'goal', status: 'open' }), true);
    assert.equal(isOpen({ kind: 'goal', status: 'working' }), true);
    assert.equal(isOpen({ kind: 'goal', status: 'done' }), false);
    assert.equal(isOpen({ kind: 'group', status: 'open' }), false);

    assert.equal(canTransition({ kind: 'goal', status: 'open' }, 'working'), true);
    assert.equal(canTransition({ kind: 'goal', status: 'open' }, 'open'), false);
    assert.equal(canTransition({ kind: 'goal', status: 'open' }, 'bogus'), false);
    assert.equal(canTransition({ kind: 'group', status: 'open' }, 'working'), false);
    assert.equal(canTransition({ kind: 'group', status: 'open' }, 'dropped'), true);

    assert.equal(canAutoTransition({ kind: 'goal', status: 'blocked' }, 'waiting'), false);
    assert.equal(canAutoTransition({ kind: 'goal', status: 'blocked' }, 'working'), true);
    assert.equal(canAutoTransition({ kind: 'goal', status: 'done' }, 'working'), false);

    assert.equal(canReopen({ kind: 'goal', status: 'done' }), true);
    assert.equal(canReopen({ kind: 'group', status: 'dropped' }), false);
  });
});

describe('infra/db/goals', () => {
  it('adds, fetches, updates, and lists goals with created event', () => {
    const db = createFixture();
    const id = addGoal(db, {
      project: 'relie-core',
      title: '  Port goals  ',
      doneWhen: '  tests pass  ',
      nonGoals: '  UI  ',
      now: '2026-12-01T10:00:00Z',
    });

    const goal = getGoal(db, id);
    assert.equal(goal.id, id);
    assert.equal(goal.project, 'relie-core');
    assert.equal(goal.kind, 'goal');
    assert.equal(goal.title, 'Port goals');
    assert.equal(goal.doneWhen, 'tests pass');
    assert.equal(goal.nonGoals, 'UI');
    assert.equal(goal.status, 'open');
    assert.equal(goal.reopenCount, 0);
    assert.equal(goal.autopilot, false);

    assert.equal(getGoal(db, 9999), null);

    const events = goalEvents(db, id);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'created');
    assert.equal(events[0].data, 'title: Port goals');

    assert.equal(updateGoal(db, id, { title: 'Port goals v2', autopilot: true, maxOpen: 5 }), true);
    assert.equal(updateGoal(db, 9999, { title: 'Nope' }), false);
    const updated = getGoal(db, id);
    assert.equal(updated.title, 'Port goals v2');
    assert.equal(updated.doneWhen, 'tests pass');
    assert.equal(updated.autopilot, true);
    assert.equal(updated.maxOpen, 5);

    const listed = listGoals(db);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, id);
    assert.equal(listed[0].sessions, 0);
    assert.equal(listed[0].lastEventAt, '2026-12-01T10:00:00Z');
  });

  it('records from->to status events, notes, and filters goalEvents', () => {
    const db = createFixture();
    const id = addGoal(db, {
      project: 'Engineering',
      title: 'Status flow',
      now: '2026-12-01T10:00:00Z',
    });

    assert.equal(
      setGoalStatus(db, id, 'working', { session: 's1', now: '2026-12-01T10:01:00Z' }),
      true,
    );
    assert.equal(
      setGoalStatus(db, id, 'working', { session: 's1', now: '2026-12-01T10:02:00Z' }),
      false,
    );
    assert.equal(
      setGoalStatus(db, id, 'blocked', {
        session: 's1',
        reason: 'missing token',
        now: '2026-12-01T10:03:00Z',
      }),
      true,
    );

    // Blocked goal ignores autoStatus unless moving to working
    assert.equal(autoStatus(db, id, 'waiting', { now: '2026-12-01T10:04:00Z' }), false);
    assert.equal(autoStatus(db, id, 'working', { session: 's1', now: '2026-12-01T10:05:00Z' }), true);

    addNote(db, id, 'checked   multi\nline  note', '2026-12-01T10:06:00Z');

    const recent = goalEvents(db, id, { since: '2026-12-01T10:03:00Z', limit: 2 });
    assert.equal(recent.length, 2);
    assert.deepEqual(
      recent.map((e) => [e.kind, e.data]),
      [
        ['note', 'checked   multi\nline  note'],
        ['status', 'from: blocked to: working'],
      ],
    );

    const all = goalEvents(db, id);
    assert.equal(all.length, 5);
    assert.equal(all[2].data, 'from: working to: blocked reason: missing token');
    assert.equal(all[3].data, 'from: open to: working');
  });

  it('closeGoal clears proposals, closes sessions, and releases claims', () => {
    const db = createFixture();
    const id = addGoal(db, { project: 'relie', title: 'Ship it', now: '2026-12-01T10:00:00Z' });

    db.prepare(
      `INSERT INTO sessions (id, title, engine, status, created_at, updated_at, goal_id)
       VALUES ('s1', 'Work', 'claude', 'running', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z', ?)`,
    ).run(id);
    db.prepare(
      `INSERT INTO proposals (session_id, text, created_at, goal_id, kind)
       VALUES ('s1', 'Next step', '2026-12-01T10:00:00Z', ?, 'step')`,
    ).run(id);
    db.prepare(
      `INSERT INTO claims (session_id, repo, path, at)
       VALUES ('s1', 'C:/repo', 'src/a.mjs', '2026-12-01T10:00:00Z')`,
    ).run();

    assert.equal(closeGoal(db, id, 'done', '2026-12-01T11:00:00Z'), true);
    const goal = getGoal(db, id);
    assert.equal(goal.status, 'done');
    assert.equal(goal.closedAt, '2026-12-01T11:00:00Z');

    const sess = db.prepare(`SELECT status FROM sessions WHERE id = 's1'`).get();
    assert.equal(sess.status, 'closed');
    const props = db.prepare(`SELECT COUNT(*) AS n FROM proposals WHERE goal_id = ?`).get(id);
    assert.equal(props.n, 0);
    const claims = db.prepare(`SELECT COUNT(*) AS n FROM claims WHERE session_id = 's1'`).get();
    assert.equal(claims.n, 0);
  });

  it('reopenGoal increments reopenCount, logs reopen + status, and rejects groups', () => {
    const db = createFixture();
    const id = addGoal(db, { project: 'relie', title: 'Fix bug', now: '2026-12-01T10:00:00Z' });
    closeGoal(db, id, 'done', '2026-12-01T11:00:00Z');

    assert.equal(
      reopenGoal(db, id, { reason: 'regression found', session: 's2', now: '2026-12-01T12:00:00Z' }),
      true,
    );
    const reopened = getGoal(db, id);
    assert.equal(reopened.status, 'reopened');
    assert.equal(reopened.reopenCount, 1);
    assert.equal(reopened.closedAt, null);

    const events = goalEvents(db, id, { limit: 2 });
    assert.equal(events[0].kind, 'status');
    assert.equal(events[0].data, 'from: done to: reopened');
    assert.equal(events[1].kind, 'reopen');
    assert.equal(events[1].data, 'reason: regression found');

    // Groups cannot be reopened and ignore non-closing status transitions
    const groupInfo = db
      .prepare(
        `INSERT INTO goals (project, kind, title, status, created_at)
         VALUES ('relie', 'group', 'Loose', 'open', '2026-12-01T10:00:00Z')`,
      )
      .run();
    const groupId = Number(groupInfo.lastInsertRowid);
    assert.equal(setGoalStatus(db, groupId, 'working', { now: '2026-12-01T10:01:00Z' }), false);
    assert.equal(reopenGoal(db, groupId, 'nope'), false);
    assert.equal(closeGoal(db, groupId, 'dropped', '2026-12-01T10:02:00Z'), true);
  });

  it('lessons returns project lessons newest first', () => {
    const db = createFixture();
    const g1 = addGoal(db, { project: 'Engineering', title: 'G1', now: '2026-12-01T10:00:00Z' });
    const g2 = addGoal(db, { project: 'Other', title: 'G2', now: '2026-12-01T10:00:00Z' });

    addEvent(db, { goal: g1, kind: 'lesson', data: 'lesson: first', now: '2026-12-01T10:01:00Z' });
    addEvent(db, { goal: g2, kind: 'lesson', data: 'lesson: other', now: '2026-12-01T10:02:00Z' });
    addEvent(db, { goal: g1, kind: 'lesson', data: 'lesson: second', now: '2026-12-01T10:03:00Z' });

    assert.deepEqual(lessons(db, 'engineering', 10), ['lesson: second', 'lesson: first']);
    assert.deepEqual(lessons(db, 'engineering', 1), ['lesson: second']);
  });

  it('listGoalClaims returns active claims for non-closed sessions under a goal', () => {
    const db = createFixture();
    const g1 = addGoal(db, { project: 'relie', title: 'G1', now: '2026-12-01T10:00:00Z' });
    const g2 = addGoal(db, { project: 'relie', title: 'G2', now: '2026-12-01T10:00:00Z' });

    db.prepare(
      `INSERT INTO sessions (id, title, engine, status, created_at, updated_at, goal_id)
       VALUES ('s-open', 'Open', 'claude', 'running', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z', ?),
              ('s-closed', 'Closed', 'claude', 'closed', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z', ?),
              ('s-other', 'Other', 'claude', 'running', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z', ?)`,
    ).run(g1, g1, g2);

    db.prepare(
      `INSERT INTO claims (session_id, repo, path, at)
       VALUES ('s-open', 'relie-core', 'src/a.mjs', '2026-12-01T10:01:00Z'),
              ('s-open', 'relie-core', 'src/b.mjs', '2026-12-01T10:02:00Z'),
              ('s-closed', 'relie-core', 'src/c.mjs', '2026-12-01T10:03:00Z'),
              ('s-other', 'relie-core', 'src/d.mjs', '2026-12-01T10:04:00Z')`,
    ).run();

    assert.deepEqual(listGoalClaims(db, g1), [
      { session: 's-open', repo: 'relie-core', path: 'src/b.mjs', at: '2026-12-01T10:02:00Z' },
      { session: 's-open', repo: 'relie-core', path: 'src/a.mjs', at: '2026-12-01T10:01:00Z' },
    ]);
    assert.deepEqual(listGoalClaims(db, g2), [
      { session: 's-other', repo: 'relie-core', path: 'src/d.mjs', at: '2026-12-01T10:04:00Z' },
    ]);
    assert.deepEqual(listGoalClaims(db, 9999), []);
  });

  it('listGoalGates returns gate proposals for a goal in creation order', () => {
    const db = createFixture();
    const g1 = addGoal(db, { project: 'relie', title: 'G1', now: '2026-12-01T10:00:00Z' });
    const g2 = addGoal(db, { project: 'relie', title: 'G2', now: '2026-12-01T10:00:00Z' });

    const p1 = Number(
      db
        .prepare(
          `INSERT INTO proposals (session_id, text, created_at, goal_id, kind)
           VALUES ('s1', '[Gate] Commit changes', '2026-12-01T10:01:00Z', ?, 'gate')`,
        )
        .run(g1).lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO proposals (session_id, text, created_at, goal_id, kind)
       VALUES ('s1', 'Regular step', '2026-12-01T10:02:00Z', ?, 'step')`,
    ).run(g1);
    const p2 = Number(
      db
        .prepare(
          `INSERT INTO proposals (session_id, text, created_at, goal_id, kind)
           VALUES ('s2', '[Gate] Push branch', '2026-12-01T10:03:00Z', ?, 'gate')`,
        )
        .run(g1).lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO proposals (session_id, text, created_at, goal_id, kind)
       VALUES ('s3', '[Gate] Other goal gate', '2026-12-01T10:04:00Z', ?, 'gate')`,
    ).run(g2);

    assert.deepEqual(listGoalGates(db, g1), [
      { id: p1, session: 's1', text: '[Gate] Commit changes', createdAt: '2026-12-01T10:01:00Z' },
      { id: p2, session: 's2', text: '[Gate] Push branch', createdAt: '2026-12-01T10:03:00Z' },
    ]);
    assert.deepEqual(listGoalGates(db, 9999), []);
  });

  it('lastGoalDefaults returns engine, model, and project from the last goal', () => {
    const db = createFixture();
    assert.deepEqual(lastGoalDefaults(db), { engine: null, model: null, project: null });

    const g1 = addGoal(db, { project: 'Relie', title: 'First goal', now: '2026-12-01T10:00:00Z' });
    db.prepare(
      `INSERT INTO sessions (id, title, engine, status, created_at, updated_at, project, goal_id, model)
       VALUES ('s1', 'Run 1', 'agy', 'idle', '2026-12-01T10:01:00Z', '2026-12-01T10:02:00Z', 'Relie', ?, 'gemini-2.5-pro')`,
    ).run(g1);
    assert.deepEqual(lastGoalDefaults(db), { engine: 'agy', model: 'gemini-2.5-pro', project: 'Relie' });

    // A newer goal without sessions yet still provides its project and falls back to the last goal session's engine/model
    const g2 = addGoal(db, { project: 'Engineering', title: 'Second goal', now: '2026-12-01T11:00:00Z' });
    assert.deepEqual(lastGoalDefaults(db), { engine: 'agy', model: 'gemini-2.5-pro', project: 'Engineering' });
    assert.deepEqual(lastGoalDefaults(db, g2), { engine: null, model: null, project: 'Engineering' });
  });
});

describe('goalNotes', () => {
  it('returns only note events, newest first, limited, with the full total', () => {
    const db = createFixture();
    const id = addGoal(db, { project: 'relie', title: 'Notes', now: '2026-12-01T10:00:00Z' });
    const other = addGoal(db, { project: 'relie', title: 'Other', now: '2026-12-01T10:00:00Z' });
    assert.deepEqual(goalNotes(db, id), { notes: [], total: 0 });

    for (let i = 1; i <= 7; i += 1) addNote(db, id, `note ${i}`, `2026-12-01T10:0${i}:00Z`);
    addNote(db, other, 'not mine', '2026-12-01T10:09:00Z');
    setGoalStatus(db, id, 'working', { now: '2026-12-01T10:09:00Z' });

    const { notes, total } = goalNotes(db, id);
    assert.equal(total, 7);
    assert.deepEqual(notes.map((n) => n.text), ['note 7', 'note 6', 'note 5', 'note 4', 'note 3']);
    assert.equal(notes[0].at, '2026-12-01T10:07:00Z');
    assert.equal(notes[0].session, null);
    assert.equal(typeof notes[0].id, 'number');

    const two = goalNotes(db, id, 2);
    assert.equal(two.total, 7);
    assert.deepEqual(two.notes.map((n) => n.text), ['note 7', 'note 6']);
  });

  it('supports editing/deleting notes, goal context references, and recentUserNotes', () => {
    const db = createFixture();
    const id = addGoal(db, { project: 'relie', title: 'Release', now: '2026-12-01T10:00:00Z' });

    const n1 = addNote(db, id, 'QA build: https://qa.example/1\nLine 2', '2026-12-01T10:01:00Z');
    const n2 = addNote(db, id, 'autopilot started: auto', '2026-12-01T10:02:00Z');
    const n3 = addNote(db, id, 'Smoke passed', '2026-12-01T10:03:00Z');
    assert.ok(n1 > 0 && n2 > n1 && n3 > n2);

    // Crowding the event log with 20 status events must not push out user notes.
    for (let i = 0; i < 20; i += 1) {
      addEvent(db, { goal: id, kind: 'status', data: `tick ${i}`, now: '2026-12-01T10:04:00Z' });
    }
    const userNotes = recentUserNotes(db, id, 10);
    assert.deepEqual(userNotes.map((n) => n.data), ['Smoke passed', 'QA build: https://qa.example/1\nLine 2']);

    assert.equal(updateGoalNote(db, id, n1, 'QA build: https://qa.example/2\r\nUpdated'), true);
    assert.equal(updateGoalNote(db, id, 999999, 'missing'), false);
    assert.equal(updateGoalNote(db, id, n1, '   '), false);
    assert.equal(deleteGoalNote(db, id, n3), true);
    assert.equal(deleteGoalNote(db, id, n3), false);

    assert.deepEqual(recentUserNotes(db, id, 10).map((n) => n.data), ['QA build: https://qa.example/2\nUpdated']);

    updateGoal(db, id, { context: `  ${'x'.repeat(MAX_GOAL_CONTEXT_CHARS + 50)}  ` });
    const updated = getGoal(db, id);
    assert.equal(updated.context.length, MAX_GOAL_CONTEXT_CHARS);
    assert.equal(listGoals(db)[0].context.length, MAX_GOAL_CONTEXT_CHARS);
  });
});
