import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  attributeReviewEvidence,
  escalateEffort,
  escalateTaskRoute,
  handleTaskFailure,
  selectLaunchRoute,
} from '../src/app/adaptive-scheduler.mjs';
import { getAdaptivePolicy, recordAttempt, setAdaptivePolicy } from '../src/app/adaptive-brain.mjs';
import { runWorker } from '../src/app/worker.mjs';
import { evaluateAcceptanceEvidence, evidencePasses } from '../src/domain/batch-acceptance.mjs';
import { createBatchRunner } from '../src/infra/batch-runner.mjs';
import { getBatch, insertBatchTask } from '../src/infra/db/batches.mjs';
import { listAttemptHistory } from '../src/infra/db/brain.mjs';
import { upsertUsageWindow } from '../src/infra/db/usage.mjs';
import { clearCooldowns, markEngineCooldown } from '../src/infra/quota-router.mjs';
import { addTurn, createSession, getSession } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

const ORIGIN = 'sess-origin';

async function waitFor(fn, ms = 5000) {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeDb() {
  clearCooldowns();
  const db = createFixture();
  db.prepare(
    "INSERT INTO goals (id, project, title, status, created_at) VALUES (1, 'core', 'Adaptive', 'open', '2026-01-01T00:00:00.000Z')",
  ).run();
  createSession(db, { id: ORIGIN, title: 'Origin', engine: 'claude', goalId: 1 });
  return db;
}

describe('evaluateAcceptanceEvidence & evidencePasses', () => {
  const snapshot = {
    requirements: ['[R1]'],
    checks: [
      { id: '[T1]', title: 'Task A', refs: ['[R1]'] },
      { id: '[T2]', title: 'Task B', refs: ['[R1]'] },
    ],
  };

  it('passes when all requirements and checks have valid PASS lines', () => {
    const summary = [
      '[R1] PASS - Verified by unit tests and output checks',
      '[T1] PASS - Implemented A and all assertions pass',
      '[T2] PASS - Implemented B and all assertions pass',
      'RESULT: APPROVE',
    ].join('\n');
    assert.equal(evidencePasses(snapshot, summary), true);
    const ev = evaluateAcceptanceEvidence(snapshot, summary);
    assert.equal(ev.pass, true);
    assert.equal(ev.overallVerdict, 'pass');
    assert.equal(ev.checks[0].status, 'pass');
    assert.equal(ev.checks[1].status, 'pass');
    assert.deepEqual(ev.failingIds, []);
  });

  it('reports per-task pass/fail so learning attributes outcomes individually', () => {
    const summary = [
      '[R1] FAIL - Task B missing edge case',
      '[T1] PASS - Implemented A and all assertions pass',
      '[T2] FAIL - Missing null guard in B',
      'RESULT: NEEDS_FIX',
    ].join('\n');
    assert.equal(evidencePasses(snapshot, summary), false);
    const ev = evaluateAcceptanceEvidence(snapshot, summary);
    assert.equal(ev.pass, false);
    assert.equal(ev.overallVerdict, 'needs_fix');
    assert.equal(ev.checks.find((c) => c.id === '[T1]').status, 'pass');
    assert.equal(ev.checks.find((c) => c.id === '[T2]').status, 'fail');
    assert.ok(ev.failingIds.includes('[T2]'));
    assert.ok(!ev.failingIds.includes('[T1]'));
  });
});

describe('selectLaunchRoute', () => {
  it('learns from historical outcomes and shifts route preference', () => {
    const db = makeDb();
    try {
      setAdaptivePolicy(db, { enabled: true });
      const nowMs = Date.parse('2026-06-01T12:00:00.000Z');
      const base = nowMs - 10_000;

      // Seed strong acceptance for claude:sonnet:medium, rejections for agy:gemini-4-neon-medium
      for (let i = 0; i < 6; i += 1) {
        recordAttempt(db, {
          sessionId: ORIGIN,
          taskId: `hist-s-${i}`,
          attemptId: `att-hist-s-${i}`,
          role: 'implement',
          difficulty: 'medium',
          engine: 'claude',
          model: 'sonnet',
          effort: 'medium',
          outcome: 'accepted',
          accepted: true,
          durationMs: 1000,
          createdAt: new Date(base + i * 100).toISOString(),
        });
        recordAttempt(db, {
          sessionId: ORIGIN,
          taskId: `hist-g-${i}`,
          attemptId: `att-hist-g-${i}`,
          role: 'implement',
          difficulty: 'medium',
          engine: 'agy',
          model: 'gemini-4-neon-medium',
          effort: 'medium',
          pool: 'gemini',
          outcome: 'rejected',
          accepted: false,
          durationMs: 1000,
          createdAt: new Date(base + i * 100).toISOString(),
        });
      }

      const route1 = selectLaunchRoute(db, {
        task: { role: 'implement', difficulty: 'medium', title: 'Implement feature' },
        nowMs,
      });
      assert.equal(route1.adaptiveEnabled, true);
      assert.equal(route1.launchWorker, true);
      assert.equal(route1.engine, 'claude');
      assert.equal(route1.model, 'sonnet');
      assert.ok(route1.decisionId);
    } finally {
      clearCooldowns();
      db.close();
    }
  });

  it('preserves quota-router behavior when adaptive routing is disabled', () => {
    const db = makeDb();
    try {
      setAdaptivePolicy(db, { enabled: false });
      assert.equal(getAdaptivePolicy(db).enabled, false);
      const route = selectLaunchRoute(db, {
        task: { role: 'execute', engine: 'claude', model: 'sonnet' },
        nowMs: Date.parse('2026-06-01T12:00:00.000Z'),
      });
      assert.equal(route.adaptiveEnabled, false);
      assert.equal(route.decisionId, null);
      assert.equal(route.engine, 'claude');
      assert.equal(route.model, 'sonnet');
      assert.equal(route.launchWorker, true);
    } finally {
      clearCooldowns();
      db.close();
    }
  });

  it('launches zero workers when all eligible routes are exhausted', () => {
    const db = makeDb();
    try {
      const nowSec = Math.floor(Date.parse('2026-06-01T12:00:00.000Z') / 1000);
      const resetAt = nowSec + 1800;
      upsertUsageWindow(db, {
        engine: 'claude',
        pool: 'default',
        win: '5h',
        remaining: 0,
        status: 'exhausted',
        resetsAt: resetAt,
        updatedAt: nowSec,
      });
      upsertUsageWindow(db, {
        engine: 'agy',
        pool: 'gemini',
        win: '5h',
        remaining: 0,
        status: 'exhausted',
        resetsAt: resetAt + 60,
        updatedAt: nowSec,
      });
      upsertUsageWindow(db, {
        engine: 'agy',
        pool: 'claude',
        win: '5h',
        remaining: 0,
        status: 'exhausted',
        resetsAt: resetAt + 120,
        updatedAt: nowSec,
      });

      const route = selectLaunchRoute(db, {
        task: { role: 'implement', difficulty: 'medium' },
        nowMs: nowSec * 1000,
      });
      assert.equal(route.launchWorker, false);
      assert.equal(route.waiting, true);
      assert.equal(route.status, 'waiting');
      assert.equal(route.nextResetAt, resetAt);
    } finally {
      clearCooldowns();
      db.close();
    }
  });

  it('honors enginePin and modelPin', () => {
    const db = makeDb();
    try {
      const route = selectLaunchRoute(db, {
        task: {
          role: 'implement',
          engine: 'agy',
          model: 'gemini-4-hydrogen-medium',
          enginePin: true,
          modelPin: true,
          allowFallback: false,
        },
        nowMs: Date.parse('2026-06-01T12:00:00.000Z'),
      });
      assert.equal(route.engine, 'agy');
      assert.equal(route.model, 'gemini-4-hydrogen-medium');
      assert.equal(route.launchWorker, true);
    } finally {
      clearCooldowns();
      db.close();
    }
  });
});

describe('escalateEffort & escalateTaskRoute & handleTaskFailure', () => {
  it('steps reasoning effort up within engine bounds', () => {
    assert.deepEqual(escalateEffort('low', 'claude'), { effort: 'medium', escalated: true });
    assert.deepEqual(escalateEffort('high', 'claude'), { effort: 'xhigh', escalated: true });
    assert.deepEqual(escalateEffort('xhigh', 'codex'), { effort: 'xhigh', escalated: false });
    assert.deepEqual(escalateEffort('max', 'claude'), { effort: 'max', escalated: false });
  });

  it('escalates effort on verification failure when retry budget allows', () => {
    const db = makeDb();
    try {
      const res = escalateTaskRoute(db, {
        task: { engine: 'claude', model: 'sonnet', effort: 'low' },
        nowSec: Math.floor(Date.parse('2026-06-01T12:00:00.000Z') / 1000),
      });
      assert.equal(res.escalated, true);
      assert.equal(res.effort, 'medium');
      assert.equal(res.engine, 'claude');
    } finally {
      clearCooldowns();
      db.close();
    }
  });

  it('switches route on provider error when another authorized route is available', () => {
    const db = makeDb();
    try {
      const br = createBatchRunner({ db, runner: { send: async () => ({ status: 'idle' }), stop: () => true } });
      const bRow = db
        .prepare("INSERT INTO batches (goal_id, source_session_id, title, status, created_at, updated_at) VALUES (1, ?1, 'B', 'running', 'now', 'now')")
        .run(ORIGIN);
      const batchId = Number(bRow.lastInsertRowid);
      insertBatchTask(db, { batchId, title: 'T1', prompt: 'do work', engine: 'claude', model: 'sonnet' });
      const batch = getBatch(db, batchId);
      const task = batch.tasks[0];

      const action = handleTaskFailure(db, {
        batch,
        task,
        error: 'API Error: 429 rate_limit_error',
        nowMs: Date.parse('2026-06-01T12:00:00.000Z'),
      });
      assert.equal(action.action, 'switch_route');
      assert.equal(action.route.engine, 'agy');
      assert.ok(action.checkpoint?.id);
      assert.ok(br);
    } finally {
      clearCooldowns();
      db.close();
    }
  });

  it('schedules wait_reset when provider error exhausts all eligible routes', () => {
    const db = makeDb();
    try {
      const nowMs = Date.parse('2026-06-01T12:00:00.000Z');
      const nowSec = Math.floor(nowMs / 1000);
      markEngineCooldown('claude', { db, durationMs: 600_000, nowMs });
      markEngineCooldown('agy', { db, pool: 'gemini', durationMs: 600_000, nowMs });
      markEngineCooldown('agy', { db, pool: 'claude', durationMs: 600_000, nowMs });

      const bRow = db
        .prepare("INSERT INTO batches (goal_id, source_session_id, title, status, created_at, updated_at) VALUES (1, ?1, 'B', 'running', 'now', 'now')")
        .run(ORIGIN);
      const batchId = Number(bRow.lastInsertRowid);
      insertBatchTask(db, { batchId, title: 'T1', prompt: 'do work', engine: 'claude', model: 'sonnet' });
      const batch = getBatch(db, batchId);
      const task = batch.tasks[0];

      const action = handleTaskFailure(db, {
        batch,
        task,
        error: 'API Error: 429 rate_limit_error',
        nowMs,
      });
      assert.equal(action.action, 'wait_reset');
      assert.ok(action.resetAt > nowMs);
      assert.equal(action.checkpoint.status, 'waiting_reset');
    } finally {
      clearCooldowns();
      db.close();
    }
  });
});

describe('batch-runner adaptive integration', () => {
  it('escalates a failed task without wasting resolver rounds and completes', async () => {
    const db = makeDb();
    try {
      let attempts = 0;
      const runner = {
        send: async (sessionId, prompt) => {
          if (sessionId === ORIGIN) return { status: 'idle', code: 0, stopped: false };
          if (prompt.includes('FLAKY')) {
            attempts += 1;
            if (attempts === 1) {
              addTurn(db, { session: sessionId, role: 'assistant', text: 'npm test failed: 1 failing' });
              return { status: 'error', code: 1, stopped: false };
            }
          }
          return { status: 'idle', code: 0, stopped: false };
        },
        stop: () => true,
      };
      const br = createBatchRunner({ db, runner, workspace: null, adaptive: true, maxTaskRetries: 1 });
      const { id } = await br.startBatch({
        title: 'Escalate',
        goalId: 1,
        sourceSessionId: ORIGIN,
        autonomy: 'auto',
        tasks: [{ title: 'Work', prompt: 'FLAKY task', wave: 1, engine: 'claude', model: 'sonnet' }],
      });

      await waitFor(() => getBatch(db, id).status === 'merged');
      const batch = getBatch(db, id);
      assert.equal(attempts, 2);
      assert.equal(batch.tasks.filter((t) => t.title.startsWith('[Resolve & Unblock]')).length, 0);
    } finally {
      clearCooldowns();
      db.close();
    }
  });

  it('launches zero workers on exhausted routes, waits for reset, and resumes cleanly', async () => {
    const db = makeDb();
    try {
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const resetSec = nowSec + 120;
      upsertUsageWindow(db, {
        engine: 'claude',
        pool: 'default',
        win: '5h',
        remaining: 0,
        status: 'exhausted',
        resetsAt: resetSec,
        updatedAt: nowSec,
      });
      upsertUsageWindow(db, {
        engine: 'agy',
        pool: 'gemini',
        win: '5h',
        remaining: 0,
        status: 'exhausted',
        resetsAt: resetSec,
        updatedAt: nowSec,
      });
      upsertUsageWindow(db, {
        engine: 'agy',
        pool: 'claude',
        win: '5h',
        remaining: 0,
        status: 'exhausted',
        resetsAt: resetSec,
        updatedAt: nowSec,
      });

      const launched = [];
      const runner = {
        send: async (sessionId, prompt) => {
          if (sessionId !== ORIGIN) launched.push({ sessionId, prompt });
          return { status: 'idle', code: 0, stopped: false };
        },
        stop: () => true,
      };
      const br = createBatchRunner({
        db,
        runner,
        workspace: null,
        adaptive: true,
        nowFn: () => new Date(nowMs).toISOString(),
      });
      const { id } = await br.startBatch({
        title: 'Exhausted',
        goalId: 1,
        sourceSessionId: ORIGIN,
        tasks: [{ title: 'T1', prompt: 'do work', wave: 1, engine: 'claude', model: 'sonnet' }],
      });

      await new Promise((r) => setTimeout(r, 40));
      assert.equal(launched.length, 0);
      assert.equal(getBatch(db, id).status, 'waiting_reset');
      assert.equal(getBatch(db, id).tasks[0].status, 'waiting_reset');

      // Advance past reset time and restore quota -> resumeWaitingTasks launches it.
      const afterResetMs = (resetSec + 10) * 1000;
      const afterResetSec = Math.floor(afterResetMs / 1000);
      upsertUsageWindow(db, {
        engine: 'claude',
        pool: 'default',
        win: '5h',
        remaining: 1,
        status: 'ok',
        resetsAt: afterResetSec + 3600,
        updatedAt: afterResetSec,
      });
      const brAfter = createBatchRunner({
        db,
        runner,
        workspace: null,
        adaptive: true,
        nowFn: () => new Date(afterResetMs).toISOString(),
      });
      const resumed = brAfter.resumeWaitingTasks(afterResetMs);
      assert.equal(resumed.claimed.length, 1);
      assert.deepEqual(resumed.resumedBatches, [id]);

      await waitFor(() => getBatch(db, id).status === 'completed');
      assert.equal(launched.length, 1);
    } finally {
      clearCooldowns();
      db.close();
    }
  });

  it('recovers a single failed task while an unaffected peer keeps running', async () => {
    const db = makeDb();
    try {
      let releasePeer;
      const peerGate = new Promise((r) => {
        releasePeer = r;
      });
      let failAOnce = true;

      const runner = {
        send: async (sessionId, prompt) => {
          if (sessionId === ORIGIN) return { status: 'idle', code: 0, stopped: false };
          if (prompt.includes('TASK_A') && failAOnce) {
            failAOnce = false;
            return { status: 'error', code: 1, stopped: false };
          }
          if (prompt.includes('TASK_B')) {
            await peerGate;
          }
          return { status: 'idle', code: 0, stopped: false };
        },
        stop: () => true,
      };
      const br = createBatchRunner({ db, runner, workspace: null, adaptive: false });
      const { id } = await br.startBatch({
        title: 'Peers',
        goalId: 1,
        sourceSessionId: ORIGIN,
        maxConcurrency: 2,
        tasks: [
          { title: 'A', prompt: 'TASK_A', wave: 1, engine: 'claude' },
          { title: 'B', prompt: 'TASK_B', wave: 1, engine: 'claude' },
        ],
      });

      await waitFor(() => getBatch(db, id).tasks.find((t) => t.title === 'A')?.status === 'failed');
      const taskA = getBatch(db, id).tasks.find((t) => t.title === 'A');
      const taskB = getBatch(db, id).tasks.find((t) => t.title === 'B');
      assert.equal(taskB.status, 'running');

      // Default retryTasks still refuses when a peer is running
      await assert.rejects(() => br.retryTasks(id, { taskIds: [taskA.id] }), /currently running/);

      // allowRunningPeers recovers just task A without disturbing peer B
      const res = await br.retryTasks(id, { taskIds: [taskA.id], allowRunningPeers: true, engine: 'claude', effort: 'high' });
      assert.deepEqual(res.retried, [taskA.id]);
      await waitFor(() => getBatch(db, id).tasks.find((t) => t.title === 'A')?.status === 'done');
      assert.equal(getBatch(db, id).tasks.find((t) => t.title === 'B')?.status, 'running');

      releasePeer();
      await waitFor(() => getBatch(db, id).status === 'completed');
    } finally {
      clearCooldowns();
      db.close();
    }
  });

  it('attributes acceptance review outcomes per task to brain_turn_metrics', async () => {
    const db = makeDb();
    try {
      const runner = {
        send: async (sessionId, prompt) => {
          if (sessionId === ORIGIN) return { status: 'idle', code: 0, stopped: false };
          if (prompt.startsWith('Review batch #')) {
            addTurn(db, {
              session: sessionId,
              role: 'assistant',
              text: [
                '[R1] FAIL - T2 missing validation',
                '[T1] PASS - Task one verified cleanly with unit test',
                '[T2] FAIL - Task two missed required check',
                'RESULT: NEEDS_FIX',
              ].join('\n'),
            });
          }
          return { status: 'idle', code: 0, stopped: false };
        },
        stop: () => true,
      };
      const br = createBatchRunner({ db, runner, workspace: null, adaptive: true });
      const { id } = await br.startBatch({
        title: 'ReviewLearn',
        goalId: 1,
        sourceSessionId: ORIGIN,
        tasks: [
          { title: 'T1', prompt: 'do t1', wave: 1, engine: 'claude', model: 'sonnet' },
          { title: 'T2', prompt: 'do t2', wave: 1, engine: 'agy', model: 'gemini-4-neon-medium' },
        ],
      });
      await waitFor(() => getBatch(db, id).status === 'completed');

      const batch = getBatch(db, id);
      const snapshot = {
        requirements: ['[R1]'],
        checks: [
          { id: '[T1]', title: 'T1', refs: ['[R1]'] },
          { id: '[T2]', title: 'T2', refs: ['[R1]'] },
        ],
      };
      const attr = attributeReviewEvidence(db, {
        batch,
        review: { id: 99 },
        snapshot,
        summary: [
          '[R1] FAIL - T2 missing validation',
          '[T1] PASS - Task one verified cleanly with unit test',
          '[T2] FAIL - Task two missed required check',
          'RESULT: NEEDS_FIX',
        ].join('\n'),
      });
      assert.equal(attr.attributed.length, 2, `Expected 2 attributed, tasks=${JSON.stringify(batch.tasks.map((t) => ({ id: t.id, title: t.title, sessionId: t.sessionId, status: t.status })))} attr=${JSON.stringify(attr)}`);
      const t1 = batch.tasks.find((t) => t.title === 'T1');
      const t2 = batch.tasks.find((t) => t.title === 'T2');
      const h1 = listAttemptHistory(db, { taskId: String(t1.id), limit: 1 });
      const h2 = listAttemptHistory(db, { taskId: String(t2.id), limit: 1 });
      assert.equal(h1[0].outcome, 'accepted');
      assert.equal(h1[0].accepted, true);
      assert.equal(h2[0].outcome, 'rejected');
      assert.equal(h2[0].accepted, false);

      // Verify startReview calls runner and records session
      const rev = await br.startReview(id, { wait: true });
      assert.equal(rev.review.verdict, 'needs_fix');
      assert.ok(getSession(db, rev.review.sessionId));
    } finally {
      clearCooldowns();
      db.close();
    }
  });
});

describe('runWorker reset recovery integration', () => {
  it('claims due waiting_reset checkpoints and requeues tasks on tick', async () => {
    const db = makeDb();
    try {
      const nowMs = Date.parse('2026-06-01T12:00:00.000Z');
      const bRow = db
        .prepare("INSERT INTO batches (goal_id, source_session_id, title, status, created_at, updated_at) VALUES (1, ?1, 'ResetBatch', 'waiting_reset', 'now', 'now')")
        .run(ORIGIN);
      const batchId = Number(bRow.lastInsertRowid);
      insertBatchTask(db, { batchId, title: 'Waiter', prompt: 'resume me', engine: 'claude' });
      const taskId = getBatch(db, batchId).tasks[0].id;
      db.prepare("UPDATE batch_tasks SET status = 'waiting_reset' WHERE id = ?1").run(taskId);

      // Checkpoint with reset timer already elapsed
      const { checkpointTask, scheduleReset } = await import('../src/app/recovery.mjs');
      const cp = checkpointTask(db, {
        batchId,
        taskId,
        reason: 'waiting_reset',
        resetAt: nowMs - 1000,
        nowMs: nowMs - 5000,
      });
      scheduleReset(db, cp.checkpoint.id, { resetAt: nowMs - 1000, nowMs: nowMs - 5000 });

      const logs = [];
      const out = await runWorker({
        db,
        once: true,
        now: () => nowMs,
        stdout: { write: (s) => logs.push(s) },
        createApiImpl: () => ({ reachable: async () => false }),
        createStandaloneApiImpl: () => ({
          whenIdle: async () => {},
          shutdown: () => {},
        }),
      });
      assert.equal(out.acquired, true);
      const updated = getBatch(db, batchId);
      assert.equal(updated.status, 'running');
      assert.equal(updated.tasks[0].status, 'queued');
      assert.ok(logs.some((l) => l.includes(`resumed task #${taskId} in batch #${batchId} after reset`)));
    } finally {
      clearCooldowns();
      db.close();
    }
  });
});
