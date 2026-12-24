import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { assembleBrainForTurn } from '../src/app/brain.mjs';
import {
  addBrainItem,
  clearSessionInjections,
  ensureBrainSchema,
  getBrainEffectivenessMetrics,
  getBrainItem,
  listSessionInjectedIds,
  recordBrainDelivery,
  recordBrainInjections,
} from '../src/infra/db/brain.mjs';
import { openDb } from '../src/infra/db/mod.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';
import { SCHEMA_SQL } from './fixtures/schema.mjs';

function openMemDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  ensureBrainSchema(db);
  return db;
}

function getSessionTurnCountMeta(db, sessionId) {
  const row = db
    .prepare('SELECT value FROM brain_meta WHERE key = ?1')
    .get(`session_turn_count:${sessionId}`);
  return row?.value ?? null;
}

describe('recordBrainDelivery (src/infra/db/brain.mjs)', () => {
  it('atomically records turn-associated injections, item usage, and session cadence', () => {
    const db = openMemDb();
    try {
      const rule = addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        title: 'Verify migrations before committing',
        body: 'Run rollback checks on every schema update.',
        now: '2026-12-20T09:00:00.000Z',
      });
      const check = addBrainItem(db, {
        kind: 'check',
        status: 'approved',
        title: 'Block force push',
        body: 'Never force-push shared branches.',
        now: '2026-12-20T09:00:00.000Z',
      });

      const deliveredAt = '2026-12-20T10:00:00.000Z';
      const res = recordBrainDelivery(db, {
        sessionId: 'sess-1',
        turnId: 101,
        turnNumber: 1,
        now: deliveredAt,
        items: [
          { id: rule.id, score: 0.91, triggerReason: 'core:global', tokenEst: 28 },
          { id: check.id, score: 1.0, triggerReason: 'check:git', tokenEst: 22 },
        ],
      });

      assert.equal(res.recorded, true);
      assert.equal(res.turnRecorded, true);
      assert.equal(res.sessionId, 'sess-1');
      assert.equal(res.turnId, 101);
      assert.equal(res.turnNumber, 1);
      assert.equal(res.sessionTurnCount, 1);
      assert.equal(res.insertedCount, 2);
      assert.equal(res.duplicateCount, 0);
      assert.deepEqual(res.insertedItemIds, [rule.id, check.id]);

      const rows = db
        .prepare(
          'SELECT session_id, turn_id, item_id, score, trigger_reason, token_est, turn_number, created_at FROM brain_injections ORDER BY id ASC',
        )
        .all();
      assert.equal(rows.length, 2);
      assert.deepEqual(
        rows.map((r) => ({
          sessionId: r.session_id,
          turnId: r.turn_id,
          itemId: r.item_id,
          triggerReason: r.trigger_reason,
          tokenEst: r.token_est,
          turnNumber: r.turn_number,
          createdAt: r.created_at,
        })),
        [
          {
            sessionId: 'sess-1',
            turnId: 101,
            itemId: rule.id,
            triggerReason: 'core:global',
            tokenEst: 28,
            turnNumber: 1,
            createdAt: deliveredAt,
          },
          {
            sessionId: 'sess-1',
            turnId: 101,
            itemId: check.id,
            triggerReason: 'check:git',
            tokenEst: 22,
            turnNumber: 1,
            createdAt: deliveredAt,
          },
        ],
      );

      assert.equal(getBrainItem(db, rule.id).useCount, 1);
      assert.equal(getBrainItem(db, rule.id).lastUsedAt, deliveredAt);
      assert.equal(getBrainItem(db, check.id).useCount, 1);
      assert.equal(getBrainItem(db, check.id).lastUsedAt, deliveredAt);
      assert.equal(getSessionTurnCountMeta(db, 'sess-1'), '1');
      assert.deepEqual(listSessionInjectedIds(db, 'sess-1').sort((a, b) => a - b), [rule.id, check.id]);
    } finally {
      db.close();
    }
  });

  it('is idempotent across duplicate callbacks, numeric/string turnIds, empty-item turns, and out-of-order callbacks', () => {
    const db = openMemDb();
    try {
      const item = addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        title: 'Check edge cases once',
        body: 'Prevent double increments on duplicate delivery hooks.',
      });

      const t1Time = '2026-12-20T10:01:00.000Z';
      const dupTime = '2026-12-20T10:01:05.000Z';

      // Initial callback (including duplicate item entry within the same items array).
      const first = recordBrainDelivery(db, {
        sessionId: 'sess-dup',
        turnId: 201,
        items: [
          { id: item.id, score: 0.8, triggerReason: 'core:global', tokenEst: 20 },
          { id: item.id, score: 0.8, triggerReason: 'core:global', tokenEst: 20 },
        ],
        turnNumber: 1,
        now: t1Time,
      });
      assert.equal(first.insertedCount, 1);
      assert.equal(first.duplicateCount, 1);
      assert.equal(first.turnRecorded, true);
      assert.equal(getBrainItem(db, item.id).useCount, 1);
      assert.equal(getBrainItem(db, item.id).lastUsedAt, t1Time);

      // Exact duplicate callback with integer turnId.
      const dup1 = recordBrainDelivery(db, {
        sessionId: 'sess-dup',
        turnId: 201,
        items: [{ id: item.id, score: 0.8, triggerReason: 'core:global', tokenEst: 20 }],
        turnNumber: 1,
        now: dupTime,
      });
      assert.equal(dup1.recorded, true);
      assert.equal(dup1.turnRecorded, false);
      assert.equal(dup1.insertedCount, 0);
      assert.equal(dup1.duplicateCount, 1);

      // Duplicate callback with stringified numeric turnId ('201') and omitted turnNumber.
      const dup2 = recordBrainDelivery(db, {
        sessionId: 'sess-dup',
        turnId: '201',
        items: [item],
        now: dupTime,
      });
      assert.equal(dup2.turnRecorded, false);
      assert.equal(dup2.turnNumber, 1);
      assert.equal(dup2.sessionTurnCount, 1);
      assert.equal(dup2.insertedCount, 0);
      assert.equal(dup2.duplicateCount, 1);

      // Verify usage count and timestamp were not mutated by duplicate callbacks.
      assert.equal(getBrainItem(db, item.id).useCount, 1);
      assert.equal(getBrainItem(db, item.id).lastUsedAt, t1Time);
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM brain_injections WHERE session_id = ?1').get('sess-dup').n,
        1,
      );
      assert.equal(getSessionTurnCountMeta(db, 'sess-dup'), '1');

      // Empty-item Turn 2 advances cadence once; duplicate callback on empty turn does NOT double-advance.
      const emptyFirst = recordBrainDelivery(db, {
        sessionId: 'sess-dup',
        turnId: 202,
        items: [],
        now: '2026-12-20T10:02:00.000Z',
      });
      assert.equal(emptyFirst.turnRecorded, true);
      assert.equal(emptyFirst.turnNumber, 2);
      assert.equal(emptyFirst.sessionTurnCount, 2);
      assert.equal(getSessionTurnCountMeta(db, 'sess-dup'), '2');

      const emptyDup = recordBrainDelivery(db, {
        sessionId: 'sess-dup',
        turnId: 202,
        items: [],
        now: '2026-12-20T10:02:03.000Z',
      });
      assert.equal(emptyDup.turnRecorded, false);
      assert.equal(emptyDup.turnNumber, 2);
      assert.equal(emptyDup.sessionTurnCount, 2);
      assert.equal(getSessionTurnCountMeta(db, 'sess-dup'), '2');

      // Late out-of-order duplicate callback for Turn 1 must not regress session_turn_count from 2 back to 1.
      const lateTurn1 = recordBrainDelivery(db, {
        sessionId: 'sess-dup',
        turnId: 201,
        items: [item],
        turnNumber: 1,
        now: '2026-12-20T10:03:00.000Z',
      });
      assert.equal(lateTurn1.turnNumber, 1);
      assert.equal(lateTurn1.sessionTurnCount, 2);
      assert.equal(getSessionTurnCountMeta(db, 'sess-dup'), '2');

      // String UUID turnIds (e.g. external hook turns) are also deduplicated per (session, turn, item).
      const hook1 = recordBrainDelivery(db, {
        sessionId: 'sess-dup',
        turnId: 'hook-turn-uuid-3',
        items: [item],
        now: '2026-12-20T10:04:00.000Z',
      });
      const hook2 = recordBrainDelivery(db, {
        sessionId: 'sess-dup',
        turnId: 'hook-turn-uuid-3',
        items: [item],
        now: '2026-12-20T10:04:02.000Z',
      });
      assert.equal(hook1.insertedCount, 1);
      assert.equal(hook1.turnNumber, 3);
      assert.equal(hook2.insertedCount, 0);
      assert.equal(hook2.duplicateCount, 1);
      assert.equal(hook2.sessionTurnCount, 3);
      assert.equal(getBrainItem(db, item.id).useCount, 2);
    } finally {
      db.close();
    }
  });

  it('handles failed sends, retries, partial retries, and full atomic rollback on mid-batch DB failures', () => {
    const db = openMemDb();
    try {
      const ruleA = addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        title: 'Validate assumptions first',
        body: 'Inspect actual code paths before patching.',
        goalId: 77,
      });
      const ruleB = addBrainItem(db, {
        kind: 'check',
        status: 'approved',
        title: 'Run targeted unit tests',
        body: 'Execute node --test with timeout.',
        goalId: 77,
      });

      const goal = { id: 77, project: 'relie' };
      const sid = 'sess-retry';

      // 1. Failed send attempt: assembling with record:false (and missing turnId) consumes zero allowances.
      const attempt1 = assembleBrainForTurn(db, {
        sessionId: sid,
        prompt: 'Fix delivery bug',
        goal,
        record: false,
      });
      assert.equal(attempt1.turnNumber, 1);
      assert.equal(attempt1.items.length >= 2, true);

      const unassociated = recordBrainDelivery(db, {
        sessionId: sid,
        turnId: null,
        items: attempt1.items,
        turnNumber: attempt1.turnNumber,
      });
      assert.equal(unassociated.recorded, false);
      assert.deepEqual(listSessionInjectedIds(db, sid), []);
      assert.equal(getSessionTurnCountMeta(db, sid), null);
      assert.equal(getBrainItem(db, ruleA.id).useCount, 0);
      assert.equal(getBrainItem(db, ruleB.id).useCount, 0);

      // 2. Atomic rollback test: inject a transient DB fault when updating the 2nd item (`ruleB`).
      db.exec(`
        CREATE TEMP TRIGGER fail_second_item_bump
        BEFORE UPDATE ON brain_items
        WHEN OLD.id = ${ruleB.id}
        BEGIN
          SELECT RAISE(ABORT, 'simulated transient DB failure on second item');
        END;
      `);

      assert.throws(
        () =>
          recordBrainDelivery(db, {
            sessionId: sid,
            turnId: 301,
            items: [ruleA, ruleB],
            turnNumber: 1,
            now: '2026-12-20T11:00:00.000Z',
          }),
        /simulated transient DB failure/,
      );

      // Verify complete atomic rollback: ruleA must NOT be recorded or bumped, and cadence must remain unset.
      assert.deepEqual(listSessionInjectedIds(db, sid), []);
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM brain_injections WHERE session_id = ?1').get(sid).n,
        0,
      );
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM brain_turn_deliveries WHERE session_id = ?1').get(sid).n,
        0,
      );
      assert.equal(getSessionTurnCountMeta(db, sid), null);
      assert.equal(getBrainItem(db, ruleA.id).useCount, 0);
      assert.equal(getBrainItem(db, ruleB.id).useCount, 0);

      db.exec('DROP TRIGGER fail_second_item_bump;');

      // 3. Retry after failed send & cleared transient DB fault: items are still eligible and record once.
      const retryAttempt = assembleBrainForTurn(db, {
        sessionId: sid,
        prompt: 'Fix delivery bug',
        goal,
        record: false,
      });
      assert.equal(retryAttempt.turnNumber, 1);
      assert.equal(retryAttempt.items.some((i) => i.id === ruleA.id), true);
      assert.equal(retryAttempt.items.some((i) => i.id === ruleB.id), true);

      // Deliver ruleA first, then simulate an expanded/partial retry callback on the same turnId adding ruleB.
      const partial1 = recordBrainDelivery(db, {
        sessionId: sid,
        turnId: 301,
        items: [ruleA],
        turnNumber: 1,
        now: '2026-12-20T11:01:00.000Z',
      });
      assert.equal(partial1.insertedCount, 1);
      assert.equal(getBrainItem(db, ruleA.id).useCount, 1);
      assert.equal(getBrainItem(db, ruleB.id).useCount, 0);

      const partialRetry = recordBrainDelivery(db, {
        sessionId: sid,
        turnId: 301,
        items: [ruleA, ruleB],
        turnNumber: 1,
        now: '2026-12-20T11:01:02.000Z',
      });
      assert.equal(partialRetry.turnRecorded, false);
      assert.equal(partialRetry.insertedCount, 1);
      assert.equal(partialRetry.duplicateCount, 1);
      assert.deepEqual(partialRetry.insertedItemIds, [ruleB.id]);
      assert.equal(getBrainItem(db, ruleA.id).useCount, 1);
      assert.equal(getBrainItem(db, ruleB.id).useCount, 1);
      assert.equal(getSessionTurnCountMeta(db, sid), '1');
    } finally {
      db.close();
    }
  });

  it('preserves historical rows across cadence and correction refresh turns in the same session', () => {
    const db = openMemDb();
    try {
      const goalRule = addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        title: 'Keep migrations reversible',
        body: 'Include safe fallback paths.',
        goalId: 88,
      });
      const goal = { id: 88, project: 'relie' };
      const sid = 'sess-history';

      // Turn 1: initial delivery.
      const t1 = assembleBrainForTurn(db, { sessionId: sid, prompt: 'Begin work', goal, record: false });
      assert.equal(t1.turnNumber, 1);
      recordBrainDelivery(db, {
        sessionId: sid,
        turnId: 401,
        items: t1.items,
        turnNumber: t1.turnNumber,
        now: '2026-12-20T12:01:00.000Z',
      });

      // Turns 2, 3, 4: ordinary dedup yields 0 items, but delivered empty turns advance session cadence.
      for (const [turnNumber, turnId] of [
        [2, 402],
        [3, 403],
        [4, 404],
      ]) {
        const turnRes = assembleBrainForTurn(db, { sessionId: sid, prompt: 'continue', goal, record: false });
        assert.equal(turnRes.turnNumber, turnNumber);
        assert.equal(turnRes.items.length, 0);
        recordBrainDelivery(db, {
          sessionId: sid,
          turnId,
          items: turnRes.items,
          turnNumber: turnRes.turnNumber,
          now: `2026-12-20T12:0${turnNumber}:00.000Z`,
        });
      }

      // Turn 5: cadence refresh re-delivers goalRule on turnId 405 without overwriting turnId 401.
      const t5 = assembleBrainForTurn(db, { sessionId: sid, prompt: 'continue', goal, record: false });
      assert.equal(t5.turnNumber, 5);
      assert.equal(t5.items.some((i) => i.id === goalRule.id), true);
      recordBrainDelivery(db, {
        sessionId: sid,
        turnId: 405,
        items: t5.items,
        turnNumber: t5.turnNumber,
        now: '2026-12-20T12:05:00.000Z',
      });

      const history = db
        .prepare(
          'SELECT turn_id, turn_number, trigger_reason, created_at FROM brain_injections WHERE session_id = ?1 AND item_id = ?2 ORDER BY id ASC',
        )
        .all(sid, goalRule.id);
      assert.equal(history.length, 2);
      assert.equal(history[0].turn_id, 401);
      assert.equal(history[0].turn_number, 1);
      assert.equal(history[0].created_at, '2026-12-20T12:01:00.000Z');
      assert.equal(history[1].turn_id, 405);
      assert.equal(history[1].turn_number, 5);
      assert.match(history[1].trigger_reason, /refresh:cadence/);
      assert.equal(history[1].created_at, '2026-12-20T12:05:00.000Z');
      assert.equal(getBrainItem(db, goalRule.id).useCount, 2);
      assert.equal(getSessionTurnCountMeta(db, sid), '5');
    } finally {
      db.close();
    }
  });

  it('isolates deliveries, deduplication, and cadence across concurrent sessions even with identical turnIds', () => {
    const db = openMemDb();
    try {
      const sharedRule = addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        title: 'Shared global principle',
        body: 'Applies independently per conversation session.',
      });
      const onlyB = addBrainItem(db, {
        kind: 'check',
        status: 'approved',
        title: 'Session B specific check',
        body: 'Only delivered in session B.',
      });

      const resA = recordBrainDelivery(db, {
        sessionId: 'sess-alpha',
        turnId: 1,
        items: [sharedRule],
        turnNumber: 1,
        now: '2026-12-20T13:00:00.000Z',
      });
      const resB = recordBrainDelivery(db, {
        sessionId: 'sess-beta',
        turnId: 1,
        items: [sharedRule, onlyB],
        turnNumber: 1,
        now: '2026-12-20T13:00:01.000Z',
      });
      // Advance sess-alpha cadence to 4 without touching sess-beta.
      for (const t of [2, 3, 4]) {
        recordBrainDelivery(db, {
          sessionId: 'sess-alpha',
          turnId: t,
          items: [],
          turnNumber: t,
          now: `2026-12-20T13:0${t}:00.000Z`,
        });
      }

      assert.equal(resA.insertedCount, 1);
      assert.equal(resB.insertedCount, 2);
      assert.equal(getBrainItem(db, sharedRule.id).useCount, 2);
      assert.equal(getBrainItem(db, onlyB.id).useCount, 1);

      assert.deepEqual(listSessionInjectedIds(db, 'sess-alpha'), [sharedRule.id]);
      assert.deepEqual(listSessionInjectedIds(db, 'sess-beta').sort((a, b) => a - b), [
        sharedRule.id,
        onlyB.id,
      ]);
      assert.deepEqual(listSessionInjectedIds(db, 'sess-gamma'), []);
      assert.equal(getSessionTurnCountMeta(db, 'sess-alpha'), '4');
      assert.equal(getSessionTurnCountMeta(db, 'sess-beta'), '1');
      assert.equal(getSessionTurnCountMeta(db, 'sess-gamma'), null);

      clearSessionInjections(db, 'sess-alpha');
      assert.deepEqual(listSessionInjectedIds(db, 'sess-alpha'), []);
      assert.deepEqual(listSessionInjectedIds(db, 'sess-beta').sort((a, b) => a - b), [
        sharedRule.id,
        onlyB.id,
      ]);
    } finally {
      db.close();
    }
  });

  it('migrates existing databases non-destructively, preserving PRAGMA user_version and historical rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-brain-delivery-legacy-'));
    const dbPath = join(dir, 'relie.db');
    let db = null;
    try {
      db = openDb(dbPath);
      db.exec(SCHEMA_SQL);
      db.exec('PRAGMA user_version = 1;');

      // Create the pre-migration brain schema (no turn_number on brain_injections, no unique index, no brain_turn_deliveries).
      db.exec(`
        CREATE TABLE brain_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          goal_id INTEGER,
          loop_id INTEGER,
          project TEXT,
          repo TEXT,
          step_key TEXT,
          kind TEXT NOT NULL DEFAULT 'rule',
          title TEXT NOT NULL,
          body TEXT NOT NULL DEFAULT '',
          applies TEXT NOT NULL DEFAULT '',
          does_not_apply TEXT NOT NULL DEFAULT '',
          triggers_json TEXT NOT NULL DEFAULT '{}',
          check_id TEXT,
          status TEXT NOT NULL DEFAULT 'approved',
          evidence_count INTEGER NOT NULL DEFAULT 1,
          use_count INTEGER NOT NULL DEFAULT 0,
          last_used_at TEXT,
          token_est INTEGER NOT NULL DEFAULT 0,
          source_kind TEXT NOT NULL DEFAULT 'manual',
          source_ref TEXT,
          retired_at TEXT,
          retired_reason TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE brain_injections (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          turn_id INTEGER,
          item_id INTEGER NOT NULL,
          score REAL NOT NULL DEFAULT 0,
          trigger_reason TEXT NOT NULL DEFAULT '',
          token_est INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );

        CREATE INDEX brain_injections_session ON brain_injections(session_id, item_id);

        CREATE TABLE brain_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);

      createSession(db, {
        id: 'sess-legacy',
        title: 'Existing conversation',
        engine: 'claude',
        now: '2026-12-10T08:00:00.000Z',
      });
      const legacyTurn7 = addTurn(db, {
        session: 'sess-legacy',
        role: 'user',
        text: 'Legacy turn 4',
        now: '2026-12-10T08:04:00.000Z',
      });
      const nextTurn8 = addTurn(db, {
        session: 'sess-legacy',
        role: 'user',
        text: 'Post-upgrade turn 5',
        now: '2026-12-10T08:05:00.000Z',
      });

      // Seed historical item with use_count = 3 and historical brain_injections rows (including NULL turn_id duplicates).
      db.prepare(
        `INSERT INTO brain_items (id, kind, title, body, status, use_count, last_used_at, token_est, created_at, updated_at)
         VALUES (10, 'rule', 'Legacy rule', 'Historical item body', 'approved', 3, '2026-12-10T08:04:00.000Z', 25, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO brain_injections (session_id, turn_id, item_id, score, trigger_reason, token_est, created_at)
         VALUES
           ('sess-legacy', NULL, 10, 0.75, 'core:global', 25, '2026-12-10T08:01:00.000Z'),
           ('sess-legacy', NULL, 10, 0.75, 'core:global, refresh:correction', 25, '2026-12-10T08:02:00.000Z'),
           ('sess-legacy', ?1, 10, 0.80, 'core:global', 25, '2026-12-10T08:04:00.000Z')`,
      ).run(legacyTurn7);
      db.prepare("INSERT INTO brain_meta (key, value) VALUES ('session_turn_count:sess-legacy', '4')").run();

      // Run migration + duplicate callback against pre-existing turn `legacyTurn7`.
      const dupLegacy = recordBrainDelivery(db, {
        sessionId: 'sess-legacy',
        turnId: legacyTurn7,
        items: [{ id: 10, score: 0.8, triggerReason: 'core:global', tokenEst: 25 }],
        now: '2026-12-10T08:04:30.000Z',
      });
      assert.equal(dupLegacy.insertedCount, 0);
      assert.equal(dupLegacy.duplicateCount, 1);
      assert.equal(dupLegacy.sessionTurnCount, 4);
      assert.equal(getBrainItem(db, 10).useCount, 3);
      assert.equal(getSessionTurnCountMeta(db, 'sess-legacy'), '4');

      // Record new post-upgrade Turn 5 delivery (`nextTurn8`).
      const turn5Delivery = recordBrainDelivery(db, {
        sessionId: 'sess-legacy',
        turnId: nextTurn8,
        items: [{ id: 10, score: 0.9, triggerReason: 'core:global, refresh:cadence', tokenEst: 25 }],
        now: '2026-12-10T08:05:00.000Z',
      });
      assert.equal(turn5Delivery.turnRecorded, true);
      assert.equal(turn5Delivery.turnNumber, 5);
      assert.equal(turn5Delivery.sessionTurnCount, 5);
      assert.equal(turn5Delivery.insertedCount, 1);
      assert.equal(getBrainItem(db, 10).useCount, 4);
      assert.equal(getSessionTurnCountMeta(db, 'sess-legacy'), '5');

      // Legacy helper with turnId = null continues to work alongside migrated rows.
      recordBrainInjections(db, {
        sessionId: 'sess-legacy-hook',
        items: [{ id: 10, score: 0.5, triggerReason: 'hook', tokenEst: 25 }],
        now: '2026-12-10T08:06:00.000Z',
      });

      const allLegacyRows = db
        .prepare(
          'SELECT id, turn_id, turn_number, trigger_reason, created_at FROM brain_injections WHERE session_id = ?1 ORDER BY id ASC',
        )
        .all('sess-legacy');
      assert.equal(allLegacyRows.length, 4);
      assert.equal(allLegacyRows[0].turn_id, null);
      assert.equal(allLegacyRows[0].turn_number, null);
      assert.equal(allLegacyRows[1].turn_id, null);
      assert.equal(allLegacyRows[1].turn_number, null);
      assert.equal(allLegacyRows[2].turn_id, legacyTurn7);
      assert.equal(allLegacyRows[3].turn_id, nextTurn8);
      assert.equal(allLegacyRows[3].turn_number, 5);

      const userVersion = db.prepare('PRAGMA user_version').get().user_version;
      assert.equal(userVersion, 1);

      const eff = getBrainEffectivenessMetrics(db);
      assert.equal(eff.totalSessions, 2);
      assert.equal(eff.itemStats[0].itemId, 10);
      assert.equal(eff.itemStats[0].injectedSessions, 2);
    } finally {
      db?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves pre-existing duplicate non-null (session_id, turn_id, item_id) rows in dirty legacy DBs while preventing new duplicates', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE brain_injections (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          turn_id INTEGER,
          item_id INTEGER NOT NULL,
          score REAL NOT NULL DEFAULT 0,
          trigger_reason TEXT NOT NULL DEFAULT '',
          token_est INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        INSERT INTO brain_injections (session_id, turn_id, item_id, score, trigger_reason, token_est, created_at)
        VALUES
          ('dirty-sess', 9, 1, 0.5, 'legacy-1', 15, '2026-12-01T00:00:00.000Z'),
          ('dirty-sess', 9, 1, 0.5, 'legacy-2', 15, '2026-12-01T00:00:01.000Z');
      `);

      // Schema upgrade must neither crash nor delete historical rows.
      ensureBrainSchema(db);
      const item = addBrainItem(db, { kind: 'rule', status: 'approved', title: 'Legacy item 1' });
      assert.equal(item.id, 1);

      const beforeCount = db
        .prepare('SELECT COUNT(*) AS n FROM brain_injections WHERE session_id = ?1')
        .get('dirty-sess').n;
      assert.equal(beforeCount, 2);

      // Duplicate callback for ('dirty-sess', 9, 1) must not add a 3rd row or bump use_count.
      const res = recordBrainDelivery(db, {
        sessionId: 'dirty-sess',
        turnId: 9,
        items: [item],
        turnNumber: 1,
      });
      assert.equal(res.insertedCount, 0);
      assert.equal(res.duplicateCount, 1);
      assert.equal(getBrainItem(db, 1).useCount, 0);
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM brain_injections WHERE session_id = ?1').get('dirty-sess').n,
        2,
      );
    } finally {
      db.close();
    }
  });
});
