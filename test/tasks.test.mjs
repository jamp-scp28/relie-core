import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  listTasks,
  addTask,
  updateTask,
  deleteTask,
  takeDueReminders,
} from '../src/infra/db/tasks.mjs';

function createTestDb({ withExtras = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      due TEXT,
      priority INTEGER NOT NULL DEFAULT 2,
      done_at TEXT,
      session_id TEXT,
      created_at TEXT NOT NULL,
      due_time TEXT,
      reminded_at TEXT,
      source TEXT,
      project TEXT,
      archived INTEGER NOT NULL DEFAULT 0,
      goal_id INTEGER
    );
  `);
  if (withExtras) {
    db.exec(`
      CREATE TABLE projects (
        name TEXT PRIMARY KEY COLLATE NOCASE,
        category TEXT NOT NULL DEFAULT '',
        archived INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        engine TEXT NOT NULL,
        status TEXT NOT NULL,
        cli_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        project TEXT
      );
      CREATE TABLE goals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project TEXT,
        kind TEXT NOT NULL DEFAULT 'goal',
        title TEXT NOT NULL,
        done_when TEXT NOT NULL DEFAULT '',
        non_goals TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        max_open INTEGER NOT NULL DEFAULT 3,
        max_depth INTEGER NOT NULL DEFAULT 4,
        created_at TEXT NOT NULL,
        closed_at TEXT
      );
      CREATE TABLE goal_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        goal_id INTEGER NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        session_id TEXT,
        data TEXT NOT NULL DEFAULT ''
      );
    `);
  }
  return db;
}

describe('tasks db', () => {
  let db;

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    db.close();
  });

  it('lists empty array when no tasks exist', () => {
    assert.deepStrictEqual(listTasks(db), []);
  });

  it('adds tasks, returns camelCase rows ordered by id, and deletes', () => {
    const t1 = addTask(db, {
      title: 'Entregar Fase 3',
      due: '2026-10-18',
      dueTime: '14:30',
      priority: 1,
      project: 'UNAD',
      now: '2026-10-01T10:00:00Z',
    });
    const t2 = addTask(db, {
      title: 'Buy milk',
      now: '2026-10-02T10:00:00Z',
    });

    assert.equal(typeof t1, 'number');
    assert.equal(typeof t2, 'number');

    const rows = listTasks(db);
    assert.equal(rows.length, 2);
    assert.deepStrictEqual(rows[0], {
      id: t1,
      title: 'Entregar Fase 3',
      due: '2026-10-18',
      priority: 1,
      doneAt: null,
      sessionId: null,
      createdAt: '2026-10-01T10:00:00Z',
      dueTime: '14:30',
      project: 'UNAD',
      archived: false,
      goal: rows[0].goal,
    });
    assert.equal(typeof rows[0].goal, 'number');

    assert.deepStrictEqual(rows[1], {
      id: t2,
      title: 'Buy milk',
      due: null,
      priority: 2,
      doneAt: null,
      sessionId: null,
      createdAt: '2026-10-02T10:00:00Z',
      dueTime: null,
      project: null,
      archived: false,
      goal: rows[1].goal,
    });

    assert.equal(deleteTask(db, t1), true);
    assert.equal(deleteTask(db, t1), false);
    assert.deepStrictEqual(
      listTasks(db).map((t) => t.id),
      [t2],
    );
  });

  it('works with minimal schema lacking projects, sessions, and goals tables', () => {
    const minimalDb = createTestDb({ withExtras: false });
    try {
      const id = addTask(minimalDb, {
        title: 'Standalone task',
        project: 'Alpha',
        now: '2026-10-01T00:00:00Z',
      });
      assert.equal(
        updateTask(minimalDb, id, { sessionId: 's-missing', title: 'Updated' }, 'later'),
        true,
      );
      assert.deepStrictEqual(listTasks(minimalDb), [
        {
          id,
          title: 'Updated',
          due: null,
          priority: 2,
          doneAt: null,
          sessionId: 's-missing',
          createdAt: '2026-10-01T00:00:00Z',
          dueTime: null,
          project: 'Alpha',
          archived: false,
          goal: null,
        },
      ]);
    } finally {
      minimalDb.close();
    }
  });

  it('filters by includeArchived and includeDone', () => {
    const openId = addTask(db, { title: 'Open', now: '2026-10-01' });
    const doneId = addTask(db, { title: 'Done', now: '2026-10-01' });
    const archId = addTask(db, { title: 'Archived', now: '2026-10-01' });
    const archDoneId = addTask(db, { title: 'Archived Done', now: '2026-10-01' });

    updateTask(db, doneId, { done: true }, '2026-10-02');
    updateTask(db, archId, { archived: true }, '2026-10-02');
    updateTask(db, archDoneId, { archived: true, done: true }, '2026-10-02');

    assert.deepStrictEqual(
      listTasks(db).map((t) => t.id),
      [openId, doneId],
    );
    assert.deepStrictEqual(
      listTasks(db, { includeArchived: false, includeDone: false }).map((t) => t.id),
      [openId],
    );
    assert.deepStrictEqual(
      listTasks(db, { includeArchived: true, includeDone: false }).map((t) => t.id),
      [openId, archId],
    );
    assert.deepStrictEqual(
      listTasks(db, { includeArchived: true, includeDone: true }).map((t) => t.id),
      [openId, doneId, archId, archDoneId],
    );
  });

  it('inherits archived flag from archived project on addTask', () => {
    db.prepare("INSERT INTO projects (name, archived) VALUES ('Legacy', 1)").run();
    const id = addTask(db, { title: 'Old item', project: 'legacy', now: '2026-10-01' });

    assert.equal(listTasks(db, { includeArchived: false }).length, 0);
    const all = listTasks(db, { includeArchived: true });
    assert.equal(all.length, 1);
    assert.equal(all[0].id, id);
    assert.equal(all[0].archived, true);
  });

  it('updates fields, clears nulls, infers project from sessionId, and returns false for missing id', () => {
    db.prepare(
      "INSERT INTO sessions (id, title, engine, status, created_at, updated_at, project) VALUES ('s1', 'Sess', 'claude', 'idle', 't0', 't0', 'Backend')",
    ).run();

    const id = addTask(db, {
      title: 'Initial',
      due: '2026-10-18',
      dueTime: '09:00',
      priority: 3,
      now: '2026-10-01',
    });

    assert.equal(
      updateTask(
        db,
        id,
        {
          title: 'Renamed',
          due: null,
          dueTime: null,
          priority: 1,
          done: true,
          sessionId: 's1',
        },
        '2026-10-05',
      ),
      true,
    );

    let [task] = listTasks(db);
    assert.equal(task.title, 'Renamed');
    assert.equal(task.due, null);
    assert.equal(task.dueTime, null);
    assert.equal(task.priority, 1);
    assert.equal(task.doneAt, '2026-10-05');
    assert.equal(task.sessionId, 's1');
    assert.equal(task.project, 'Backend');

    assert.equal(updateTask(db, id, { done: false, project: 'Frontend', sessionId: null }, 't'), true);
    [task] = listTasks(db);
    assert.equal(task.doneAt, null);
    assert.equal(task.project, 'Frontend');
    assert.equal(task.sessionId, null);

    // Setting sessionId does not overwrite an already-set project
    assert.equal(updateTask(db, id, { sessionId: 's1' }, 't'), true);
    [task] = listTasks(db);
    assert.equal(task.project, 'Frontend');

    assert.equal(updateTask(db, 999, { title: 'ghost' }, 't'), false);
  });

  it('takes due reminders once and re-arms reminded_at when due or dueTime changes', () => {
    const tDue = addTask(db, {
      title: 'Standup',
      due: '2026-12-01',
      dueTime: '09:00',
      now: '2026-11-30',
    });
    const tLater = addTask(db, {
      title: 'Lunch',
      due: '2026-12-01',
      dueTime: '12:00',
      now: '2026-11-30',
    });
    const tNoTime = addTask(db, {
      title: 'Someday',
      due: '2026-12-01',
      now: '2026-11-30',
    });
    const tDone = addTask(db, {
      title: 'Already done',
      due: '2026-12-01',
      dueTime: '08:00',
      now: '2026-11-30',
    });
    updateTask(db, tDone, { done: true }, '2026-11-30');
    const tArch = addTask(db, {
      title: 'Archived reminder',
      due: '2026-12-01',
      dueTime: '08:00',
      now: '2026-11-30',
    });
    updateTask(db, tArch, { archived: true }, '2026-11-30');

    // First check at 09:00: only tDue fires
    const first = takeDueReminders(db, '2026-12-01 09:00');
    assert.deepStrictEqual(
      first.map((t) => t.id),
      [tDue],
    );

    // Second check at 09:05: tDue is already reminded, tLater not yet due
    assert.deepStrictEqual(takeDueReminders(db, '2026-12-01 09:05'), []);

    // Unrelated update (title/priority) must NOT clear reminded_at
    updateTask(db, tDue, { title: 'Standup (edited)', priority: 1 }, '2026-12-01');
    assert.deepStrictEqual(takeDueReminders(db, '2026-12-01 09:10'), []);

    // Updating dueTime clears reminded_at, so it fires again when due
    updateTask(db, tDue, { dueTime: '09:30' }, '2026-12-01');
    assert.deepStrictEqual(takeDueReminders(db, '2026-12-01 09:20'), []);
    assert.deepStrictEqual(
      takeDueReminders(db, '2026-12-01 09:30').map((t) => t.id),
      [tDue],
    );

    // Updating due date also clears reminded_at
    updateTask(db, tDue, { due: '2026-12-02' }, '2026-12-01');
    assert.deepStrictEqual(
      takeDueReminders(db, '2026-12-02 09:30').map((t) => t.id),
      [tDue, tLater],
    );

    // tNoTime, tDone, tArch never fired
    assert.ok(!first.some((t) => [tNoTime, tDone, tArch].includes(t.id)));
  });
});
