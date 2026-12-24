import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { createAgentSupervisor } from '../src/app/agent-supervisor.mjs';
import { createAcpClient } from '../src/infra/acp-client.mjs';
import { listAttemptHistory } from '../src/infra/db/brain.mjs';
import { createBatchRecord, getBatch, insertBatchTask } from '../src/infra/db/batches.mjs';
import { getLatestCheckpoint } from '../src/infra/db/checkpoints.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import { listPersistedCooldowns, upsertUsageWindows } from '../src/infra/db/usage.mjs';
import { createRunner } from '../src/infra/runner.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeFakeAcpSpawn(responder) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      queueMicrotask(() => child.emit('close', 0));
      return true;
    };

    let buf = '';
    child.stdin.on('data', (chunk) => {
      buf += String(chunk);
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        responder(msg, (reply) => child.stdout.write(`${JSON.stringify(reply)}\n`), child, calls.length);
      }
    });

    calls.push({ cmd, args, opts, child });
    return child;
  };
  return { spawn, calls };
}

describe('adaptive-runtime: ACP client usage tracking', () => {
  it('tracks usage from session/update and session/prompt result and preserves context across resetUsage', async () => {
    const { spawn } = makeFakeAcpSpawn((msg, send) => {
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'u-1' } });
      } else if (msg.method === 'session/prompt') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'u-1',
            update: {
              sessionUpdate: 'usage',
              inputTokens: 1200,
              outputTokens: 300,
              contextTokens: 1500,
            },
          },
        });
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn', totalCostUsd: 0.042 },
        });
      }
    });

    const client = createAcpClient({ cmd: 'fake-acp', spawn });
    try {
      await client.initialize();
      const s = await client.newSession();
      assert.equal(client.getUsage(), null);
      await client.prompt({ sessionId: s.sessionId, prompt: 'hello' });
      const usage = client.getUsage();
      assert.deepEqual(usage, {
        inputTokens: 1200,
        outputTokens: 300,
        totalTokens: 1500,
        contextTokens: 1500,
        costUsd: 0.042,
      });

      client.resetUsage({ keepContext: true });
      assert.deepEqual(client.getUsage(), {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        contextTokens: 1500,
        costUsd: null,
      });
    } finally {
      client.close();
    }
  });
});

describe('adaptive-runtime: runner Brain/usage/checkpoint/receipt wiring', () => {
  it('applies next-turn effort receipts safely on warm ACP sessions and records Brain metrics', async () => {
    const db = createFixture();
    try {
      createSession(db, { id: 's-warm-1', title: 'Warm Effort', engine: 'claude' });
      const setOptions = [];
      const { spawn } = makeFakeAcpSpawn((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'acp-warm-1',
              configOptions: [
                { id: 'model', category: 'model', type: 'select' },
                { id: 'effort', category: 'effort', type: 'select' },
              ],
            },
          });
        } else if (msg.method === 'session/set_config_option') {
          setOptions.push({ configId: msg.params.configId, value: msg.params.value });
          send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
        } else if (msg.method === 'session/prompt') {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-warm-1',
              update: { sessionUpdate: 'usage', inputTokens: 800, outputTokens: 200 },
            },
          });
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn', totalCostUsd: 0.015 },
          });
        }
      });

      const runner = createRunner({
        db,
        spawn,
        env: { RELIE_CLAUDE_ACP_ENTRY: '/fake/claude-acp.mjs' },
      });

      const res1 = await runner.send('s-warm-1', 'first turn', {
        transport: 'acp',
        model: 'claude-sonnet-4',
        effort: 'low',
        role: 'coder',
        difficulty: 'medium',
        taskId: 't-100',
        attemptId: 'att-1',
      });
      assert.equal(res1.status, 'idle');
      assert.equal(res1.receipt.boundary, 'session_start');
      assert.equal(res1.receipt.requested.effort, 'low');
      assert.equal(res1.receipt.effective.effort, 'low');
      assert.equal(res1.usage.inputTokens, 800);
      assert.equal(res1.usage.outputTokens, 200);

      runner.setNextTurnOptions('s-warm-1', { effort: 'high' });
      const res2 = await runner.send('s-warm-1', 'second turn', {
        transport: 'acp',
        model: 'claude-sonnet-4',
        role: 'coder',
        difficulty: 'medium',
        taskId: 't-100',
        attemptId: 'att-2',
      });
      assert.equal(res2.status, 'idle');
      assert.equal(res2.receipt.boundary, 'next_turn');
      assert.equal(res2.receipt.requested.effort, 'high');
      assert.equal(res2.receipt.effective.effort, 'high');
      assert.deepEqual(setOptions, [
        { configId: 'model', value: 'claude-sonnet-4' },
        { configId: 'effort', value: 'low' },
        { configId: 'effort', value: 'high' },
      ]);

      const history = listAttemptHistory(db, { withRouteOnly: true, order: 'asc' });
      assert.equal(history.length, 2);
      assert.equal(history[0].attemptId, 'att-1');
      assert.equal(history[0].effort, 'low');
      assert.equal(history[1].attemptId, 'att-2');
      assert.equal(history[1].effort, 'high');
      assert.equal(history[1].inputTokens, 800);
      assert.equal(history[1].outputTokens, 200);
      assert.equal(history[1].costUsd, 0.015);
      runner.shutdown();
    } finally {
      db.close();
    }
  });

  it('warns instead of crashing when ACP configOptions omit effort', async () => {
    const db = createFixture();
    try {
      createSession(db, { id: 's-no-effort', title: 'No Effort', engine: 'agy' });
      const { spawn } = makeFakeAcpSpawn((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'agy-no-effort',
              configOptions: [{ id: 'model', category: 'model', type: 'select' }],
            },
          });
        } else if (msg.method === 'session/set_config_option') {
          send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
        } else if (msg.method === 'session/prompt') {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });

      const runner = createRunner({ db, spawn, env: {} });
      const res = await runner.send('s-no-effort', 'hello', {
        transport: 'acp',
        model: 'gemini-3-flash',
        effort: 'high',
      });
      assert.equal(res.status, 'idle');
      assert.equal(res.receipt.requested.effort, 'high');
      assert.equal(res.receipt.effective.effort, null);
      assert.ok(res.receipt.warnings.length > 0);
      runner.shutdown();
    } finally {
      db.close();
    }
  });

  it('persists cooldown and checkpoint when ACP turn hits quota/rate-limit error', async () => {
    const db = createFixture();
    try {
      const batchId = createBatchRecord(db, { title: 'Quota batch', repoRoot: '/tmp/repo', baseBranch: 'main' });
      insertBatchTask(db, { batchId, wave: 1, title: 'Quota task', prompt: 'Do quota task', engine: 'agy', model: 'gemini-3-flash' });
      const taskId = getBatch(db, batchId).tasks[0].id;
      createSession(db, { id: 's-rl-1', title: 'Rate Limited', engine: 'agy' });

      const { spawn } = makeFakeAcpSpawn((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-rl-1' } });
        } else if (msg.method === 'session/prompt') {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: '429 quota exceeded' } });
        }
      });

      const hookCalls = [];
      const runner = createRunner({ db, spawn, env: {} });
      const res = await runner.send('s-rl-1', 'do work', {
        transport: 'acp',
        batchId,
        taskId,
        pool: 'gemini',
        onContextCheckpoint: (info) => hookCalls.push(info),
      });

      assert.equal(res.status, 'error');
      assert.equal(hookCalls.length, 1);
      assert.equal(hookCalls[0].reason, 'quota_exhausted');

      const cooldowns = listPersistedCooldowns(db);
      assert.ok(cooldowns.some((c) => c.engine === 'agy' && c.pool === 'gemini'));

      const cp = getLatestCheckpoint(db, { batchId, taskId });
      assert.ok(cp);
      assert.equal(cp.reason, 'quota_exhausted');
      runner.shutdown();
    } finally {
      db.close();
    }
  });
});

describe('adaptive-runtime: agent supervisor', () => {
  it('enforces nesting depth, concurrency, permissions, budgets, dedupe, cascading stop, checkpoints, and effort receipts', () => {
    const db = createFixture();
    try {
      const stoppedEvents = [];
      const sup = createAgentSupervisor({
        db,
        limits: { maxDepth: 2, maxConcurrency: 3, maxChildrenPerParent: 2, maxTotalCostUsd: 1.0 },
        onStop: (agent) => stoppedEvents.push(agent.id),
      });

      const root = sup.registerAgent({
        role: 'coordinator',
        prompt: 'Ship feature X',
        engine: 'claude',
        model: 'claude-sonnet-4',
        effort: 'medium',
        permissionMode: 'acceptEdits',
        allowedTools: ['read_file', 'edit_file', 'run_command'],
        dirs: ['/repo/src'],
        budget: { maxCostUsd: 0.5 },
      });
      assert.equal(root.launched, true);
      assert.equal(root.duplicate, false);

      // Deduplication returns active existing agent
      const dup = sup.registerAgent({
        role: 'coordinator',
        prompt: 'Ship feature X',
        engine: 'claude',
        model: 'claude-sonnet-4',
        effort: 'medium',
      });
      assert.equal(dup.duplicate, true);
      assert.equal(dup.agent.id, root.agent.id);

      // Permission escalation blocked (mode)
      assert.throws(
        () => sup.registerAgent({
          parentId: root.agent.id,
          role: 'coder',
          prompt: 'escalate mode',
          permissionMode: 'bypassPermissions',
        }),
        (err) => err.code === 'PERMISSION_ESCALATION',
      );

      // Permission escalation blocked (tool)
      assert.throws(
        () => sup.registerAgent({
          parentId: root.agent.id,
          role: 'coder',
          prompt: 'escalate tool',
          allowedTools: ['read_file', 'delete_database'],
        }),
        (err) => err.code === 'PERMISSION_ESCALATION',
      );

      // Permission escalation blocked (dir)
      assert.throws(
        () => sup.registerAgent({
          parentId: root.agent.id,
          role: 'coder',
          prompt: 'escalate dir',
          dirs: ['/etc'],
        }),
        (err) => err.code === 'PERMISSION_ESCALATION',
      );

      const child = sup.registerAgent({
        parentId: root.agent.id,
        role: 'coder',
        prompt: 'Implement module A',
        permissionMode: 'acceptEdits',
        allowedTools: ['read_file', 'edit_file'],
        dirs: ['/repo/src/a'],
      });
      const grandchild = sup.registerAgent({
        parentId: child.agent.id,
        role: 'reviewer',
        prompt: 'Review module A',
        permissionMode: 'plan',
        allowedTools: ['read_file'],
      });

      // Depth limit blocked
      assert.throws(
        () => sup.registerAgent({
          parentId: grandchild.agent.id,
          role: 'helper',
          prompt: 'Too deep',
          permissionMode: 'plan',
          allowedTools: ['read_file'],
        }),
        (err) => err.code === 'MAX_DEPTH_EXCEEDED',
      );

      // Concurrency limit blocked
      assert.throws(
        () => sup.registerAgent({
          parentId: root.agent.id,
          role: 'tester',
          prompt: 'Fourth concurrent agent',
          permissionMode: 'plan',
          allowedTools: ['read_file'],
        }),
        (err) => err.code === 'MAX_CONCURRENCY_EXCEEDED',
      );

      // Budget tracking & receipt
      const usageRes = sup.recordUsage(child.agent.id, { inputTokens: 1000, outputTokens: 500, costUsd: 0.6 });
      assert.equal(usageRes.budgetExceeded, true);
      assert.ok(usageRes.exceeded.includes('tree_cost'));

      // Next-turn effort receipt
      sup.scheduleNextTurnEffort(child.agent.id, { effort: 'high', reason: 'test failure' });
      const receipt = sup.consumeNextTurnEffort(child.agent.id, { effectiveEffort: 'high', applied: true });
      assert.equal(receipt.boundary, 'next_turn');
      assert.equal(receipt.requested.effort, 'high');
      assert.equal(receipt.effective.effort, 'high');
      assert.equal(receipt.changed, true);

      // Bounded context checkpoint
      const cp = sup.checkpointAgent(child.agent.id, {
        summary: 'Halfway done',
        history: Array.from({ length: 40 }, (_, i) => ({ role: 'user', text: `msg ${i}` })),
        limits: { maxEntries: 5, maxTotalChars: 200, maxEntryChars: 50 },
      });
      assert.ok(cp.history.length <= 5);

      // Cascading stop cancels grandchild, child, and root
      const stopped = sup.stopAgent(root.agent.id, { reason: 'user_cancel' });
      assert.equal(stopped.count, 3);
      assert.deepEqual(stoppedEvents, [grandchild.agent.id, child.agent.id, root.agent.id]);
      assert.equal(sup.getAgent(grandchild.agent.id).status, 'cancelled');
      assert.equal(sup.getAgent(child.agent.id).status, 'cancelled');
      assert.equal(sup.getAgent(root.agent.id).status, 'cancelled');
    } finally {
      db.close();
    }
  });
});

describe('adaptive-runtime: standalone API multi-pool limits and services', () => {
  it('returns all pools and separates subscription vs context windows regardless of insertion order', async () => {
    const db = createFixture();
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      upsertUsageWindows(db, [
        {
          engine: 'agy',
          accountId: 'default',
          pool: 'gemini',
          win: '5h',
          scope: 'subscription',
          remaining: 0,
          status: 'exhausted',
          models: ['gemini-3-flash'],
          updatedAt: nowSec,
        },
        {
          engine: 'agy',
          accountId: 'default',
          pool: 'claude',
          win: '5h',
          scope: 'subscription',
          remaining: 1.0,
          status: 'ok',
          models: ['claude-sonnet-4'],
          updatedAt: nowSec,
        },
        {
          engine: 'agy',
          accountId: 'default',
          pool: 'claude',
          win: 'context',
          scope: 'context',
          remaining: 0.4,
          status: 'ok',
          updatedAt: nowSec,
        },
      ]);

      const api = createStandaloneApi({ db });
      const limits = await api.limits();
      assert.ok(limits.agy);
      assert.ok(limits.agy.pools.gemini);
      assert.ok(limits.agy.pools.claude);
      assert.equal(limits.agy.pools.gemini[0].remaining, 0);
      assert.equal(limits.agy.pools.claude[0].remaining, 1.0);
      assert.equal(limits.agy.subscription.length, 2);
      assert.equal(limits.agy.context.length, 1);
      assert.equal(limits.agy.context[0].remaining, 0.4);

      const policy = await api.adaptivePolicy({ enabled: true });
      assert.equal(policy.enabled, true);
      const decision = await api.chooseRoute({ task: { role: 'coder', difficulty: 'medium', title: 'fix bug' } });
      assert.ok(decision.decisionId);
      const explained = await api.explainDecision(decision.decisionId);
      assert.equal(explained.decisionId, decision.decisionId);
      assert.ok(api.supervisor);
    } finally {
      db.close();
    }
  });
});
