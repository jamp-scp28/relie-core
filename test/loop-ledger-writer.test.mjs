import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyProgressUpdates,
  clearLoopLedger,
  getLoopLedger,
  reconcileLoopLedger,
  recordBatchLaunched,
  recordStepFinished,
  recordStepStarted,
  seedLoopLedger,
  settleLoopLedger,
} from '../src/app/loop-ledger.mjs';
import { buildCoordinatorPrompt } from '../src/domain/coordinator.mjs';
import { createBatchRecord, insertBatchTask, updateBatchStatus, updateTaskStatus, setBatchPrUrl } from '../src/infra/db/batches.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { ensureLoopProgressSchema, listLoopProgress } from '../src/infra/db/loop-progress.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema, updateLoopTemplate } from '../src/infra/db/loops.mjs';
import { createFixture } from './fixtures/schema.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function collectJsFiles(dirPath) {
  const stat = statSync(dirPath, { throwIfNoEntry: false });
  if (!stat) return [];
  if (stat.isFile()) return [dirPath];
  const out = [];
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectJsFiles(full));
    } else if (entry.isFile() && /\.(?:mjs|js|cjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('app/loop-ledger (single writer)', () => {
  it('guard: only src/app/loop-ledger.mjs imports upsertLoopProgress across src/ and bin/', () => {
    const candidates = [
      ...collectJsFiles(join(ROOT, 'src')),
      ...collectJsFiles(join(ROOT, 'bin')),
    ];
    const importers = [];
    const importRe = /\bupsertLoopProgress\b/;

    for (const file of candidates) {
      const rel = relative(ROOT, file).replace(/\\/g, '/');
      if (rel === 'src/infra/db/loop-progress.mjs') continue;
      const content = readFileSync(file, 'utf8');
      if (importRe.test(content)) {
        importers.push(rel);
      }
    }

    assert.deepEqual(importers, ['src/app/loop-ledger.mjs']);
  });

  it('getLoopLedger handles missing loop_progress/goal_loops tables safely and merges live template + DB rows', () => {
    const db = createFixture();
    try {
      const goalId = Number(addGoal(db, { title: 'Ship feature', project: 'Relie' }));
      // Works before loop_progress or goal_loops schemas are created
      assert.deepEqual(getLoopLedger(db, goalId), []);

      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, {
        name: 'delivery',
        steps: [
          { id: 'plan', title: 'Plan changes', prompt: 'Inspect repo' },
          'implement: Write code',
          'Run tests',
        ],
      });
      attachGoalLoop(db, { goalId, templateId: tpl.id });

      recordStepStarted(db, goalId, 'plan', {
        sessionId: 'sess-1',
        now: '2026-12-07T10:00:00Z',
      });
      recordStepFinished(db, goalId, 'plan', {
        summary: 'Scoped 2 files',
        now: '2026-12-07T10:01:00Z',
      });

      // Dynamically added orchestrator step
      applyProgressUpdates(
        db,
        goalId,
        [{ step: 'audit', status: 'in-progress', title: 'Audit deps', summary: 'Checking', add: true }],
        { now: '2026-12-07T10:02:00Z' },
      );

      // Update template to retire 'plan' and rename 'implement'
      updateLoopTemplate(db, tpl.id, {
        steps: [
          { id: 'implement', title: 'Implement v2', prompt: 'Write updated code' },
          'Run tests',
        ],
      });

      const ledger = getLoopLedger(db, goalId);
      assert.deepEqual(
        ledger.map((item) => ({
          key: item.key,
          title: item.title,
          status: item.status,
          attempts: item.attempts,
          source: item.source,
          retired: item.retired,
          refs: item.refs,
        })),
        [
          {
            key: 'implement',
            title: 'Implement v2',
            status: 'pending',
            attempts: 0,
            source: 'template',
            retired: false,
            refs: { sessions: [], batches: [], prUrl: null },
          },
          {
            key: 'step-1',
            title: 'Run tests',
            status: 'pending',
            attempts: 0,
            source: 'template',
            retired: false,
            refs: { sessions: [], batches: [], prUrl: null },
          },
          {
            key: 'plan',
            title: 'Plan changes',
            status: 'done',
            attempts: 1,
            source: 'template',
            retired: true,
            refs: { sessions: ['sess-1'], batches: [], prUrl: null },
          },
          {
            key: 'audit',
            title: 'Audit deps',
            status: 'in_progress',
            attempts: 0,
            source: 'orchestrator',
            retired: false,
            refs: { sessions: [], batches: [], prUrl: null },
          },
        ],
      );

      // Integrates with buildCoordinatorPrompt without losing orchestrator or active steps
      const prompt = buildCoordinatorPrompt({ goal: { id: goalId, title: 'Ship feature' }, ledger });
      assert.match(prompt, /## Progress Ledger/);
      assert.match(prompt, /implement: Implement v2/);
      assert.match(prompt, /audit: Audit deps/);
      assert.doesNotMatch(prompt, /Plan changes/);
    } finally {
      db.close();
    }
  });

  it('getLoopLedger reads items whose batch ref is merged or pr_open as done (and surfaces prUrl)', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      const goalId = Number(addGoal(db, { title: 'Batch steps', project: 'Relie' }));
      const tpl = createLoopTemplate(db, {
        name: 'batch-loop',
        steps: [
          { id: 'build', title: 'Build wave', prompt: 'Build' },
          { id: 'ship', title: 'Open PR', prompt: 'Ship' },
          { id: 'running-step', title: 'Active batch', prompt: 'Run' },
        ],
      });
      attachGoalLoop(db, { goalId, templateId: tpl.id });

      const bMerged = createBatchRecord(db, { goalId, title: 'Merged batch' });
      updateBatchStatus(db, bMerged, 'merged');
      const bPr = createBatchRecord(db, { goalId, title: 'PR batch', finish: 'pr' });
      updateBatchStatus(db, bPr, 'pr_open');
      setBatchPrUrl(db, bPr, 'https://github.com/org/repo/pull/55');
      const bRunning = createBatchRecord(db, { goalId, title: 'Running batch' });

      recordBatchLaunched(db, goalId, 'build', { batchId: bMerged, now: '2026-12-07T10:00:00Z' });
      recordBatchLaunched(db, goalId, 'ship', { batchId: bPr, now: '2026-12-07T10:01:00Z' });
      recordBatchLaunched(db, goalId, 'running-step', { batchId: bRunning, now: '2026-12-07T10:02:00Z' });

      const ledger = getLoopLedger(db, goalId);
      const byKey = new Map(ledger.map((i) => [i.key, i]));

      assert.equal(byKey.get('build').status, 'done');
      assert.equal(byKey.get('ship').status, 'done');
      assert.equal(byKey.get('ship').refs.prUrl, 'https://github.com/org/repo/pull/55');
      assert.equal(byKey.get('running-step').status, 'in_progress');
    } finally {
      db.close();
    }
  });

  it('reconcileLoopLedger marks dead running items interrupted and landed batches done', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      ensureLoopProgressSchema(db);
      const goalId = Number(addGoal(db, { title: 'Reconcile test', project: 'Relie' }));
      const tpl = createLoopTemplate(db, {
        name: 'reconcile-tpl',
        steps: [
          { id: 'alive', title: 'Live step', prompt: 'Live' },
          { id: 'dead', title: 'Dead step', prompt: 'Dead' },
          { id: 'orphan', title: 'No-session running', prompt: 'Orphan' },
          { id: 'batch-done', title: 'Landed batch step', prompt: 'Batch done' },
          { id: 'batch-dead', title: 'Dead batch step', prompt: 'Batch dead' },
          { id: 'already-failed', title: 'Failed step', prompt: 'Failed' },
        ],
      });
      attachGoalLoop(db, { goalId, templateId: tpl.id });

      recordStepStarted(db, goalId, 'alive', { sessionId: 'sess-live', now: '2026-12-07T10:00:00Z' });
      recordStepStarted(db, goalId, 'dead', { sessionId: 'sess-dead', now: '2026-12-07T10:01:00Z' });
      recordStepStarted(db, goalId, 'orphan', { now: '2026-12-07T10:02:00Z' });

      const bDone = createBatchRecord(db, { goalId, title: 'PR batch', finish: 'pr' });
      updateBatchStatus(db, bDone, 'pr_open');
      setBatchPrUrl(db, bDone, 'https://github.com/org/repo/pull/88');
      recordBatchLaunched(db, goalId, 'batch-done', { batchId: bDone, now: '2026-12-07T10:03:00Z' });

      const bDead = createBatchRecord(db, { goalId, title: 'Dead task batch' });
      insertBatchTask(db, { batchId: bDead, title: 'Task 1', prompt: 'Work' });
      const taskRow = db.prepare('SELECT id FROM batch_tasks WHERE batch_id = ?1').get(bDead);
      updateTaskStatus(db, taskRow.id, 'running', { sessionId: 'sess-task-dead' });
      recordBatchLaunched(db, goalId, 'batch-dead', { batchId: bDead, now: '2026-12-07T10:04:00Z' });

      recordStepStarted(db, goalId, 'already-failed', { sessionId: 'sess-old', now: '2026-12-07T10:05:00Z' });
      recordStepFinished(db, goalId, 'already-failed', { ok: false, summary: 'Tests failed', now: '2026-12-07T10:06:00Z' });

      const reconciled = reconcileLoopLedger(db, goalId, {
        liveSessionIds: ['sess-live'],
        now: '2026-12-07T10:10:00Z',
      });

      const byKey = new Map(reconciled.map((i) => [i.key, i]));
      assert.equal(byKey.get('alive').status, 'in_progress');
      assert.equal(byKey.get('dead').status, 'interrupted');
      assert.equal(byKey.get('orphan').status, 'interrupted');
      assert.equal(byKey.get('batch-done').status, 'done');
      assert.equal(byKey.get('batch-done').refs.prUrl, 'https://github.com/org/repo/pull/88');
      assert.equal(byKey.get('batch-dead').status, 'interrupted');
      assert.equal(byKey.get('already-failed').status, 'failed');

      // Verify persisted DB rows directly
      const persisted = new Map(listLoopProgress(db, goalId).map((r) => [r.stepKey, r]));
      assert.equal(persisted.get('dead').status, 'interrupted');
      assert.equal(persisted.get('batch-done').status, 'done');
      assert.equal(persisted.get('batch-done').refs.prUrl, 'https://github.com/org/repo/pull/88');
    } finally {
      db.close();
    }
  });

  it('recordStepStarted, recordStepFinished, recordBatchLaunched, and applyProgressUpdates manage attempts, refs, and formats', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      const goalId = Number(addGoal(db, { title: 'Writers test', project: 'Relie' }));
      const tpl = createLoopTemplate(db, {
        name: 'writers-tpl',
        steps: [
          { id: 'plan', title: 'Plan', prompt: 'Plan work' },
          { id: 'implement', title: 'Implement', prompt: 'Implement work' },
        ],
      });
      attachGoalLoop(db, { goalId, templateId: tpl.id });

      // Start + fail + retry plan
      const s1 = recordStepStarted(db, goalId, 'plan', {
        sessionId: 's-1',
        now: '2026-12-07T11:00:00Z',
      });
      assert.equal(s1.status, 'in_progress');
      assert.equal(s1.attempts, 1);
      assert.equal(s1.source, 'template');

      const f1 = recordStepFinished(db, goalId, 'plan', {
        status: 'failed',
        summary: 'Missing details',
        now: '2026-12-07T11:01:00Z',
      });
      assert.equal(f1.status, 'failed');
      assert.equal(f1.attempts, 1);
      assert.equal(f1.summary, 'Missing details');

      // Launching a batch on an already running step should not double-bump attempts
      recordStepStarted(db, goalId, 'implement', {
        sessionId: 's-2',
        now: '2026-12-07T11:02:00Z',
      });
      const launched = recordBatchLaunched(db, goalId, 'implement', {
        batchId: 12,
        summary: 'Running 2 tasks',
        now: '2026-12-07T11:03:00Z',
      });
      assert.equal(launched.attempts, 1);
      assert.deepEqual(launched.refs, { sessions: ['s-2'], batches: [12], prUrl: null });

      // applyProgressUpdates preserves existing summary when omitted, supports <loop-progress> and add:true
      const applied1 = applyProgressUpdates(
        db,
        goalId,
        [
          { step: 'plan', status: 'completed' },
          { step: 'verify', title: 'Verify suite', add: true, batchId: 12 },
        ],
        { now: '2026-12-07T11:04:00Z' },
      );
      assert.equal(applied1.length, 2);
      assert.equal(applied1[0].status, 'done');
      assert.equal(applied1[0].summary, 'Missing details');
      assert.equal(applied1[1].source, 'orchestrator');
      assert.equal(applied1[1].status, 'pending');
      assert.deepEqual(applied1[1].refs.batches, [12]);

      const applied2 = applyProgressUpdates(
        db,
        goalId,
        '<loop-progress>{"updates":[{"key":"verify","status":"passed","summary":"All green"}]}</loop-progress>',
        { now: '2026-12-07T11:05:00Z' },
      );
      assert.equal(applied2.length, 1);
      assert.equal(applied2[0].status, 'done');
      assert.equal(applied2[0].summary, 'All green');
      assert.equal(applied2[0].source, 'orchestrator');
    } finally {
      db.close();
    }
  });

  it('seedLoopLedger copies template steps onto the goal; reset replaces them, clearLoopLedger drops them', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      const goalId = Number(addGoal(db, { title: 'Seed test', project: 'Relie' }));
      const tpl = createLoopTemplate(db, {
        name: 'seed-tpl',
        steps: [
          { id: 'plan', title: 'Plan', prompt: 'Plan work' },
          { id: 'build', title: 'Build', prompt: 'Build it' },
        ],
      });
      attachGoalLoop(db, { goalId, templateId: tpl.id });

      const seeded = seedLoopLedger(db, goalId, { now: '2026-12-08T10:00:00Z' });
      assert.deepEqual(seeded.map((i) => [i.key, i.status, i.source]), [
        ['plan', 'pending', 'template'],
        ['build', 'pending', 'template'],
      ]);
      assert.deepEqual(listLoopProgress(db, goalId).map((r) => r.stepKey).sort(), ['build', 'plan']);

      // Seeding again keeps existing progress.
      recordStepFinished(db, goalId, 'plan', { summary: 'Planned' });
      applyProgressUpdates(db, goalId, [{ step: 'extra', title: 'Extra', add: true }]);
      seedLoopLedger(db, goalId);
      assert.equal(getLoopLedger(db, goalId).find((i) => i.key === 'plan').status, 'done');

      // reset drops AI-added steps and progress.
      const reset = seedLoopLedger(db, goalId, { reset: true });
      assert.deepEqual(reset.map((i) => [i.key, i.status]), [['plan', 'pending'], ['build', 'pending']]);

      assert.equal(clearLoopLedger(db, goalId), 2);
      assert.deepEqual(listLoopProgress(db, goalId), []);
    } finally {
      db.close();
    }
  });

  it('applyProgressUpdates records notes and subtasks per step and merges them across turns', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      const goalId = Number(addGoal(db, { title: 'Notes test', project: 'Relie' }));
      const tpl = createLoopTemplate(db, { name: 'notes-tpl', steps: [{ id: 'build', title: 'Build', prompt: 'Build it' }] });
      attachGoalLoop(db, { goalId, templateId: tpl.id });

      applyProgressUpdates(db, goalId, [
        {
          step: 'build',
          status: 'in_progress',
          notes: ['API first'],
          subtasks: ['Add route', { title: 'Add tests', status: 'pending' }],
        },
      ]);
      // A later turn ticks one subtask off, adds one and a note (also via the single `note` field).
      applyProgressUpdates(db, goalId, [
        {
          step: 'build',
          note: 'Route merged',
          subtasks: [{ title: 'Add route', done: true }, { title: 'Docs', status: 'completed' }],
        },
      ]);

      const build = getLoopLedger(db, goalId).find((i) => i.key === 'build');
      assert.equal(build.status, 'in_progress');
      assert.deepEqual(build.notes, ['API first', 'Route merged']);
      assert.deepEqual(build.subtasks, [
        { title: 'Add route', status: 'done' },
        { title: 'Add tests', status: 'pending' },
        { title: 'Docs', status: 'done' },
      ]);
      // Other ref writers keep the details.
      recordStepFinished(db, goalId, 'build', { sessionId: 's-9' });
      const after = getLoopLedger(db, goalId).find((i) => i.key === 'build');
      assert.deepEqual(after.notes, ['API first', 'Route merged']);
      assert.equal(after.subtasks.length, 3);
      assert.deepEqual(after.refs.sessions, ['s-9']);

      // The coordinator sees them in its prompt.
      const prompt = buildCoordinatorPrompt({
        goal: { id: goalId, title: 'Notes test' },
        loop: { currentStep: 0, consecutiveFailures: 0 },
        template: tpl,
        ledger: getLoopLedger(db, goalId),
      });
      assert.match(prompt, /note: Route merged/);
      assert.match(prompt, /\[x\] Add route/);
      assert.match(prompt, /\[ \] Add tests/);
    } finally {
      db.close();
    }
  });

  it('settleLoopLedger marks open steps the loop moved past as done, and all open steps when finished', () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      const goalId = Number(addGoal(db, { title: 'Settle test', project: 'Relie' }));
      const tpl = createLoopTemplate(db, {
        name: 'settle-tpl',
        steps: [
          { id: 'inspect', title: 'Inspect', prompt: 'a' },
          { id: 'fix', title: 'Fix', prompt: 'b' },
          { id: 'verify', title: 'Verify', prompt: 'c' },
          { id: 'ship', title: 'Ship', prompt: 'd' },
          { id: 'report', title: 'Report', prompt: 'e' },
        ],
      });
      attachGoalLoop(db, { goalId, templateId: tpl.id });
      seedLoopLedger(db, goalId);
      recordStepStarted(db, goalId, 'fix', { sessionId: 's-live' });
      recordStepFinished(db, goalId, 'verify', { ok: false, summary: 'Tests failed' });
      applyProgressUpdates(db, goalId, [{ step: 'inspect', summary: 'Found 2 issues' }]);

      // Moving on to "ship": inspect settles, the live fix session is left alone, failed stays failed.
      assert.deepEqual(settleLoopLedger(db, goalId, { throughKey: 'ship', liveSessionIds: ['s-live'] }), ['inspect']);
      const byKey = () => new Map(getLoopLedger(db, goalId).map((i) => [i.key, i]));
      assert.equal(byKey().get('inspect').status, 'done');
      assert.equal(byKey().get('inspect').summary, 'Found 2 issues', 'an existing summary is kept');
      assert.equal(byKey().get('fix').status, 'in_progress');
      assert.equal(byKey().get('verify').status, 'failed');

      // Once that session is gone, an index target settles it too, with an explanatory summary.
      assert.deepEqual(settleLoopLedger(db, goalId, { throughIndex: 3 }), ['fix']);
      assert.match(byKey().get('fix').summary, /moved on past this step/);

      // No target and not finished: nothing to do.
      assert.deepEqual(settleLoopLedger(db, goalId, {}), []);

      // Finished closes every open step, AI-added ones included.
      applyProgressUpdates(db, goalId, [{ step: 'docs', title: 'Docs', add: true }]);
      assert.deepEqual(settleLoopLedger(db, goalId, { finished: true }), ['ship', 'report', 'docs']);
      assert.deepEqual(
        getLoopLedger(db, goalId).map((i) => [i.key, i.status]),
        [['inspect', 'done'], ['fix', 'done'], ['verify', 'failed'], ['ship', 'done'], ['report', 'done'], ['docs', 'done']],
      );
      assert.match(byKey().get('report').summary, /loop finished/);
    } finally {
      db.close();
    }
  });
});
