import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
import {
  attachGoalLoop,
  createLoopTemplate,
  deleteLoopTemplate,
  detachGoalLoop,
  ensureLoopsSchema,
  getGoalLoop,
  getLoopTemplate,
  listLoopTemplates,
  setGoalLoopStep,
  updateGoalLoopState,
  updateLoopTemplate,
} from '../src/infra/db/loops.mjs';

describe('infra/db/loops', () => {
  it('ensureLoopsSchema is idempotent and preserves user_version = 1', () => {
    const db = createFixture();
    try {
      const before = db.prepare('PRAGMA user_version').get().user_version;
      assert.equal(before, 1);

      ensureLoopsSchema(db);
      ensureLoopsSchema(db);

      const after = db.prepare('PRAGMA user_version').get().user_version;
      assert.equal(after, 1);

      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('loop_templates', 'goal_loops') ORDER BY name",
        )
        .all()
        .map((r) => r.name);
      assert.deepEqual(tables, ['goal_loops', 'loop_templates']);
    } finally {
      db.close();
    }
  });

  it('supports loop_templates CRUD and case-insensitive lookup', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);

      assert.throws(() => createLoopTemplate(db, { name: '   ' }), /name is required/);

      const t1 = createLoopTemplate(db, {
        name: 'Triage-Loop',
        description: 'Triage incoming issues',
        steps: [{ id: 'scan', prompt: 'Scan inbox' }, { id: 'act', prompt: 'Act on items' }],
        doneWhen: 'Inbox empty',
        hardStops: ['consecutive_failures >= 3'],
        now: '2026-12-03T10:00:00Z',
      });
      assert.ok(t1.id > 0);
      assert.equal(t1.name, 'Triage-Loop');
      assert.equal(t1.description, 'Triage incoming issues');
      assert.deepEqual(t1.steps, [
        { id: 'scan', prompt: 'Scan inbox' },
        { id: 'act', prompt: 'Act on items' },
      ]);
      assert.equal(t1.doneWhen, 'Inbox empty');
      assert.deepEqual(t1.hardStops, ['consecutive_failures >= 3']);

      assert.deepEqual(getLoopTemplate(db, t1.id), t1);
      assert.deepEqual(getLoopTemplate(db, String(t1.id)), t1);
      assert.deepEqual(getLoopTemplate(db, 'triage-loop'), t1);
      assert.equal(getLoopTemplate(db, 'missing'), null);
      assert.equal(getLoopTemplate(db, 9999), null);

      const t2 = createLoopTemplate(db, {
        name: 'alpha-loop',
        now: '2026-12-03T10:01:00Z',
      });

      const list = listLoopTemplates(db);
      assert.deepEqual(
        list.map((t) => t.name),
        ['alpha-loop', 'Triage-Loop'],
      );

      const updated = updateLoopTemplate(
        db,
        t2.id,
        {
          description: 'Updated desc',
          steps: ['step-1'],
          doneWhen: 'All green',
          hardStops: ['budget_exceeded'],
        },
        '2026-12-03T10:02:00Z',
      );
      assert.equal(updated.description, 'Updated desc');
      assert.deepEqual(updated.steps, ['step-1']);
      assert.equal(updated.doneWhen, 'All green');
      assert.deepEqual(updated.hardStops, ['budget_exceeded']);
      assert.equal(updated.updatedAt, '2026-12-03T10:02:00Z');

      assert.equal(updateLoopTemplate(db, 9999, { description: 'nope' }), null);

      assert.equal(deleteLoopTemplate(db, t2.id), true);
      assert.equal(deleteLoopTemplate(db, t2.id), false);
      assert.equal(getLoopTemplate(db, t2.id), null);
    } finally {
      db.close();
    }
  });

  it('supports attachGoalLoop, getGoalLoop, updateGoalLoopState, and detachGoalLoop', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);

      const tpl1 = createLoopTemplate(db, { name: 'build-verify', steps: ['build', 'test'] });
      const tpl2 = createLoopTemplate(db, { name: 'review-fix', steps: ['review', 'fix'] });

      assert.equal(getGoalLoop(db, 42), null);
      assert.equal(updateGoalLoopState(db, 42, { currentStep: 1 }), null);
      assert.equal(detachGoalLoop(db, 42), false);

      const attached = attachGoalLoop(db, {
        goalId: 42,
        templateId: tpl1.id,
        coordinatorSessionId: 'sess-1',
        now: '2026-12-03T10:00:00Z',
      });
      assert.deepEqual(attached, {
        goalId: 42,
        templateId: tpl1.id,
        coordinatorSessionId: 'sess-1',
        currentStep: 0,
        state: {},
        consecutiveFailures: 0,
        createdAt: '2026-12-03T10:00:00Z',
        updatedAt: '2026-12-03T10:00:00Z',
      });
      assert.deepEqual(getGoalLoop(db, 42), attached);

      const patched = updateGoalLoopState(
        db,
        42,
        {
          currentStep: 1,
          state: { lastSha: 'abc123', round: 2 },
          consecutiveFailures: 2,
          coordinatorSessionId: 'sess-2',
        },
        '2026-12-03T10:05:00Z',
      );
      assert.deepEqual(patched, {
        goalId: 42,
        templateId: tpl1.id,
        coordinatorSessionId: 'sess-2',
        currentStep: 1,
        state: { lastSha: 'abc123', round: 2 },
        consecutiveFailures: 2,
        createdAt: '2026-12-03T10:00:00Z',
        updatedAt: '2026-12-03T10:05:00Z',
      });

      // Re-attaching on the same goal replaces template/state cleanly
      const replaced = attachGoalLoop(db, {
        goalId: 42,
        templateId: tpl2.id,
        now: '2026-12-03T10:10:00Z',
      });
      assert.equal(replaced.templateId, tpl2.id);
      assert.equal(replaced.currentStep, 0);
      assert.deepEqual(replaced.state, {});
      assert.equal(replaced.consecutiveFailures, 0);

      assert.equal(detachGoalLoop(db, 42), true);
      assert.equal(detachGoalLoop(db, 42), false);
      assert.equal(getGoalLoop(db, 42), null);
    } finally {
      db.close();
    }
  });

  it('passes cycles through create/update and remaps attached goals when steps shrink (14 -> 12)', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);

      const steps14 = Array.from({ length: 14 }, (_, i) => ({ id: `s${i + 1}`, prompt: `Step ${i + 1}` }));
      const steps12 = steps14.slice(0, 12);

      const tpl = createLoopTemplate(db, {
        name: 'long-loop',
        steps: steps14,
        cycles: [{ id: 'review', body: ['s13', 's14'], maxRounds: 2, exit: 'passed' }],
        now: '2026-12-03T10:00:00Z',
      });
      assert.deepEqual(tpl.cycles, [
        { id: 'review', body: ['s13', 's14'], maxRounds: 2, exit: 'passed' },
      ]);

      // goal 1 keeps a step that still exists; goal 2/3 sit on steps that are removed.
      attachGoalLoop(db, {
        goalId: 1,
        templateId: tpl.id,
        currentStep: 5,
        state: { stepKey: 's6' },
        now: '2026-12-03T10:01:00Z',
      });
      attachGoalLoop(db, {
        goalId: 2,
        templateId: tpl.id,
        currentStep: 12,
        state: { stepKey: 's13' },
        now: '2026-12-03T10:01:00Z',
      });
      attachGoalLoop(db, {
        goalId: 3,
        templateId: tpl.id,
        currentStep: 13,
        now: '2026-12-03T10:01:00Z',
      });

      const updated = updateLoopTemplate(
        db,
        tpl.id,
        {
          steps: steps12,
          cycles: [{ id: 'review', body: ['s11', 's12'], maxRounds: 3, exit: 'no_new_important' }],
        },
        '2026-12-03T10:05:00Z',
      );
      assert.deepEqual(updated.steps, steps12);
      assert.deepEqual(updated.cycles, [
        { id: 'review', body: ['s11', 's12'], maxRounds: 3, exit: 'no_new_important' },
      ]);

      const g1 = getGoalLoop(db, 1);
      assert.equal(g1.currentStep, 5);
      assert.equal(g1.state.stepKey, 's6');

      const g2 = getGoalLoop(db, 2);
      assert.equal(g2.currentStep, 11);
      assert.equal(g2.state.stepKey, 's12');

      const g3 = getGoalLoop(db, 3);
      assert.equal(g3.currentStep, 11);
      assert.equal(g3.state.stepKey, 's12');
    } finally {
      db.close();
    }
  });

  it('setGoalLoopStep sets by key or index and throws on an unknown key', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);

      const tpl = createLoopTemplate(db, {
        name: 'step-set-loop',
        steps: [{ id: 'review', prompt: 'Review' }, { id: 'fix', prompt: 'Fix' }, { id: 'verify', prompt: 'Verify' }],
        now: '2026-12-03T10:00:00Z',
      });
      attachGoalLoop(db, { goalId: 9, templateId: tpl.id, now: '2026-12-03T10:01:00Z' });

      assert.equal(setGoalLoopStep(db, 9, 'fix').currentStep, 1);
      assert.equal(setGoalLoopStep(db, 9, 'fix').state.stepKey, 'fix');

      // Numeric index clamps into range.
      const byIndex = setGoalLoopStep(db, 9, 2);
      assert.equal(byIndex.currentStep, 2);
      assert.equal(byIndex.state.stepKey, 'verify');
      assert.equal(setGoalLoopStep(db, 9, 99).currentStep, 2);

      assert.throws(() => setGoalLoopStep(db, 9, 'missing'), /Unknown loop step key: "missing"/);
      assert.throws(() => setGoalLoopStep(db, 9, 1.5), /integer/);

      // No loop attached -> null.
      assert.equal(setGoalLoopStep(db, 999, 'fix'), null);
    } finally {
      db.close();
    }
  });
});
