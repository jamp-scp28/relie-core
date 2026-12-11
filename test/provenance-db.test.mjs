import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture, SCHEMA_VERSION } from './fixtures/schema.mjs';
import { createSession, addTurn } from '../src/infra/db/sessions.mjs';
import { ensureLoopsSchema, createLoopTemplate, attachGoalLoop } from '../src/infra/db/loops.mjs';
import { ensureRetrosSchema, createRetro } from '../src/infra/db/retros.mjs';
import {
  SESSION_ORIGINS,
  TURN_AUTHORS,
  ensureProvenanceSchema,
  recordSessionOrigin,
  recordTurnAuthor,
  getSessionOrigins,
  getTurnAuthors,
} from '../src/infra/db/provenance.mjs';

function seedBatch(db, sourceSessionId = 'sess-source') {
  const info = db
    .prepare(
      `INSERT INTO batches (
         source_session_id, title, created_at, updated_at
       ) VALUES (?1, 'Batch', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    )
    .run(sourceSessionId);
  return Number(info.lastInsertRowid);
}

describe('provenance db', () => {
  it('ensureProvenanceSchema creates tables without bumping user_version and is idempotent', () => {
    const db = createFixture();
    try {
      ensureProvenanceSchema(db);
      ensureProvenanceSchema(db);

      const { user_version } = db.prepare('PRAGMA user_version').get();
      assert.equal(user_version, SCHEMA_VERSION);

      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_origins', 'turn_authors') ORDER BY name",
        )
        .all()
        .map((r) => r.name);
      assert.deepEqual(tables, ['session_origins', 'turn_authors']);
    } finally {
      db.close();
    }
  });

  it('recordSessionOrigin records all supported origins, upserts, and validates inputs', () => {
    const db = createFixture();
    try {
      for (const origin of SESSION_ORIGINS) {
        recordSessionOrigin(db, {
          sessionId: `sess-${origin}`,
          origin,
          parentSessionId: origin === 'agent' ? 'sess-user' : null,
          batchId: origin === 'batch_task' ? 42 : null,
          stepKey: origin === 'loop_step' ? 'implement' : null,
        });
      }

      const origins = getSessionOrigins(
        db,
        SESSION_ORIGINS.map((o) => `sess-${o}`),
      );
      for (const origin of SESSION_ORIGINS) {
        const entry = origins.get(`sess-${origin}`);
        assert.equal(entry.origin, origin);
        assert.equal(entry.inferred, false);
      }
      assert.equal(origins.get('sess-agent').parentSessionId, 'sess-user');
      assert.equal(origins.get('sess-batch_task').batchId, 42);
      assert.equal(origins.get('sess-loop_step').stepKey, 'implement');

      // Upsert updates existing row
      recordSessionOrigin(db, {
        sessionId: 'sess-user',
        origin: 'followup',
        parentSessionId: 'sess-root',
      });
      const updated = getSessionOrigins(db, ['sess-user']).get('sess-user');
      assert.equal(updated.origin, 'followup');
      assert.equal(updated.inferred, false);
      assert.equal(updated.parentSessionId, 'sess-root');

      // Validation errors
      assert.throws(() => recordSessionOrigin(db, { sessionId: '', origin: 'user' }));
      assert.throws(() => recordSessionOrigin(db, { sessionId: 's1', origin: 'bogus' }));
      assert.throws(() =>
        recordSessionOrigin(db, { sessionId: 's1', origin: 'batch_task', batchId: 'not-an-int' }),
      );
    } finally {
      db.close();
    }
  });

  it('recordTurnAuthor records human, system, agent, upserts, and validates inputs', () => {
    const db = createFixture();
    try {
      createSession(db, { id: 's1', title: 'S1', engine: 'claude' });
      const t1 = addTurn(db, { session: 's1', role: 'user', text: 'hi' });
      const t2 = addTurn(db, { session: 's1', role: 'user', text: 'nudge' });
      const t3 = addTurn(db, { session: 's1', role: 'assistant', text: 'done' });
      const t4 = addTurn(db, { session: 's1', role: 'assistant', text: 'unrecorded' });

      assert.deepEqual([...TURN_AUTHORS], ['human', 'system', 'agent']);

      recordTurnAuthor(db, { turnId: t1, author: 'human' });
      recordTurnAuthor(db, { turnId: t2, author: 'system' });
      recordTurnAuthor(db, { turnId: t3, author: 'agent' });

      // Upsert
      recordTurnAuthor(db, { turnId: t2, author: 'agent' });

      const authors = getTurnAuthors(db, [t1, t2, t3, t4]);
      assert.equal(authors.get(t1), 'human');
      assert.equal(authors.get(t2), 'agent');
      assert.equal(authors.get(t3), 'agent');
      assert.equal(authors.has(t4), false);

      assert.equal(getTurnAuthors(db, []).size, 0);

      // Validation errors
      assert.throws(() => recordTurnAuthor(db, { turnId: 'abc', author: 'human' }));
      assert.throws(() => recordTurnAuthor(db, { turnId: t1, author: 'robot' }));
    } finally {
      db.close();
    }
  });

  it('getSessionOrigins infers legacy rows from batch_tasks, batch_reviews, goal_loops, retros, and parent_id', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      ensureRetrosSchema(db);

      createSession(db, { id: 's-task', title: 'Task', engine: 'claude', parentId: 's-coord' });
      createSession(db, { id: 's-review', title: 'Review', engine: 'claude' });
      createSession(db, { id: 's-coord', title: 'Coord', engine: 'claude' });
      createSession(db, { id: 's-retro', title: 'Retro', engine: 'claude' });
      createSession(db, { id: 's-child', title: 'Child', engine: 'claude', parentId: 's-top' });
      createSession(db, { id: 's-top', title: 'Top', engine: 'claude' });
      createSession(db, { id: 's-explicit', title: 'Explicit', engine: 'claude', parentId: 's-top' });

      const batchId = seedBatch(db, 's-top');
      db.prepare(
        `INSERT INTO batch_tasks (
           batch_id, ord, wave, title, prompt, session_id, created_at, updated_at
         ) VALUES (?1, 0, 1, 'T1', 'do it', 's-task', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
      ).run(batchId);

      db.prepare(
        `INSERT INTO batch_reviews (
           batch_id, round, session_id, created_at, updated_at
         ) VALUES (?1, 1, 's-review', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
      ).run(batchId);

      const tpl = createLoopTemplate(db, { name: 'default-loop', steps: [{ key: 'step1', title: 'Step 1' }] });
      attachGoalLoop(db, { goalId: 101, templateId: tpl.id, coordinatorSessionId: 's-coord' });

      createRetro(db, { batchId, sessionId: 's-retro', title: 'Batch retro' });

      // Explicit record overrides parent_id inference
      recordSessionOrigin(db, {
        sessionId: 's-explicit',
        origin: 'resolver',
        parentSessionId: 's-top',
        batchId,
      });

      const origins = getSessionOrigins(db, [
        's-task',
        's-review',
        's-coord',
        's-retro',
        's-child',
        's-top',
        's-explicit',
        's-missing',
      ]);

      assert.deepEqual(origins.get('s-task'), {
        origin: 'batch_task',
        inferred: true,
        parentSessionId: null,
        batchId,
        stepKey: null,
      });
      assert.deepEqual(origins.get('s-review'), {
        origin: 'batch_review',
        inferred: true,
        parentSessionId: null,
        batchId,
        stepKey: null,
      });
      assert.deepEqual(origins.get('s-coord'), {
        origin: 'coordinator',
        inferred: true,
        parentSessionId: null,
        batchId: null,
        stepKey: null,
      });
      assert.deepEqual(origins.get('s-retro'), {
        origin: 'retro',
        inferred: true,
        parentSessionId: null,
        batchId,
        stepKey: null,
      });
      assert.deepEqual(origins.get('s-child'), {
        origin: 'agent',
        inferred: true,
        parentSessionId: 's-top',
        batchId: null,
        stepKey: null,
      });
      assert.deepEqual(origins.get('s-top'), {
        origin: 'unknown',
        inferred: true,
        parentSessionId: null,
        batchId: null,
        stepKey: null,
      });
      assert.deepEqual(origins.get('s-explicit'), {
        origin: 'resolver',
        inferred: false,
        parentSessionId: 's-top',
        batchId,
        stepKey: null,
      });
      assert.deepEqual(origins.get('s-missing'), {
        origin: 'unknown',
        inferred: true,
        parentSessionId: null,
        batchId: null,
        stepKey: null,
      });
    } finally {
      db.close();
    }
  });

  it('getSessionOrigins and getTurnAuthors work before ensureProvenanceSchema and with >500 ids', () => {
    const db = createFixture();
    try {
      createSession(db, { id: 's-child', title: 'Child', engine: 'claude', parentId: 's-parent' });

      // Before ensureProvenanceSchema, goal_loops, or retros exist
      const pre = getSessionOrigins(db, ['s-child', 's-none']);
      assert.equal(pre.get('s-child').origin, 'agent');
      assert.equal(pre.get('s-child').inferred, true);
      assert.equal(pre.get('s-none').origin, 'unknown');
      assert.equal(pre.get('s-none').inferred, true);

      assert.equal(getTurnAuthors(db, [1, 2, 3]).size, 0);
      assert.equal(getSessionOrigins(db, []).size, 0);

      // >500 ids chunking
      const manyIds = Array.from({ length: 650 }, (_, i) => `s-bulk-${i}`);
      recordSessionOrigin(db, { sessionId: 's-bulk-649', origin: 'job' });
      const bulkOrigins = getSessionOrigins(db, manyIds);
      assert.equal(bulkOrigins.size, 650);
      assert.equal(bulkOrigins.get('s-bulk-649').origin, 'job');
      assert.equal(bulkOrigins.get('s-bulk-649').inferred, false);
      assert.equal(bulkOrigins.get('s-bulk-0').origin, 'unknown');
      assert.equal(bulkOrigins.get('s-bulk-0').inferred, true);

      const manyTurnIds = Array.from({ length: 650 }, (_, i) => i + 1);
      recordTurnAuthor(db, { turnId: 650, author: 'system' });
      const bulkAuthors = getTurnAuthors(db, manyTurnIds);
      assert.equal(bulkAuthors.get(650), 'system');
      assert.equal(bulkAuthors.size, 1);
    } finally {
      db.close();
    }
  });
});
