import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
import {
  PLAYBOOK_KINDS,
  PLAYBOOK_STATUSES,
  addEntry,
  ensurePlaybookSchema,
  getEntry,
  listEntries,
  migratePostmortemsToPlaybook,
  retireEntry,
  updateEntry,
} from '../src/infra/db/playbook.mjs';
import {
  createPostmortem,
  ensurePostmortemsSchema,
  listPostmortems,
} from '../src/infra/db/postmortems.mjs';
import {
  createRetro,
  ensureRetrosSchema,
  getRetro,
  listRetros,
  updateRetro,
} from '../src/infra/db/retros.mjs';

describe('infra/db/playbook', () => {
  it('ensurePlaybookSchema is idempotent and preserves user_version = 1', () => {
    const db = createFixture();
    try {
      const before = db.prepare('PRAGMA user_version').get().user_version;
      assert.equal(before, 1);

      ensurePlaybookSchema(db);
      ensurePlaybookSchema(db);

      const after = db.prepare('PRAGMA user_version').get().user_version;
      assert.equal(after, 1);

      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('playbook_entries', 'playbook_meta') ORDER BY name",
        )
        .all()
        .map((r) => r.name);
      assert.deepEqual(tables, ['playbook_entries', 'playbook_meta']);

      const columns = db
        .prepare('PRAGMA table_info(playbook_entries)')
        .all()
        .map((c) => c.name);
      assert.deepEqual(columns, [
        'id',
        'goal_id',
        'loop_id',
        'project',
        'repo',
        'step_key',
        'kind',
        'title',
        'body',
        'status',
        'source_retro_id',
        'source_postmortem_id',
        'retired_at',
        'retired_reason',
        'created_at',
        'updated_at',
      ]);

      // SQLite CHECK constraints reject invalid kind/status on raw SQL inserts
      assert.throws(() =>
        db
          .prepare(
            `INSERT INTO playbook_entries (kind, title, status, created_at, updated_at)
             VALUES ('bogus', 't', 'active', '2026-12-10T10:00:00Z', '2026-12-10T10:00:00Z')`,
          )
          .run(),
      );
      assert.throws(() =>
        db
          .prepare(
            `INSERT INTO playbook_entries (kind, title, status, created_at, updated_at)
             VALUES ('rule', 't', 'archived', '2026-12-10T10:00:00Z', '2026-12-10T10:00:00Z')`,
          )
          .run(),
      );
    } finally {
      db.close();
    }
  });

  it('validates inputs and supports addEntry, updateEntry, retireEntry, and getEntry', () => {
    const db = createFixture();
    try {
      ensurePlaybookSchema(db);

      assert.deepEqual(PLAYBOOK_KINDS, ['rule', 'pitfall', 'decision', 'reference']);
      assert.deepEqual(PLAYBOOK_STATUSES, ['active', 'retired']);

      assert.throws(() => addEntry(db, { title: '   ' }), /title is required/);
      assert.throws(
        () => addEntry(db, { title: 'Bad kind', kind: 'unknown' }),
        /Invalid playbook kind/,
      );
      assert.throws(
        () => addEntry(db, { title: 'Bad status', status: 'archived' }),
        /Invalid playbook status/,
      );
      assert.throws(
        () => addEntry(db, { title: 'Bad loop', loopId: 'abc' }),
        /loopId must be an integer/,
      );

      const created = addEntry(db, {
        goalId: 7,
        loopId: 3,
        project: 'relie',
        repo: 'relie-core',
        stepKey: 'verify',
        kind: 'pitfall',
        title: '  SQLite handle leak  ',
        body: 'Always close DatabaseSync in finally',
        sourceRetroId: 12,
        now: '2026-12-10T10:00:00Z',
      });

      assert.ok(created.id > 0);
      assert.equal(created.goalId, 7);
      assert.equal(created.loopId, 3);
      assert.equal(created.project, 'relie');
      assert.equal(created.repo, 'relie-core');
      assert.equal(created.stepKey, 'verify');
      assert.equal(created.kind, 'pitfall');
      assert.equal(created.title, 'SQLite handle leak');
      assert.equal(created.body, 'Always close DatabaseSync in finally');
      assert.equal(created.status, 'active');
      assert.equal(created.sourceRetroId, 12);
      assert.equal(created.sourcePostmortemId, null);
      assert.equal(created.retiredAt, null);
      assert.equal(created.retiredReason, null);
      assert.equal(created.createdAt, '2026-12-10T10:00:00Z');
      assert.equal(created.updatedAt, '2026-12-10T10:00:00Z');

      assert.deepEqual(getEntry(db, created.id), created);
      assert.deepEqual(getEntry(db, String(created.id)), created);
      assert.equal(getEntry(db, 99999), null);
      assert.equal(getEntry(db, 'not-an-id'), null);

      const updated = updateEntry(
        db,
        created.id,
        {
          kind: 'rule',
          body: 'Wrap db assertions in try/finally',
          stepKey: 'test',
          loopId: null,
        },
        '2026-12-10T10:05:00Z',
      );
      assert.equal(updated.kind, 'rule');
      assert.equal(updated.body, 'Wrap db assertions in try/finally');
      assert.equal(updated.stepKey, 'test');
      assert.equal(updated.loopId, null);
      assert.equal(updated.goalId, 7);
      assert.equal(updated.updatedAt, '2026-12-10T10:05:00Z');

      assert.equal(updateEntry(db, 99999, { title: 'Nope' }), null);
      assert.throws(
        () => updateEntry(db, created.id, { status: 'invalid' }),
        /Invalid playbook status/,
      );

      const retired = retireEntry(db, created.id, {
        reason: 'Superseded by lint rule',
        now: '2026-12-10T10:10:00Z',
      });
      assert.equal(retired.status, 'retired');
      assert.equal(retired.retiredAt, '2026-12-10T10:10:00Z');
      assert.equal(retired.retiredReason, 'Superseded by lint rule');
      assert.equal(retired.updatedAt, '2026-12-10T10:10:00Z');

      assert.equal(retireEntry(db, 99999, '2026-12-10T10:11:00Z'), null);

      const reactivated = updateEntry(
        db,
        created.id,
        { status: 'active' },
        '2026-12-10T10:12:00Z',
      );
      assert.equal(reactivated.status, 'active');
      assert.equal(reactivated.retiredAt, null);
      assert.equal(reactivated.retiredReason, null);
    } finally {
      db.close();
    }
  });

  it('listEntries filters by loopId, project, goalId, repo, stepKey, status, kind, and limit', () => {
    const db = createFixture();
    try {
      ensurePlaybookSchema(db);

      const e1 = addEntry(db, {
        loopId: 10,
        project: 'Alpha',
        goalId: 1,
        repo: 'repo-a',
        stepKey: 'plan',
        kind: 'rule',
        title: 'First',
        status: 'active',
        now: '2026-12-10T10:00:00Z',
      });
      const e2 = addEntry(db, {
        loopId: 11,
        project: 'Alpha',
        goalId: 1,
        repo: 'repo-b',
        stepKey: 'implement',
        kind: 'pitfall',
        title: 'Second',
        status: 'active',
        now: '2026-12-10T10:01:00Z',
      });
      const e3 = addEntry(db, {
        loopId: 10,
        project: 'Beta',
        goalId: 2,
        repo: 'repo-a',
        stepKey: 'verify',
        kind: 'pitfall',
        title: 'Third',
        status: 'retired',
        now: '2026-12-10T10:02:00Z',
      });

      assert.deepEqual(
        listEntries(db).map((r) => r.id),
        [e3.id, e2.id, e1.id],
      );
      assert.deepEqual(
        listEntries(db, { loopId: 10 }).map((r) => r.id),
        [e3.id, e1.id],
      );
      assert.deepEqual(
        listEntries(db, { project: 'alpha' }).map((r) => r.id),
        [e2.id, e1.id],
      );
      assert.deepEqual(
        listEntries(db, { goalId: 1 }).map((r) => r.id),
        [e2.id, e1.id],
      );
      assert.deepEqual(
        listEntries(db, { repo: 'repo-a' }).map((r) => r.id),
        [e3.id, e1.id],
      );
      assert.deepEqual(
        listEntries(db, { stepKey: 'implement' }).map((r) => r.id),
        [e2.id],
      );
      assert.deepEqual(
        listEntries(db, { status: 'active' }).map((r) => r.id),
        [e2.id, e1.id],
      );
      assert.deepEqual(
        listEntries(db, { status: ['retired'] }).map((r) => r.id),
        [e3.id],
      );
      assert.deepEqual(
        listEntries(db, { kind: 'pitfall' }).map((r) => r.id),
        [e3.id, e2.id],
      );
      assert.deepEqual(
        listEntries(db, { limit: 2 }).map((r) => r.id),
        [e3.id, e2.id],
      );
      assert.deepEqual(
        listEntries(db, { loopId: 10, project: 'Alpha', status: 'active' }).map((r) => r.id),
        [e1.id],
      );
    } finally {
      db.close();
    }
  });

  it('migratePostmortemsToPlaybook runs once, maps kinds/statuses, and preserves postmortems table', () => {
    const db = createFixture();
    try {
      ensurePlaybookSchema(db);

      // No postmortems table yet -> safe no-op without locking out later migration
      assert.deepEqual(migratePostmortemsToPlaybook(db), { migrated: 0, skipped: false });

      ensurePostmortemsSchema(db);
      const preExisting = addEntry(db, {
        kind: 'rule',
        title: 'Pre-existing playbook rule',
        now: '2026-12-10T09:00:00Z',
      });

      const pmGotcha = createPostmortem(db, {
        goalId: 10,
        loopId: 2,
        project: 'relie',
        repo: 'relie-core',
        kind: 'gotcha',
        title: 'Strip ANSI before matching',
        summary: 'Raw Ink output has escape codes',
        lesson: 'Use regex strip before assert',
        status: 'active',
        now: '2026-12-01T10:00:00Z',
      });
      const pmPostmortem = createPostmortem(db, {
        goalId: 11,
        project: 'relie',
        kind: 'postmortem',
        title: 'Hung test runner',
        summary: 'Unmounted Ink left timer open',
        status: 'evaluated',
        now: '2026-12-02T10:00:00Z',
      });
      const pmLesson = createPostmortem(db, {
        loopId: 5,
        repo: 'relie-web',
        kind: 'lesson',
        title: 'Always pass test-timeout',
        lesson: 'Use --test-timeout=300000',
        status: 'archived',
        now: '2026-12-03T10:00:00Z',
      });

      const firstRun = migratePostmortemsToPlaybook(db, { now: '2026-12-10T11:00:00Z' });
      assert.deepEqual(firstRun, { migrated: 3, skipped: false });

      const entries = listEntries(db);
      assert.equal(entries.length, 4);

      const byPmId = new Map(
        entries.filter((e) => e.sourcePostmortemId != null).map((e) => [e.sourcePostmortemId, e]),
      );

      const mGotcha = byPmId.get(pmGotcha.id);
      assert.equal(mGotcha.kind, 'pitfall');
      assert.equal(mGotcha.status, 'active');
      assert.equal(mGotcha.goalId, 10);
      assert.equal(mGotcha.loopId, 2);
      assert.equal(mGotcha.project, 'relie');
      assert.equal(mGotcha.repo, 'relie-core');
      assert.equal(
        mGotcha.body,
        'Raw Ink output has escape codes\n\nLesson: Use regex strip before assert',
      );
      assert.equal(mGotcha.retiredAt, null);

      const mPostmortem = byPmId.get(pmPostmortem.id);
      assert.equal(mPostmortem.kind, 'pitfall');
      assert.equal(mPostmortem.status, 'active');
      assert.equal(mPostmortem.body, 'Unmounted Ink left timer open');

      const mLesson = byPmId.get(pmLesson.id);
      assert.equal(mLesson.kind, 'rule');
      assert.equal(mLesson.status, 'retired');
      assert.equal(mLesson.loopId, 5);
      assert.equal(mLesson.repo, 'relie-web');
      assert.equal(mLesson.body, 'Use --test-timeout=300000');
      assert.equal(mLesson.retiredAt, '2026-12-03T10:00:00Z');

      assert.ok(entries.some((e) => e.id === preExisting.id));

      // Second call does not re-run even if another postmortem is inserted later
      createPostmortem(db, {
        kind: 'lesson',
        title: 'Later postmortem',
        now: '2026-12-10T12:00:00Z',
      });
      const secondRun = migratePostmortemsToPlaybook(db, { now: '2026-12-10T12:05:00Z' });
      assert.deepEqual(secondRun, { migrated: 0, skipped: true });
      assert.equal(listEntries(db).length, 4);

      // Postmortems table still exists and retains all rows
      const pmTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'postmortems'")
        .get();
      assert.equal(pmTable?.name, 'postmortems');
      assert.equal(listPostmortems(db).length, 4);
    } finally {
      db.close();
    }
  });
});

describe('infra/db/retros', () => {
  it('ensureRetrosSchema is idempotent and preserves user_version = 1', () => {
    const db = createFixture();
    try {
      const before = db.prepare('PRAGMA user_version').get().user_version;
      assert.equal(before, 1);

      ensureRetrosSchema(db);
      ensureRetrosSchema(db);

      const after = db.prepare('PRAGMA user_version').get().user_version;
      assert.equal(after, 1);

      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'retros'")
        .get();
      assert.equal(table?.name, 'retros');
    } finally {
      db.close();
    }
  });

  it('supports createRetro, getRetro, updateRetro, and listRetros', () => {
    const db = createFixture();
    try {
      assert.deepEqual(listRetros(db), []);
      assert.equal(getRetro(db, 1), null);

      const r1 = createRetro(db, {
        goalId: 42,
        loopId: 3,
        batchId: 83,
        sessionId: 'sess-1',
        project: 'relie',
        repo: 'relie-core',
        title: 'Batch 83 retro',
        outcome: 'success',
        summary: 'All DB modules shipped cleanly',
        wentWell: ['Fast schema setup', 'Clear test isolation'],
        wentWrong: ['Missing plan doc in worktree'],
        actionItems: ['Document schema in repo'],
        metrics: { durationSec: 120, tasks: 1 },
        status: 'open',
        now: '2026-12-10T10:00:00Z',
      });

      assert.ok(r1.id > 0);
      assert.equal(r1.goalId, 42);
      assert.equal(r1.loopId, 3);
      assert.equal(r1.batchId, 83);
      assert.equal(r1.sessionId, 'sess-1');
      assert.equal(r1.project, 'relie');
      assert.equal(r1.repo, 'relie-core');
      assert.equal(r1.title, 'Batch 83 retro');
      assert.equal(r1.outcome, 'success');
      assert.equal(r1.summary, 'All DB modules shipped cleanly');
      assert.deepEqual(r1.wentWell, ['Fast schema setup', 'Clear test isolation']);
      assert.deepEqual(r1.wentWrong, ['Missing plan doc in worktree']);
      assert.deepEqual(r1.actionItems, ['Document schema in repo']);
      assert.deepEqual(r1.metrics, { durationSec: 120, tasks: 1 });
      assert.equal(r1.status, 'open');

      assert.deepEqual(getRetro(db, r1.id), r1);
      assert.deepEqual(getRetro(db, String(r1.id)), r1);
      assert.equal(getRetro(db, 'bad-id'), null);
      assert.equal(getRetro(db, 99999), null);

      const r2 = createRetro(db, {
        goalId: 43,
        loopId: 4,
        project: 'other',
        repo: 'relie-web',
        title: 'Second retro',
        outcome: 'partial',
        status: 'reviewed',
        now: '2026-12-10T10:05:00Z',
      });

      const updated = updateRetro(
        db,
        r1.id,
        {
          status: 'applied',
          actionItems: ['Document schema in repo', 'Add playbook rule'],
          metrics: { durationSec: 125, tasks: 1 },
        },
        '2026-12-10T10:10:00Z',
      );
      assert.equal(updated.status, 'applied');
      assert.deepEqual(updated.actionItems, ['Document schema in repo', 'Add playbook rule']);
      assert.deepEqual(updated.metrics, { durationSec: 125, tasks: 1 });
      assert.equal(updated.updatedAt, '2026-12-10T10:10:00Z');
      assert.equal(updateRetro(db, 99999, { status: 'applied' }), null);

      assert.deepEqual(
        listRetros(db).map((r) => r.id),
        [r1.id, r2.id],
      );
      assert.deepEqual(
        listRetros(db, { goalId: 42 }).map((r) => r.id),
        [r1.id],
      );
      assert.deepEqual(
        listRetros(db, { loopId: 4 }).map((r) => r.id),
        [r2.id],
      );
      assert.deepEqual(
        listRetros(db, { batchId: 83 }).map((r) => r.id),
        [r1.id],
      );
      assert.deepEqual(
        listRetros(db, { sessionId: 'sess-1' }).map((r) => r.id),
        [r1.id],
      );
      assert.deepEqual(
        listRetros(db, { project: 'RELIE' }).map((r) => r.id),
        [r1.id],
      );
      assert.deepEqual(
        listRetros(db, { repo: 'relie-web' }).map((r) => r.id),
        [r2.id],
      );
      assert.deepEqual(
        listRetros(db, { status: 'reviewed' }).map((r) => r.id),
        [r2.id],
      );
      assert.deepEqual(
        listRetros(db, { outcome: ['success', 'partial'], limit: 1 }).map((r) => r.id),
        [r1.id],
      );
    } finally {
      db.close();
    }
  });
});
