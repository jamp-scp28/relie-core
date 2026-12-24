import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  chooseRoute,
  getAdaptivePolicy,
  recordAttempt,
  replayDecisions,
  setAdaptivePolicy,
} from '../src/app/adaptive-brain.mjs';
import {
  escalateEffort,
  selectLaunchRoute,
} from '../src/app/adaptive-scheduler.mjs';
import { createAgentSupervisor } from '../src/app/agent-supervisor.mjs';
import {
  checkpointTask,
  claimContinuation,
  completeContinuation,
  processDueResets,
  reconcileAction,
  scheduleReset,
} from '../src/app/recovery.mjs';
import { createBatchRecord, getBatch, insertBatchTask } from '../src/infra/db/batches.mjs';
import { ensureUsageSchema, upsertUsageWindow } from '../src/infra/db/usage.mjs';
import { clearCooldowns } from '../src/infra/quota-router.mjs';
import { SCHEMA_SQL, SCHEMA_VERSION } from './fixtures/schema.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createTempRepoAndDb() {
  const dir = mkdtempSync(join(tmpdir(), 'relie-adaptive-e2e-'));
  const repoDir = join(dir, 'repo');
  const worktreeDir = join(dir, 'wt-task-1');
  execFileSync('git', ['init', repoDir], { encoding: 'utf8' });
  git(repoDir, ['config', 'user.email', 'test@relie.local']);
  git(repoDir, ['config', 'user.name', 'Relie Test']);
  writeFileSync(join(repoDir, 'README.md'), '# Temp Repo\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'init']);
  const baseHead = git(repoDir, ['rev-parse', 'HEAD']);
  git(repoDir, ['worktree', 'add', '-b', 'feat/adaptive-t1', worktreeDir, 'HEAD']);
  writeFileSync(join(worktreeDir, 'progress.txt'), 'partial work\n', 'utf8');

  const dbPath = join(dir, 'relie.db');
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA_SQL);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);

  return { dir, repoDir, worktreeDir, baseHead, dbPath, db };
}

describe('adaptive lifecycle E2E with temp Git worktree, SQLite, and simulated providers', () => {
  it('proves learning flips routing, excludes unresolved reviews, and replays deterministically', () => {
    const { dir, db } = createTempRepoAndDb();
    try {
      setAdaptivePolicy(db, { enabled: true });
      const candidates = [
        { engine: 'claude', model: 'sonnet', effort: 'medium' },
        { engine: 'agy', model: 'gemini-4-neon-medium', effort: 'medium', pool: 'gemini' },
      ];

      // Initially favor agy/gemini with accepted attempts.
      for (let i = 0; i < 4; i++) {
        recordAttempt(db, {
          attemptId: `g-ok-${i}`,
          role: 'execute',
          difficulty: 'medium',
          engine: 'agy',
          model: 'gemini-4-neon-medium',
          effort: 'medium',
          outcome: 'accepted',
          accepted: true,
          durationMs: 1000,
          costUsd: 0.02,
          createdAt: `2026-12-01T00:0${i}:00.000Z`,
        });
      }
      // Record unresolved attempts for claude (must NOT count as accept/reject).
      for (let i = 0; i < 3; i++) {
        recordAttempt(db, {
          attemptId: `c-pending-${i}`,
          role: 'execute',
          difficulty: 'medium',
          engine: 'claude',
          model: 'sonnet',
          effort: 'medium',
          outcome: 'cancelled',
          accepted: null,
          durationMs: 1200,
          costUsd: 0.03,
          createdAt: `2026-12-01T00:1${i}:00.000Z`,
        });
      }

      const firstChoice = chooseRoute(db, {
        task: { taskId: 't1', role: 'execute', difficulty: 'medium' },
        candidates,
        now: '2026-12-01T01:00:00.000Z',
      });
      const claudeFirst = firstChoice.candidates.find((c) => c.engine === 'claude');
      assert.equal(claudeFirst.stats.resolved, 0);
      assert.equal(claudeFirst.stats.accepted, 0);
      assert.equal(claudeFirst.stats.rejected, 0);
      assert.equal(firstChoice.selected.engine, 'agy');

      // Flip history: gemini rejected, claude accepted strongly.
      for (let i = 0; i < 6; i++) {
        recordAttempt(db, {
          attemptId: `g-rej-${i}`,
          role: 'execute',
          difficulty: 'medium',
          engine: 'agy',
          model: 'gemini-4-neon-medium',
          effort: 'medium',
          outcome: 'rejected',
          accepted: false,
          durationMs: 2500,
          costUsd: 0.06,
          createdAt: `2026-12-01T02:0${i}:00.000Z`,
        });
        recordAttempt(db, {
          attemptId: `c-ok-${i}`,
          role: 'execute',
          difficulty: 'medium',
          engine: 'claude',
          model: 'sonnet',
          effort: 'medium',
          outcome: 'accepted',
          accepted: true,
          durationMs: 900,
          costUsd: 0.03,
          createdAt: `2026-12-01T03:0${i}:00.000Z`,
        });
      }

      const secondChoice = chooseRoute(db, {
        task: { taskId: 't2', role: 'execute', difficulty: 'medium' },
        candidates,
        now: '2026-12-01T04:00:00.000Z',
      });
      assert.equal(secondChoice.selected.engine, 'claude');

      // Deterministic replay produces identical decisions for identical inputs.
      const futureIso = new Date(Date.now() + 60_000).toISOString();
      const replayA = replayDecisions(db, {
        tasks: [{ taskId: 'r1', role: 'execute', difficulty: 'medium', createdAt: futureIso }],
        candidates,
      });
      const replayB = replayDecisions(db, {
        tasks: [{ taskId: 'r1', role: 'execute', difficulty: 'medium', createdAt: futureIso }],
        candidates,
      });
      assert.equal(replayA.decisions[0].selectedRouteKey, replayB.decisions[0].selectedRouteKey);
      assert.equal(replayA.decisions[0].selectedRouteKey, 'claude:sonnet:medium');
    } finally {
      try { db.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('proves autonomous delegation limits, permission boundaries, dedupe, and cascading cancel', () => {
    const supervisor = createAgentSupervisor({
      limits: { maxDepth: 2, maxConcurrency: 3, maxChildrenPerParent: 4 },
    });

    const { agent: root } = supervisor.registerAgent({
      role: 'coordinator',
      title: 'Root',
      engine: 'claude',
      model: 'sonnet',
      effort: 'medium',
      permissionMode: 'acceptEdits',
      prompt: 'Ship feature',
    });

    // Child within limits succeeds.
    const { agent: child, launched } = supervisor.registerAgent({
      parentId: root.id,
      role: 'reviewer',
      title: 'Reviewer',
      engine: 'claude',
      model: 'sonnet',
      effort: 'low',
      permissionMode: 'read-only',
      prompt: 'Review diff',
    });
    assert.equal(launched, true);
    assert.equal(child.depth, 1);

    // Duplicate active launch blocked (returns duplicate: true, launched: false).
    const dup = supervisor.registerAgent({
      parentId: root.id,
      role: 'reviewer',
      title: 'Reviewer dup',
      engine: 'claude',
      model: 'sonnet',
      effort: 'low',
      permissionMode: 'read-only',
      prompt: 'Review diff',
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.launched, false);

    // Permission escalation blocked.
    assert.throws(
      () =>
        supervisor.registerAgent({
          parentId: child.id,
          role: 'fixer',
          title: 'Escalate',
          engine: 'claude',
          model: 'sonnet',
          effort: 'medium',
          permissionMode: 'bypassPermissions',
          prompt: 'Try bypass',
        }),
      (err) => err.code === 'PERMISSION_ESCALATION',
    );

    // Grandchild at maxDepth=2 succeeds; depth=3 blocked.
    const { agent: grand } = supervisor.registerAgent({
      parentId: child.id,
      role: 'verifier',
      title: 'Verifier',
      engine: 'claude',
      model: 'sonnet',
      effort: 'low',
      permissionMode: 'read-only',
      prompt: 'Verify tests',
    });
    assert.equal(grand.depth, 2);

    assert.throws(
      () =>
        supervisor.registerAgent({
          parentId: grand.id,
          role: 'sub',
          title: 'Too deep',
          engine: 'claude',
          model: 'sonnet',
          effort: 'low',
          permissionMode: 'read-only',
          prompt: 'Exceed depth',
        }),
      /depth/i,
    );

    // Cascading stop cancels root, child, and grandchild.
    const stopped = supervisor.stopAgent(root.id, { reason: 'cancelled-by-test', stoppedBy: 'test' });
    assert.equal(stopped.stoppedIds.length, 3);
    assert.equal(supervisor.getAgent(grand.id).status, 'cancelled');
  });

  it('proves bounded effort escalation and requested-vs-effective receipts', () => {
    const step1 = escalateEffort('low', 'claude');
    assert.deepEqual(step1, { effort: 'medium', escalated: true });
    const step2 = escalateEffort(step1.effort, 'claude');
    assert.deepEqual(step2, { effort: 'high', escalated: true });

    const agyCap = escalateEffort('xhigh', 'agy');
    assert.equal(agyCap.escalated, false);
    assert.equal(agyCap.effort, 'xhigh');

    const supervisor = createAgentSupervisor();
    const { agent } = supervisor.registerAgent({
      role: 'worker',
      engine: 'claude',
      model: 'sonnet',
      effort: 'medium',
      prompt: 'Implement task',
    });
    supervisor.scheduleNextTurnEffort(agent.id, { effort: 'high', reason: 'test failure' });
    const consumed = supervisor.consumeNextTurnEffort(agent.id, {
      applied: true,
      effectiveEffort: 'high',
      effectiveModel: 'sonnet',
    });
    assert.equal(consumed.requested.effort, 'high');
    assert.equal(consumed.effective.effort, 'high');
  });

  it('handles exhausted Gemini / full Claude in both row orders and launches zero workers when all exhausted', () => {
    const { dir, db } = createTempRepoAndDb();
    try {
      clearCooldowns({ db });
      ensureUsageSchema(db);
      const nowSec = Math.floor(Date.now() / 1000);
      const resetFuture = nowSec + 1800;

      // Case A: exhausted Gemini inserted first, full Claude second.
      upsertUsageWindow(db, {
        engine: 'agy',
        pool: 'gemini',
        win: '5h',
        scope: 'subscription',
        remaining: 0,
        status: 'exhausted',
        resetsAt: resetFuture,
        models: ['gemini-4-neon-medium'],
        updatedAt: nowSec,
      });
      upsertUsageWindow(db, {
        engine: 'agy',
        pool: 'claude',
        win: '5h',
        scope: 'subscription',
        remaining: 0.9,
        status: 'ok',
        models: ['claude-opus-5-5-medium'],
        updatedAt: nowSec,
      });
      upsertUsageWindow(db, {
        engine: 'claude',
        pool: 'default',
        win: '5h',
        scope: 'subscription',
        remaining: 0.95,
        status: 'ok',
        updatedAt: nowSec,
      });

      const candidates = [
        { engine: 'agy', model: 'gemini-4-neon-medium', effort: 'medium', pool: 'gemini' },
        { engine: 'agy', model: 'claude-opus-5-5-medium', effort: 'medium', pool: 'claude' },
        { engine: 'claude', model: 'sonnet', effort: 'medium' },
      ];

      const resA = selectLaunchRoute(db, {
        task: { role: 'execute', engine: 'agy', model: 'gemini-4-neon-medium' },
        candidates,
        nowMs: nowSec * 1000,
      });
      assert.equal(resA.launchWorker, true);
      assert.notEqual(resA.model, 'gemini-4-neon-medium');

      // Case B: reverse insertion order yields identical availability decision.
      db.exec('DELETE FROM usage_windows');
      upsertUsageWindow(db, {
        engine: 'claude',
        pool: 'default',
        win: '5h',
        scope: 'subscription',
        remaining: 0.95,
        status: 'ok',
        updatedAt: nowSec,
      });
      upsertUsageWindow(db, {
        engine: 'agy',
        pool: 'claude',
        win: '5h',
        scope: 'subscription',
        remaining: 0.9,
        status: 'ok',
        models: ['claude-opus-5-5-medium'],
        updatedAt: nowSec,
      });
      upsertUsageWindow(db, {
        engine: 'agy',
        pool: 'gemini',
        win: '5h',
        scope: 'subscription',
        remaining: 0,
        status: 'exhausted',
        resetsAt: resetFuture,
        models: ['gemini-4-neon-medium'],
        updatedAt: nowSec,
      });

      const resB = selectLaunchRoute(db, {
        task: { role: 'execute', engine: 'agy', model: 'gemini-4-neon-medium' },
        candidates,
        nowMs: nowSec * 1000,
      });
      assert.equal(resB.launchWorker, true);
      assert.notEqual(resB.model, 'gemini-4-neon-medium');

      // Case C: all eligible routes exhausted/below 5% reserve -> zero workers launched.
      upsertUsageWindow(db, {
        engine: 'agy',
        pool: 'claude',
        win: '5h',
        scope: 'subscription',
        remaining: 0.03,
        status: 'low',
        resetsAt: resetFuture,
        models: ['claude-opus-5-5-medium'],
        updatedAt: nowSec,
      });
      upsertUsageWindow(db, {
        engine: 'claude',
        pool: 'default',
        win: '5h',
        scope: 'subscription',
        remaining: 0.02,
        status: 'low',
        resetsAt: resetFuture + 300,
        updatedAt: nowSec,
      });

      const resNone = selectLaunchRoute(db, {
        task: { role: 'execute', engine: 'agy', model: 'gemini-4-neon-medium' },
        candidates,
        nowMs: nowSec * 1000,
      });
      assert.equal(resNone.launchWorker, false);
      assert.equal(resNone.waiting, true);
    } finally {
      clearCooldowns({ db });
      try { db.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('proves restart-safe checkpoint handoff on real Git worktree, fenced claims, stale rejection, and uncertain action blocking', () => {
    const { dir, repoDir, worktreeDir, baseHead, dbPath, db } = createTempRepoAndDb();
    let reopened = null;
    try {
      const batchId = createBatchRecord(db, { title: 'Recovery E2E', repoRoot: repoDir, baseBranch: 'main' });
      insertBatchTask(db, {
        batchId,
        title: 'Task 1',
        prompt: 'Finish worktree',
        worktreePath: worktreeDir,
        branchName: 'feat/adaptive-t1',
      });
      const taskId = getBatch(db, batchId).tasks[0].id;
      const head = git(worktreeDir, ['rev-parse', 'HEAD']);
      const nowMs = Date.now();
      const { checkpoint } = checkpointTask(db, {
        batchId,
        taskId,
        reason: 'quota_exhausted',
        gitState: { worktreePath: worktreeDir, branch: 'feat/adaptive-t1', head, baseHead, dirtyPaths: ['progress.txt'] },
        actions: [
          { id: 'done-1', kind: 'edit', status: 'completed', description: 'wrote progress.txt' },
          { id: 'unc-1', kind: 'push', status: 'uncertain', description: 'push interrupted' },
        ],
        checks: [{ name: 'unit', status: 'passed' }],
        history: ['step 1 done', 'quota hit'],
        nowMs,
      });
      scheduleReset(db, checkpoint.id, { resetAt: nowMs + 5000 });
      db.close();

      // Simulate restart by reopening SQLite from disk.
      reopened = new DatabaseSync(dbPath);

      // Before reconciliation, uncertain external action blocks automatic reset pickup.
      const blockedPass = processDueResets(reopened, { nowMs: nowMs + 10_000, workerId: 'w-restart' });
      assert.equal(blockedPass.claimed.length, 0);
      assert.equal(blockedPass.blocked.length, 1);

      // Reconcile uncertain action -> now claimable.
      reconcileAction(reopened, checkpoint.id, {
        actionId: 'unc-1',
        decision: 'confirmed_not_applied',
        note: 'verified remote unchanged',
      });
      const claim1 = claimContinuation(reopened, checkpoint.id, { workerId: 'w-1', leaseMs: 1000, nowMs: nowMs + 10_000 });
      assert.equal(claim1.claimed, true);
      assert.equal(claim1.handoff.git.branch, 'feat/adaptive-t1');
      assert.deepEqual(claim1.handoff.git.dirtyPaths, ['progress.txt']);

      // After lease expires, w-2 reclaims with higher fenceToken.
      const claim2 = claimContinuation(reopened, checkpoint.id, { workerId: 'w-2', leaseMs: 10_000, nowMs: nowMs + 15_000 });
      assert.equal(claim2.claimed, true);
      assert.ok(claim2.fenceToken > claim1.fenceToken);

      // Stale completion from w-1 is rejected.
      const stale = completeContinuation(reopened, checkpoint.id, {
        attemptId: claim1.attemptId,
        fenceToken: claim1.fenceToken,
        summary: 'stale result',
      });
      assert.equal(stale.accepted, false);

      // Active completion from w-2 succeeds.
      const fresh = completeContinuation(reopened, checkpoint.id, {
        attemptId: claim2.attemptId,
        fenceToken: claim2.fenceToken,
        summary: 'fresh result',
      });
      assert.equal(fresh.accepted, true);
    } finally {
      try { reopened?.close?.(); } catch { /* ignore */ }
      try { db.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves existing behavior when adaptive routing is disabled', () => {
    const { dir, db } = createTempRepoAndDb();
    try {
      setAdaptivePolicy(db, { enabled: false });
      assert.equal(getAdaptivePolicy(db).enabled, false);

      // Seed strong history for agy; disabled mode must ignore it and use legacy quota routing.
      for (let i = 0; i < 5; i++) {
        recordAttempt(db, {
          attemptId: `dis-${i}`,
          role: 'execute',
          difficulty: 'medium',
          engine: 'agy',
          model: 'gemini-4-neon-medium',
          effort: 'medium',
          outcome: 'accepted',
          accepted: true,
        });
      }

      const route = selectLaunchRoute(db, {
        task: { role: 'execute', engine: 'claude', model: 'sonnet', effort: 'medium' },
        candidates: [
          { engine: 'agy', model: 'gemini-4-neon-medium', effort: 'medium', pool: 'gemini' },
          { engine: 'claude', model: 'sonnet', effort: 'medium' },
        ],
      });
      assert.equal(route.adaptiveEnabled, false);
      assert.equal(route.decisionId, null);
      assert.equal(route.engine, 'claude');
    } finally {
      try { db.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
