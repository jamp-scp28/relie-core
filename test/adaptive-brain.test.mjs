import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import {
  attributeOutcome,
  chooseRoute,
  explainDecision,
  getAdaptivePolicy,
  getAdaptiveStats,
  recordAttempt,
  replayDecisions,
  setAdaptivePolicy,
} from '../src/app/adaptive-brain.mjs';
import {
  buildRouteKey,
  classifyTask,
  computeBetaPosterior,
  formatDecisionExplanation,
  normalizeWeights,
  replayAdaptiveRouting,
  selectAdaptiveRoute,
} from '../src/domain/brain/adaptive.mjs';
import {
  ensureBrainSchema,
  getRoutingDecision,
  listAttemptHistory,
  recordAttemptOutcome,
  recordTurnMetrics,
} from '../src/infra/db/brain.mjs';

const ROUTE_A = { engine: 'claude', model: 'opus', effort: 'high', pool: null };
const ROUTE_B = { engine: 'agy', model: 'gemini-4-neon-medium', effort: 'medium', pool: 'gemini' };
const CANDIDATES = [ROUTE_A, ROUTE_B];

function openMemDb() {
  const db = new DatabaseSync(':memory:');
  ensureBrainSchema(db);
  return db;
}

describe('adaptive brain domain logic', () => {
  it('classifies task role and difficulty deterministically', () => {
    const explicit = classifyTask({ role: 'review', difficulty: 'critical', title: 'typo fix' });
    assert.equal(explicit.role, 'review');
    assert.equal(explicit.difficulty, 'critical');

    const archPlan = classifyTask({ title: 'Design multi-agent protocol migration' });
    assert.equal(archPlan.role, 'plan');
    assert.equal(archPlan.difficulty, 'high');

    const quickFix = classifyTask({ title: 'Fix typo in README comment', fileCount: 1 });
    assert.equal(quickFix.difficulty, 'low');

    const search = classifyTask({ prompt: 'Locate all references to quota router' });
    assert.equal(search.role, 'search');

    const debug = classifyTask({ prompt: 'Diagnose deadlock crash in worker' });
    assert.equal(debug.role, 'debug');
    assert.equal(debug.difficulty, 'high');
  });

  it('computes exact Beta-Binomial posteriors and excludes unresolved attempts', () => {
    const p1 = computeBetaPosterior({ successes: 8, failures: 2, priorAlpha: 2, priorBeta: 2 });
    assert.equal(p1.alpha, 10);
    assert.equal(p1.beta, 4);
    assert.equal(Number(p1.mean.toFixed(4)), Number((10 / 14).toFixed(4)));
    assert.ok(p1.ciLow < p1.mean && p1.ciHigh > p1.mean);

    const history = [
      { ...ROUTE_A, role: 'implement', difficulty: 'medium', outcome: 'accepted', accepted: true },
      { ...ROUTE_A, role: 'implement', difficulty: 'medium', outcome: 'pending', accepted: null },
      { ...ROUTE_A, role: 'implement', difficulty: 'medium', outcome: 'cancelled', accepted: null },
      { ...ROUTE_A, role: 'implement', difficulty: 'medium', outcome: 'interrupted', accepted: null },
      { ...ROUTE_A, role: 'implement', difficulty: 'medium', outcome: 'retry', accepted: null },
      { ...ROUTE_B, role: 'implement', difficulty: 'medium', outcome: 'rejected', accepted: false },
    ];

    const decision = selectAdaptiveRoute({
      task: { role: 'implement', difficulty: 'medium' },
      history,
      candidates: CANDIDATES,
    });

    assert.equal(decision.selected.routeKey, buildRouteKey(ROUTE_A));
    const statsA = decision.candidates.find((c) => c.routeKey === buildRouteKey(ROUTE_A)).stats;
    assert.equal(statsA.accepted, 1);
    assert.equal(statsA.rejected, 0);
    assert.equal(statsA.resolved, 1);
    assert.equal(statsA.unresolved, 4);
    assert.ok(decision.explanation.factors.includes('unresolved_excluded:4'));
  });

  it('proves reversed acceptance histories change the preferred strategy', () => {
    const buildHistory = (winner, loser) => {
      const rows = [];
      for (let i = 0; i < 6; i += 1) {
        rows.push({
          ...winner,
          role: 'implement',
          difficulty: 'high',
          outcome: 'accepted',
          totalTokens: 4000,
          costUsd: 0.2,
          durationMs: 12000,
          retryCount: 0,
          createdAt: `2026-12-20T10:0${i}:00.000Z`,
        });
        rows.push({
          ...loser,
          role: 'implement',
          difficulty: 'high',
          outcome: 'rejected',
          totalTokens: 4000,
          costUsd: 0.2,
          durationMs: 12000,
          retryCount: 0,
          createdAt: `2026-12-20T11:0${i}:00.000Z`,
        });
      }
      return rows;
    };

    const task = { role: 'implement', difficulty: 'high' };
    const decisionA = selectAdaptiveRoute({
      task,
      history: buildHistory(ROUTE_A, ROUTE_B),
      candidates: CANDIDATES,
    });
    const decisionB = selectAdaptiveRoute({
      task,
      history: buildHistory(ROUTE_B, ROUTE_A),
      candidates: CANDIDATES,
    });

    assert.equal(decisionA.selected.routeKey, buildRouteKey(ROUTE_A));
    assert.equal(decisionB.selected.routeKey, buildRouteKey(ROUTE_B));
    assert.notEqual(decisionA.selected.routeKey, decisionB.selected.routeKey);
  });

  it('respects configurable weights for efficiency and latency', () => {
    const history = [
      { ...ROUTE_A, role: 'implement', difficulty: 'medium', outcome: 'accepted', totalTokens: 20000, costUsd: 1.5, durationMs: 55000, retryCount: 0 },
      { ...ROUTE_A, role: 'implement', difficulty: 'medium', outcome: 'accepted', totalTokens: 20000, costUsd: 1.5, durationMs: 55000, retryCount: 0 },
      { ...ROUTE_B, role: 'implement', difficulty: 'medium', outcome: 'accepted', totalTokens: 2000, costUsd: 0.05, durationMs: 4000, retryCount: 0 },
      { ...ROUTE_B, role: 'implement', difficulty: 'medium', outcome: 'rejected', totalTokens: 2000, costUsd: 0.05, durationMs: 4000, retryCount: 0 },
    ];

    const w = normalizeWeights({ acceptance: 0.2, efficiency: 0.4, latency: 0.4, reliability: 0 });
    assert.equal(Number((w.acceptance + w.efficiency + w.latency + w.reliability).toFixed(5)), 1);

    const effFirst = selectAdaptiveRoute({
      task: { role: 'implement', difficulty: 'medium' },
      history,
      candidates: CANDIDATES,
      weights: { acceptance: 0.1, efficiency: 0.5, latency: 0.4, reliability: 0 },
    });
    assert.equal(effFirst.selected.routeKey, buildRouteKey(ROUTE_B));

    const accFirst = selectAdaptiveRoute({
      task: { role: 'implement', difficulty: 'medium' },
      history,
      candidates: CANDIDATES,
      weights: { acceptance: 0.95, efficiency: 0.025, latency: 0.025, reliability: 0 },
    });
    assert.equal(accFirst.selected.routeKey, buildRouteKey(ROUTE_A));
  });

  it('enforces budget constraints and returns null when all routes exceed strict budget', () => {
    const history = [
      { ...ROUTE_A, role: 'implement', difficulty: 'high', outcome: 'accepted', totalTokens: 15000, costUsd: 2.0, durationMs: 40000, retryCount: 0 },
      { ...ROUTE_B, role: 'implement', difficulty: 'high', outcome: 'accepted', totalTokens: 4000, costUsd: 0.25, durationMs: 10000, retryCount: 1 },
    ];

    const filtered = selectAdaptiveRoute({
      task: { role: 'implement', difficulty: 'high' },
      history,
      candidates: CANDIDATES,
      budget: { maxCostUsd: 0.5 },
    });
    assert.equal(filtered.selected.routeKey, buildRouteKey(ROUTE_B));
    assert.equal(filtered.explanation.disqualified.length, 1);
    assert.equal(filtered.explanation.disqualified[0].routeKey, buildRouteKey(ROUTE_A));

    const exhausted = selectAdaptiveRoute({
      task: { role: 'implement', difficulty: 'high' },
      history,
      candidates: CANDIDATES,
      budget: { maxCostUsd: 0.05 },
      strictBudget: true,
    });
    assert.equal(exhausted.selected, null);
    assert.ok(exhausted.explanation.factors.includes('budget_exhausted'));
  });

  it('supports manual override, cold-start defaults, opt-out, and deterministic replay', () => {
    const cold = selectAdaptiveRoute({
      task: { role: 'plan', difficulty: 'high' },
      history: [],
      candidates: CANDIDATES,
    });
    assert.equal(cold.statsScope, 'cold_start');
    assert.equal(cold.selected.routeKey, buildRouteKey(ROUTE_A));

    const overridden = selectAdaptiveRoute({
      task: { role: 'plan', difficulty: 'high' },
      history: [],
      candidates: CANDIDATES,
      override: ROUTE_B,
    });
    assert.equal(overridden.overrideApplied, true);
    assert.equal(overridden.selected.routeKey, buildRouteKey(ROUTE_B));

    const history = [
      { id: 1, ...ROUTE_B, role: 'plan', difficulty: 'high', outcome: 'accepted', createdAt: '2026-12-20T09:00:00.000Z' },
      { id: 2, ...ROUTE_B, role: 'plan', difficulty: 'high', outcome: 'accepted', createdAt: '2026-12-20T09:10:00.000Z' },
      { id: 3, ...ROUTE_A, role: 'plan', difficulty: 'high', outcome: 'rejected', createdAt: '2026-12-20T09:20:00.000Z' },
    ];
    const tasks = [
      { taskId: 't1', role: 'plan', difficulty: 'high', createdAt: '2026-12-20T08:50:00.000Z' },
      { taskId: 't2', role: 'plan', difficulty: 'high', createdAt: '2026-12-20T09:30:00.000Z' },
    ];

    const disabled = selectAdaptiveRoute({
      task: tasks[1],
      history,
      candidates: CANDIDATES,
      enabled: false,
    });
    assert.equal(disabled.adaptiveEnabled, false);
    assert.equal(disabled.selected.routeKey, buildRouteKey(ROUTE_A));

    const replay1 = replayAdaptiveRouting({ tasks, history, candidates: CANDIDATES });
    const replay2 = replayAdaptiveRouting({ tasks, history, candidates: CANDIDATES });
    assert.deepEqual(replay1, replay2);
    // t1 happens before any history -> cold start (no future leakage)
    assert.equal(replay1.decisions[0].visibleHistoryCount, 0);
    assert.equal(replay1.decisions[0].selectedRouteKey, buildRouteKey(ROUTE_A));
    // t2 sees all 3 prior outcomes -> flips to ROUTE_B
    assert.equal(replay1.decisions[1].visibleHistoryCount, 3);
    assert.equal(replay1.decisions[1].selectedRouteKey, buildRouteKey(ROUTE_B));
    assert.equal(replay1.summary.changedVsBaseline, 1);

    const text = formatDecisionExplanation(replay1.decisions[1].decision);
    assert.match(text, /gemini-4-neon-medium/);
  });
});

describe('adaptive brain SQLite persistence & app service', () => {
  it('non-destructively upgrades legacy brain_turn_metrics and preserves existing rows', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE brain_turn_metrics (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT,
          goal_id INTEGER,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          by_source_json TEXT NOT NULL DEFAULT '{}',
          brain_injected_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        INSERT INTO brain_turn_metrics (session_id, total_tokens, by_source_json, brain_injected_count, created_at)
        VALUES ('legacy-s1', 321, '{"brief":321}', 2, '2026-12-01T00:00:00.000Z');
      `);

      ensureBrainSchema(db);
      const rows = listAttemptHistory(db);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].sessionId, 'legacy-s1');
      assert.equal(rows[0].totalTokens, 321);
      assert.equal(rows[0].accepted, null);
      assert.equal(rows[0].routeKey, null);
    } finally {
      db.close();
    }
  });

  it('supports attempt recording, idempotent outcome attribution, and reversed-history DB routing', () => {
    const dbA = openMemDb();
    const dbB = openMemDb();
    try {
      const seedDb = (db, winner, loser) => {
        for (let i = 0; i < 5; i += 1) {
          recordAttempt(db, {
            attemptId: `win-${i}`,
            taskId: `tw-${i}`,
            sessionId: `sw-${i}`,
            title: 'Implement migration helper',
            role: 'implement',
            difficulty: 'high',
            ...winner,
            totalTokens: 5000,
            costUsd: 0.25,
            durationMs: 15000,
            outcome: 'pending',
            now: `2026-12-21T10:0${i}:00.000Z`,
          });
          attributeOutcome(db, {
            attemptId: `win-${i}`,
            outcome: 'accepted',
            evidence: { review: 'PASS' },
            now: `2026-12-21T10:0${i}:30.000Z`,
          });

          recordTurnMetrics(db, {
            attemptId: `lose-${i}`,
            taskId: `tl-${i}`,
            sessionId: `sl-${i}`,
            role: 'implement',
            difficulty: 'high',
            ...loser,
            totalTokens: 5000,
            costUsd: 0.25,
            durationMs: 15000,
            outcome: 'pending',
            now: `2026-12-21T11:0${i}:00.000Z`,
          });
          recordAttemptOutcome(db, {
            attemptId: `lose-${i}`,
            outcome: 'rejected',
            evidence: { review: 'FAIL' },
            now: `2026-12-21T11:0${i}:30.000Z`,
          });
        }
      };

      seedDb(dbA, ROUTE_A, ROUTE_B);
      seedDb(dbB, ROUTE_B, ROUTE_A);

      // Idempotent upsert must keep exactly 10 attempt rows, not 20.
      assert.equal(listAttemptHistory(dbA, { withRouteOnly: true }).length, 10);
      assert.equal(listAttemptHistory(dbB, { withRouteOnly: true }).length, 10);

      const dA = chooseRoute(dbA, {
        task: { taskId: 'next', role: 'implement', difficulty: 'high' },
        candidates: CANDIDATES,
      });
      const dB = chooseRoute(dbB, {
        task: { taskId: 'next', role: 'implement', difficulty: 'high' },
        candidates: CANDIDATES,
      });

      assert.equal(dA.selected.routeKey, buildRouteKey(ROUTE_A));
      assert.equal(dB.selected.routeKey, buildRouteKey(ROUTE_B));
      assert.notEqual(dA.selected.routeKey, dB.selected.routeKey);

      const stored = getRoutingDecision(dbA, dA.decisionId);
      assert.equal(stored.selected.routeKey, buildRouteKey(ROUTE_A));
      const explained = explainDecision(dbA, dA.decisionId);
      assert.match(explained.text, /claude:opus:high/);

      const stats = getAdaptiveStats(dbA, { role: 'implement', difficulty: 'high' });
      assert.equal(stats.totalAttempts, 10);
      assert.equal(stats.routes[0].routeKey, buildRouteKey(ROUTE_A));
      assert.equal(stats.routes[0].accepted, 5);

      const replayed = replayDecisions(dbA, {
        tasks: [{ taskId: 'r1', role: 'implement', difficulty: 'high', createdAt: '2026-12-22T00:00:00.000Z' }],
        candidates: CANDIDATES,
      });
      assert.equal(replayed.decisions[0].selectedRouteKey, buildRouteKey(ROUTE_A));

      // Policy persistence & opt-out
      const updated = setAdaptivePolicy(dbB, { enabled: false, weights: { acceptance: 0.7, efficiency: 0.1, latency: 0.1, reliability: 0.1 } });
      assert.equal(updated.enabled, false);
      assert.equal(getAdaptivePolicy(dbB).enabled, false);
      const optOut = chooseRoute(dbB, {
        task: { taskId: 'next-disabled', role: 'implement', difficulty: 'high' },
        candidates: CANDIDATES,
      });
      assert.equal(optOut.adaptiveEnabled, false);
      assert.equal(optOut.selected.routeKey, buildRouteKey(ROUTE_A));
    } finally {
      dbA.close();
      dbB.close();
    }
  });
});
