import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { recordStepFinished } from '../src/app/loop-ledger.mjs';
import {
  addBrainItem,
  ensureBrainSchema,
  getBrainItem,
  listBrainCases,
  listBrainGateEvents,
  listBrainItems,
  listSessionInjectedIds,
} from '../src/infra/db/brain.mjs';
import { GIT_FORCE_PUSH_CHECK_ID, GIT_NO_VERIFY_CHECK_ID } from '../src/infra/db/git-checks.mjs';
import { addGoal, ensureGoalRulesColumn } from '../src/infra/db/goals.mjs';
import {
  attachGoalLoop,
  createLoopTemplate,
  ensureLoopsSchema,
  updateGoalLoopState,
} from '../src/infra/db/loops.mjs';
import { ensureMemoriesSchema, upsertMemory } from '../src/infra/db/memories.mjs';
import { openDb } from '../src/infra/db/mod.mjs';
import {
  addEntry as addPlaybookEntry,
  ensurePlaybookSchema,
  retireEntry as retirePlaybookEntry,
} from '../src/infra/db/playbook.mjs';
import { ensurePostmortemsSchema } from '../src/infra/db/postmortems.mjs';
import { recordSessionOrigin } from '../src/infra/db/provenance.mjs';
import { addTurn, createSession as createSessionDb, getTurns } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { SCHEMA_SQL, SCHEMA_VERSION } from './fixtures/schema.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RELIE_BIN = join(REPO_ROOT, 'bin', 'relie.mjs');

function createTempWorkspaceDb() {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'relie-brain-e2e-'));
  const dbFile = join(workspaceDir, 'relie.db');
  const db = openDb(dbFile);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA_SQL);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  ensureMemoriesSchema(db);
  ensurePlaybookSchema(db);
  ensurePostmortemsSchema(db);
  ensureGoalRulesColumn(db);
  ensureLoopsSchema(db);
  ensureBrainSchema(db);
  return { workspaceDir, dbFile, db };
}

function makeTurnCapturingRunner(db) {
  const sent = [];
  return {
    sent,
    send: async (id, prompt, opts = {}) => {
      const turnId = addTurn(db, { session: id, role: 'user', text: prompt });
      opts.onPromptDelivered?.({ sessionId: id, turnId });
      const renderedPrompt = `${prompt}${opts.note ?? ''}`;
      sent.push({ id, turnId, prompt, note: opts.note ?? '', renderedPrompt, opts });
      return { status: 'idle' };
    },
    stop: () => true,
    getQueue: () => [],
    removeQueueItem: () => [],
  };
}

function runRelieHookSubprocess({
  workspaceDir,
  engine = 'claude',
  payload = {},
  sessionId = null,
  timeoutMs = 15_000,
}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const env = { ...process.env };
    if (sessionId) {
      env.RELIE_SESSION_ID = sessionId;
    } else {
      delete env.RELIE_SESSION_ID;
    }
    const child = spawn(
      process.execPath,
      [RELIE_BIN, 'hook', '--engine', engine, '--workspace', workspaceDir],
      {
        cwd: REPO_ROOT,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      rejectPromise(new Error(`relie hook timed out after ${timeoutMs}ms (stderr: ${stderr.trim()})`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        rejectPromise(new Error(`relie hook exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
        return;
      }
      try {
        resolvePromise({
          code,
          rawStdout: stdout,
          stderr,
          json: JSON.parse(stdout.trim() || '{}'),
        });
      } catch (err) {
        rejectPromise(new Error(`Invalid JSON from relie hook: ${err.message} (stdout: ${stdout})`));
      }
    });

    child.stdin.end(JSON.stringify(payload));
  });
}

async function flushMicrotasks() {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}

describe('brain end-to-end (temp SQLite + real Relie hook subprocesses)', () => {
  it('simulates 12 turns across user, loop, and coordinator sessions with corrections, step changes, paste-only input, empty selection, retired legacy rows, and Bash/PowerShell hook gates', async () => {
    const { workspaceDir, db } = createTempWorkspaceDb();

    try {
      const t0 = '2026-12-20T09:00:00.000Z';
      const t1 = '2026-12-20T10:00:00.000Z';

      // --- Seed legacy rows (active + retired) ---
      upsertMemory(db, {
        key: 'deploy-checklist',
        content: 'Always verify staging healthcheck during deploy rollout.',
        project: 'relie-core',
        now: t0,
      });

      const retiredLegacyPb = addPlaybookEntry(db, {
        title: 'Retired legacy playbook rule',
        body: 'NEVER_APPEAR_RETIRED_PLAYBOOK',
        project: 'relie-core',
        kind: 'rule',
        status: 'retired',
        retiredReason: 'obsolete workflow',
        now: t0,
      });

      const retiringLegacyPb = addPlaybookEntry(db, {
        title: 'Temporary legacy playbook rule',
        body: 'RETIRED_MID_RUN_PLAYBOOK',
        project: 'relie-core',
        kind: 'rule',
        now: t0,
      });

      // --- Seed Goal + 3-step Loop (plan -> verify -> ship) ---
      const goalId = addGoal(db, {
        project: 'relie-core',
        title: 'Ship Brain E2E Verification',
        rules: 'Keep SQLite schema migrations backward-compatible.',
        now: t0,
      });

      const tpl = createLoopTemplate(db, {
        name: 'e2e-delivery-loop',
        steps: [
          { id: 'plan', prompt: 'Plan the implementation' },
          { id: 'verify', prompt: 'Verify tests and safety gates' },
          { id: 'ship', prompt: 'Ship the verified branch' },
        ],
        doneWhen: 'All tests and safety gates pass',
      });

      attachGoalLoop(db, { goalId, templateId: tpl.id, currentStep: 0 });

      // --- Seed Brain items (global, keyword, goal, step-scoped, retired) ---
      const globalRule = addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        title: 'Global concise rule',
        body: 'Keep diffs minimal and focused.',
        triggers: { always: true },
        now: t0,
      });

      const sqliteRule = addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        title: 'SQLite lock rule',
        body: 'Use busy_timeout and close SQLite handles in finally.',
        triggers: { keywords: ['sqlite', 'migration'] },
        now: t0,
      });

      const goalRule = addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        goalId,
        title: 'Goal backward-compat rule',
        body: 'Preserve existing SQLite columns and indexes.',
        now: t0,
      });

      const planStepRule = addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        loopId: tpl.id,
        stepKey: 'plan',
        title: 'Plan step rule',
        body: 'List touched files before editing.',
        now: t0,
      });

      const verifyStepRule = addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        loopId: tpl.id,
        stepKey: 'verify',
        title: 'Verify step rule',
        body: 'Run targeted node --test with 5-minute timeout.',
        now: t0,
      });

      const shipStepRule = addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        loopId: tpl.id,
        stepKey: 'ship',
        title: 'Ship step rule',
        body: 'Commit on the task branch without pushing.',
        now: t0,
      });

      const retiredBrainRule = addBrainItem(db, {
        kind: 'rule',
        status: 'retired',
        title: 'Retired brain rule',
        body: 'NEVER_APPEAR_RETIRED_BRAIN',
        triggers: { always: true },
        now: t0,
      });

      // Retire the second legacy playbook entry before turns begin to verify retirement overrides sync.
      retirePlaybookEntry(db, retiringLegacyPb.id, { reason: 'superseded before run', now: t1 });

      const runner = makeTurnCapturingRunner(db);
      const api = createStandaloneApi({ db, runner, workspace: workspaceDir });

      // =========================================================================
      // USER SESSION (Turns 1 - 6)
      // =========================================================================
      const userSessionId = 's-e2e-user';
      createSessionDb(db, {
        id: userSessionId,
        title: 'User E2E session',
        engine: 'claude',
        project: 'relie-core',
      });
      recordSessionOrigin(db, { sessionId: userSessionId, origin: 'user' });

      // Turn 1 (user): initial turn matching global always + keyword rule
      await api.sendMessage(userSessionId, 'Check sqlite migration plan for the store.');
      await flushMicrotasks();

      const turn1 = runner.sent[0];
      assert.match(turn1.renderedPrompt, /## Playbook & Brain context/);
      assert.match(turn1.renderedPrompt, new RegExp(`\\[B#${globalRule.id}\\]`));
      assert.match(turn1.renderedPrompt, /Global concise rule/);
      assert.match(turn1.renderedPrompt, new RegExp(`\\[B#${sqliteRule.id}\\]`));
      assert.match(turn1.renderedPrompt, /SQLite lock rule/);
      assert.doesNotMatch(turn1.renderedPrompt, /NEVER_APPEAR_RETIRED_PLAYBOOK/);
      assert.doesNotMatch(turn1.renderedPrompt, /RETIRED_MID_RUN_PLAYBOOK/);
      assert.doesNotMatch(turn1.renderedPrompt, /NEVER_APPEAR_RETIRED_BRAIN/);
      assert.doesNotMatch(turn1.renderedPrompt, /Plan step rule/);
      assert.doesNotMatch(turn1.renderedPrompt, /Verify step rule/);
      assert.doesNotMatch(turn1.renderedPrompt, /Goal backward-compat rule/);

      // Verify retired legacy rows were collapsed as retired and built-in git checks were seeded.
      const retiredPbBrainRow = listBrainItems(db, { status: 'retired', limit: 50 }).find(
        (i) => i.sourceKind === 'playbook_migration' && i.sourceRef === `playbook:${retiredLegacyPb.id}`,
      );
      assert.ok(retiredPbBrainRow, 'retired legacy playbook row should collapse as retired');
      assert.equal(retiredPbBrainRow.status, 'retired');
      assert.equal(getBrainItem(db, retiredBrainRule.id).status, 'retired');

      const builtInChecks = listBrainItems(db, { kind: 'check', status: 'approved', limit: 50 });
      const forcePushCheck = builtInChecks.find((c) => c.checkId === GIT_FORCE_PUSH_CHECK_ID);
      const noVerifyCheck = builtInChecks.find((c) => c.checkId === GIT_NO_VERIFY_CHECK_ID);
      assert.ok(forcePushCheck, 'built-in git-no-force-push check should be seeded');
      assert.ok(noVerifyCheck, 'built-in git-no-verify check should be seeded');

      // Turn 2 (user): empty selection (global always rule deduped, neutral follow-up)
      await api.sendMessage(userSessionId, 'Sounds good, continue.');
      await flushMicrotasks();

      const turn2 = runner.sent[1];
      assert.doesNotMatch(turn2.renderedPrompt, /## Playbook & Brain context/);

      // Turn 3 (user): paste-only input (fenced JSON + stack trace containing keywords & rejection words)
      const pasteOnlyPrompt = [
        '```json',
        '{',
        '  "error": "No, wrong sqlite migration — never do that, stop patching!",',
        '  "detail": "deploy staging healthcheck failed"',
        '}',
        '```',
        '2026-12-20T10:05:00.000Z ERROR sqlite migration failed',
        '    at runMigration (src/db.mjs:42:11)',
      ].join('\n');
      await api.sendMessage(userSessionId, pasteOnlyPrompt);
      await flushMicrotasks();

      const turn3 = runner.sent[2];
      assert.doesNotMatch(turn3.renderedPrompt, /## Playbook & Brain context/);
      assert.equal(
        listBrainCases(db, { sessionId: userSessionId }).length,
        0,
        'paste-only input must not trigger false-positive correction cases',
      );

      // Turn 4 (user): assistant reply followed by genuine user correction
      const userAssistantTurnId = addTurn(db, {
        session: userSessionId,
        role: 'assistant',
        text: 'I patched the query without checking the migration constraints.',
      });
      const userCorrectionPrompt =
        'No, that is wrong! You skipped the constraints before coding — stop patching and rethink.';
      await api.sendMessage(userSessionId, userCorrectionPrompt);
      await flushMicrotasks();

      const userCases = listBrainCases(db, { sessionId: userSessionId });
      assert.equal(userCases.length, 1);
      assert.equal(userCases[0].sessionId, userSessionId);
      assert.equal(userCases[0].turnNId, userAssistantTurnId);
      assert.equal(userCases[0].turnN1Id, runner.sent[3].turnId);
      assert.equal(userCases[0].status, 'inbox');
      assert.match(userCases[0].correctionText, /skipped the constraints/i);

      // Turn 5 (user): real Claude UserPromptSubmit hook subprocess triggering migrated legacy memory
      const hookTurn5 = await runRelieHookSubprocess({
        workspaceDir,
        engine: 'claude',
        sessionId: userSessionId,
        payload: {
          hook_event_name: 'UserPromptSubmit',
          session_id: 'claude-ext-user',
          prompt: 'Please verify staging healthcheck during deploy rollout.',
        },
      });
      assert.equal(hookTurn5.json?.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
      const hookTurn5Ctx = hookTurn5.json?.hookSpecificOutput?.additionalContext ?? '';
      assert.match(hookTurn5Ctx, /Always verify staging healthcheck during deploy rollout\./);
      assert.doesNotMatch(hookTurn5Ctx, /NEVER_APPEAR_RETIRED_PLAYBOOK/);
      assert.doesNotMatch(hookTurn5Ctx, /RETIRED_MID_RUN_PLAYBOOK/);

      // Turn 6 (user): real Antigravity (agy) PreInvocation hook subprocess with empty selection
      const hookTurn6 = await runRelieHookSubprocess({
        workspaceDir,
        engine: 'agy',
        sessionId: userSessionId,
        payload: {
          hook_event_name: 'PreInvocation',
          conversationId: 'agy-ext-user',
          prompt: 'ok thanks',
        },
      });
      assert.deepEqual(hookTurn6.json, {}, 'agy PreInvocation should omit systemMessage on empty selection');

      // =========================================================================
      // LOOP SESSION (Turns 7 - 10)
      // =========================================================================
      const loopSessionId = 's-e2e-loop';
      createSessionDb(db, {
        id: loopSessionId,
        title: 'Loop E2E session',
        engine: 'claude',
        project: 'relie-core',
        goalId,
      });
      recordSessionOrigin(db, { sessionId: loopSessionId, origin: 'loop_step' });

      // Turn 7 (loop, step 0 = plan): initial turn injects goal + plan + global rules
      await api.sendMessage(loopSessionId, 'Start planning the implementation.');
      await flushMicrotasks();

      const turn7 = runner.sent[4];
      assert.match(turn7.renderedPrompt, /Goal context:/);
      assert.match(turn7.renderedPrompt, /Current step: 0 \(plan\)/);
      assert.match(turn7.renderedPrompt, new RegExp(`\\[B#${goalRule.id}\\]`));
      assert.match(turn7.renderedPrompt, new RegExp(`\\[B#${planStepRule.id}\\]`));
      assert.match(turn7.renderedPrompt, new RegExp(`\\[B#${globalRule.id}\\]`));
      assert.doesNotMatch(turn7.renderedPrompt, /Verify step rule/);
      assert.doesNotMatch(turn7.renderedPrompt, /Ship step rule/);
      assert.doesNotMatch(turn7.renderedPrompt, /NEVER_APPEAR_RETIRED_PLAYBOOK/);
      assert.doesNotMatch(turn7.renderedPrompt, /NEVER_APPEAR_RETIRED_BRAIN/);

      // Mark session as resumed (`cli_id` present) for subsequent loop turns.
      db.prepare("UPDATE sessions SET cli_id = 'cli-loop-1' WHERE id = ?1").run(loopSessionId);

      // Turn 8 (loop, resumed on step 0 = plan): omits full goal/loop context and dedups injected rules
      await api.sendMessage(loopSessionId, 'Continue drafting the plan.');
      await flushMicrotasks();

      const turn8 = runner.sent[5];
      assert.doesNotMatch(turn8.renderedPrompt, /Goal context:/);
      assert.doesNotMatch(turn8.renderedPrompt, /Loop context:/);
      assert.doesNotMatch(turn8.renderedPrompt, /## Playbook & Brain context/);

      // Turn 9 (loop, correction on resumed step 0 = plan): refreshes scoped goal + plan rules
      const loopAssistantTurnId = addTurn(db, {
        session: loopSessionId,
        role: 'assistant',
        text: 'I started editing files directly without listing them first.',
      });
      const loopCorrectionPrompt =
        'No, wait — that is wrong, you skipped the constraints! Rethink the plan properly.';
      await api.sendMessage(loopSessionId, loopCorrectionPrompt);
      await flushMicrotasks();

      const turn9 = runner.sent[6];
      assert.doesNotMatch(turn9.renderedPrompt, /Goal context:/);
      assert.match(turn9.renderedPrompt, /## Playbook & Brain context/);
      assert.match(turn9.renderedPrompt, new RegExp(`\\[B#${goalRule.id}\\]`));
      assert.match(turn9.renderedPrompt, new RegExp(`\\[B#${planStepRule.id}\\]`));
      assert.doesNotMatch(turn9.renderedPrompt, /Verify step rule/);

      const loopCases = listBrainCases(db, { sessionId: loopSessionId });
      assert.equal(loopCases.length, 1);
      assert.equal(loopCases[0].goalId, goalId);
      assert.equal(loopCases[0].project, 'relie-core');
      assert.equal(loopCases[0].turnNId, loopAssistantTurnId);
      assert.equal(loopCases[0].turnN1Id, turn9.turnId);

      // Turn 10 (loop, step change plan -> verify): injects verify rule, excludes plan rule
      updateGoalLoopState(db, goalId, { currentStep: 1 });
      recordStepFinished(db, goalId, 'plan', { ok: true });

      await api.sendMessage(loopSessionId, 'Proceed to verification.');
      await flushMicrotasks();

      const turn10 = runner.sent[7];
      assert.match(turn10.renderedPrompt, /## Playbook & Brain context/);
      assert.match(turn10.renderedPrompt, new RegExp(`\\[B#${verifyStepRule.id}\\]`));
      assert.match(turn10.renderedPrompt, /Verify step rule/);
      assert.doesNotMatch(turn10.renderedPrompt, /Plan step rule/);
      assert.doesNotMatch(turn10.renderedPrompt, /Ship step rule/);

      // =========================================================================
      // COORDINATOR SESSION (Turns 11 - 12)
      // =========================================================================
      // Turn 11 (coordinator, step 1 = verify): omits full goal/loop context, preserves Brain scope
      const coordCreated = await api.createSession({
        prompt: 'Evaluate verification step progress.',
        project: 'relie-core',
        origin: 'coordinator',
        author: 'system',
        brainGoalId: goalId,
      });
      await flushMicrotasks();

      const coordSessionId = coordCreated.id;
      updateGoalLoopState(db, goalId, { coordinatorSessionId: coordSessionId });
      db.prepare("UPDATE sessions SET cli_id = 'cli-coord-1' WHERE id = ?1").run(coordSessionId);

      const turn11 = runner.sent[8];
      assert.equal(turn11.id, coordSessionId);
      assert.doesNotMatch(turn11.renderedPrompt, /Goal context:/);
      assert.doesNotMatch(turn11.renderedPrompt, /Loop context:/);
      assert.match(turn11.renderedPrompt, /## Playbook & Brain context/);
      assert.match(turn11.renderedPrompt, new RegExp(`\\[B#${goalRule.id}\\]`));
      assert.match(turn11.renderedPrompt, new RegExp(`\\[B#${verifyStepRule.id}\\]`));
      assert.doesNotMatch(turn11.renderedPrompt, /Plan step rule/);
      assert.doesNotMatch(turn11.renderedPrompt, /Ship step rule/);
      assert.doesNotMatch(turn11.renderedPrompt, /NEVER_APPEAR_RETIRED_PLAYBOOK/);

      // Turn 12 (coordinator, step change verify -> ship): resolves scope via coordinator_session_id
      updateGoalLoopState(db, goalId, { currentStep: 2 });
      recordStepFinished(db, goalId, 'verify', { ok: true });

      await api.sendMessage(coordSessionId, 'Coordinate final ship step.', { author: 'system' });
      await flushMicrotasks();

      const turn12 = runner.sent[9];
      assert.equal(turn12.id, coordSessionId);
      assert.doesNotMatch(turn12.renderedPrompt, /Goal context:/);
      assert.doesNotMatch(turn12.renderedPrompt, /Loop context:/);
      assert.match(turn12.renderedPrompt, /## Playbook & Brain context/);
      assert.match(turn12.renderedPrompt, new RegExp(`\\[B#${shipStepRule.id}\\]`));
      assert.match(turn12.renderedPrompt, /Ship step rule/);
      assert.doesNotMatch(turn12.renderedPrompt, /Plan step rule/);
      assert.doesNotMatch(turn12.renderedPrompt, /Verify step rule/);

      // =========================================================================
      // REAL SUBPROCESS GATE HOOKS: Bash / PowerShell / agy allows & denials
      // =========================================================================
      // Probe the Codex adapter with synthetic requests. No shell command is executed.
      for (const [command, blocked] of [['git status', false], ['git push origin main --force', true]]) {
        const probe = await runRelieHookSubprocess({
          workspaceDir, engine: 'codex', sessionId: userSessionId,
          payload: { hook_event_name: 'PreToolUse', tool_name: 'shell', tool_input: {command} },
        });
        if (blocked) {
          assert.equal(probe.json.decision, 'block');
          assert.equal(probe.json.hookSpecificOutput.permissionDecision, 'deny');
          assert.ok(probe.json.reason.includes('[B#' + forcePushCheck.id + ']'));
        } else assert.deepEqual(probe.json, {});
      }
      // 1. Bash deny: git push --force origin main
      const bashForceDeny = await runRelieHookSubprocess({
        workspaceDir,
        engine: 'claude',
        sessionId: userSessionId,
        payload: {
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'git push --force origin main' },
        },
      });
      assert.equal(bashForceDeny.json?.hookSpecificOutput?.permissionDecision, 'deny');
      assert.match(
        bashForceDeny.json?.hookSpecificOutput?.permissionDecisionReason ?? '',
        new RegExp(`\\[B#${forcePushCheck.id}\\]`),
      );

      // 2. Bash allow: normal push
      const bashSafeAllow = await runRelieHookSubprocess({
        workspaceDir,
        engine: 'claude',
        sessionId: userSessionId,
        payload: {
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'git push origin feature/safe-branch' },
        },
      });
      assert.deepEqual(bashSafeAllow.json, {});

      // 3. Bash allow: authorized Relie restack (--force-with-lease on relie/*)
      const bashRestackAllow = await runRelieHookSubprocess({
        workspaceDir,
        engine: 'claude',
        sessionId: loopSessionId,
        payload: {
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'git push --force-with-lease origin relie/batch-95-t8' },
        },
      });
      assert.deepEqual(bashRestackAllow.json, {});

      // 4. PowerShell deny: git push origin main -f (flag order + Command key)
      const psForceDeny = await runRelieHookSubprocess({
        workspaceDir,
        engine: 'claude',
        sessionId: loopSessionId,
        payload: {
          hook_event_name: 'PreToolUse',
          tool_name: 'PowerShell',
          tool_input: { Command: 'git push origin main -f' },
        },
      });
      assert.equal(psForceDeny.json?.hookSpecificOutput?.permissionDecision, 'deny');
      assert.match(
        psForceDeny.json?.hookSpecificOutput?.permissionDecisionReason ?? '',
        new RegExp(`\\[B#${forcePushCheck.id}\\]`),
      );

      // 5. PowerShell (pwsh) deny: git commit --no-verify (script key)
      const pwshNoVerifyDeny = await runRelieHookSubprocess({
        workspaceDir,
        engine: 'claude',
        sessionId: coordSessionId,
        payload: {
          hook_event_name: 'PreToolUse',
          tool_name: 'pwsh',
          tool_input: { script: 'git commit --no-verify -m "skip hooks"' },
        },
      });
      assert.equal(pwshNoVerifyDeny.json?.hookSpecificOutput?.permissionDecision, 'deny');
      assert.match(
        pwshNoVerifyDeny.json?.hookSpecificOutput?.permissionDecisionReason ?? '',
        new RegExp(`\\[B#${noVerifyCheck.id}\\]`),
      );

      // 6. PowerShell allow: safe git commit
      const psSafeAllow = await runRelieHookSubprocess({
        workspaceDir,
        engine: 'claude',
        sessionId: coordSessionId,
        payload: {
          hook_event_name: 'PreToolUse',
          tool_name: 'PowerShell',
          tool_input: { command: 'git commit -m "safe commit"' },
        },
      });
      assert.deepEqual(psSafeAllow.json, {});

      // 7. Antigravity (agy) PreToolUse deny & allow (explicit decision field)
      const agyDeny = await runRelieHookSubprocess({
        workspaceDir,
        engine: 'agy',
        sessionId: userSessionId,
        payload: {
          hook_event_name: 'PreToolUse',
          toolCall: { name: 'run_command', args: { CommandLine: 'git commit -n -m "bypass"' } },
        },
      });
      assert.equal(agyDeny.json?.decision, 'deny');
      assert.match(agyDeny.json?.reason ?? '', new RegExp(`\\[B#${noVerifyCheck.id}\\]`));

      const agyAllow = await runRelieHookSubprocess({
        workspaceDir,
        engine: 'agy',
        sessionId: userSessionId,
        payload: {
          hook_event_name: 'PreToolUse',
          toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
        },
      });
      assert.deepEqual(agyAllow.json, { decision: 'allow' });

      // =========================================================================
      // AUDIT ROW ASSERTIONS (brain_meta, brain_injections, brain_turn_metrics,
      // brain_cases, brain_gate_log)
      // =========================================================================
      // 1. Session turn counters include empty & paste-only turns (6 + 4 + 2 = 12 turns total)
      const getTurnCountMeta = (sid) =>
        db.prepare('SELECT value FROM brain_meta WHERE key = ?1').get(`session_turn_count:${sid}`)?.value;
      assert.equal(getTurnCountMeta(userSessionId), '6');
      assert.equal(getTurnCountMeta(loopSessionId), '4');
      assert.equal(getTurnCountMeta(coordSessionId), '2');

      // 2. brain_injections audit rows
      const userInjected = listSessionInjectedIds(db, userSessionId);
      assert.ok(userInjected.includes(globalRule.id));
      assert.ok(userInjected.includes(sqliteRule.id));
      assert.ok(!userInjected.includes(retiredBrainRule.id));
      assert.ok(!userInjected.includes(retiredPbBrainRow.id));

      const loopInjectionRows = db
        .prepare('SELECT item_id, trigger_reason FROM brain_injections WHERE session_id = ?1 ORDER BY id ASC')
        .all(loopSessionId);
      const refreshedLoopRows = loopInjectionRows.filter((r) =>
        String(r.trigger_reason).includes('refresh:correction'),
      );
      assert.ok(
        refreshedLoopRows.some((r) => Number(r.item_id) === goalRule.id),
        'goal rule should have a refresh:correction injection audit row',
      );
      assert.ok(
        refreshedLoopRows.some((r) => Number(r.item_id) === planStepRule.id),
        'plan step rule should have a refresh:correction injection audit row',
      );
      assert.ok(
        loopInjectionRows.some((r) => Number(r.item_id) === verifyStepRule.id),
        'verify step rule should be recorded in brain_injections after step change',
      );

      const coordInjected = listSessionInjectedIds(db, coordSessionId);
      assert.ok(coordInjected.includes(goalRule.id));
      assert.ok(coordInjected.includes(verifyStepRule.id));
      assert.ok(coordInjected.includes(shipStepRule.id));
      assert.ok(!coordInjected.includes(planStepRule.id));

      // 3. brain_turn_metrics audit rows (10 API turns: 4 user + 4 loop + 2 coordinator; no legacy keys)
      const metricRows = db
        .prepare('SELECT session_id, brain_injected_count, by_source_json FROM brain_turn_metrics ORDER BY id ASC')
        .all();
      assert.equal(metricRows.length, 10);
      assert.equal(metricRows[0].session_id, userSessionId);
      assert.ok(metricRows[0].brain_injected_count >= 2);
      // Turn 2 (empty selection) and Turn 3 (paste-only) both logged with 0 brain injections
      assert.equal(metricRows[1].brain_injected_count, 0);
      assert.equal(metricRows[2].brain_injected_count, 0);
      for (const row of metricRows) {
        const parsed = JSON.parse(row.by_source_json);
        assert.equal(Object.hasOwn(parsed, 'memoriesLegacy'), false);
        assert.equal(Object.hasOwn(parsed, 'playbookLegacy'), false);
      }

      // 4. brain_cases audit rows (exactly 2 corrections: user Turn 4 + loop Turn 9)
      const allCases = listBrainCases(db, { limit: 50 });
      assert.equal(allCases.length, 2);
      assert.deepEqual(
        allCases.map((c) => c.sessionId).sort(),
        [loopSessionId, userSessionId].sort(),
      );

      // 5. brain_gate_log audit rows (10 total: 5 denied + 5 allowed across shell, Bash, PowerShell, pwsh, run_command)
      const allGateEvents = listBrainGateEvents(db, { limit: 50 });
      assert.equal(allGateEvents.length, 10);
      const blockedEvents = allGateEvents.filter((e) => e.blocked);
      const allowedEvents = allGateEvents.filter((e) => !e.blocked);
      assert.equal(blockedEvents.length, 5);
      assert.equal(allowedEvents.length, 5);
      assert.ok(blockedEvents.some(e => e.toolName === 'shell' && e.itemId === forcePushCheck.id));
      assert.ok(allowedEvents.some(e => e.toolName === 'shell'));

      assert.ok(
        blockedEvents.some(
          (e) => e.sessionId === userSessionId && e.toolName === 'Bash' && e.itemId === forcePushCheck.id,
        ),
      );
      assert.ok(
        blockedEvents.some(
          (e) => e.sessionId === loopSessionId && e.toolName === 'PowerShell' && e.itemId === forcePushCheck.id,
        ),
      );
      assert.ok(
        blockedEvents.some(
          (e) => e.sessionId === coordSessionId && e.toolName === 'pwsh' && e.itemId === noVerifyCheck.id,
        ),
      );
      assert.ok(
        blockedEvents.some(
          (e) => e.sessionId === userSessionId && e.toolName === 'run_command' && e.itemId === noVerifyCheck.id,
        ),
      );
      for (const allowed of allowedEvents) {
        assert.equal(allowed.itemId, null);
        assert.equal(allowed.reason, 'allowed');
      }

      // Sanity check turns persisted in user & loop sessions
      assert.ok(getTurns(db, userSessionId).length >= 5);
      assert.ok(getTurns(db, loopSessionId).length >= 5);
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
