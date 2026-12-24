import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Worker } from 'node:worker_threads';
import { createBatchRecord, getBatch, insertBatchTask } from '../src/infra/db/batches.mjs';
import {
  claimCheckpoint,
  ensureCheckpointsSchema,
  getCheckpoint,
  listCheckpointAttempts,
  recordCheckpointCompletion,
} from '../src/infra/db/checkpoints.mjs';
import { openDb } from '../src/infra/db/mod.mjs';
import { SCHEMA_SQL, SCHEMA_VERSION } from '../src/infra/db/schema.mjs';
import {
  boundHistory,
  buildContinuationHandoff,
  computeResetSchedule,
  evaluateStaleCompletion,
} from '../src/domain/recovery.mjs';
import {
  checkpointTask,
  claimContinuation,
  completeContinuation,
  getTaskRecoveryState,
  processDueResets,
  reconcileAction,
  releaseContinuation,
  scheduleReset,
} from '../src/app/recovery.mjs';

function makeTempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'relie-recovery-test-'));
  const dbPath = join(dir, 'relie.db');
  const db = openDb(dbPath);
  db.exec(SCHEMA_SQL);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  db.exec('PRAGMA journal_mode = WAL;');
  ensureCheckpointsSchema(db);
  return {
    dir,
    dbPath,
    db,
    cleanup() {
      try {
        db.close();
      } catch {
        // already closed
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedBatchAndTask(db, overrides = {}) {
  const batchId = createBatchRecord(db, {
    title: 'Continuous Execution Batch',
    repoRoot: '/repo',
    baseBranch: 'main',
    now: '2026-12-24T12:00:00.000Z',
  });
  insertBatchTask(db, {
    batchId,
    ord: 1,
    wave: 1,
    title: 'Implement recovery',
    prompt: 'Build checkpoint recovery',
    engine: 'claude',
    model: 'sonnet',
    worktreePath: '/repo/.worktrees/t4',
    branchName: 'feature/t4',
    ownedFiles: ['src/app/recovery.mjs'],
    expectedOutcome: 'One continuation on concurrent claims',
    now: '2026-12-24T12:00:00.000Z',
    ...overrides,
  });
  const batch = getBatch(db, batchId);
  return { batch, task: batch.tasks[0] };
}

describe('domain/recovery', () => {
  it('bounds history by entry count and total character budget deterministically', () => {
    const entries = Array.from({ length: 10 }, (_, i) => ({
      role: 'turn',
      text: `step-${i + 1}-${'x'.repeat(80)}`,
      at: `2026-12-24T12:0${i}:00.000Z`,
    }));
    const res = boundHistory(entries, { maxEntries: 4, maxChars: 420, maxEntryChars: 60 });
    assert.ok(res.entries.length <= 4);
    assert.ok(res.droppedCount >= 6);
    assert.equal(res.truncated, true);
    assert.ok(res.totalChars <= 420);
    assert.ok(res.entries.at(-1).text.startsWith('step-10-'));
  });

  it('computes reset schedule from seconds, milliseconds, or ISO strings', () => {
    const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
    const sec = computeResetSchedule({ resetAt: Math.floor((nowMs + 60_000) / 1000), nowMs });
    assert.equal(sec.isDue, false);
    assert.equal(sec.delayMs, 60_000);

    const past = computeResetSchedule({ resetAt: '2026-12-24T11:59:00.000Z', nowMs });
    assert.equal(past.isDue, true);
    assert.equal(past.delayMs, 0);
  });

  it('rejects stale completions when attemptId, fenceToken, or status mismatches', () => {
    assert.equal(
      evaluateStaleCompletion({
        activeAttemptId: 'a2',
        activeFenceToken: 2,
        submittedAttemptId: 'a1',
        submittedFenceToken: 1,
        checkpointStatus: 'claimed',
      }).ok,
      false,
    );
    assert.equal(
      evaluateStaleCompletion({
        activeAttemptId: 'a2',
        activeFenceToken: 2,
        submittedAttemptId: 'a2',
        submittedFenceToken: 1,
        checkpointStatus: 'claimed',
      }).reason,
      'fence_token_mismatch',
    );
    assert.equal(
      evaluateStaleCompletion({
        activeAttemptId: 'a2',
        activeFenceToken: 2,
        submittedAttemptId: 'a2',
        submittedFenceToken: 2,
        checkpointStatus: 'completed',
      }).ok,
      false,
    );
    assert.equal(
      evaluateStaleCompletion({
        activeAttemptId: 'a2',
        activeFenceToken: 2,
        submittedAttemptId: 'a2',
        submittedFenceToken: 2,
        checkpointStatus: 'claimed',
      }).ok,
      true,
    );
  });
});

describe('infra/db/checkpoints + app/recovery', () => {
  it('preserves worktree, HEAD, dirty paths, actions, checks, and bounded history against getBatch', () => {
    const env = makeTempDb();
    try {
      const { batch, task } = seedBatchAndTask(env.db);
      const history = Array.from({ length: 12 }, (_, i) => ({
        role: 'agent',
        text: `completed sub-step ${i + 1}`,
        at: `2026-12-24T12:00:${String(i).padStart(2, '0')}.000Z`,
      }));

      const saved = checkpointTask(env.db, {
        batchId: batch.id,
        taskId: task.id,
        reason: 'quota_exhausted',
        gitState: {
          head: 'abc1234',
          baseHead: '0009999',
          dirtyPaths: ['src/b.mjs', 'src/a.mjs', 'src/a.mjs'],
        },
        actions: [
          { id: 'act-1', kind: 'edit', target: 'src/a.mjs', status: 'completed' },
          { id: 'act-2', kind: 'test', target: 'npm test', status: 'pending' },
        ],
        checks: [
          { id: 'chk-1', name: 'unit', command: 'node --test', status: 'passed', exitCode: 0, head: 'abc1234' },
        ],
        history,
        historyLimits: { maxEntries: 5, maxChars: 2000, maxEntryChars: 200 },
        nowMs: Date.parse('2026-12-24T12:05:00.000Z'),
      });

      const cp = getCheckpoint(env.db, saved.checkpoint.id);
      assert.equal(cp.batchId, batch.id);
      assert.equal(cp.taskId, task.id);
      assert.equal(cp.worktreePath, '/repo/.worktrees/t4');
      assert.equal(cp.branchName, 'feature/t4');
      assert.equal(cp.gitHead, 'abc1234');
      assert.equal(cp.baseHead, '0009999');
      assert.deepEqual(cp.dirtyPaths, ['src/a.mjs', 'src/b.mjs']);
      assert.equal(cp.actions.length, 2);
      assert.equal(cp.checks.length, 1);
      assert.equal(cp.checks[0].exitCode, 0);
      assert.equal(cp.history.length, 5);
      assert.equal(cp.history[4].text, 'completed sub-step 12');

      const handoff = buildContinuationHandoff(cp, { task });
      assert.match(handoff.prompt, /feature\/t4/);
      assert.match(handoff.prompt, /abc1234/);
      assert.match(handoff.prompt, /src\/a\.mjs, src\/b\.mjs/);
      assert.match(handoff.prompt, /act-2/);
    } finally {
      env.cleanup();
    }
  });

  it('yields exactly one continuation across two simultaneous transactional claims', async () => {
    const env = makeTempDb();
    let dbA = null;
    let dbB = null;
    try {
      const { batch, task } = seedBatchAndTask(env.db);
      const { checkpoint } = checkpointTask(env.db, {
        batchId: batch.id,
        taskId: task.id,
        reason: 'interrupted',
        gitState: { head: 'deadbeef', dirtyPaths: ['src/app/recovery.mjs'] },
        actions: [{ id: 'a1', kind: 'test', status: 'pending' }],
      });

      // First prove simultaneous claims on two independent SQLite connections in worker threads.
      const workerCode = `
        import { parentPort, workerData } from 'node:worker_threads';
        import { openDb } from ${JSON.stringify(new URL('../src/infra/db/mod.mjs', import.meta.url).href)};
        import { claimCheckpoint } from ${JSON.stringify(new URL('../src/infra/db/checkpoints.mjs', import.meta.url).href)};

        const db = openDb(workerData.dbPath);
        try {
          // Wait on shared barrier so both connections enter claimCheckpoint together.
          const sab = new Int32Array(workerData.barrier);
          Atomics.add(sab, 0, 1);
          Atomics.notify(sab, 0, 2);
          while (Atomics.load(sab, 0) < 2) {
            Atomics.wait(sab, 0, 1, 50);
          }
          const result = claimCheckpoint(db, workerData.checkpointId, {
            workerId: workerData.workerId,
            nowMs: workerData.nowMs,
          });
          parentPort.postMessage({ claimed: result.claimed, reason: result.reason ?? null, fenceToken: result.fenceToken ?? null });
        } finally {
          db.close();
        }
      `;

      const barrier = new SharedArrayBuffer(4);
      const runWorker = (workerId) =>
        new Promise((resolve, reject) => {
          const worker = new Worker(workerCode, {
            eval: true,
            workerData: {
              dbPath: env.dbPath,
              checkpointId: checkpoint.id,
              workerId,
              barrier,
              nowMs: Date.parse('2026-12-24T12:10:00.000Z'),
            },
          });
          worker.once('message', resolve);
          worker.once('error', reject);
          worker.once('exit', (code) => {
            if (code !== 0) reject(new Error(`worker exited with code ${code}`));
          });
        });

      const [r1, r2] = await Promise.all([runWorker('worker-1'), runWorker('worker-2')]);
      const winners = [r1, r2].filter((r) => r.claimed);
      const losers = [r1, r2].filter((r) => !r.claimed);

      assert.equal(winners.length, 1, `expected exactly one winning claim, got ${JSON.stringify([r1, r2])}`);
      assert.equal(losers.length, 1);
      assert.equal(winners[0].fenceToken, 1);
      assert.equal(losers[0].reason, 'already_claimed');

      // Also verify app-layer claimContinuation refuses a second claim from a separate handle.
      dbA = openDb(env.dbPath);
      dbB = openDb(env.dbPath);
      const second = claimContinuation(dbA, checkpoint.id, {
        workerId: 'worker-3',
        nowMs: Date.parse('2026-12-24T12:10:05.000Z'),
      });
      assert.equal(second.claimed, false);
      assert.equal(second.reason, 'already_claimed');

      const attempts = listCheckpointAttempts(dbB, checkpoint.id);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].fenceToken, 1);
    } finally {
      try { dbA?.close(); } catch { /* ignore */ }
      try { dbB?.close(); } catch { /* ignore */ }
      env.cleanup();
    }
  });

  it('enforces reset timers and rejects stale completions after lease reclaim', () => {
    const env = makeTempDb();
    try {
      const { batch, task } = seedBatchAndTask(env.db);
      const t0 = Date.parse('2026-12-24T12:00:00.000Z');
      const resetAt = t0 + 10 * 60 * 1000;

      const { checkpoint } = checkpointTask(env.db, {
        batchId: batch.id,
        taskId: task.id,
        reason: 'quota_cooldown',
        resetAt,
        nowMs: t0,
      });

      assert.equal(checkpoint.status, 'waiting_reset');

      // Before reset time, cannot claim and processDueResets yields zero claims.
      const tooEarly = claimContinuation(env.db, checkpoint.id, { workerId: 'w1', nowMs: t0 + 5_000 });
      assert.equal(tooEarly.claimed, false);
      assert.equal(tooEarly.reason, 'waiting_reset');
      assert.equal(processDueResets(env.db, { nowMs: t0 + 5_000 }).claimed.length, 0);

      // Once reset timer elapses, scheduler claims it.
      const dueRun = processDueResets(env.db, { workerId: 'w1', nowMs: resetAt, leaseMs: 30_000 });
      assert.equal(dueRun.claimed.length, 1);
      const claim1 = dueRun.claimed[0];
      assert.equal(claim1.fenceToken, 1);

      // Lease expires; worker 2 reclaims with fenceToken 2.
      const claim2 = claimContinuation(env.db, checkpoint.id, {
        workerId: 'w2',
        nowMs: resetAt + 60_000,
        leaseMs: 30_000,
      });
      assert.equal(claim2.claimed, true);
      assert.equal(claim2.reclaimed, true);
      assert.equal(claim2.fenceToken, 2);

      // Stale completion from worker 1 MUST be rejected.
      const stale = completeContinuation(env.db, checkpoint.id, {
        attemptId: claim1.attemptId,
        fenceToken: claim1.fenceToken,
        status: 'completed',
        summary: 'stale worker finished late',
      });
      assert.equal(stale.accepted, false);
      assert.equal(stale.stale, true);

      // Active worker 2 completion succeeds.
      const fresh = completeContinuation(env.db, checkpoint.id, {
        attemptId: claim2.attemptId,
        fenceToken: claim2.fenceToken,
        status: 'completed',
        summary: 'active worker succeeded',
      });
      assert.equal(fresh.accepted, true);
      assert.equal(fresh.stale, false);
      assert.equal(fresh.checkpoint.status, 'completed');

      const attempts = listCheckpointAttempts(env.db, checkpoint.id);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0].status, 'stale_rejected');
      assert.equal(attempts[1].status, 'completed');
    } finally {
      env.cleanup();
    }
  });

  it('requires explicit reconciliation of uncertain external actions before scheduled resume', () => {
    const env = makeTempDb();
    try {
      const { batch, task } = seedBatchAndTask(env.db);
      const t0 = Date.parse('2026-12-24T12:00:00.000Z');
      const { checkpoint } = checkpointTask(env.db, {
        batchId: batch.id,
        taskId: task.id,
        reason: 'network_drop',
        actions: [
          { id: 'push-pr', kind: 'gh_pr_create', target: 'feature/t4', external: true, status: 'in_flight' },
          { id: 'notify', kind: 'webhook', target: 'ci', external: true, status: 'uncertain' },
        ],
        nowMs: t0,
      });

      assert.equal(checkpoint.status, 'reconciling');

      // Scheduler refuses to auto-claim while external actions are uncertain.
      const blockedRun = processDueResets(env.db, { nowMs: t0 + 1000 });
      assert.equal(blockedRun.claimed.length, 0);
      assert.equal(blockedRun.blocked.length, 1);
      assert.equal(blockedRun.blocked[0].uncertainActions.length, 2);

      // Invalid decision throws.
      assert.throws(() =>
        reconcileAction(env.db, checkpoint.id, { actionId: 'push-pr', decision: 'guess_ok' }),
      );

      // Reconcile first action -> still reconciling because one uncertain action remains.
      const step1 = reconcileAction(env.db, checkpoint.id, {
        actionId: 'push-pr',
        decision: 'confirmed_applied',
        note: 'Verified PR #42 exists on GitHub',
        evidence: { prNumber: 42 },
      });
      assert.equal(step1.remainingUncertain, 1);
      assert.equal(step1.checkpoint.status, 'reconciling');

      // Reconcile second action -> transitions to saved and unblocks resume.
      const step2 = reconcileAction(env.db, checkpoint.id, {
        actionId: 'notify',
        decision: 'retry_safe',
        note: 'Idempotent webhook, safe to replay',
      });
      assert.equal(step2.remainingUncertain, 0);
      assert.equal(step2.checkpoint.status, 'saved');

      const state = getTaskRecoveryState(env.db, { batchId: batch.id, taskId: task.id });
      assert.equal(state.requiresReconciliation, false);
      assert.equal(state.handoff.actions.completed.some((a) => a.id === 'push-pr'), true);
      assert.equal(state.handoff.actions.pending.some((a) => a.id === 'notify'), true);

      // Reschedule & release flow check
      const resched = scheduleReset(env.db, checkpoint.id, { resetAt: t0 + 60_000, nowMs: t0 });
      assert.equal(resched.status, 'waiting_reset');

      const claimedAfterReset = claimContinuation(env.db, checkpoint.id, {
        workerId: 'w-final',
        nowMs: t0 + 60_000,
      });
      assert.equal(claimedAfterReset.claimed, true);

      const released = releaseContinuation(env.db, checkpoint.id, {
        attemptId: claimedAfterReset.attemptId,
        fenceToken: claimedAfterReset.fenceToken,
        status: 'saved',
        reason: 'handed_off',
        nowMs: t0 + 61_000,
      });
      assert.equal(released.released, true);
      assert.equal(released.checkpoint.status, 'saved');

      const direct = recordCheckpointCompletion(env.db, checkpoint.id, {
        attemptId: claimedAfterReset.attemptId,
        fenceToken: claimedAfterReset.fenceToken,
      });
      assert.equal(direct.accepted, false);
      assert.equal(direct.stale, true);
    } finally {
      env.cleanup();
    }
  });
});
