import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';

import {
  explainDecision,
  getAdaptivePolicy,
  getAdaptiveStats,
  replayDecisions,
  setAdaptivePolicy,
} from '../src/app/adaptive-brain.mjs';
import {
  attributeReviewEvidence,
  recordTaskAttemptFinish,
  recordTaskAttemptStart,
  selectLaunchRoute,
} from '../src/app/adaptive-scheduler.mjs';
import { createBatchRunner } from '../src/infra/batch-runner.mjs';
import { createBatchRecord, getBatch, insertBatchTask, updateTaskStatus } from '../src/infra/db/batches.mjs';
import {
  getRoutingDecision,
  listAttemptHistory,
  listRoutingDecisions,
} from '../src/infra/db/brain.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import { ensureUsageSchema, upsertUsageWindow } from '../src/infra/db/usage.mjs';
import { clearCooldowns } from '../src/infra/quota-router.mjs';
import { createRunner } from '../src/infra/runner.mjs';
import { SCHEMA_SQL, SCHEMA_VERSION } from './fixtures/schema.mjs';

const ORIGIN_SESSION = 'sess-feedback-origin';

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (true) {
    const val = predicate();
    if (val) return val;
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for batch/session condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function openDiskFixture(prefix = 'relie-feedback-e2e-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, 'relie.db');
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA_SQL);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  db.prepare(
    "INSERT INTO goals (id, project, title, status, created_at) VALUES (1, 'relie-core', 'Adaptive Feedback E2E', 'open', '2026-06-01T00:00:00.000Z')",
  ).run();
  createSession(db, {
    id: ORIGIN_SESSION,
    title: 'Origin',
    engine: 'claude',
    goalId: 1,
    now: '2026-06-01T00:00:00.000Z',
  });
  return { dir, dbPath, db };
}

function seedHealthyQuota(db, nowSec) {
  ensureUsageSchema(db);
  upsertUsageWindow(db, {
    engine: 'claude',
    pool: 'default',
    win: '5h',
    scope: 'subscription',
    remaining: 0.95,
    status: 'ok',
    models: ['sonnet', 'opus', 'haiku'],
    updatedAt: nowSec,
  });
  upsertUsageWindow(db, {
    engine: 'agy',
    pool: 'gemini',
    win: '5h',
    scope: 'subscription',
    remaining: 0.95,
    status: 'ok',
    models: ['gemini-4-neon-medium', 'gemini-4-hydrogen-medium'],
    updatedAt: nowSec,
  });
  upsertUsageWindow(db, {
    engine: 'agy',
    pool: 'claude',
    win: '5h',
    scope: 'subscription',
    remaining: 0.95,
    status: 'ok',
    models: ['claude-opus-5-5-medium'],
    updatedAt: nowSec,
  });
}

/**
 * Isolated fake CLI spawn for real `createRunner` used inside `createBatchRunner`.
 * Responds to task prompts and review prompts without network or real CLIs.
 */
function createFakeRunnerSpawn({ reviewReplyFactory }) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();

    let stdinText = '';
    child.stdin.on('data', (chunk) => {
      stdinText += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
    child.kill = () => {
      queueMicrotask(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0, null);
      });
      return true;
    };

    const call = { cmd, args: [...args], env: { ...(opts?.env ?? {}) } };
    calls.push(call);

    setTimeout(() => {
      const promptText =
        cmd === 'claude'
          ? stdinText
          : args.includes('-p')
            ? args[args.indexOf('-p') + 1] ?? ''
            : stdinText;
      const isReview = promptText.includes('Review batch #');
      const replyText = isReview ? reviewReplyFactory(promptText, call) : 'Task completed cleanly.';

      if (cmd === 'claude') {
        child.stdout.write(
          `${JSON.stringify({
            type: 'assistant',
            session_id: `cli-fb-${calls.length}`,
            message: {
              content: [{ type: 'text', text: replyText }],
              usage: { input_tokens: 120, output_tokens: 40 },
            },
          })}\n`,
        );
        child.stdout.write(
          `${JSON.stringify({
            type: 'result',
            subtype: 'success',
            session_id: `cli-fb-${calls.length}`,
            result: replyText,
            total_cost_usd: 0.01,
          })}\n`,
        );
      } else {
        child.stdout.write(
          `${JSON.stringify({
            event: 'result',
            result: {
              conversation_id: `agy-fb-${calls.length}`,
              status: 'SUCCESS',
              response: replyText,
            },
          })}\n`,
        );
      }
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 0, null);
    }, 15);

    return child;
  };
  return { spawn, calls };
}

describe('integrated adaptive feedback regression (scheduler -> attempts -> review evidence -> persisted routing shift)', () => {
  it('shifts persisted routing selection across SQLite reopen after recorded attempts and explicit review evidence', () => {
    const { dir, dbPath, db } = openDiskFixture();
    let reopened = null;
    try {
      clearCooldowns({ db });
      setAdaptivePolicy(db, { enabled: true });

      const baseMs = Date.parse('2026-06-01T12:00:00.000Z');
      seedHealthyQuota(db, Math.floor(baseMs / 1000));

      const candidates = [
        { engine: 'agy', model: 'gemini-4-neon-medium', effort: 'medium', pool: 'gemini' },
        { engine: 'claude', model: 'sonnet', effort: 'medium', pool: null },
      ];

      // 1. Cold-start selection for implement:medium picks agy:gemini-4-neon-medium and persists decision.
      const initialRoute = selectLaunchRoute(db, {
        task: { id: 'seed-0', role: 'implement', difficulty: 'medium', title: 'Initial implementation' },
        candidates,
        nowMs: baseMs,
        now: new Date(baseMs).toISOString(),
      });
      assert.equal(initialRoute.adaptiveEnabled, true);
      assert.equal(initialRoute.launchWorker, true);
      assert.equal(initialRoute.engine, 'agy');
      assert.equal(initialRoute.model, 'gemini-4-neon-medium');
      assert.ok(initialRoute.decisionId);

      const persistedInitial = getRoutingDecision(db, initialRoute.decisionId);
      assert.ok(persistedInitial);
      assert.equal(persistedInitial.selected.engine, 'agy');
      assert.equal(persistedInitial.selected.model, 'gemini-4-neon-medium');

      // 2. Record pending (unreviewed) attempts on agy and claude -> must NOT flip route before review evidence.
      const batchId = createBatchRecord(db, {
        goalId: 1,
        sourceSessionId: ORIGIN_SESSION,
        title: 'Feedback Cycle Batch',
        now: new Date(baseMs).toISOString(),
      });

      const cyclePairs = [];
      for (let i = 0; i < 4; i += 1) {
        const ts = new Date(baseMs + (i + 1) * 60_000).toISOString();
        const agySess = `sess-agy-${i}`;
        const claudeSess = `sess-claude-${i}`;
        createSession(db, { id: agySess, title: `Agy #${i}`, engine: 'agy', goalId: 1, now: ts });
        createSession(db, { id: claudeSess, title: `Claude #${i}`, engine: 'claude', goalId: 1, now: ts });

        insertBatchTask(db, {
          batchId,
          title: `Agy work ${i}`,
          prompt: 'Implement feature',
          engine: 'agy',
          model: 'gemini-4-neon-medium',
          now: ts,
        });
        const agyTaskId = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
        insertBatchTask(db, {
          batchId,
          title: `Claude work ${i}`,
          prompt: 'Implement feature',
          engine: 'claude',
          model: 'sonnet',
          now: ts,
        });
        const claudeTaskId = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
        updateTaskStatus(db, agyTaskId, 'done', { sessionId: agySess, now: ts });
        updateTaskStatus(db, claudeTaskId, 'done', { sessionId: claudeSess, now: ts });

        const agyAtt = `att-agy-${i}`;
        const claudeAtt = `att-claude-${i}`;

        recordTaskAttemptStart(db, {
          batch: { id: batchId, goalId: 1 },
          task: { id: agyTaskId, role: 'implement', difficulty: 'medium', title: `Agy work ${i}` },
          sessionId: agySess,
          route: {
            engine: 'agy',
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            pool: 'gemini',
            decisionId: initialRoute.decisionId,
          },
          attemptId: agyAtt,
          now: ts,
        });
        recordTaskAttemptFinish(db, {
          attemptId: agyAtt,
          sessionId: agySess,
          task: { id: agyTaskId },
          outcome: 'pending',
          accepted: null,
          durationMs: 1500,
          costUsd: 0.02,
          inputTokens: 800,
          outputTokens: 250,
          now: ts,
        });

        recordTaskAttemptStart(db, {
          batch: { id: batchId, goalId: 1 },
          task: { id: claudeTaskId, role: 'implement', difficulty: 'medium', title: `Claude work ${i}` },
          sessionId: claudeSess,
          route: {
            engine: 'claude',
            model: 'sonnet',
            effort: 'medium',
            pool: null,
            decisionId: initialRoute.decisionId,
          },
          attemptId: claudeAtt,
          now: ts,
        });
        recordTaskAttemptFinish(db, {
          attemptId: claudeAtt,
          sessionId: claudeSess,
          task: { id: claudeTaskId },
          outcome: 'pending',
          accepted: null,
          durationMs: 1500,
          costUsd: 0.02,
          inputTokens: 800,
          outputTokens: 250,
          now: ts,
        });

        cyclePairs.push({ agyTaskId, claudeTaskId, agyAtt, claudeAtt });
      }

      // Before explicit review evidence, unresolved attempts leave acceptance counts at 0 -> route stays agy.
      const beforeReviewRoute = selectLaunchRoute(db, {
        task: { id: 'pre-review', role: 'implement', difficulty: 'medium', title: 'Before review' },
        candidates,
        nowMs: baseMs + 5 * 60_000,
        now: new Date(baseMs + 5 * 60_000).toISOString(),
      });
      for (const cand of beforeReviewRoute.decision.candidates) {
        assert.equal(cand.stats.resolved, 0);
        assert.equal(cand.stats.accepted, 0);
        assert.equal(cand.stats.rejected, 0);
      }
      assert.equal(beforeReviewRoute.engine, 'agy');

      // 3. Attribute explicit per-task review evidence: agy tasks FAIL, claude tasks PASS.
      const batch = getBatch(db, batchId);
      const snapshot = {
        requirements: ['[R1]'],
        checks: batch.tasks.map((t, idx) => ({
          id: `[T${idx + 1}]`,
          title: t.title,
          refs: ['[R1]'],
        })),
      };
      const reviewLines = ['[R1] FAIL - Agy tasks failed verification while Claude tasks passed'];
      batch.tasks.forEach((t, idx) => {
        const isAgy = t.engine === 'agy';
        reviewLines.push(
          isAgy
            ? `[T${idx + 1}] FAIL - Missing validation in ${t.title}`
            : `[T${idx + 1}] PASS - Verified unit tests and invariants for ${t.title}`,
        );
      });
      reviewLines.push('RESULT: NEEDS_FIX');

      const reviewTs = new Date(baseMs + 6 * 60_000).toISOString();
      const attribution = attributeReviewEvidence(db, {
        batch,
        review: { id: 501 },
        snapshot,
        summary: reviewLines.join('\n'),
        now: reviewTs,
      });

      assert.equal(attribution.attributed.length, 8);
      assert.equal(attribution.evaluation.overallVerdict, 'needs_fix');
      for (const { agyTaskId, claudeTaskId } of cyclePairs) {
        const agyRow = listAttemptHistory(db, { taskId: String(agyTaskId), limit: 1 })[0];
        const claudeRow = listAttemptHistory(db, { taskId: String(claudeTaskId), limit: 1 })[0];
        assert.equal(agyRow.outcome, 'rejected');
        assert.equal(agyRow.accepted, false);
        assert.equal(agyRow.evidence.reviewId, 501);
        assert.equal(claudeRow.outcome, 'accepted');
        assert.equal(claudeRow.accepted, true);
        assert.equal(claudeRow.evidence.reviewId, 501);
      }

      // 4. Close and reopen SQLite from disk to prove feedback & routing decisions survive persistence boundary.
      db.close();
      reopened = new DatabaseSync(dbPath);
      const afterMs = baseMs + 7 * 60_000;
      seedHealthyQuota(reopened, Math.floor(afterMs / 1000));

      const afterReviewRoute = selectLaunchRoute(reopened, {
        task: { id: 'post-review', role: 'implement', difficulty: 'medium', title: 'Next task after review' },
        candidates,
        nowMs: afterMs,
        now: new Date(afterMs).toISOString(),
      });

      assert.equal(afterReviewRoute.adaptiveEnabled, true);
      assert.equal(afterReviewRoute.launchWorker, true);
      assert.equal(afterReviewRoute.engine, 'claude');
      assert.equal(afterReviewRoute.model, 'sonnet');
      assert.notEqual(afterReviewRoute.engine, initialRoute.engine);
      assert.ok(afterReviewRoute.decisionId);
      assert.notEqual(afterReviewRoute.decisionId, initialRoute.decisionId);

      // Verify persisted routing decision + explanation + adaptive stats + deterministic replay.
      const persistedAfter = getRoutingDecision(reopened, afterReviewRoute.decisionId);
      assert.ok(persistedAfter);
      assert.equal(persistedAfter.selected.engine, 'claude');
      assert.equal(persistedAfter.selected.model, 'sonnet');

      const allDecisions = listRoutingDecisions(reopened, { role: 'implement', difficulty: 'medium', limit: 10 });
      assert.ok(allDecisions.length >= 3);
      assert.equal(allDecisions[0].decisionId, afterReviewRoute.decisionId);

      const explained = explainDecision(reopened, afterReviewRoute.decisionId);
      assert.ok(explained);
      assert.equal(explained.selected.engine, 'claude');
      assert.match(explained.text, /claude:sonnet:medium/);

      const stats = getAdaptiveStats(reopened, { role: 'implement', difficulty: 'medium', nowMs: afterMs });
      const claudeStat = stats.routes.find((r) => r.routeKey === 'claude:sonnet:medium');
      const agyStat = stats.routes.find((r) => r.routeKey === 'agy:gemini-4-neon-medium:medium');
      assert.equal(claudeStat.accepted, 4);
      assert.equal(claudeStat.rejected, 0);
      assert.equal(agyStat.accepted, 0);
      assert.equal(agyStat.rejected, 4);
      assert.ok(claudeStat.posterior.mean > agyStat.posterior.mean);

      // Attempt rows are stamped with the real clock on insert (not the injected `now`), so the replay
      // cutoff must be derived from the persisted rows rather than the fixture clock to stay deterministic.
      const persistedAttempts = listAttemptHistory(reopened, { withRouteOnly: true, limit: 100 });
      const latestAttemptMs = Math.max(...persistedAttempts.map((h) => Date.parse(h.createdAt)));
      assert.ok(Number.isFinite(latestAttemptMs));
      const replayCutoffMs = Math.max(afterMs, latestAttemptMs) + 1000;
      const replay = replayDecisions(reopened, {
        tasks: [{ taskId: 'replay-1', role: 'implement', difficulty: 'medium', createdAt: new Date(replayCutoffMs).toISOString() }],
        candidates,
        nowMs: replayCutoffMs,
      });
      assert.equal(replay.decisions[0].selectedRouteKey, 'claude:sonnet:medium');
    } finally {
      try { clearCooldowns({ db: reopened ?? db }); } catch { /* ignore */ }
      try { reopened?.close(); } catch { /* ignore */ }
      try { db.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs batch-runner + fake-transport runner + startReview end-to-end and flips subsequent selectLaunchRoute', async () => {
    const { dir, db } = openDiskFixture('relie-feedback-batch-');
    let runner = null;
    try {
      clearCooldowns({ db });
      setAdaptivePolicy(db, { enabled: true });

      const nowMs = Date.parse('2026-06-01T14:00:00.000Z');
      seedHealthyQuota(db, Math.floor(nowMs / 1000));

      const candidates = [
        { engine: 'agy', model: 'gemini-4-neon-medium', effort: 'medium', pool: 'gemini' },
        { engine: 'claude', model: 'sonnet', effort: 'medium', pool: null },
      ];

      // Baseline route before any batch review evidence is agy:gemini-4-neon-medium.
      const before = selectLaunchRoute(db, {
        task: { role: 'implement', difficulty: 'medium' },
        candidates,
        nowMs,
      });
      assert.equal(before.engine, 'agy');

      // Fake transport replies with explicit NEEDS_FIX for agy batches and APPROVE for claude batches.
      let nextVerdict = 'needs_fix';
      const fakeTransport = createFakeRunnerSpawn({
        reviewReplyFactory: () =>
          nextVerdict === 'pass'
            ? 'All checks passed cleanly.\nRESULT: APPROVE'
            : 'Regression found in task output.\nRESULT: NEEDS_FIX',
      });
      runner = createRunner({
        db,
        workspace: dir,
        spawn: fakeTransport.spawn,
        env: { RELIE_AGY_BIN: '/fake/agy' },
      });

      const br = createBatchRunner({
        db,
        runner,
        workspace: dir,
        adaptive: true,
        nowFn: () => new Date(nowMs).toISOString(),
      });

      // Run 2 pinned agy batches -> rejected by startReview({ wait: true })
      nextVerdict = 'needs_fix';
      for (let i = 0; i < 2; i += 1) {
        const { id } = await br.startBatch({
          title: `Agy Batch ${i}`,
          goalId: 1,
          sourceSessionId: ORIGIN_SESSION,
          tasks: [
            {
              title: `Agy Task ${i}`,
              prompt: `Implement feature ${i}`,
              wave: 1,
              engine: 'agy',
              model: 'gemini-4-neon-medium',
              enginePin: true,
              modelPin: true,
              allowFallback: false,
            },
          ],
        });
        await waitFor(() => getBatch(db, id).status === 'completed');
        const rev = await br.startReview(id, { wait: true, engine: 'claude', model: 'sonnet' });
        assert.equal(rev.review.verdict, 'needs_fix');
      }

      // Run 2 pinned claude batches -> approved by startReview({ wait: true })
      nextVerdict = 'pass';
      for (let i = 0; i < 2; i += 1) {
        const { id } = await br.startBatch({
          title: `Claude Batch ${i}`,
          goalId: 1,
          sourceSessionId: ORIGIN_SESSION,
          tasks: [
            {
              title: `Claude Task ${i}`,
              prompt: `Implement feature ${i}`,
              wave: 1,
              engine: 'claude',
              model: 'sonnet',
              enginePin: true,
              modelPin: true,
              allowFallback: false,
            },
          ],
        });
        await waitFor(() => getBatch(db, id).status === 'completed');
        const rev = await br.startReview(id, { wait: true, engine: 'claude', model: 'sonnet' });
        assert.equal(rev.review.verdict, 'pass');
      }

      // Verify explicit review evidence was attributed in brain_turn_metrics and flips selectLaunchRoute.
      const history = listAttemptHistory(db, { role: 'implement', difficulty: 'medium', withRouteOnly: true, limit: 50 });
      const agyRejected = history.filter((h) => h.engine === 'agy' && h.accepted === false);
      const claudeAccepted = history.filter((h) => h.engine === 'claude' && h.accepted === true);
      assert.equal(agyRejected.length, 2);
      assert.equal(claudeAccepted.length, 2);

      const after = selectLaunchRoute(db, {
        task: { role: 'implement', difficulty: 'medium', title: 'Post-batch-review task' },
        candidates,
        nowMs: nowMs + 60_000,
        now: new Date(nowMs + 60_000).toISOString(),
      });
      assert.equal(after.adaptiveEnabled, true);
      assert.equal(after.engine, 'claude');
      assert.equal(after.model, 'sonnet');
      assert.ok(after.decisionId);
      assert.equal(getRoutingDecision(db, after.decisionId).selected.engine, 'claude');
    } finally {
      runner?.shutdown();
      clearCooldowns({ db });
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('respects adaptive opt-out and explicit engine/model pins even after strong persisted feedback', () => {
    const { dir, db } = openDiskFixture('relie-feedback-optout-');
    try {
      clearCooldowns({ db });
      const nowMs = Date.parse('2026-06-01T15:00:00.000Z');
      seedHealthyQuota(db, Math.floor(nowMs / 1000));

      // Seed strong preference for claude:sonnet:medium
      const batchId = createBatchRecord(db, {
        goalId: 1,
        sourceSessionId: ORIGIN_SESSION,
        title: 'Strong Claude Signal',
        now: new Date(nowMs).toISOString(),
      });
      for (let i = 0; i < 3; i += 1) {
        const sid = `sess-opt-${i}`;
        createSession(db, { id: sid, title: `S${i}`, engine: 'claude', goalId: 1 });
        insertBatchTask(db, { batchId, title: `T${i}`, prompt: 'Implement', engine: 'claude', model: 'sonnet' });
        const tid = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
        updateTaskStatus(db, tid, 'done', { sessionId: sid });
        const attId = `att-opt-${i}`;
        recordTaskAttemptStart(db, {
          batch: { id: batchId, goalId: 1 },
          task: { id: tid, role: 'implement', difficulty: 'medium' },
          sessionId: sid,
          route: { engine: 'claude', model: 'sonnet', effort: 'medium' },
          attemptId: attId,
        });
        recordTaskAttemptFinish(db, { attemptId: attId, outcome: 'accepted', accepted: true });
      }

      // 1. Explicit pin overrides learned preference while adaptive is enabled.
      setAdaptivePolicy(db, { enabled: true });
      const pinned = selectLaunchRoute(db, {
        task: {
          role: 'implement',
          difficulty: 'medium',
          engine: 'agy',
          model: 'gemini-4-neon-medium',
          enginePin: true,
          modelPin: true,
          allowFallback: false,
        },
        nowMs,
      });
      assert.equal(pinned.engine, 'agy');
      assert.equal(pinned.model, 'gemini-4-neon-medium');

      // 2. Global opt-out disables adaptive routing and writes no new routing decision.
      setAdaptivePolicy(db, { enabled: false });
      assert.equal(getAdaptivePolicy(db).enabled, false);
      const disabled = selectLaunchRoute(db, {
        task: { role: 'implement', difficulty: 'medium', engine: 'agy', model: 'gemini-4-neon-medium' },
        nowMs,
      });
      assert.equal(disabled.adaptiveEnabled, false);
      assert.equal(disabled.decisionId, null);
      assert.equal(disabled.engine, 'agy');
    } finally {
      clearCooldowns({ db });
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
