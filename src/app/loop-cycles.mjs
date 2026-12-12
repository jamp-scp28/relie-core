/**
 * App-level glue for loop review cycles: decides whether a step transition that
 * completes a review round should keep the loop going or pause it, records each
 * completed round, and summarizes where every cycle stands.
 */

import {
  DEFAULT_GOAL_CAP,
  evaluateRoundEnd,
  parseRoundOutcome,
  validateCycles,
} from '../domain/loop-cycles.mjs';
import { normalizeTemplateSteps } from '../domain/loop-ledger.mjs';
import { countLoopRounds, latestLoopRound, listLoopRounds, recordLoopRound } from '../infra/db/loop-rounds.mjs';

function cleanKey(key) {
  if (typeof key === 'string') return key.trim();
  if (key == null) return null;
  return String(key).trim();
}

function toPositiveInt(raw, fallback) {
  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : fallback;
}

/**
 * Finds the cycle whose body is being wrapped: `fromKey` is the last body step and
 * `toKey` is the first body step. Returns the cycle or `null`.
 */
function completingCycle(cycles, fromKey, toKey) {
  if (!fromKey || !toKey) return null;
  for (const cycle of cycles) {
    const body = cycle.body;
    if (body.length === 0) continue;
    if (fromKey === body[body.length - 1] && toKey === body[0]) {
      return cycle;
    }
  }
  return null;
}

/**
 * Evaluates a loop step transition (`fromKey` -> `toKey`) against the template's
 * review cycles and records a completed round when the loop wraps back to the start
 * of a cycle body. Going backward is not a failure: only an actual wrap-around is
 * treated as the end of a round, and it is then evaluated (not failed) against the
 * cycle's exit/cap rules.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {{
 *   cycles?: unknown,
 *   steps?: unknown,
 *   fromKey?: string | null,
 *   toKey?: string | null,
 *   outcomeText?: string | null,
 *   facts?: { cap?: number, goalCap?: number, budgetMs?: number, startedAt?: string } | null,
 *   now?: string,
 * }} input
 * @returns {{
 *   action: 'continue' | 'pause',
 *   kind: string | null,
 *   reason: string,
 *   cycle: string | null,
 *   round: number | null,
 * }}
 */
export function onStepTransition(
  db,
  goalId,
  { cycles = [], steps = [], fromKey = null, toKey = null, outcomeText = null, facts = null, now = new Date().toISOString() } = {},
) {
  const normalizedSteps = normalizeTemplateSteps(steps);

  let normalizedCycles;
  try {
    normalizedCycles = validateCycles(cycles, normalizedSteps);
  } catch {
    // Invalid cycle definitions must not crash the worker; treat them as absent.
    normalizedCycles = [];
  }

  const from = cleanKey(fromKey);
  const to = cleanKey(toKey);

  const cycle = completingCycle(normalizedCycles, from, to);
  if (!cycle) {
    return { action: 'continue', kind: null, reason: 'not a cycle round boundary', cycle: null, round: null };
  }

  const round = countLoopRounds(db, goalId, { cycleId: cycle.id }) + 1;
  const outcome = parseRoundOutcome(outcomeText);
  const previous = latestLoopRound(db, goalId, cycle.id)?.outcome ?? null;

  const factsObj = facts && typeof facts === 'object' && !Array.isArray(facts) ? facts : {};
  const goalRounds = countLoopRounds(db, goalId);
  const timeBudget = buildTimeBudget(factsObj, now);

  const decision = evaluateRoundEnd({
    cycle,
    round,
    outcome,
    previous,
    cap: factsObj.cap !== undefined ? Number(factsObj.cap) : undefined,
    goalCap: factsObj.goalCap !== undefined ? Number(factsObj.goalCap) : DEFAULT_GOAL_CAP,
    goalRounds,
    timeBudget,
  });

  recordLoopRound(db, {
    goalId,
    cycleId: cycle.id,
    round,
    stepKey: to,
    outcome,
    now,
  });

  return { action: decision.action, kind: decision.kind, reason: decision.reason, cycle: cycle.id, round };
}

function buildTimeBudget(facts, now) {
  const budgetMs = facts.budgetMs != null ? Number(facts.budgetMs) : NaN;
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) return null;
  const startedAt = typeof facts.startedAt === 'string' && facts.startedAt.trim() ? facts.startedAt.trim() : null;
  if (!startedAt) return null;
  const startedMs = Date.parse(startedAt);
  const nowMs = Date.parse(now);
  if (!Number.isFinite(startedMs) || !Number.isFinite(nowMs)) return null;
  return { elapsedMs: nowMs - startedMs, budgetMs };
}

/**
 * Summarizes where each review cycle of a goal's loop stands: rounds completed,
 * remaining budget, latest head/outcome, and a coarse `state`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {{ cycles?: unknown, steps?: unknown }} [input]
 */
export function cycleStatus(db, goalId, { cycles = [], steps = [] } = {}) {
  const normalizedSteps = normalizeTemplateSteps(steps);
  let normalizedCycles;
  try {
    normalizedCycles = validateCycles(cycles, normalizedSteps);
  } catch {
    normalizedCycles = [];
  }

  return normalizedCycles.map((cycle) => {
    const rounds = listLoopRounds(db, goalId, { cycleId: cycle.id });
    const completed = rounds.length;
    const latest = rounds[rounds.length - 1] ?? null;
    const outcome = latest?.outcome ?? null;

    const exited =
      Boolean(outcome) &&
      (cycle.exit === 'passed'
        ? outcome.passed === true
        : (outcome.findings?.new ?? 0) === 0);
    const capped = completed >= toPositiveInt(cycle.maxRounds, 0) && !exited;
    const state = completed === 0 ? 'idle' : exited ? 'done' : capped ? 'capped' : 'running';

    return {
      cycle: cycle.id,
      exit: cycle.exit,
      maxRounds: cycle.maxRounds,
      round: completed,
      remaining: Math.max(0, toPositiveInt(cycle.maxRounds, 0) - completed),
      head: outcome?.head ?? latest?.stepKey ?? null,
      lastOutcome: outcome,
      state,
    };
  });
}
