import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
import {
  LOOP_PROGRESS_SOURCES,
  ensureLoopProgressSchema,
  listLoopProgress,
  upsertLoopProgress,
} from '../src/infra/db/loop-progress.mjs';

describe('infra/db/loop-progress', () => {
  it('ensureLoopProgressSchema is idempotent, sets exact columns/PK, and preserves user_version = 1', () => {
    const db = createFixture();
    try {
      const before = db.prepare('PRAGMA user_version').get().user_version;
      assert.equal(before, 1);

      ensureLoopProgressSchema(db);
      ensureLoopProgressSchema(db);

      const after = db.prepare('PRAGMA user_version').get().user_version;
      assert.equal(after, 1);

      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'loop_progress'")
        .get();
      assert.equal(table?.name, 'loop_progress');

      const tableInfo = db.prepare('PRAGMA table_info(loop_progress)').all();
      assert.deepEqual(
        tableInfo.map((c) => c.name),
        [
          'goal_id',
          'step_key',
          'title',
          'source',
          'status',
          'attempts',
          'summary',
          'refs_json',
          'created_at',
          'updated_at',
        ],
      );
      assert.deepEqual(
        tableInfo.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name),
        ['goal_id', 'step_key'],
      );

      // SQLite CHECK constraint rejects invalid source on raw SQL inserts
      assert.throws(() =>
        db
          .prepare(
            `INSERT INTO loop_progress
               (goal_id, step_key, source, created_at, updated_at)
             VALUES (1, 'step-1', 'manual', '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z')`,
          )
          .run(),
      );
    } finally {
      db.close();
    }
  });

  it('validates inputs and supports insert, partial update, bumpAttempt, and list ordering', () => {
    const db = createFixture();
    try {
      ensureLoopProgressSchema(db);

      assert.deepEqual(LOOP_PROGRESS_SOURCES, ['template', 'orchestrator']);
      assert.deepEqual(listLoopProgress(db, 42), []);

      assert.throws(() => listLoopProgress(db, null), /goalId is required/);
      assert.throws(() => listLoopProgress(db, 'abc'), /goalId must be an integer/);
      assert.throws(() => upsertLoopProgress(db, 42, '   '), /stepKey is required/);
      assert.throws(
        () => upsertLoopProgress(db, 42, 's1', { source: 'bogus' }),
        /Invalid loop progress source/,
      );
      assert.throws(
        () => upsertLoopProgress(db, 42, 's1', { status: '   ' }),
        /status is required/,
      );

      const seeded = upsertLoopProgress(db, 42, 'plan', {
        title: '  Create batch plan  ',
        source: 'template',
        status: 'pending',
        now: '2026-12-07T10:00:00Z',
      });
      assert.deepEqual(seeded, {
        goalId: 42,
        stepKey: 'plan',
        title: 'Create batch plan',
        source: 'template',
        status: 'pending',
        attempts: 0,
        summary: '',
        refs: { sessions: [], batches: [], prUrl: null },
        createdAt: '2026-12-07T10:00:00Z',
        updatedAt: '2026-12-07T10:00:00Z',
      });

      const started = upsertLoopProgress(db, 42, 'plan', {
        status: 'running',
        bumpAttempt: true,
        now: '2026-12-07T10:01:00Z',
      });
      assert.equal(started.title, 'Create batch plan');
      assert.equal(started.source, 'template');
      assert.equal(started.status, 'running');
      assert.equal(started.attempts, 1);
      assert.equal(started.createdAt, '2026-12-07T10:00:00Z');
      assert.equal(started.updatedAt, '2026-12-07T10:01:00Z');

      const completed = upsertLoopProgress(db, 42, 'plan', {
        status: 'done',
        summary: 'Generated 3 tasks',
        now: '2026-12-07T10:02:00Z',
      });
      assert.equal(completed.attempts, 1);
      assert.equal(completed.status, 'done');
      assert.equal(completed.summary, 'Generated 3 tasks');

      const orchestratorStep = upsertLoopProgress(db, 42, 'verify', {
        title: 'Run verification',
        source: 'orchestrator',
        status: 'running',
        bumpAttempt: true,
        now: '2026-12-07T10:03:00Z',
      });
      assert.equal(orchestratorStep.source, 'orchestrator');
      assert.equal(orchestratorStep.attempts, 1);

      const retried = upsertLoopProgress(db, 42, 'verify', {
        status: 'done',
        bumpAttempt: true,
        summary: 'Passed on retry',
        now: '2026-12-07T10:04:00Z',
      });
      assert.equal(retried.attempts, 2);
      assert.equal(retried.createdAt, '2026-12-07T10:03:00Z');
      assert.equal(retried.updatedAt, '2026-12-07T10:04:00Z');

      // Other goal is isolated
      upsertLoopProgress(db, 99, 'plan', {
        title: 'Other goal plan',
        now: '2026-12-07T09:00:00Z',
      });

      const list42 = listLoopProgress(db, 42);
      assert.deepEqual(
        list42.map((r) => r.stepKey),
        ['plan', 'verify'],
      );
      assert.equal(listLoopProgress(db, '99').length, 1);
    } finally {
      db.close();
    }
  });

  it('merges refs {sessions, batches, prUrl} across upserts without losing or duplicating values', () => {
    const db = createFixture();
    try {
      ensureLoopProgressSchema(db);

      const first = upsertLoopProgress(db, 7, 'execute', {
        title: 'Execute batch',
        status: 'running',
        refs: {
          sessions: ['sess-1', 'sess-1', '  '],
          batches: [101],
        },
        bumpAttempt: true,
        now: '2026-12-07T11:00:00Z',
      });
      assert.deepEqual(first.refs, {
        sessions: ['sess-1'],
        batches: [101],
        prUrl: null,
      });

      const second = upsertLoopProgress(db, 7, 'execute', {
        status: 'pr_open',
        refs: {
          sessions: ['sess-1', 'sess-2'],
          batches: [101, 102],
          prUrl: 'https://github.com/org/repo/pull/12',
        },
        now: '2026-12-07T11:05:00Z',
      });
      assert.deepEqual(second.refs, {
        sessions: ['sess-1', 'sess-2'],
        batches: [101, 102],
        prUrl: 'https://github.com/org/repo/pull/12',
      });

      // Subsequent update without prUrl (or with null/empty prUrl) preserves existing prUrl
      const third = upsertLoopProgress(db, 7, 'execute', {
        status: 'done',
        refs: {
          sessions: ['sess-3'],
          prUrl: null,
        },
        now: '2026-12-07T11:10:00Z',
      });
      assert.deepEqual(third.refs, {
        sessions: ['sess-1', 'sess-2', 'sess-3'],
        batches: [101, 102],
        prUrl: 'https://github.com/org/repo/pull/12',
      });

      // A new non-empty prUrl updates it
      const fourth = upsertLoopProgress(db, 7, 'execute', {
        refs: {
          prUrl: 'https://github.com/org/repo/pull/13',
        },
        now: '2026-12-07T11:15:00Z',
      });
      assert.deepEqual(fourth.refs, {
        sessions: ['sess-1', 'sess-2', 'sess-3'],
        batches: [101, 102],
        prUrl: 'https://github.com/org/repo/pull/13',
      });

      const [listed] = listLoopProgress(db, 7);
      assert.deepEqual(listed, fourth);
    } finally {
      db.close();
    }
  });
});
