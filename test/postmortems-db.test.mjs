import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
import {
  POSTMORTEM_KINDS,
  POSTMORTEM_STATUSES,
  createPostmortem,
  deletePostmortem,
  ensurePostmortemsSchema,
  formatPostmortemsBlock,
  getPostmortem,
  listPostmortems,
  updatePostmortem,
} from '../src/infra/db/postmortems.mjs';

describe('infra/db/postmortems', () => {
  it('ensurePostmortemsSchema is idempotent and preserves user_version = 1', () => {
    const db = createFixture();
    try {
      const before = db.prepare('PRAGMA user_version').get().user_version;
      assert.equal(before, 1);

      ensurePostmortemsSchema(db);
      ensurePostmortemsSchema(db);

      const after = db.prepare('PRAGMA user_version').get().user_version;
      assert.equal(after, 1);

      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'postmortems'")
        .get();
      assert.equal(table?.name, 'postmortems');

      const columns = db
        .prepare('PRAGMA table_info(postmortems)')
        .all()
        .map((c) => c.name);
      assert.deepEqual(columns, [
        'id',
        'goal_id',
        'loop_id',
        'project',
        'repo',
        'kind',
        'title',
        'summary',
        'lesson',
        'status',
        'created_at',
        'updated_at',
      ]);
    } finally {
      db.close();
    }
  });

  it('validates inputs and supports full CRUD lifecycle', () => {
    const db = createFixture();
    try {
      ensurePostmortemsSchema(db);

      assert.deepEqual(POSTMORTEM_KINDS, ['postmortem', 'gotcha', 'lesson']);
      assert.deepEqual(POSTMORTEM_STATUSES, ['active', 'evaluated', 'archived']);

      assert.throws(() => createPostmortem(db, { title: '   ' }), /title is required/);
      assert.throws(
        () => createPostmortem(db, { title: 'Bad kind', kind: 'unknown' }),
        /Invalid postmortem kind/,
      );
      assert.throws(
        () => createPostmortem(db, { title: 'Bad status', status: 'closed' }),
        /Invalid postmortem status/,
      );
      assert.throws(
        () => createPostmortem(db, { title: 'Bad goal', goalId: 'abc' }),
        /goalId must be an integer/,
      );

      // SQLite CHECK constraints also reject invalid kind/status on raw SQL inserts
      assert.throws(() =>
        db
          .prepare(
            `INSERT INTO postmortems (kind, title, status, created_at, updated_at)
             VALUES ('bogus', 't', 'active', '2026-12-03T10:00:00Z', '2026-12-03T10:00:00Z')`,
          )
          .run(),
      );
      assert.throws(() =>
        db
          .prepare(
            `INSERT INTO postmortems (kind, title, status, created_at, updated_at)
             VALUES ('gotcha', 't', 'bogus', '2026-12-03T10:00:00Z', '2026-12-03T10:00:00Z')`,
          )
          .run(),
      );

      const created = createPostmortem(db, {
        goalId: 7,
        loopId: 3,
        project: 'relie',
        repo: 'relie-core',
        kind: 'gotcha',
        title: '  SQLite handle leak  ',
        summary: 'Test left handle open on failure',
        lesson: 'Always close db in finally',
        now: '2026-12-03T10:00:00Z',
      });

      assert.ok(created.id > 0);
      assert.equal(created.goalId, 7);
      assert.equal(created.loopId, 3);
      assert.equal(created.project, 'relie');
      assert.equal(created.repo, 'relie-core');
      assert.equal(created.kind, 'gotcha');
      assert.equal(created.title, 'SQLite handle leak');
      assert.equal(created.summary, 'Test left handle open on failure');
      assert.equal(created.lesson, 'Always close db in finally');
      assert.equal(created.status, 'active');
      assert.equal(created.createdAt, '2026-12-03T10:00:00Z');
      assert.equal(created.updatedAt, '2026-12-03T10:00:00Z');

      assert.deepEqual(getPostmortem(db, created.id), created);
      assert.deepEqual(getPostmortem(db, String(created.id)), created);
      assert.equal(getPostmortem(db, 99999), null);
      assert.equal(getPostmortem(db, 'not-an-id'), null);

      const updated = updatePostmortem(
        db,
        created.id,
        {
          status: 'evaluated',
          lesson: 'Use try/finally around DatabaseSync',
          loopId: null,
        },
        '2026-12-03T10:05:00Z',
      );
      assert.equal(updated.status, 'evaluated');
      assert.equal(updated.lesson, 'Use try/finally around DatabaseSync');
      assert.equal(updated.loopId, null);
      assert.equal(updated.goalId, 7);
      assert.equal(updated.updatedAt, '2026-12-03T10:05:00Z');

      assert.equal(updatePostmortem(db, 99999, { title: 'Nope' }), null);
      assert.throws(
        () => updatePostmortem(db, created.id, { status: 'invalid' }),
        /Invalid postmortem status/,
      );

      assert.equal(deletePostmortem(db, created.id), true);
      assert.equal(deletePostmortem(db, created.id), false);
      assert.equal(deletePostmortem(db, 'bad-id'), false);
      assert.equal(getPostmortem(db, created.id), null);
    } finally {
      db.close();
    }
  });

  it('lists and filters postmortems by goal, loop, project, repo, kind, status, and limit', () => {
    const db = createFixture();
    try {
      ensurePostmortemsSchema(db);

      const p1 = createPostmortem(db, {
        goalId: 1,
        loopId: 10,
        project: 'Alpha',
        repo: 'repo-a',
        kind: 'postmortem',
        title: 'First',
        status: 'active',
        now: '2026-12-03T10:00:00Z',
      });
      const p2 = createPostmortem(db, {
        goalId: 1,
        loopId: 11,
        project: 'Alpha',
        repo: 'repo-b',
        kind: 'gotcha',
        title: 'Second',
        status: 'evaluated',
        now: '2026-12-03T10:01:00Z',
      });
      const p3 = createPostmortem(db, {
        goalId: 2,
        project: 'Beta',
        kind: 'lesson',
        title: 'Third',
        status: 'archived',
        now: '2026-12-03T10:02:00Z',
      });

      assert.deepEqual(
        listPostmortems(db).map((r) => r.id),
        [p3.id, p2.id, p1.id],
      );
      assert.deepEqual(
        listPostmortems(db, { goalId: 1 }).map((r) => r.id),
        [p2.id, p1.id],
      );
      assert.deepEqual(
        listPostmortems(db, { loopId: 10 }).map((r) => r.id),
        [p1.id],
      );
      assert.deepEqual(
        listPostmortems(db, { project: 'alpha' }).map((r) => r.id),
        [p2.id, p1.id],
      );
      assert.deepEqual(
        listPostmortems(db, { repo: 'repo-b' }).map((r) => r.id),
        [p2.id],
      );
      assert.deepEqual(
        listPostmortems(db, { kind: ['gotcha', 'lesson'] }).map((r) => r.id),
        [p3.id, p2.id],
      );
      assert.deepEqual(
        listPostmortems(db, { status: ['active', 'archived'] }).map((r) => r.id),
        [p3.id, p1.id],
      );
      assert.deepEqual(
        listPostmortems(db, { limit: 2 }).map((r) => r.id),
        [p3.id, p2.id],
      );
    } finally {
      db.close();
    }
  });

  it('formatPostmortemsBlock formats rows and respects maxChars and options', () => {
    assert.equal(formatPostmortemsBlock([]), '');
    assert.equal(formatPostmortemsBlock(null, { emptyText: 'none' }), 'none');

    const rows = [
      {
        id: 1,
        project: 'relie',
        repo: 'relie-core',
        kind: 'postmortem',
        title: 'Flaky DB test',
        summary: 'Forgot to close handle',
        lesson: 'Close in finally',
        status: 'active',
      },
      {
        id: 2,
        project: 'relie',
        repo: null,
        kind: 'gotcha',
        title: 'Windows path sep',
        summary: 'Use forward slashes in links',
        lesson: '',
        status: 'evaluated',
      },
      {
        id: 3,
        project: null,
        repo: null,
        kind: 'lesson',
        title: 'Keep PRs small',
        summary: '',
        lesson: 'Split large refactors',
        status: 'active',
      },
    ];

    const full = formatPostmortemsBlock(rows);
    assert.equal(
      full,
      [
        '## Postmortems',
        '- (repo:relie-core) [postmortem] Flaky DB test: Forgot to close handle (Lesson: Close in finally)',
        '- (project:relie) [gotcha] Windows path sep: Use forward slashes in links',
        '- (global) [lesson] Keep PRs small: Split large refactors',
      ].join('\n'),
    );

    const withStatusNoLesson = formatPostmortemsBlock(rows.slice(0, 1), {
      heading: '### Recent Lessons',
      includeStatus: true,
      includeLesson: false,
    });
    assert.equal(
      withStatusNoLesson,
      '### Recent Lessons\n- (repo:relie-core) [postmortem/active] Flaky DB test: Forgot to close handle',
    );

    const firstTwoLimit =
      '## Postmortems\n- (repo:relie-core) [postmortem] Flaky DB test: Forgot to close handle (Lesson: Close in finally)'
        .length + 5;
    const bounded = formatPostmortemsBlock(rows, { maxChars: firstTwoLimit });
    assert.ok(bounded.length <= firstTwoLimit);
    assert.ok(bounded.includes('Flaky DB test'));
    assert.ok(!bounded.includes('Windows path sep'));

    const tiny = formatPostmortemsBlock(rows, { maxChars: 40 });
    assert.equal(tiny.length, 40);
    assert.ok(tiny.endsWith('...'));

    assert.equal(formatPostmortemsBlock(rows, { maxChars: 10 }), '');
  });
});
