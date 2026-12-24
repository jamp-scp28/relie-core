import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseCliArgs } from '../src/api/cli/args.mjs';
import { dispatchCommand, isReadOnlyCommand } from '../src/api/cli/commands.mjs';
import { runCli } from '../src/api/cli/index.mjs';
import { chooseRoute, recordAttempt } from '../src/app/adaptive-brain.mjs';
import { DEFAULT_SUPERVISOR_LIMITS } from '../src/app/agent-supervisor.mjs';
import { ADAPTIVE_CLI_RULE, buildTurnNote } from '../src/app/turn-note.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { createSession, getSession } from '../src/infra/db/sessions.mjs';
import { upsertUsageWindow } from '../src/infra/db/usage.mjs';
import { clearCooldowns, markEngineCooldown } from '../src/infra/quota-router.mjs';
import {
  DEFAULT_BUDGET_POLICY,
  DEFAULT_DELEGATION_POLICY,
  getConfigurableSettings,
  readAdaptiveSettings,
  readBudgetSettings,
  readDelegationSettings,
} from '../src/infra/settings.mjs';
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

function makeTempWorkspace(settings = null) {
  const dir = mkdtempSync(join(tmpdir(), 'relie-adaptive-cli-'));
  if (settings) {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings, null, 2));
  }
  return dir;
}

describe('settings: delegation, budget, and adaptive policy', () => {
  it('returns defaults preserving 5% reserve and 30-minute freshness', () => {
    const ws = makeTempWorkspace();
    try {
      assert.deepEqual(readDelegationSettings(ws), DEFAULT_DELEGATION_POLICY);
      assert.deepEqual(readBudgetSettings(ws), DEFAULT_BUDGET_POLICY);
      assert.equal(readBudgetSettings(ws).reserveThreshold, 0.05);
      assert.equal(readBudgetSettings(ws).staleQuotaMs, 30 * 60 * 1000);
      assert.deepEqual(readAdaptiveSettings(ws), {
        adaptiveEnabled: true,
        adaptiveStrictBudget: true,
      });

      const cfg = getConfigurableSettings(ws);
      assert.equal(cfg.budget.reserveThreshold, 0.05);
      assert.equal(cfg.budget.staleQuotaMs, 30 * 60 * 1000);
      assert.equal(cfg.delegation.maxDepth, 2);
      assert.equal(cfg.adaptiveEnabled, true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('reads custom delegation, budget, and adaptive overrides from settings.json', () => {
    const ws = makeTempWorkspace({
      delegation: {
        maxDepth: 4,
        maxConcurrentChildren: 5,
        maxTotalCostUsd: 12.5,
        allowedRoles: ['search', 'Review'],
        allowNestedEscalation: false,
      },
      budget: {
        maxCostUsd: 3.25,
        maxTokens: 250000,
        maxDurationMs: 60000,
        maxRetries: 4,
        reserveThreshold: 0.1,
        staleQuotaMs: 900000,
      },
      adaptive: {
        enabled: false,
        strictBudget: false,
      },
    });
    try {
      assert.deepEqual(readDelegationSettings(ws), {
        maxDepth: 4,
        maxConcurrentChildren: 5,
        maxTotalCostUsd: 12.5,
        allowedRoles: ['search', 'review'],
        allowNestedEscalation: false,
      });
      assert.deepEqual(readBudgetSettings(ws), {
        maxCostUsd: 3.25,
        maxTokens: 250000,
        maxDurationMs: 60000,
        maxRetries: 4,
        reserveThreshold: 0.1,
        staleQuotaMs: 900000,
      });
      assert.deepEqual(readAdaptiveSettings(ws), {
        adaptiveEnabled: false,
        adaptiveStrictBudget: false,
      });
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('args: parseCliArgs', () => {
  it('parses adaptive execution, delegation, usage, and learning flags', () => {
    const parsed = parseCliArgs([
      'delegate',
      '--role', 'review',
      '--effort', 'high',
      '--max-depth', '3',
      '--max-concurrency', '4',
      '--dedupe-key', 'rev-1',
      '--no-fallback',
      '--pin-engine',
      '--pin-model',
      '--json',
      'Check architecture',
    ]);
    assert.equal(parsed.values.role, 'review');
    assert.equal(parsed.values.effort, 'high');
    assert.equal(parsed.values['max-depth'], '3');
    assert.equal(parsed.values['max-concurrency'], '4');
    assert.equal(parsed.values['dedupe-key'], 'rev-1');
    assert.equal(parsed.values['no-fallback'], true);
    assert.equal(parsed.values['pin-engine'], true);
    assert.equal(parsed.values['pin-model'], true);
    assert.equal(parsed.values.json, true);
    assert.deepEqual(parsed.positionals, ['delegate', 'Check architecture']);
  });
});

describe('turn-note: adaptive CLI guidance and effective settings', () => {
  it('keeps default output empty and appends optional route receipt / effective settings / adaptive CLI', () => {
    assert.equal(buildTurnNote({ prompt: 'Hello' }), '');

    const note = buildTurnNote({
      prompt: 'Execute task',
      routeReceipt: { engine: 'claude', model: 'sonnet', effort: 'high', pool: 'default', fallbackUsed: true },
      effectiveSettings: {
        effort: 'high',
        budget: { maxCostUsd: 2.0 },
        delegation: { maxDepth: 2, maxConcurrentChildren: 3 },
      },
      includeAdaptiveCli: true,
    });
    assert.ok(note.includes('Effective route: engine=claude, model=sonnet, effort=high, pool=default, fallback=true'));
    assert.ok(note.includes('Effective execution settings:'));
    assert.ok(note.includes('effort: high'));
    assert.ok(note.includes('maxDepth=2, maxConcurrentChildren=3'));
    assert.ok(note.includes(ADAPTIVE_CLI_RULE));
  });
});

describe('isReadOnlyCommand for adaptive CLI', () => {
  it('classifies read vs write adaptive commands accurately', () => {
    assert.equal(isReadOnlyCommand(['usage'], {}), true);
    assert.equal(isReadOnlyCommand(['usage'], { refresh: true }), false);
    assert.equal(isReadOnlyCommand(['route', 'explain'], {}), true);
    assert.equal(isReadOnlyCommand(['reassign', 's1'], {}), false);
    assert.equal(isReadOnlyCommand(['session', 's1'], {}), true);
    assert.equal(isReadOnlyCommand(['session', 'effort', 's1', 'high'], {}), false);
    assert.equal(isReadOnlyCommand(['session', 'set', 's1'], {}), false);
    assert.equal(isReadOnlyCommand(['brain', 'explain'], {}), true);
    assert.equal(isReadOnlyCommand(['brain', 'adaptive-stats'], {}), true);
    assert.equal(isReadOnlyCommand(['brain', 'policy', 'show'], {}), true);
    assert.equal(isReadOnlyCommand(['brain', 'policy', 'set'], {}), false);
    assert.equal(isReadOnlyCommand(['brain', 'learning', 'status'], {}), true);
    assert.equal(isReadOnlyCommand(['brain', 'learning', 'off'], {}), false);
    assert.equal(isReadOnlyCommand(['brain', 'budget', 'show'], {}), true);
    assert.equal(isReadOnlyCommand(['brain', 'budget', 'set'], {}), false);
  });
});

describe('CLI usage, route, delegate, session effort, reassign, and brain controls', () => {
  it('reports JSON usage, blocked routes, cooldowns, and supports --refresh from local usage.json', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    const nowSec = Math.floor(Date.now() / 1000);
    clearCooldowns({ db });
    try {
      mkdirSync(join(ws, '.relie-core'), { recursive: true });
      writeFileSync(
        join(ws, '.relie-core', 'usage.json'),
        JSON.stringify({
          windows: [
            { engine: 'agy', pool: 'gemini', win: '5h', scope: 'subscription', remaining: 0, status: 'exhausted', resetsAt: nowSec + 1800, updatedAt: nowSec },
            { engine: 'agy', pool: 'claude', win: '5h', scope: 'subscription', remaining: 0.9, status: 'ok', updatedAt: nowSec },
            { engine: 'claude', pool: 'default', win: 'context', scope: 'context', remaining: 0.5, status: 'ok', updatedAt: nowSec },
          ],
        }),
      );
      markEngineCooldown('codex', { db, durationMs: 60000, reason: 'rate_limit', nowMs: nowSec * 1000 });

      const res = await invoke(db, ['usage', '--refresh', '--workspace', ws, '--json'], {
        env: { CODEX_HOME: ws, RELIE_AGY_BIN: join(ws, 'uninstalled-agy') },
      });
      assert.equal(res.code, 0);
      const data = JSON.parse(res.stdout);
      assert.equal(data.ok, true);
      assert.equal(data.reserveThreshold, 0.05);
      assert.equal(data.staleMs, 30 * 60 * 1000);
      assert.ok(data.refreshed && data.refreshed.windows === 3);
      assert.ok(data.blocked.some((b) => b.engine === 'agy' && b.pool === 'gemini' && b.reason === 'exhausted'));
      assert.equal(data.engines.agy.pools.claude.available, true);
      assert.ok(data.cooldowns.some((c) => c.engine === 'codex'));
    } finally {
      clearCooldowns({ db });
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('supports specialist delegation with receipts and blocks depth, role, concurrency, duplicate, effort, and quota exhaustion', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace({
      delegation: {
        maxDepth: 2,
        maxConcurrentChildren: 1,
        allowedRoles: ['search', 'plan', 'review'],
      },
    });
    const now = new Date().toISOString();
    const createdCalls = [];
    const api = {
      createSession: async (req) => {
        createdCalls.push(req);
        const id = `del-${createdCalls.length}`;
        createSession(db, {
          id,
          title: req.prompt,
          engine: req.engine,
          parentId: req.parentId ?? null,
          effort: req.effort ?? null,
          now,
        });
        db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?1").run(id);
        return { id, engine: req.engine, model: req.model ?? null, effort: req.effort ?? null };
      },
    };
    try {
      const goalId = addGoal(db, { project: 'relie', title: 'Delegation test', now });
      createSession(db, { id: 'parent-1', title: 'Parent', engine: 'claude', now });

      // Happy path via dispatchCommand with env
      const okRaw = await dispatchCommand(
        db,
        parseCliArgs([
          'delegate', '--role', 'search', '--goal', String(goalId), '--effort', 'medium',
          '--dedupe-key', 'k1', '--parent', 'parent-1', '--json', 'Find call sites',
        ]),
        { workspace: ws, api, env: { RELIE_DELEGATE_DEPTH: '0' } },
      );
      const okJson = JSON.parse(okRaw);
      assert.equal(okJson.ok, true);
      assert.equal(okJson.blocked, false);
      assert.equal(okJson.effective.role, 'search');
      assert.equal(okJson.effective.effort, 'medium');
      assert.equal(okJson.effective.depth, 1);
      assert.equal(okJson.delegationPolicy.maxDepth, 2);

      // Duplicate launch blocked
      const dupRaw = await dispatchCommand(
        db,
        parseCliArgs(['delegate', '--role', 'search', '--dedupe-key', 'k1', '--json', 'Find call sites again']),
        { workspace: ws, api, env: { RELIE_DELEGATE_DEPTH: '0' } },
      );
      const dupJson = JSON.parse(dupRaw);
      assert.equal(dupJson.ok, false);
      assert.equal(dupJson.blocked, true);
      assert.equal(dupJson.blockReason, 'duplicate_launch');

      // Concurrency limit blocked (parent-1 already has 1 running child)
      const concRaw = await dispatchCommand(
        db,
        parseCliArgs(['delegate', '--role', 'search', '--parent', 'parent-1', '--json', 'Another child']),
        { workspace: ws, api, env: { RELIE_DELEGATE_DEPTH: '0' } },
      );
      const concJson = JSON.parse(concRaw);
      assert.equal(concJson.ok, false);
      assert.equal(concJson.blocked, true);
      assert.equal(concJson.blockReason, 'concurrency_limit');

      // Depth limit blocked
      const depthRaw = await dispatchCommand(
        db,
        parseCliArgs(['delegate', '--role', 'search', '--json', 'Too deep']),
        { workspace: ws, api, env: { RELIE_DELEGATE_DEPTH: '2' } },
      );
      const depthJson = JSON.parse(depthRaw);
      assert.equal(depthJson.ok, false);
      assert.equal(depthJson.blocked, true);
      assert.equal(depthJson.blockReason, 'depth_limit');

      // Depth limit also enforced when env is passed via runCli
      const cliDepth = await invoke(
        db,
        ['delegate', '--role', 'search', '--json', 'Too deep via runCli'],
        { api, env: { RELIE_DELEGATE_DEPTH: '2' } },
      );
      assert.equal(cliDepth.code, 0);
      const cliDepthJson = JSON.parse(cliDepth.stdout);
      assert.equal(cliDepthJson.ok, false);
      assert.equal(cliDepthJson.blocked, true);
      assert.equal(cliDepthJson.blockReason, 'depth_limit');
      assert.equal(DEFAULT_SUPERVISOR_LIMITS.maxDepth, DEFAULT_DELEGATION_POLICY.maxDepth);

      // Disallowed role blocked
      const roleRaw = await dispatchCommand(
        db,
        parseCliArgs(['delegate', '--role', 'execute', '--json', 'Not allowed']),
        { workspace: ws, api, env: { RELIE_DELEGATE_DEPTH: '0' } },
      );
      const roleJson = JSON.parse(roleRaw);
      assert.equal(roleJson.ok, false);
      assert.equal(roleJson.blocked, true);
      assert.equal(roleJson.blockReason, 'role_not_allowed');

      // Unsupported effort blocked (deepseek only allows low/medium/high)
      const effRaw = await dispatchCommand(
        db,
        parseCliArgs(['delegate', '--role', 'search', '--engine', 'deepseek', '--effort', 'max', '--json', 'Bad effort']),
        { workspace: ws, api, env: { RELIE_DELEGATE_DEPTH: '0' } },
      );
      const effJson = JSON.parse(effRaw);
      assert.equal(effJson.ok, false);
      assert.equal(effJson.blocked, true);
      assert.equal(effJson.blockReason, 'unsupported_effort');

      // Quota exhaustion blocks launch
      const nowSec = Math.floor(Date.now() / 1000);
      upsertUsageWindow(db, {
        engine: 'claude', pool: 'default', win: '5h', scope: 'subscription', remaining: 0, status: 'exhausted', updatedAt: nowSec,
      });
      upsertUsageWindow(db, {
        engine: 'agy', pool: 'gemini', win: '5h', scope: 'subscription', remaining: 0, status: 'exhausted', updatedAt: nowSec,
      });
      upsertUsageWindow(db, {
        engine: 'agy', pool: 'claude', win: '5h', scope: 'subscription', remaining: 0, status: 'exhausted', updatedAt: nowSec,
      });
      const exhRaw = await dispatchCommand(
        db,
        parseCliArgs(['delegate', '--role', 'search', '--json', 'No quota left']),
        { workspace: ws, api, env: { RELIE_DELEGATE_DEPTH: '0' } },
      );
      const exhJson = JSON.parse(exhRaw);
      assert.equal(exhJson.ok, false);
      assert.equal(exhJson.blocked, true);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('configures next-turn effort and reassigns sessions and batch tasks with capability and quota checks', async () => {
    const db = createFixture();
    const now = new Date().toISOString();
    const nowSec = Math.floor(Date.now() / 1000);
    try {
      createSession(db, { id: 'sess-e', title: 'Effort test', engine: 'codex', now });
      const badEff = await invoke(db, ['session', 'effort', 'sess-e', 'max', '--json']);
      assert.equal(badEff.code, 0);
      const badEffJson = JSON.parse(badEff.stdout);
      assert.equal(badEffJson.blocked, true);
      assert.equal(badEffJson.blockReason, 'unsupported_effort');

      const goodEff = await invoke(db, ['session', 'effort', 'sess-e', 'xhigh', '--json']);
      assert.equal(goodEff.code, 0);
      const goodEffJson = JSON.parse(goodEff.stdout);
      assert.equal(goodEffJson.ok, true);
      assert.equal(goodEffJson.nextTurn, true);
      assert.equal(goodEffJson.effective.effort, 'xhigh');
      assert.equal(getSession(db, 'sess-e').effort, 'xhigh');

      // Exhaust claude so reassign without --override is blocked, and with --override succeeds with warning
      upsertUsageWindow(db, {
        engine: 'claude', pool: 'default', win: '5h', scope: 'subscription', remaining: 0, status: 'exhausted', updatedAt: nowSec,
      });
      const blockedReassign = await invoke(db, [
        'reassign', 'sess-e', '--engine', 'claude', '--no-fallback', '--json',
      ]);
      const blockedJson = JSON.parse(blockedReassign.stdout);
      assert.equal(blockedJson.blocked, true);

      const overrideReassign = await invoke(db, [
        'reassign', 'sess-e', '--engine', 'claude', '--effort', 'high', '--no-fallback', '--override', '--reason', 'manual test', '--json',
      ]);
      const overrideJson = JSON.parse(overrideReassign.stdout);
      assert.equal(overrideJson.ok, true);
      assert.equal(overrideJson.override, true);
      assert.equal(overrideJson.quotaWarning, true);
      assert.equal(overrideJson.effective.engine, 'claude');
      assert.equal(overrideJson.effective.effort, 'high');

      // Task reassignment
      db.prepare(
        `INSERT INTO batches (id, source_session_id, title, status, max_concurrency, created_at, updated_at)
         VALUES (1, 'sess-e', 'B', 'running', 2, ?1, ?1)`,
      ).run(now);
      db.prepare(
        `INSERT INTO batch_tasks (id, batch_id, ord, wave, title, prompt, engine, model, status, created_at, updated_at)
         VALUES (55, 1, 0, 1, 'T55', 'Do it', 'claude', 'sonnet', 'queued', ?1, ?1)`,
      ).run(now);
      const taskReassign = await invoke(db, [
        'reassign', '55', '--engine', 'codex', '--model', 'gpt-5', '--effort', 'high', '--json',
      ]);
      const taskJson = JSON.parse(taskReassign.stdout);
      assert.equal(taskJson.ok, true);
      assert.equal(taskJson.target, 'task');
      assert.equal(taskJson.effective.engine, 'codex');
      assert.equal(taskJson.effective.model, 'gpt-5');
    } finally {
      db.close();
    }
  });

  it('exposes route explanations, brain learning controls, budget policies, and adaptive stats in JSON', async () => {
    const db = createFixture();
    try {
      recordAttempt(db, {
        taskId: 't1',
        attemptId: 'a1',
        role: 'execute',
        difficulty: 'medium',
        engine: 'claude',
        model: 'sonnet',
        effort: 'medium',
        outcome: 'accepted',
        accepted: true,
        durationMs: 5000,
        costUsd: 0.25,
      });
      const storedDecision = chooseRoute(db, {
        task: { taskId: 't2', role: 'execute', difficulty: 'medium' },
        persist: true,
      });

      const explainStored = await invoke(db, ['brain', 'explain', storedDecision.decisionId, '--json']);
      assert.equal(explainStored.code, 0);
      const expJson = JSON.parse(explainStored.stdout);
      assert.equal(expJson.ok, true);
      assert.equal(expJson.decisionId, storedDecision.decisionId);
      assert.ok(expJson.text.length > 0);

      const routeRes = await invoke(db, ['route', 'explain', '--role', 'execute', '--difficulty', 'medium', '--json']);
      assert.equal(routeRes.code, 0);
      const routeJson = JSON.parse(routeRes.stdout);
      assert.equal(routeJson.ok, true);
      assert.ok(routeJson.explanation);

      const offRes = await invoke(db, ['brain', 'learning', 'off', '--json']);
      assert.equal(JSON.parse(offRes.stdout).enabled, false);

      const statusRes = await invoke(db, ['brain', 'learning', 'status', '--json']);
      assert.equal(JSON.parse(statusRes.stdout).enabled, false);

      const onRes = await invoke(db, ['brain', 'learning', 'on', '--json']);
      assert.equal(JSON.parse(onRes.stdout).enabled, true);

      const budgetSet = await invoke(db, [
        'brain', 'budget', 'set', '--max-cost', '1.5', '--max-tokens', '120000', '--max-retries', '3', '--strict-budget', '--json',
      ]);
      const bJson = JSON.parse(budgetSet.stdout);
      assert.equal(bJson.ok, true);
      assert.equal(bJson.budget.maxCostUsd, 1.5);
      assert.equal(bJson.budget.maxTokens, 120000);
      assert.equal(bJson.budget.maxRetries, 3);
      assert.equal(bJson.strictBudget, true);

      const policyRes = await invoke(db, [
        'brain', 'policy', 'set', '--policy-version', 'v2', '--weights', '{"acceptance":0.8,"efficiency":0.2}', '--json',
      ]);
      const pJson = JSON.parse(policyRes.stdout);
      assert.equal(pJson.ok, true);
      assert.equal(pJson.policy.policyVersion, 'v2');

      const statsRes = await invoke(db, ['brain', 'adaptive-stats', '--role', 'execute', '--json']);
      const sJson = JSON.parse(statsRes.stdout);
      assert.equal(sJson.ok, true);
      assert.equal(sJson.totalAttempts, 1);
      assert.ok(sJson.routes.length >= 1);
    } finally {
      db.close();
    }
  });
});
