import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { recordStepFinished } from '../src/app/loop-ledger.mjs';
import {
  addBrainItem,
  ensureBrainSchema,
  listBrainCases,
  listBrainGateEvents,
  listSessionInjectedIds,
} from '../src/infra/db/brain.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema, updateGoalLoopState } from '../src/infra/db/loops.mjs';
import { ensureMemoriesSchema, upsertMemory } from '../src/infra/db/memories.mjs';
import { addEntry as addPlaybookEntry, ensurePlaybookSchema } from '../src/infra/db/playbook.mjs';
import { recordSessionOrigin } from '../src/infra/db/provenance.mjs';
import { addTurn, createSession as createSessionDb, getTurns } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeTurnInsertingRunner(db) {
  const sent = [];
  return {
    sent,
    send: async (id, prompt, opts = {}) => {
      const turnId = addTurn(db, { session: id, role: 'user', text: prompt });
      opts.onPromptDelivered?.({ sessionId: id, turnId });
      sent.push({ id, prompt, opts });
      return { status: 'idle' };
    },
    stop: () => true,
    getQueue: () => [],
    removeQueueItem: () => [],
  };
}

function seedApprovedBrainItem(db) {
  ensureBrainSchema(db);
  return addBrainItem(db, {
    key: 'always-verify-tests',
    kind: 'rule',
    scope: 'global',
    status: 'approved',
    title: 'Always verify tests',
    body: 'Always run the targeted node --test suite before committing changes.',
    priority: 100,
    confidence: 0.95,
  });
}

describe('brain turn origin and correction turnN1Id', () => {
  it('prepareTurn skips assembleBrainForTurn for retro and job origins but runs it for user origin', async () => {
    const db = createFixture();
    try {
      seedApprovedBrainItem(db);
      const runner = makeTurnInsertingRunner(db);
      const turnNoteCalls = [];

      const api = createStandaloneApi({
        db,
        runner,
        buildTurnNoteImpl: (opts) => {
          turnNoteCalls.push(opts);
          return opts.brainBlock || '';
        },
      });

      const retroId = 's-retro';
      createSessionDb(db, { id: retroId, title: 'Retro session', engine: 'claude', project: 'relie-core' });
      recordSessionOrigin(db, { sessionId: retroId, origin: 'retro' });

      const jobId = 's-job';
      createSessionDb(db, { id: jobId, title: 'Job session', engine: 'claude', project: 'relie-core' });
      recordSessionOrigin(db, { sessionId: jobId, origin: 'job' });

      const userId = 's-user';
      createSessionDb(db, { id: userId, title: 'User session', engine: 'claude', project: 'relie-core' });
      recordSessionOrigin(db, { sessionId: userId, origin: 'user' });

      await api.sendMessage(retroId, 'Run retro analysis and verify tests');
      await api.sendMessage(jobId, 'Run scheduled job and verify tests');
      await api.sendMessage(userId, 'Fix bug and verify tests');

      assert.equal(turnNoteCalls.length, 3);
      assert.equal(turnNoteCalls[0].brainBlock, '');
      assert.equal(turnNoteCalls[1].brainBlock, '');
      assert.notEqual(turnNoteCalls[2].brainBlock, '');

      assert.deepEqual(listSessionInjectedIds(db, retroId), []);
      assert.deepEqual(listSessionInjectedIds(db, jobId), []);
      assert.ok(listSessionInjectedIds(db, userId).length > 0);
    } finally {
      db.close();
    }
  });

  it('sendMessage passes turnN1Id (the newly inserted user turn row) to captureCorrectionIfNeeded', async () => {
    const db = createFixture();
    try {
      ensureBrainSchema(db);
      const runner = makeTurnInsertingRunner(db);
      const api = createStandaloneApi({ db, runner });

      const sessionId = 's-corr';
      createSessionDb(db, { id: sessionId, title: 'Correction session', engine: 'claude', project: 'relie-core' });
      const turn1Id = addTurn(db, { session: sessionId, role: 'user', text: 'Update the config parser.' });
      const turn2Id = addTurn(db, { session: sessionId, role: 'assistant', text: 'I rewrote the config parser to delete unknown keys.' });

      const correctionPrompt = 'No, do not delete unknown keys! Keep them intact instead.';
      await api.sendMessage(sessionId, correctionPrompt);

      // Allow queueMicrotask(captureCorrectionIfNeeded) to run.
      await new Promise((resolve) => setImmediate(resolve));

      const turns = getTurns(db, sessionId);
      const insertedTurn = turns.find((t) => t.id > turn2Id && t.role === 'user' && t.text === correctionPrompt);
      assert.ok(insertedTurn, 'expected dispatchTurn to insert the new user turn');
      assert.notEqual(insertedTurn.id, turn1Id);

      const cases = listBrainCases(db, { sessionId });
      assert.equal(cases.length, 1);
      assert.equal(cases[0].turnNId, turn2Id);
      assert.equal(cases[0].turnN1Id, insertedTurn.id);
      assert.equal(cases[0].correctionText, correctionPrompt);
    } finally {
      db.close();
    }
  });

  it('preserves Brain goal/loop/step scope on resumed turns while omitting full goal/loop context', async () => {
    const db = createFixture();
    try {
      ensureBrainSchema(db);
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, {
        name: 'resumed-scope-loop',
        steps: [{ id: 'plan', prompt: 'Plan' }, { id: 'verify', prompt: 'Verify' }],
        doneWhen: 'Done',
      });
      const goalId = addGoal(db, { project: 'relie-core', title: 'Resumed brain scope' });
      attachGoalLoop(db, { goalId, templateId: tpl.id, currentStep: 1 });
      recordStepFinished(db, goalId, 'plan', { ok: true });

      addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        goalId,
        title: 'Goal scoped rule',
        body: 'Keep goal scope on resume.',
      });
      addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        loopId: tpl.id,
        stepKey: 'verify',
        title: 'Verify step rule',
        body: 'Run targeted node --test on verify.',
      });
      addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        loopId: tpl.id,
        stepKey: 'plan',
        title: 'Plan step rule',
        body: 'Should not appear on verify step.',
      });

      const runner = makeTurnInsertingRunner(db);
      const turnNoteCalls = [];
      const api = createStandaloneApi({
        db,
        runner,
        buildTurnNoteImpl: (opts) => {
          turnNoteCalls.push(opts);
          return opts.brainBlock || '';
        },
      });

      const sid = 's-resumed-goal';
      createSessionDb(db, { id: sid, title: 'Resumed', engine: 'claude', project: 'relie-core', goalId });
      db.prepare("UPDATE sessions SET cli_id = 'cli-existing-1' WHERE id = ?1").run(sid);

      await api.sendMessage(sid, 'Continue verification');

      assert.equal(turnNoteCalls.length, 1);
      // Full goal/loop context is omitted on resumed turns (cliId present -> includeGoalContext: false).
      assert.equal(turnNoteCalls[0].goal, null);
      assert.equal(turnNoteCalls[0].loop, null);
      assert.equal(turnNoteCalls[0].loopTemplate, null);
      // Brain still gets goal/loop/step scope.
      assert.match(turnNoteCalls[0].brainBlock, /Goal scoped rule/);
      assert.match(turnNoteCalls[0].brainBlock, /Verify step rule/);
      assert.doesNotMatch(turnNoteCalls[0].brainBlock, /Plan step rule/);
    } finally {
      db.close();
    }
  });

  it('preserves Brain goal/loop/step scope on coordinator turns (createSession + sendMessage) without full goal context', async () => {
    const db = createFixture();
    try {
      ensureBrainSchema(db);
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, {
        name: 'coord-scope-loop',
        steps: [{ id: 'plan', prompt: 'Plan' }, { id: 'verify', prompt: 'Verify' }],
        doneWhen: 'Done',
      });
      const goalId = addGoal(db, { project: 'relie-core', title: 'Coordinator brain scope' });
      attachGoalLoop(db, { goalId, templateId: tpl.id, currentStep: 0 });

      addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        goalId,
        title: 'Coordinator goal rule',
        body: 'Applies to coordinator turns.',
      });
      addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        loopId: tpl.id,
        stepKey: 'plan',
        title: 'Coordinator plan rule',
        body: 'Applies on plan step.',
      });
      addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        loopId: tpl.id,
        stepKey: 'verify',
        title: 'Coordinator verify rule',
        body: 'Applies on verify step.',
      });

      const runner = makeTurnInsertingRunner(db);
      const turnNoteCalls = [];
      const api = createStandaloneApi({
        db,
        runner,
        buildTurnNoteImpl: (opts) => {
          turnNoteCalls.push(opts);
          return opts.brainBlock || '';
        },
      });

      // Tick 1: createSession with brainGoalId (goalId stays null so coordinator is not listed as a step session)
      const created = await api.createSession({
        prompt: 'Evaluate plan step',
        project: 'relie-core',
        origin: 'coordinator',
        author: 'system',
        brainGoalId: goalId,
      });
      updateGoalLoopState(db, goalId, { coordinatorSessionId: created.id, currentStep: 1 });
      recordStepFinished(db, goalId, 'plan', { ok: true });
      db.prepare("UPDATE sessions SET cli_id = 'cli-coord-1' WHERE id = ?1").run(created.id);

      assert.equal(turnNoteCalls.length, 1);
      assert.equal(turnNoteCalls[0].goal, null);
      assert.equal(turnNoteCalls[0].loop, null);
      assert.match(turnNoteCalls[0].brainBlock, /Coordinator goal rule/);
      assert.match(turnNoteCalls[0].brainBlock, /Coordinator plan rule/);
      assert.doesNotMatch(turnNoteCalls[0].brainBlock, /Coordinator verify rule/);

      // Tick 2: sendMessage without explicit brainGoalId still resolves scope via goal_loops.coordinator_session_id
      await api.sendMessage(created.id, 'Evaluate verify step', { author: 'system' });

      assert.equal(turnNoteCalls.length, 2);
      assert.equal(turnNoteCalls[1].goal, null);
      assert.equal(turnNoteCalls[1].loop, null);
      assert.match(turnNoteCalls[1].brainBlock, /Coordinator verify rule/);
      assert.doesNotMatch(turnNoteCalls[1].brainBlock, /Coordinator plan rule/);
    } finally {
      db.close();
    }
  });

  it('preserves retro and job exclusions with no legacy fallback or legacy metrics', async () => {
    const db = createFixture();
    try {
      ensureMemoriesSchema(db);
      ensurePlaybookSchema(db);
      upsertMemory(db, { key: 'legacy-mem', content: 'Must not leak to retro/job', project: 'relie-core' });
      addPlaybookEntry(db, { project: 'relie-core', kind: 'rule', title: 'Legacy pb', body: 'Must not leak' });

      const runner = makeTurnInsertingRunner(db);
      const api = createStandaloneApi({ db, runner });

      createSessionDb(db, { id: 's-retro-excl', title: 'Retro', engine: 'claude', project: 'relie-core' });
      recordSessionOrigin(db, { sessionId: 's-retro-excl', origin: 'retro' });
      createSessionDb(db, { id: 's-job-excl', title: 'Job', engine: 'claude', project: 'relie-core' });
      recordSessionOrigin(db, { sessionId: 's-job-excl', origin: 'job' });

      await api.sendMessage('s-retro-excl', 'Analyze retro');
      await api.sendMessage('s-job-excl', 'Run scheduled job');

      for (const sent of runner.sent) {
        assert.doesNotMatch(sent.opts.note || '', /Must not leak/);
        assert.doesNotMatch(sent.opts.note || '', /## Memories/);
        assert.doesNotMatch(sent.opts.note || '', /## Playbook/);
      }

      const metrics = db.prepare('SELECT by_source_json FROM brain_turn_metrics').all();
      assert.equal(metrics.length, 2);
      for (const row of metrics) {
        const parsed = JSON.parse(row.by_source_json);
        assert.equal(Object.hasOwn(parsed, 'memoriesLegacy'), false);
        assert.equal(Object.hasOwn(parsed, 'playbookLegacy'), false);
      }
    } finally {
      db.close();
    }
  });

  it('passes sessionId to checkBrainGatesForTool in onPermissionRequest and records gate event', async () => {
    const db = createFixture();
    try {
      ensureBrainSchema(db);
      const checkItem = addBrainItem(db, {
        kind: 'check',
        status: 'approved',
        title: 'Block force push',
        body: 'Never force push',
        triggers: { tools: ['Bash'], commandPattern: 'git\\s+push\\s+--force' },
      });

      let capturedOnPermissionRequest = null;
      createStandaloneApi({
        db,
        workspace: process.cwd(),
        createRunnerImpl: ({ onPermissionRequest }) => {
          capturedOnPermissionRequest = onPermissionRequest;
          return makeTurnInsertingRunner(db);
        },
      });

      assert.equal(typeof capturedOnPermissionRequest, 'function');
      const sid = 's-gate-perm';
      createSessionDb(db, { id: sid, title: 'Gate test', engine: 'claude', project: 'relie-core' });

      const decision = await capturedOnPermissionRequest({
        sessionId: sid,
        requestId: 'req-1',
        toolName: 'Bash',
        input: { command: 'git push --force origin main' },
      });

      assert.equal(decision.behavior, 'deny');
      const events = listBrainGateEvents(db, { sessionId: sid });
      assert.equal(events.length, 1);
      assert.equal(events[0].sessionId, sid);
      assert.equal(events[0].itemId, checkItem.id);
      assert.equal(events[0].blocked, true);
    } finally {
      db.close();
    }
  });
});
