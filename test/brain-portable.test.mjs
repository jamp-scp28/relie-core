import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  EXPORT_SCHEMA_VERSION,
  buildPortableExport,
  parsePortableImport,
} from '../src/domain/brain/hooks.mjs';
import {
  addBrainItem,
  ensureBrainSchema,
  exportBrain,
  importBrain,
  listBrainItems,
} from '../src/infra/db/brain.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { ensureLoopsSchema } from '../src/infra/db/loops.mjs';
import { SCHEMA_SQL } from './fixtures/schema.mjs';

function openFullDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);
  ensureLoopsSchema(db);
  ensureBrainSchema(db);
  return db;
}

function openBrainOnlyDb() {
  const db = new DatabaseSync(':memory:');
  ensureBrainSchema(db);
  return db;
}

describe('brain/portable export & import (v2)', () => {
  it('bumps EXPORT_SCHEMA_VERSION to 2', () => {
    assert.equal(EXPORT_SCHEMA_VERSION, 2);
  });

  it('defaults to scope="global", filtering out entries with goalId or loopId', () => {
    const entries = [
      { id: 1, kind: 'rule', status: 'approved', title: 'Global rule', body: 'Always verify' },
      { id: 2, kind: 'gotcha', status: 'active', title: 'Global gotcha', body: 'Watch out' },
      { id: 3, kind: 'rule', status: 'approved', title: 'Goal-scoped', goalId: 12, goalTitle: 'Ship v2' },
      { id: 4, kind: 'rule', status: 'approved', title: 'Loop-scoped', loopId: 7, loopTitle: 'Cycle 1' },
      { id: 5, kind: 'rule', status: 'inbox', title: 'Unapproved global' },
      { id: 6, kind: 'rule', status: 'retired', title: 'Retired global' },
    ];

    const payload = buildPortableExport(entries, '2026-12-14T10:00:00.000Z');
    assert.equal(payload.schemaVersion, 2);
    assert.equal(payload.exportedAt, '2026-12-14T10:00:00.000Z');
    assert.deepEqual(payload.counts, { global: 2, scoped: 0 });
    assert.deepEqual(
      payload.entries.map((e) => e.title),
      ['Global rule', 'Global gotcha'],
    );
    for (const e of payload.entries) {
      assert.equal('goalId' in e, false);
      assert.equal('loopId' in e, false);
      assert.equal('scoped' in e, false);
    }
  });

  it('includes scoped entries with scoped:{goalTitle,loopTitle} and no ids when scope="all"', () => {
    const entries = [
      { id: 1, kind: 'rule', status: 'approved', title: 'Global rule', body: 'Domain-free' },
      {
        id: 2,
        kind: 'rule',
        status: 'approved',
        title: 'Goal-only rule',
        goalId: 42,
        goalTitle: 'Launch CLI',
      },
      {
        id: 3,
        kind: 'gotcha',
        status: 'active',
        title: 'Goal+Loop gotcha',
        goalId: 42,
        loopId: 9,
        goalTitle: 'Launch CLI',
        loopTitle: 'Beta polish',
      },
      {
        id: 4,
        kind: 'rule',
        status: 'approved',
        title: 'Loop-only untitled',
        loopId: 11,
      },
    ];

    const payload = buildPortableExport(entries, '2026-12-14T10:00:00.000Z', { scope: 'all' });
    assert.equal(payload.schemaVersion, 2);
    assert.deepEqual(payload.counts, { global: 1, scoped: 3 });
    assert.equal(payload.entries.length, 4);

    assert.equal('scoped' in payload.entries[0], false);
    assert.deepEqual(payload.entries[1].scoped, { goalTitle: 'Launch CLI', loopTitle: null });
    assert.deepEqual(payload.entries[2].scoped, { goalTitle: 'Launch CLI', loopTitle: 'Beta polish' });
    assert.deepEqual(payload.entries[3].scoped, { goalTitle: null, loopTitle: null });

    for (const e of payload.entries) {
      assert.equal('id' in e, false);
      assert.equal('goalId' in e, false);
      assert.equal('loopId' in e, false);
    }
  });

  it('parsePortableImport reads both v1 and v2 payloads and keeps scoped', () => {
    const v1Payload = {
      schemaVersion: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      entries: [
        { kind: 'rule', title: 'Legacy v1 rule', body: 'Works in v1' },
      ],
    };
    const parsedV1 = parsePortableImport(v1Payload);
    assert.equal(parsedV1.length, 1);
    assert.equal(parsedV1[0].title, 'Legacy v1 rule');
    assert.equal(parsedV1[0].sourceKind, 'import');
    assert.equal(parsedV1[0].scoped, null);

    const v2Payload = buildPortableExport(
      [
        { kind: 'rule', status: 'approved', title: 'Global v2' },
        { kind: 'gotcha', status: 'approved', title: 'Scoped v2', goalId: 5, goalTitle: 'Core', loopId: 2, loopTitle: 'Pass 1' },
      ],
      '2026-12-14T10:00:00.000Z',
      { scope: 'all' },
    );
    const parsedV2 = parsePortableImport(JSON.stringify(v2Payload));
    assert.equal(parsedV2.length, 2);
    assert.equal(parsedV2[0].scoped, null);
    assert.deepEqual(parsedV2[1].scoped, { goalTitle: 'Core', loopTitle: 'Pass 1' });

    assert.throws(
      () => parsePortableImport({ schemaVersion: 3, entries: [] }),
      /Unsupported brain export schemaVersion: 3/,
    );
  });

  it('exportBrain defaults to scope="global" and fills goal/loop titles when scope="all"', () => {
    const db = openFullDb();
    try {
      const now = '2026-12-14T10:00:00.000Z';
      const goalId = addGoal(db, { title: 'Ship portable brain', project: 'relie', now });
      const loopRow = db
        .prepare(
          `INSERT INTO loop_templates (name, description, created_at, updated_at)
           VALUES ('feature-loop', 'Standard feature loop', ?1, ?1)
           RETURNING id`,
        )
        .get(now);
      const loopId = Number(loopRow.id);

      addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        title: 'Global thinking rule',
        body: 'Verify assumptions before claiming.',
        now,
      });
      addBrainItem(db, {
        kind: 'gotcha',
        status: 'approved',
        goalId,
        title: 'Goal-specific gotcha',
        body: 'Check SQLite schema before migrating.',
        now,
      });
      addBrainItem(db, {
        kind: 'check',
        status: 'approved',
        loopId,
        title: 'Loop-specific gate',
        body: 'Run tests before merging.',
        now,
      });

      const globalOnly = exportBrain(db, { scope: 'global', now });
      assert.equal(globalOnly.schemaVersion, 2);
      assert.deepEqual(globalOnly.counts, { global: 1, scoped: 0 });
      assert.deepEqual(
        globalOnly.entries.map((e) => e.title),
        ['Global thinking rule'],
      );

      const allExported = exportBrain(db, { scope: 'all', now });
      assert.equal(allExported.schemaVersion, 2);
      assert.deepEqual(allExported.counts, { global: 1, scoped: 2 });
      assert.equal(allExported.entries.length, 3);

      const globalEntry = allExported.entries.find((e) => e.title === 'Global thinking rule');
      assert.equal('scoped' in globalEntry, false);
      assert.equal('goalId' in globalEntry, false);
      assert.equal('loopId' in globalEntry, false);

      const goalEntry = allExported.entries.find((e) => e.title === 'Goal-specific gotcha');
      assert.deepEqual(goalEntry.scoped, { goalTitle: 'Ship portable brain', loopTitle: null });
      assert.equal('goalId' in goalEntry, false);

      const loopEntry = allExported.entries.find((e) => e.title === 'Loop-specific gate');
      assert.deepEqual(loopEntry.scoped, { goalTitle: null, loopTitle: 'feature-loop' });
      assert.equal('loopId' in loopEntry, false);
    } finally {
      db.close();
    }
  });

  it('importBrain (live mode) stores scoped entries as inbox with no goal_id and global entries as approved', () => {
    const srcDb = openFullDb();
    const dstDb = openBrainOnlyDb();
    try {
      const now = '2026-12-14T10:00:00.000Z';
      const goalId = addGoal(srcDb, { title: 'Goal Alpha', now });

      addBrainItem(srcDb, {
        kind: 'rule',
        status: 'approved',
        title: 'Global rule A',
        body: 'Always run tests.',
        now,
      });
      addBrainItem(srcDb, {
        kind: 'gotcha',
        status: 'approved',
        goalId,
        title: 'Scoped gotcha B',
        body: 'Only applies to Goal Alpha.',
        now,
      });

      addBrainItem(dstDb, {
        kind: 'note',
        status: 'approved',
        title: 'Existing note C',
        body: 'Already present.',
        now,
      });

      const exported = exportBrain(srcDb, { scope: 'all', now });
      exported.entries.push({
        kind: 'note',
        title: 'Existing note C',
        body: 'Duplicate entry.',
      });

      const result = importBrain(dstDb, JSON.stringify(exported), { dryRun: false, now });
      assert.equal(result.imported, 1);
      assert.equal(result.review, 1);
      assert.equal(result.skipped, 1);
      assert.equal(result.total, 3);
      assert.deepEqual(result.preview, [
        { title: 'Scoped gotcha B', kind: 'gotcha', action: 'review' },
        { title: 'Global rule A', kind: 'rule', action: 'import' },
        { title: 'Existing note C', kind: 'note', action: 'skip' },
      ]);

      const approved = listBrainItems(dstDb, { status: 'approved' });
      const inbox = listBrainItems(dstDb, { status: 'inbox' });

      const importedGlobal = approved.find((i) => i.title === 'Global rule A');
      assert.ok(importedGlobal);
      assert.equal(importedGlobal.goalId, null);
      assert.equal(importedGlobal.loopId, null);

      const importedScoped = inbox.find((i) => i.title === 'Scoped gotcha B');
      assert.ok(importedScoped);
      assert.equal(importedScoped.status, 'inbox');
      assert.equal(importedScoped.goalId, null);
      assert.equal(importedScoped.loopId, null);
    } finally {
      srcDb.close();
      dstDb.close();
    }
  });

  it('importBrain (dryRun mode) returns preview and counts without writing anything to the database', () => {
    const db = openBrainOnlyDb();
    const emptyDb = new DatabaseSync(':memory:');
    try {
      addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        title: 'Already exists',
        body: 'Pre-existing.',
      });

      const payload = {
        schemaVersion: 2,
        exportedAt: '2026-12-14T10:00:00.000Z',
        entries: [
          {
            kind: 'rule',
            title: 'Fresh global rule',
            body: 'Should import.',
          },
          {
            kind: 'decision',
            scoped: { goalTitle: 'Some remote goal', loopTitle: null },
            title: 'Scoped decision',
            body: 'Should go to review.',
          },
          {
            kind: 'rule',
            title: 'Already exists',
            body: 'Duplicate.',
          },
          {
            kind: 'rule',
            title: 'Fresh global rule',
            body: 'Duplicate within same payload.',
          },
        ],
      };

      const dryResult = importBrain(db, payload, { dryRun: true });
      assert.equal(dryResult.imported, 1);
      assert.equal(dryResult.review, 1);
      assert.equal(dryResult.skipped, 2);
      assert.equal(dryResult.total, 4);
      assert.deepEqual(dryResult.preview, [
        { title: 'Fresh global rule', kind: 'rule', action: 'import' },
        { title: 'Scoped decision', kind: 'decision', action: 'review' },
        { title: 'Already exists', kind: 'rule', action: 'skip' },
        { title: 'Fresh global rule', kind: 'rule', action: 'skip' },
      ]);

      const allAfterDry = listBrainItems(db);
      assert.equal(allAfterDry.length, 1);
      assert.equal(allAfterDry[0].title, 'Already exists');

      const emptyDry = importBrain(emptyDb, payload, { dryRun: true });
      assert.equal(emptyDry.imported, 2);
      assert.equal(emptyDry.review, 1);
      assert.equal(emptyDry.skipped, 1);
      assert.equal(emptyDry.total, 4);
      const tables = emptyDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'brain_items'")
        .all();
      assert.equal(tables.length, 0);

      const liveResult = importBrain(db, payload, { dryRun: false });
      assert.deepEqual(liveResult, dryResult);
      assert.equal(listBrainItems(db, { status: 'approved' }).length, 2);
      assert.equal(listBrainItems(db, { status: 'inbox' }).length, 1);
    } finally {
      db.close();
      emptyDb.close();
    }
  });
});
