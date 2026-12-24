import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { isReadOnlyCommand } from '../src/api/cli/commands.mjs';
import { runCli } from '../src/api/cli/index.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { setGoalFacts } from '../src/infra/db/goal-facts.mjs';
import { recordLoopRound } from '../src/infra/db/loop-rounds.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema, getGoalLoop } from '../src/infra/db/loops.mjs';
import { recordRetroAutoApply } from '../src/infra/db/retro-auto-applies.mjs';
import { saveRetroIssues } from '../src/infra/db/retro-issues.mjs';
import { createRetro, getRetro, updateRetro } from '../src/infra/db/retros.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeStream() {
  let buf = '';
  return {
    write(chunk) {
      buf += String(chunk);
    },
    toString() {
      return buf;
    },
  };
}

async function invoke(db, argv, extra = {}) {
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runCli(argv, { db, stdout, stderr, ...extra });
  return { code, stdout: stdout.toString(), stderr: stderr.toString() };
}

describe('CLI T9 goal, batch, loop, and retro commands', () => {
  it('supports goal step, facts, wait, rounds, prs (stack as one entry), and pr add|supersede', async () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, {
        name: 'ship-loop',
        steps: [
          { id: 'plan', title: 'Plan', prompt: 'Plan' },
          { id: 'impl', title: 'Implement', prompt: 'Implement' },
          { id: 'review', title: 'Review', prompt: 'Review' },
        ],
      });
      const goalId = addGoal(db, { title: 'Ship T9', project: 'APP' });
      attachGoalLoop(db, { goalId, templateId: tpl.id });

      // Read-only classification
      assert.equal(isReadOnlyCommand(['goal', 'facts']), true);
      assert.equal(isReadOnlyCommand(['goal', 'rounds']), true);
      assert.equal(isReadOnlyCommand(['goal', 'prs']), true);
      assert.equal(isReadOnlyCommand(['goal', 'step']), false);
      assert.equal(isReadOnlyCommand(['goal', 'wait']), false);
      assert.equal(isReadOnlyCommand(['goal', 'pr']), false);

      // goal step
      const stepRes = await invoke(db, ['goal', 'step', String(goalId), 'review', '--json']);
      assert.equal(stepRes.code, 0, stepRes.stderr);
      assert.equal(JSON.parse(stepRes.stdout).currentStep, 2);
      assert.equal(getGoalLoop(db, goalId).state.stepKey, 'review');

      const badStep = await invoke(db, ['goal', 'step', String(goalId), 'nonexistent']);
      assert.equal(badStep.code, 1);

      // goal facts
      setGoalFacts(db, goalId, 'ci-watch', { status: 'green', sha: 'abc123' });
      const factsRes = await invoke(db, ['goal', 'facts', String(goalId)]);
      assert.equal(factsRes.code, 0, factsRes.stderr);
      assert.match(factsRes.stdout, /ci-watch:/);

      // goal wait --for <label>
      const waitRes = await invoke(db, ['goal', 'wait', String(goalId), '--for', 'ci-green', '--json']);
      assert.equal(waitRes.code, 0, waitRes.stderr);
      const waitState = JSON.parse(waitRes.stdout).state;
      assert.equal(waitState.paused, true);
      assert.equal(waitState.pause.kind, 'wait');
      assert.deepEqual(waitState.waitFor, ['ci-green']);

      // goal rounds
      recordLoopRound(db, {
        goalId,
        cycleId: 'review-fix',
        round: 1,
        stepKey: 'review',
        outcome: { passed: false, findings: { new: 2, important: 1 }, head: 'abc123' },
      });
      const roundsRes = await invoke(db, ['goal', 'rounds', String(goalId)]);
      assert.equal(roundsRes.code, 0, roundsRes.stderr);
      assert.match(roundsRes.stdout, /review-fix r1 step:review/);

      // goal pr add + goal prs (stack shown as one entry) + goal pr supersede
      const pr1 = await invoke(db, [
        'goal', 'pr', 'add', String(goalId),
        '--repo', 'acme/app', '--branch', 'feat/w1', '--number', '101', '--stack-key', 'stack-a', '--json',
      ]);
      assert.equal(pr1.code, 0, pr1.stderr);
      const pr2 = await invoke(db, [
        'goal', 'pr', 'add', String(goalId),
        '--repo', 'acme/app', '--branch', 'feat/w2', '--number', '102', '--stack-key', 'stack-a', '--json',
      ]);
      assert.equal(pr2.code, 0, pr2.stderr);

      const prsText = await invoke(db, ['goal', 'prs', String(goalId)]);
      assert.equal(prsText.code, 0, prsText.stderr);
      const lines = prsText.stdout.trim().split('\n');
      assert.equal(lines.length, 1);
      assert.match(lines[0], /\[stack:stack-a\].*2 layer\(s\): #101, #102/);

      const supRes = await invoke(db, [
        'goal', 'pr', 'supersede', String(goalId),
        '--repo', 'acme/app', '--branch', 'feat/w1', '--by', '#200', '--json',
      ]);
      assert.equal(supRes.code, 0, supRes.stderr);
      assert.equal(JSON.parse(supRes.stdout).state, 'superseded');
      assert.equal(JSON.parse(supRes.stdout).supersededBy, '#200');
    } finally {
      db.close();
    }
  });

  it('batch start --plan passes layers and budget and prints layerErrors', async () => {
    const db = createFixture();
    const dir = mkdtempSync(join(tmpdir(), 'relie-plan-t9-'));
    try {
      const goalId = addGoal(db, { title: 'Layered Plan', project: 'APP' });
      const planFile = join(dir, 'plan.md');
      writeFileSync(
        planFile,
        [
          '**Expected result:** All layers pass',
          '**Layers:** 1. Core (W1)',
          '**Size budget:** max 400 lines, 5 files',
          '',
          '| Wave | Task | Expected outcome | Verification |',
          '| --- | --- | --- | --- |',
          '| 1 | Task A | Done A | npm test |',
          '| 2 | Task B | Done B | npm test |',
        ].join('\n'),
        'utf8',
      );

      let capturedReq = null;
      const api = {
        startBatch: async (req) => {
          capturedReq = req;
          return { batch: { id: 42 } };
        },
        whenIdle: async () => {},
      };
      const res = await invoke(
        db,
        ['batch', 'start', '--goal', String(goalId), '--plan', planFile, '--json'],
        { api, cwd: dir },
      );
      assert.equal(res.code, 0, res.stderr);
      assert.ok(capturedReq);
      assert.ok(Array.isArray(capturedReq.layers) && capturedReq.layers.length === 1);
      assert.deepEqual(capturedReq.budget, { lines: 400, files: 5, generated: [] });
      assert.match(capturedReq.planText, /All layers pass/);
      assert.equal(capturedReq.tasks[1].verification, 'npm test');
      assert.match(res.stderr, /Warning:.*Wave 2/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      db.close();
    }
  });

  it('supports loop edit --cycles with validateCycles, retro collect calling repairRetro, retro issues, and retro auto-applies', async () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, {
        name: 'cycled',
        steps: [
          { id: 'impl', title: 'Impl', prompt: 'Impl' },
          { id: 'review', title: 'Review', prompt: 'Review' },
        ],
      });

      const validCycles = JSON.stringify([
        { id: 'rev', body: ['impl', 'review'], maxRounds: 3, exit: 'passed' },
      ]);
      const editOk = await invoke(db, ['loop', 'edit', 'cycled', '--cycles', validCycles, '--json']);
      assert.equal(editOk.code, 0, editOk.stderr);
      assert.equal(JSON.parse(editOk.stdout).cycles.length, 1);

      const badCycles = JSON.stringify([
        { id: 'rev', body: ['unknown-step'], maxRounds: 3, exit: 'passed' },
      ]);
      const editBad = await invoke(db, ['loop', 'edit', 'cycled', '--cycles', badCycles]);
      assert.equal(editBad.code, 1);
      assert.match(editBad.stderr, /unknown-step/i);

      // retro collect calls repairRetro on needs_repair
      createSession(db, { id: 'retro-sess-1', title: 'Retro', engine: 'claude' });
      const retro = createRetro(db, {
        title: 'Retro repair test',
        loopId: tpl.id,
        sessionId: 'retro-sess-1',
        status: 'needs_repair',
        errors: ['Missing hard stop'],
      });
      const sent = [];
      const api = {
        sendMessage: async (sid, prompt, opts) => {
          sent.push({ sid, prompt, opts });
          return { ok: true };
        },
      };
      const collectRes = await invoke(db, ['retro', 'collect', String(retro.id), '--json'], { api });
      assert.equal(collectRes.code, 0, collectRes.stderr);
      assert.equal(sent.length, 1);
      assert.equal(getRetro(db, retro.id).status, 'running');
      assert.equal(getRetro(db, retro.id).repairAttempts, 1);

      // retro issues
      saveRetroIssues(db, retro.id, [
        { title: 'Missing timeout check', area: 'cli', severity: 'high', loopId: tpl.id },
      ]);
      const issuesRes = await invoke(db, ['retro', 'issues']);
      assert.equal(issuesRes.code, 0, issuesRes.stderr);
      assert.match(issuesRes.stdout, /Missing timeout check/);

      // retro auto-applies
      updateRetro(db, retro.id, { status: 'ready', outcome: 'ready' });
      recordRetroAutoApply(db, {
        retroId: retro.id,
        loopId: tpl.id,
        revisionBefore: 1,
        revisionAfter: 2,
      });
      const autoRes = await invoke(db, ['retro', 'auto-applies']);
      assert.equal(autoRes.code, 0, autoRes.stderr);
      assert.match(autoRes.stdout, /retro:#1 loop:#1 r1->r2/);
    } finally {
      db.close();
    }
  });
});
