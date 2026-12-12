import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { createFixture } from './fixtures/schema.mjs';
import {
  attachGoalLoop,
  createLoopTemplate,
  deleteLoopTemplate,
  ensureLoopsSchema,
  getGoalLoop,
  getLoopTemplate,
  listLoopRevisions,
  listLoopTemplates,
  restoreLoopRevision,
  snapshotLoopRevision,
  updateLoopTemplate,
} from '../src/infra/db/loops.mjs';

describe('infra/db/loops revisions', () => {
  it('adds revision, reviewed_until, and cycles_json via ALTER only when missing and creates loop_revisions', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA user_version = 1;
        CREATE TABLE loop_templates (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE COLLATE NOCASE,
          description TEXT NOT NULL DEFAULT '',
          steps_json TEXT NOT NULL DEFAULT '[]',
          done_when TEXT NOT NULL DEFAULT '',
          hard_stops_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO loop_templates (name, description, steps_json, done_when, hard_stops_json, created_at, updated_at)
        VALUES ('legacy-loop', 'Legacy desc', '["step-a"]', 'done', '["stop-1"]', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
      `);

      // Before migration, read helpers still work without revision / reviewed_until / cycles_json columns.
      const preMigration = getLoopTemplate(db, 'legacy-loop');
      assert.equal(preMigration.revision, 1);
      assert.equal(preMigration.reviewedUntil, null);
      assert.deepEqual(preMigration.cycles, []);
      assert.equal(listLoopTemplates(db).length, 1);

      const execCalls = [];
      const origExec = db.exec.bind(db);
      db.exec = (sql) => {
        execCalls.push(sql);
        return origExec(sql);
      };

      ensureLoopsSchema(db);
      const firstAlters = execCalls.filter((s) => /ALTER TABLE\s+loop_templates/i.test(s));
      assert.equal(firstAlters.length, 3);
      assert.ok(firstAlters.some((s) => /ADD COLUMN revision INTEGER NOT NULL DEFAULT 1/i.test(s)));
      assert.ok(firstAlters.some((s) => /ADD COLUMN reviewed_until TEXT/i.test(s)));
      assert.ok(firstAlters.some((s) => /ADD COLUMN cycles_json TEXT NOT NULL DEFAULT '\[\]'/i.test(s)));

      // Second call must NOT execute ALTER again.
      execCalls.length = 0;
      ensureLoopsSchema(db);
      const secondAlters = execCalls.filter((s) => /ALTER TABLE\s+loop_templates/i.test(s));
      assert.equal(secondAlters.length, 0);

      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);

      const migrated = getLoopTemplate(db, 'legacy-loop');
      assert.equal(migrated.revision, 1);
      assert.equal(migrated.reviewedUntil, null);
      assert.deepEqual(migrated.steps, ['step-a']);
      assert.deepEqual(migrated.cycles, []);

      const revTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'loop_revisions'")
        .get();
      assert.equal(revTable?.name, 'loop_revisions');
    } finally {
      db.close();
    }
  });

  it('snapshots loop revisions with summary, origin, retroId, and entries', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);

      assert.equal(snapshotLoopRevision(db, 9999, { summary: 'missing' }), null);

      const tpl = createLoopTemplate(db, {
        name: 'triage',
        description: 'Triage flow',
        steps: ['scan', 'act'],
        doneWhen: 'inbox empty',
        hardStops: ['failures >= 3'],
        now: '2026-12-03T10:00:00Z',
      });
      assert.equal(tpl.revision, 1);
      assert.equal(tpl.reviewedUntil, null);
      assert.deepEqual(listLoopRevisions(db, tpl.id), []);

      // First snapshot captures revision 1 without bumping.
      const snap1 = snapshotLoopRevision(db, tpl.id, {
        summary: 'Initial baseline',
        origin: 'manual',
        now: '2026-12-03T10:01:00Z',
      });
      assert.equal(snap1.loopId, tpl.id);
      assert.equal(snap1.revision, 1);
      assert.equal(snap1.name, 'triage');
      assert.equal(snap1.description, 'Triage flow');
      assert.deepEqual(snap1.steps, ['scan', 'act']);
      assert.equal(snap1.doneWhen, 'inbox empty');
      assert.deepEqual(snap1.hardStops, ['failures >= 3']);
      assert.equal(snap1.summary, 'Initial baseline');
      assert.equal(snap1.origin, 'manual');
      assert.equal(snap1.retroId, null);
      assert.deepEqual(snap1.entries, []);
      assert.equal(snap1.createdAt, '2026-12-03T10:01:00Z');
      assert.equal(getLoopTemplate(db, tpl.id).revision, 1);

      // Second snapshot on same state bumps revision and stores retro metadata/entries.
      const entries = [
        { kind: 'lesson', title: 'Add verify step', applied: true },
        { kind: 'gotcha', title: 'Watch lock timeout', applied: false },
      ];
      const snap2 = snapshotLoopRevision(db, tpl.id, {
        summary: 'Retro #12 checkpoint',
        origin: 'retro',
        retroId: 12,
        entries,
        now: '2026-12-03T10:05:00Z',
      });
      assert.equal(snap2.revision, 2);
      assert.equal(snap2.origin, 'retro');
      assert.equal(snap2.retroId, 12);
      assert.equal(snap2.summary, 'Retro #12 checkpoint');
      assert.deepEqual(snap2.entries, entries);
      assert.equal(getLoopTemplate(db, tpl.id).revision, 2);

      const list = listLoopRevisions(db, tpl.id);
      assert.deepEqual(list, [snap2, snap1]);
      assert.deepEqual(listLoopRevisions(db, 'triage', { limit: 1 }), [snap2]);
      assert.deepEqual(listLoopRevisions(db, 'missing'), []);
      assert.throws(() => listLoopRevisions(db, tpl.id, { limit: -1 }), /non-negative integer/);
    } finally {
      db.close();
    }
  });

  it('saves a snapshot on every updateLoopTemplate call and rolls back atomically on error', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);

      const tpl = createLoopTemplate(db, {
        name: 'build-verify',
        description: 'v1 desc',
        steps: ['build'],
        doneWhen: 'green',
        hardStops: ['dirty'],
        now: '2026-12-03T10:00:00Z',
      });
      createLoopTemplate(db, { name: 'other-loop', now: '2026-12-03T10:00:00Z' });

      // Invalid update must not leave a baseline snapshot behind.
      assert.throws(() => updateLoopTemplate(db, tpl.id, { name: 'other-loop' }), /UNIQUE/);
      assert.equal(listLoopRevisions(db, tpl.id).length, 0);
      assert.equal(getLoopTemplate(db, tpl.id).revision, 1);

      const u1 = updateLoopTemplate(
        db,
        tpl.id,
        {
          description: 'v2 desc',
          steps: ['build', 'test'],
          reviewedUntil: '2026-12-03T10:10:00Z',
          summary: 'Added test step',
        },
        '2026-12-03T10:10:00Z',
      );
      assert.equal(u1.revision, 2);
      assert.equal(u1.reviewedUntil, '2026-12-03T10:10:00Z');
      assert.deepEqual(u1.steps, ['build', 'test']);

      const u2 = updateLoopTemplate(
        db,
        tpl.id,
        {
          steps: ['lint', 'build', 'test'],
          reviewedUntil: null,
          origin: 'retro',
          retroId: 'retro-42',
          summary: 'Added lint from retro',
          entries: [{ note: 'lint catches typos' }],
        },
        '2026-12-03T10:20:00Z',
      );
      assert.equal(u2.revision, 3);
      assert.equal(u2.reviewedUntil, null);

      const revs = listLoopRevisions(db, tpl.id);
      assert.deepEqual(
        revs.map((r) => ({ revision: r.revision, origin: r.origin, steps: r.steps })),
        [
          { revision: 3, origin: 'retro', steps: ['lint', 'build', 'test'] },
          { revision: 2, origin: 'edit', steps: ['build', 'test'] },
          { revision: 1, origin: 'initial', steps: ['build'] },
        ],
      );
      assert.equal(revs[0].retroId, 'retro-42');
      assert.deepEqual(revs[0].entries, [{ note: 'lint catches typos' }]);
      assert.equal(revs[1].summary, 'Added test step');
    } finally {
      db.close();
    }
  });

  it('restoreLoopRevision restores prior template fields, bumps revision, and saves origin restore', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);

      const tpl = createLoopTemplate(db, {
        name: 'deploy',
        description: 'Initial deploy',
        steps: ['build', 'ship'],
        doneWhen: 'deployed',
        hardStops: ['force-push'],
        reviewedUntil: '2026-12-03T09:00:00Z',
        now: '2026-12-03T10:00:00Z',
      });

      updateLoopTemplate(
        db,
        tpl.id,
        {
          name: 'deploy-v2',
          description: 'Changed deploy',
          steps: ['build', 'smoke', 'ship'],
          doneWhen: 'verified in prod',
          hardStops: ['force-push', 'drop-db'],
        },
        '2026-12-03T10:05:00Z',
      );

      assert.equal(restoreLoopRevision(db, 9999, 1), null);
      assert.equal(restoreLoopRevision(db, tpl.id, 99), null);

      const restored = restoreLoopRevision(db, tpl.id, 1, '2026-12-03T10:15:00Z');
      assert.equal(restored.id, tpl.id);
      assert.equal(restored.revision, 3);
      assert.equal(restored.name, 'deploy');
      assert.equal(restored.description, 'Initial deploy');
      assert.deepEqual(restored.steps, ['build', 'ship']);
      assert.equal(restored.doneWhen, 'deployed');
      assert.deepEqual(restored.hardStops, ['force-push']);
      assert.equal(restored.reviewedUntil, '2026-12-03T09:00:00Z');
      assert.equal(restored.updatedAt, '2026-12-03T10:15:00Z');

      const revs = listLoopRevisions(db, tpl.id);
      assert.equal(revs.length, 3);
      assert.equal(revs[0].revision, 3);
      assert.equal(revs[0].origin, 'restore');
      assert.equal(revs[0].name, 'deploy');
      assert.deepEqual(revs[0].steps, ['build', 'ship']);
      assert.equal(revs[0].summary, 'Restored revision 1');

      // Can also restore forward to revision 2.
      const restoredV2 = restoreLoopRevision(db, tpl.id, 2, {
        summary: 'Re-apply v2',
        now: '2026-12-03T10:20:00Z',
      });
      assert.equal(restoredV2.revision, 4);
      assert.equal(restoredV2.name, 'deploy-v2');
      assert.deepEqual(restoredV2.steps, ['build', 'smoke', 'ship']);

      const latest = listLoopRevisions(db, tpl.id)[0];
      assert.equal(latest.revision, 4);
      assert.equal(latest.origin, 'restore');
      assert.equal(latest.summary, 'Re-apply v2');

      // Deleting template cascades to loop_revisions.
      assert.equal(deleteLoopTemplate(db, tpl.id), true);
      assert.deepEqual(listLoopRevisions(db, tpl.id), []);
    } finally {
      db.close();
    }
  });

  it('passes cycles through snapshot and restore, and remaps attached goals on restore', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);

      const cyclesV1 = [{ id: 'review', body: ['build', 'ship'], maxRounds: 2, exit: 'passed' }];
      const tpl = createLoopTemplate(db, {
        name: 'cycles-loop',
        description: 'v1',
        steps: [{ id: 'build', prompt: 'Build' }, { id: 'ship', prompt: 'Ship' }],
        doneWhen: 'deployed',
        cycles: cyclesV1,
        now: '2026-12-03T10:00:00Z',
      });
      assert.deepEqual(tpl.cycles, cyclesV1);

      attachGoalLoop(db, {
        goalId: 501,
        templateId: tpl.id,
        currentStep: 1,
        state: { stepKey: 'ship' },
        now: '2026-12-03T10:01:00Z',
      });

      // Snapshot keeps the cycles of the current template state.
      const snap = snapshotLoopRevision(db, tpl.id, { now: '2026-12-03T10:02:00Z' });
      assert.deepEqual(snap.cycles, cyclesV1);

      // A later update changes steps and cycles; the revision row records both.
      const cyclesV2 = [{ id: 'review', body: ['build', 'smoke', 'ship'], maxRounds: 3, exit: 'no_new_important' }];
      updateLoopTemplate(
        db,
        tpl.id,
        {
          steps: [{ id: 'build', prompt: 'Build' }, { id: 'smoke', prompt: 'Smoke' }, { id: 'ship', prompt: 'Ship' }],
          cycles: cyclesV2,
        },
        '2026-12-03T10:03:00Z',
      );
      assert.deepEqual(getLoopTemplate(db, tpl.id).cycles, cyclesV2);

      // Restoring revision 1 restores cycles and remaps the attached goal (its `ship` key still exists).
      const restored = restoreLoopRevision(db, tpl.id, 1, '2026-12-03T10:04:00Z');
      assert.deepEqual(restored.cycles, cyclesV1);
      assert.deepEqual(restored.steps, [{ id: 'build', prompt: 'Build' }, { id: 'ship', prompt: 'Ship' }]);

      const loopAfter = getGoalLoop(db, 501);
      assert.equal(loopAfter.currentStep, 1);
      assert.equal(loopAfter.state.stepKey, 'ship');
    } finally {
      db.close();
    }
  });
});
