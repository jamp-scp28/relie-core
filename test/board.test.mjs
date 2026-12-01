import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFixture } from './fixtures/schema.mjs';
import {
  listProposals,
  listPendingItems,
  takeProposal,
  setProposalGoal,
  addDeclined,
  declinedSince,
  addParked,
  listParked,
  takeParked,
  decide,
  listTasks,
  completeTask,
} from '../src/infra/db/board.mjs';

function seedSession(db, { id, title = 'Session', engine = 'claude', status = 'idle', project = 'Relie', depth = 0, now = '2026-12-01T10:00:00Z' }) {
  db.prepare(
    'INSERT INTO sessions (id, title, engine, status, project, depth, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(id, title, engine, status, project, depth, now, now);
}

function seedGoal(db, { project = 'Relie', title = 'Goal', kind = 'goal', now = '2026-12-01T10:00:00Z' }) {
  const res = db
    .prepare('INSERT INTO goals (project, title, kind, created_at) VALUES (?, ?, ?, ?)')
    .run(project, title, kind, now);
  return Number(res.lastInsertRowid);
}

function seedProposal(db, { session, text, goal = null, kind = 'step', now = '2026-12-01T10:00:00Z' }) {
  const res = db
    .prepare('INSERT INTO proposals (session_id, text, created_at, goal_id, kind) VALUES (?, ?, ?, ?, ?)')
    .run(session, text, now, goal, kind);
  return Number(res.lastInsertRowid);
}

describe('board', () => {
  it('listProposals returns open proposals and goal gates/done/review on closed sessions', () => {
    const db = createFixture();
    seedSession(db, { id: 's-open', title: 'Open sess', project: 'Relie', depth: 1 });
    seedSession(db, { id: 's-closed', title: 'Closed sess', status: 'closed', project: 'Relie' });
    const goalId = seedGoal(db, { title: 'Ship CLI', kind: 'goal' });
    const groupId = seedGoal(db, { title: 'Loose', kind: 'group' });

    const p1 = seedProposal(db, { session: 's-open', text: 'Step 1', goal: goalId, now: '2026-12-01T10:00:00Z' });
    const p2 = seedProposal(db, { session: 's-open', text: 'Step 2', goal: groupId, now: '2026-12-01T11:00:00Z' });
    seedProposal(db, { session: 's-closed', text: 'Closed step', now: '2026-12-01T12:00:00Z' });
    const pGate = seedProposal(db, { session: 's-closed', text: '[Gate] Commit', goal: goalId, kind: 'gate', now: '2026-12-01T13:00:00Z' });

    db.prepare("INSERT INTO titles (kind, ref_id, short, src_hash, updated_at) VALUES ('proposal', ?, 'Short 1', 'h', '2026-12-01T10:00:00Z')").run(String(p1));

    const list = listProposals(db);
    assert.equal(list.length, 3);
    assert.equal(list[0].id, pGate);
    assert.equal(list[0].kind, 'gate');
    assert.equal(list[0].goal, goalId);

    assert.equal(list[1].id, p2);
    assert.equal(list[1].goal, null);
    assert.equal(list[1].group, groupId);
    assert.equal(list[1].groupTitle, 'Loose');

    assert.equal(list[2].id, p1);
    assert.equal(list[2].goal, goalId);
    assert.equal(list[2].goalTitle, 'Ship CLI');
    assert.equal(list[2].shortTitle, 'Short 1');
    assert.equal(list[2].depth, 1);
  });

  it('listPendingItems combines pending tasks and deduplicated open proposals', () => {
    const db = createFixture();
    seedSession(db, { id: 's1', project: 'Relie' });
    seedSession(db, { id: 's2', project: 'Other' });

    db.prepare("INSERT INTO tasks (title, project, created_at) VALUES ('Fix memory leak in parser', 'relie', '2026-12-01T10:00:00Z')").run();
    db.prepare("INSERT INTO tasks (title, project, done_at, created_at) VALUES ('Already done', 'Relie', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z')").run();
    db.prepare("INSERT INTO tasks (title, project, created_at) VALUES ('Other task', 'Other', '2026-12-01T10:00:00Z')").run();

    seedProposal(db, { session: 's1', text: 'fix memory leak in parser.' });
    seedProposal(db, { session: 's1', text: 'Add board tests' });
    seedProposal(db, { session: 's2', text: 'Other proposal' });

    const relieItems = listPendingItems(db, 'RELIE');
    assert.deepEqual(relieItems, ['Fix memory leak in parser', 'Add board tests']);

    const allItems = listPendingItems(db);
    assert.equal(allItems.length, 4);
  });

  it('takeProposal removes proposal and setProposalGoal updates goal_id', () => {
    const db = createFixture();
    seedSession(db, { id: 's1' });
    const g1 = seedGoal(db, { title: 'G1', kind: 'goal' });
    const p1 = seedProposal(db, { session: 's1', text: 'Do thing' });

    assert.equal(setProposalGoal(db, p1, g1), true);
    assert.equal(setProposalGoal(db, 9999, g1), false);

    const taken = takeProposal(db, p1);
    assert.deepEqual(taken, { session: 's1', text: 'Do thing', goal: g1, kind: 'step' });
    assert.equal(takeProposal(db, p1), null);
    assert.equal(listProposals(db).length, 0);
  });

  it('addDeclined and declinedSince store and query newest first up to 10', () => {
    const db = createFixture();
    addDeclined(db, { project: 'Relie', text: 'Old step', now: '2026-11-01T00:00:00Z' });
    for (let i = 1; i <= 12; i++) {
      const day = String(i).padStart(2, '0');
      addDeclined(db, { project: 'Relie', text: `Step ${i}`, now: `2026-12-${day}T00:00:00Z` });
    }
    addDeclined(db, { project: 'Other', text: 'Other step', now: '2026-12-15T00:00:00Z' });

    const recent = declinedSince(db, 'relie', '2026-12-01T00:00:00Z');
    assert.equal(recent.length, 10);
    assert.equal(recent[0], 'Step 12');
    assert.equal(recent[9], 'Step 3');
  });

  it('addParked, listParked, and takeParked deduplicate per project and remove on take', () => {
    const db = createFixture();
    assert.equal(addParked(db, { project: 'relie', goal: 1, session: 's1', text: 'Try worktrees', now: '2026-12-01T10:00:00Z' }), true);
    assert.equal(addParked(db, { project: 'RELIE', goal: null, session: 's2', text: 'Try worktrees', now: '2026-12-01T11:00:00Z' }), false);
    assert.equal(addParked(db, { project: 'other', goal: null, session: 's2', text: 'Try worktrees', now: '2026-12-01T11:00:00Z' }), true);

    const parked = listParked(db);
    assert.equal(parked.length, 2);
    assert.equal(parked[0].project, 'other');
    assert.equal(parked[1].goal, 1);
    assert.equal(parked[1].session, 's1');

    const taken = takeParked(db, parked[1].id);
    assert.deepEqual(taken, { project: 'relie', text: 'Try worktrees' });
    assert.equal(takeParked(db, parked[1].id), null);
    assert.equal(listParked(db).length, 1);
  });

  it('decide handles accept, decline, park, missing id, and invalid action', () => {
    const db = createFixture();
    seedSession(db, { id: 's1', project: 'Relie' });
    seedSession(db, { id: 's-noproj', project: null });
    const g1 = seedGoal(db, { title: 'Goal 1', kind: 'goal' });

    const pAccept = seedProposal(db, { session: 's1', text: 'Accept me', goal: g1 });
    const pDecline = seedProposal(db, { session: 's1', text: 'Decline me', goal: g1 });
    const pGate = seedProposal(db, { session: 's1', text: '[Gate] Commit', goal: g1, kind: 'gate' });
    const pDeclineNoProj = seedProposal(db, { session: 's-noproj', text: 'No project step' });
    const pPark = seedProposal(db, { session: 's1', text: 'Park me', goal: g1 });

    assert.deepEqual(decide(db, pAccept, 'accept', '2026-12-01T10:00:00Z'), {
      session: 's1',
      text: 'Accept me',
      goal: g1,
      kind: 'step',
    });
    assert.equal(declinedSince(db, 'Relie', '2026-01-01T00:00:00Z').length, 0);
    assert.equal(listParked(db).length, 0);

    assert.equal(decide(db, pDecline, 'decline', '2026-12-01T10:05:00Z')?.text, 'Decline me');
    assert.equal(decide(db, pGate, 'decline', '2026-12-01T10:06:00Z')?.kind, 'gate');
    assert.equal(decide(db, pDeclineNoProj, 'decline', '2026-12-01T10:07:00Z')?.text, 'No project step');
    assert.deepEqual(declinedSince(db, 'Relie', '2026-01-01T00:00:00Z'), ['Decline me']);

    assert.equal(decide(db, pPark, 'park', '2026-12-01T10:10:00Z')?.text, 'Park me');
    const parked = listParked(db);
    assert.equal(parked.length, 1);
    assert.equal(parked[0].text, 'Park me');
    assert.equal(parked[0].project, 'Relie');
    assert.equal(parked[0].goal, g1);

    assert.equal(decide(db, 99999, 'accept'), null);
    assert.throws(() => decide(db, 99999, 'invalid'), /Unknown decision/);
  });

  it('listTasks returns open unarchived tasks due-first and completeTask marks done', () => {
    const db = createFixture();
    const g1 = seedGoal(db, { title: 'Goal 1' });

    const tNoDueLow = Number(
      db
        .prepare(
          "INSERT INTO tasks (title, priority, project, created_at) VALUES ('Low no due', 1, 'Relie', '2026-12-01T10:00:00Z')",
        )
        .run().lastInsertRowid,
    );
    const tNoDueHigh = Number(
      db
        .prepare(
          "INSERT INTO tasks (title, priority, session_id, goal_id, created_at) VALUES ('High no due', 3, 's1', ?, '2026-12-01T10:00:00Z')",
        )
        .run(g1).lastInsertRowid,
    );
    const tDueLater = Number(
      db
        .prepare(
          "INSERT INTO tasks (title, due, due_time, priority, created_at) VALUES ('Due later', '2026-12-05', '09:00', 2, '2026-12-01T10:00:00Z')",
        )
        .run().lastInsertRowid,
    );
    const tDueSoon = Number(
      db
        .prepare(
          "INSERT INTO tasks (title, due, priority, created_at) VALUES ('Due soon', '2026-12-02', 2, '2026-12-01T10:00:00Z')",
        )
        .run().lastInsertRowid,
    );
    db.prepare(
      "INSERT INTO tasks (title, done_at, created_at) VALUES ('Already done', '2026-12-01T09:00:00Z', '2026-12-01T08:00:00Z')",
    ).run();
    db.prepare(
      "INSERT INTO tasks (title, archived, created_at) VALUES ('Archived task', 1, '2026-12-01T08:00:00Z')",
    ).run();

    const tasks = listTasks(db);
    assert.deepEqual(
      tasks.map((t) => t.id),
      [tDueSoon, tDueLater, tNoDueHigh, tNoDueLow],
    );
    assert.deepEqual(tasks[1], {
      id: tDueLater,
      title: 'Due later',
      due: '2026-12-05',
      dueTime: '09:00',
      priority: 2,
      session: null,
      project: null,
      goal: null,
      createdAt: '2026-12-01T10:00:00Z',
    });
    assert.equal(tasks[2].session, 's1');
    assert.equal(tasks[2].goal, g1);

    assert.equal(completeTask(db, tDueSoon, '2026-12-01T12:00:00Z'), true);
    assert.equal(completeTask(db, tDueSoon, '2026-12-01T13:00:00Z'), false);
    assert.equal(completeTask(db, 99999), false);

    const row = db.prepare('SELECT done_at FROM tasks WHERE id = ?').get(tDueSoon);
    assert.equal(row.done_at, '2026-12-01T12:00:00Z');
    assert.deepEqual(
      listTasks(db).map((t) => t.id),
      [tDueLater, tNoDueHigh, tNoDueLow],
    );
  });
});
