/**
 * Adaptive Scheduler (`src/app/adaptive-scheduler.mjs`).
 *
 * Bridges:
 *  - Adaptive Brain (`src/app/adaptive-brain.mjs`) — Bayesian route learning & decision logs
 *  - Quota Router (`src/infra/quota-router.mjs`) — real-time pools, cooldowns, reserve & readiness
 *  - Execution Policy (`src/domain/execution-policy.mjs`) — pins, fallback flags & effort caps
 *  - Recovery (`src/app/recovery.mjs`) — checkpoints, reset timers & transactional claims
 *  - Acceptance Evidence (`src/domain/batch-acceptance.mjs`) — attributable per-task review credit
 */
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_CANDIDATE_ROUTES,
  buildRouteKey as makeRouteKey,
} from '../domain/brain/adaptive.mjs';
import { evaluateAcceptanceEvidence } from '../domain/batch-acceptance.mjs';
import { parseReviewResult } from '../domain/batches.mjs';
import {
  allowedEffortsForEngine,
  isEnginePinned,
  isModelPinned,
} from '../domain/execution-policy.mjs';
import {
  markEngineCooldown,
  readQuotaSnapshot,
  selectRouteForTask,
  DEFAULT_RESERVE_THRESHOLD,
  STALE_QUOTA_MS,
} from '../infra/quota-router.mjs';
import { normalizeEngineId } from '../domain/engines.mjs';
import { listAttemptHistory } from '../infra/db/brain.mjs';
import {
  attributeOutcome,
  chooseRoute,
  getAdaptivePolicy,
  recordAttempt,
} from './adaptive-brain.mjs';
import {
  checkpointTask,
  processDueResets,
  scheduleReset,
} from './recovery.mjs';

export const ESCALATION_LADDER = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

const PROVIDER_ERROR_RE =
  /\b(?:402|429)\b|insufficient[_\s-]*(?:balance|credit|quota|funds)|out of (?:usage )?credits|usage limit|hit your [\w\s-]*limit|rate[_\s-]*limit|quota (?:exceeded|reached)|exceeded your (?:current )?quota|credit balance is too low/i;

function isProviderFailure(text) {
  return PROVIDER_ERROR_RE.test(String(text ?? ''));
}

function normalizeEffort(effort) {
  if (typeof effort !== 'string') return null;
  const clean = effort.trim().toLowerCase();
  return clean || null;
}

/**
 * Steps reasoning effort up by one level within the engine's supported effort range.
 * Returns `{ effort, escalated }`.
 */
export function escalateEffort(currentEffort, engine = null) {
  const allowed = allowedEffortsForEngine(engine);
  const current = normalizeEffort(currentEffort);
  if (!current) {
    const next = allowed.includes('high') ? 'high' : allowed[allowed.length - 1] ?? 'high';
    return { effort: next, escalated: true };
  }
  const idx = allowed.indexOf(current);
  if (idx === -1) {
    const globalIdx = ESCALATION_LADDER.indexOf(current);
    const higher = allowed.find((lvl) => ESCALATION_LADDER.indexOf(lvl) > globalIdx);
    return higher
      ? { effort: higher, escalated: true }
      : { effort: current, escalated: false };
  }
  if (idx < allowed.length - 1) {
    return { effort: allowed[idx + 1], escalated: true };
  }
  return { effort: current, escalated: false };
}

/**
 * Determines whether adaptive scheduling is active for a given `(db, batch, task, adaptiveOverride)`.
 */
export function isAdaptiveEnabled(db, { batch = null, task = null, adaptive = undefined } = {}) {
  if (adaptive === false) return false;
  if (task?.adaptive === false) return false;
  if (batch?.preflight?.adaptive === false) return false;
  if (adaptive === true || task?.adaptive === true || batch?.preflight?.adaptive === true) {
    return true;
  }
  if (!db) return false;
  return getAdaptivePolicy(db).enabled;
}

/**
 * Filters candidate routes by task pins, fallback policy, and optional quota availability.
 */
function buildEligibleCandidates({
  db,
  task,
  candidates,
  nowSec,
  readiness,
  reserveThreshold,
  staleMs,
}) {
  const enginePinned = isEnginePinned(task);
  const modelPinned = isModelPinned(task);
  const allowFallback = task?.allowFallback !== false;
  const pinnedEngine = task?.engine ? normalizeEngineId(task.engine) : null;
  const pinnedModel = typeof task?.model === 'string' && task.model.trim() ? task.model.trim() : null;

  let filtered = Array.isArray(candidates) && candidates.length > 0
    ? [...candidates]
    : [...DEFAULT_CANDIDATE_ROUTES];

  if (enginePinned && pinnedEngine) {
    filtered = filtered.filter((c) => normalizeEngineId(c.engine) === pinnedEngine);
  }
  if (modelPinned && pinnedModel) {
    filtered = filtered.filter((c) => c.model === pinnedModel);
  }
  if (!allowFallback && pinnedEngine) {
    filtered = filtered.filter((c) => {
      if (normalizeEngineId(c.engine) !== pinnedEngine) return false;
      if (pinnedModel && c.model !== pinnedModel) return false;
      return true;
    });
  }

  // Ensure an explicitly requested `(engine, model)` is always in the candidate set when allowed.
  if (pinnedEngine && pinnedModel) {
    const exists = filtered.some(
      (c) => normalizeEngineId(c.engine) === pinnedEngine && c.model === pinnedModel,
    );
    if (!exists) {
      filtered.unshift({
        engine: pinnedEngine,
        model: pinnedModel,
        effort: task?.effort || 'medium',
        pool: task?.pool ?? null,
      });
    }
  }

  // Validate each candidate against real-time quota, cooldowns, reserve, and readiness.
  const snapshot = readQuotaSnapshot(db, nowSec, { staleMs, reserveThreshold });
  const available = [];
  const rejected = [];

  for (const cand of filtered) {
    const check = selectRouteForTask({
      db,
      task: {
        engine: cand.engine,
        model: cand.model,
        pool: cand.pool ?? undefined,
        accountId: cand.accountId ?? task?.accountId ?? undefined,
      },
      fallbackChain: [],
      minRemainingThreshold: reserveThreshold,
      staleMs,
      nowSec,
      readiness,
    });
    if (check.launchWorker && !check.waiting) {
      available.push({
        ...cand,
        engine: check.engine,
        model: check.model || cand.model,
        pool: check.pool ?? cand.pool ?? null,
        accountId: check.accountId ?? cand.accountId ?? 'default',
      });
    } else {
      rejected.push({
        engine: cand.engine,
        model: cand.model,
        pool: cand.pool ?? null,
        reason: check.rejected?.[0]?.reason ?? check.reason,
        resetAt: check.nextResetAt ?? check.rejected?.[0]?.resetAt ?? null,
      });
    }
  }

  return { available, rejected, snapshot, filtered };
}

/**
 * Selects a launch route combining Adaptive Brain history and Quota Router availability.
 * When adaptive routing is disabled, delegates strictly to `selectRouteForTask`.
 */
export function selectLaunchRoute(
  db,
  {
    batch = null,
    task = {},
    candidates = DEFAULT_CANDIDATE_ROUTES,
    adaptive = undefined,
    policy = null,
    readiness = null,
    reserveThreshold = DEFAULT_RESERVE_THRESHOLD,
    staleMs = STALE_QUOTA_MS,
    nowMs = Date.now(),
    now = new Date(nowMs).toISOString(),
  } = {},
) {
  const nowSec = Math.floor(nowMs / 1000);
  const enabled = isAdaptiveEnabled(db, { batch, task, adaptive });

  if (!enabled) {
    const allowFallback = task?.allowFallback !== false && !isEnginePinned(task);
    const quotaRoute = selectRouteForTask({
      db,
      task,
      ...(allowFallback ? {} : { fallbackChain: [] }),
      minRemainingThreshold: reserveThreshold,
      staleMs,
      nowSec,
      readiness,
    });
    return {
      ...quotaRoute,
      effort: task?.effort ?? null,
      decisionId: null,
      adaptiveEnabled: false,
    };
  }

  const { available, rejected, filtered } = buildEligibleCandidates({
    db,
    task,
    candidates,
    nowSec,
    readiness,
    reserveThreshold,
    staleMs,
  });

  if (available.length === 0) {
    let nextResetAt = null;
    for (const r of rejected) {
      if (typeof r.resetAt === 'number' && Number.isFinite(r.resetAt) && r.resetAt > nowSec) {
        if (nextResetAt === null || r.resetAt < nextResetAt) nextResetAt = r.resetAt;
      }
    }
    const primary = filtered[0] ?? { engine: task?.engine || 'claude', model: task?.model || '', pool: task?.pool ?? null };
    return {
      engine: normalizeEngineId(primary.engine) || 'claude',
      model: primary.model || task?.model || '',
      pool: primary.pool ?? null,
      accountId: task?.accountId ?? 'default',
      effort: task?.effort ?? null,
      fallbackUsed: false,
      waiting: true,
      status: 'waiting',
      launchWorker: false,
      nextResetAt,
      reason: nextResetAt !== null ? 'all_exhausted_wait' : 'all_exhausted_default',
      rejected,
      decisionId: null,
      adaptiveEnabled: true,
    };
  }

  const override = isEnginePinned(task) && isModelPinned(task) && task?.engine && task?.model
    ? {
        engine: normalizeEngineId(task.engine),
        model: task.model,
        effort: task.effort || 'medium',
      }
    : null;

  const decision = chooseRoute(db, {
    task: {
      taskId: task?.id ?? task?.taskId ?? null,
      role: task?.role ?? undefined,
      difficulty: task?.difficulty ?? undefined,
      title: task?.title ?? '',
      prompt: task?.prompt ?? '',
      goalId: batch?.goalId ?? task?.goalId ?? null,
    },
    candidates: available,
    override,
    policy: { ...(policy ?? {}), enabled: true },
    persist: true,
    nowMs,
    now,
  });

  const sel = decision.selected ?? available[0];
  const requestedEngine = task?.engine ? normalizeEngineId(task.engine) : null;
  const fallbackUsed = Boolean(requestedEngine && sel.engine !== requestedEngine);

  return {
    engine: sel.engine,
    model: sel.model,
    effort: sel.effort ?? task?.effort ?? null,
    pool: sel.pool ?? null,
    accountId: sel.accountId ?? 'default',
    fallbackUsed,
    waiting: false,
    status: 'ready',
    launchWorker: true,
    nextResetAt: null,
    reason: decision.reason ?? `adaptive:${decision.statsScope ?? 'learned'}`,
    statsScope: decision.statsScope ?? null,
    decisionId: decision.decisionId ?? null,
    decision,
    rejected,
    adaptiveEnabled: true,
  };
}

/**
 * Records the start of a routed task attempt in `brain_turn_metrics`.
 * Leaves `accepted: null` until verified review evidence arrives.
 */
export function recordTaskAttemptStart(
  db,
  {
    batch = null,
    task = {},
    sessionId,
    route = {},
    attemptId = `att_${randomUUID()}`,
    retryCount = 0,
    now = new Date().toISOString(),
  },
) {
  if (!db || !sessionId) return null;
  try {
    return recordAttempt(db, {
      sessionId,
      taskId: task?.id != null ? String(task.id) : null,
      attemptId,
      role: task?.role ?? route?.decision?.role ?? undefined,
      difficulty: task?.difficulty ?? route?.decision?.difficulty ?? undefined,
      title: task?.title ?? '',
      prompt: task?.prompt ?? '',
      engine: route?.engine ?? task?.engine ?? null,
      model: route?.model ?? task?.model ?? null,
      effort: route?.effort ?? task?.effort ?? null,
      pool: route?.pool ?? task?.pool ?? null,
      providerAccount: route?.accountId ?? 'default',
      outcome: 'pending',
      accepted: null,
      retryCount,
      decisionId: route?.decisionId ?? null,
      createdAt: now,
    });
  } catch {
    return null;
  }
}

/**
 * Updates an existing task attempt with its terminal execution outcome and metrics.
 */
export function recordTaskAttemptFinish(
  db,
  {
    attemptId,
    sessionId = null,
    task = null,
    outcome = 'pending',
    accepted = null,
    durationMs = null,
    retryCount = undefined,
    costUsd = null,
    inputTokens = null,
    outputTokens = null,
    evidence = null,
    now = new Date().toISOString(),
  },
) {
  if (!db || !attemptId) return null;
  try {
    return attributeOutcome(db, {
      attemptId,
      sessionId,
      taskId: task?.id != null ? String(task.id) : undefined,
      outcome,
      accepted,
      durationMs,
      ...(retryCount !== undefined ? { retryCount } : {}),
      costUsd,
      inputTokens,
      outputTokens,
      evidence,
      updatedAt: now,
    });
  } catch {
    return null;
  }
}

function findLatestAttemptForTask(db, task) {
  const taskIdStr = task?.id != null ? String(task.id) : null;
  if (taskIdStr) {
    const byTask = listAttemptHistory(db, { taskId: taskIdStr, order: 'desc', limit: 1 });
    if (byTask.length > 0) return byTask[0];
  }
  if (task?.sessionId) {
    const bySession = listAttemptHistory(db, { sessionId: task.sessionId, order: 'desc', limit: 1 });
    if (bySession.length > 0) return bySession[0];
  }
  return null;
}

/**
 * Attributes review acceptance evidence individually to each work task's latest attempt
 * so future adaptive routing learns from verified per-task outcomes.
 */
export function attributeReviewEvidence(
  db,
  {
    batch,
    review = null,
    snapshot = null,
    summary = '',
    now = new Date().toISOString(),
  },
) {
  if (!db || !batch) return { attributed: [], evaluation: null };

  const workTasks = (batch.tasks ?? []).filter(
    (t) => !String(t.title ?? '').startsWith('[Resolve & Unblock]') && !String(t.title ?? '').startsWith('[Merge into base]'),
  );
  const attributed = [];

  if (snapshot && Array.isArray(snapshot.checks) && snapshot.checks.length > 0) {
    const evaluation = evaluateAcceptanceEvidence(snapshot, summary);
    for (let i = 0; i < evaluation.checks.length; i += 1) {
      const check = evaluation.checks[i];
      const task = workTasks[i] ?? null;
      if (!task) continue;
      const latest = findLatestAttemptForTask(db, task);
      if (!latest?.attemptId) continue;

      let outcome = 'pending';
      let accepted = null;
      if (check.status === 'pass') {
        outcome = 'accepted';
        accepted = true;
      } else if (check.status === 'fail') {
        outcome = 'rejected';
        accepted = false;
      }
      if (accepted === null) continue;

      const updated = attributeOutcome(db, {
        attemptId: latest.attemptId,
        outcome,
        accepted,
        evidence: {
          reviewId: review?.id ?? null,
          checkId: check.id,
          status: check.status,
          detail: check.detail,
          overallVerdict: evaluation.overallVerdict,
        },
        updatedAt: now,
      });
      if (updated) {
        attributed.push({ taskId: task.id, attemptId: latest.attemptId, checkId: check.id, outcome, accepted });
      }
    }
    return { attributed, evaluation };
  }

  // Fallback when no acceptance snapshot is attached: attribute overall review verdict.
  const overall = parseReviewResult(summary);
  if (!overall?.pass && !overall?.needsFix && overall?.verdict == null) {
    return { attributed, evaluation: null };
  }
  const accepted = Boolean(overall.pass);
  const outcome = accepted ? 'accepted' : 'rejected';
  for (const task of workTasks) {
    if (task.status !== 'done') continue;
    const latest = findLatestAttemptForTask(db, task);
    if (!latest?.attemptId) continue;
    const updated = attributeOutcome(db, {
      attemptId: latest.attemptId,
      outcome,
      accepted,
      evidence: {
        reviewId: review?.id ?? null,
        source: 'batch_review',
        verdict: accepted ? 'pass' : 'needs_fix',
      },
      updatedAt: now,
    });
    if (updated) {
      attributed.push({ taskId: task.id, attemptId: latest.attemptId, outcome, accepted });
    }
  }
  return { attributed, evaluation: null };
}

/**
 * Escalates a task's reasoning effort and/or upgrades to a stronger authorized route
 * after a verification or execution failure.
 */
export function escalateTaskRoute(
  db,
  {
    task = {},
    reason = 'verification_failure',
    nowSec = Math.floor(Date.now() / 1000),
    readiness = null,
    reserveThreshold = DEFAULT_RESERVE_THRESHOLD,
    staleMs = STALE_QUOTA_MS,
  },
) {
  const currentEngine = normalizeEngineId(task?.engine) || 'claude';
  const currentEffort = task?.effort || 'medium';
  const step = escalateEffort(currentEffort, currentEngine);
  const allowFallback = task?.allowFallback !== false && !isEnginePinned(task);

  const checkCurrent = selectRouteForTask({
    db,
    task: {
      engine: currentEngine,
      model: task?.model ?? undefined,
      pool: task?.pool ?? undefined,
      accountId: task?.accountId ?? undefined,
    },
    fallbackChain: [],
    minRemainingThreshold: reserveThreshold,
    staleMs,
    nowSec,
    readiness,
  });

  if (checkCurrent.launchWorker && !checkCurrent.waiting && step.escalated) {
    return {
      engine: currentEngine,
      model: task?.model || checkCurrent.model || '',
      effort: step.effort,
      pool: checkCurrent.pool ?? task?.pool ?? null,
      accountId: checkCurrent.accountId ?? 'default',
      escalated: true,
      switchedRoute: false,
      waiting: false,
      nextResetAt: null,
      reason: `${reason}:effort:${currentEffort}->${step.effort}`,
    };
  }

  // Upgrade to a stronger authorized model/engine if fallback is permitted.
  if (allowFallback) {
    const upgradeChain = [
      { engine: 'claude', model: 'opus', effort: 'high', pool: null },
      { engine: 'claude', model: 'sonnet', effort: 'high', pool: null },
      { engine: 'agy', model: 'claude-opus-5-5-medium', effort: 'high', pool: 'claude' },
      { engine: 'agy', model: 'gemini-4-neon-medium', effort: 'high', pool: 'gemini' },
    ];
    const currentKey = makeRouteKey({ engine: currentEngine, model: task?.model || '', effort: currentEffort });
    for (const cand of upgradeChain) {
      if (makeRouteKey(cand) === currentKey) continue;
      if (isModelPinned(task) && task?.model && cand.model !== task.model) continue;
      const check = selectRouteForTask({
        db,
        task: { engine: cand.engine, model: cand.model, pool: cand.pool ?? undefined },
        fallbackChain: [],
        minRemainingThreshold: reserveThreshold,
        staleMs,
        nowSec,
        readiness,
      });
      if (check.launchWorker && !check.waiting) {
        return {
          engine: check.engine,
          model: check.model || cand.model,
          effort: cand.effort,
          pool: check.pool ?? cand.pool ?? null,
          accountId: check.accountId ?? 'default',
          escalated: true,
          switchedRoute: check.engine !== currentEngine || check.model !== task?.model,
          waiting: false,
          nextResetAt: null,
          reason: `${reason}:upgrade:${currentEngine}->${check.engine}`,
        };
      }
    }
  }

  if (checkCurrent.waiting) {
    return {
      engine: currentEngine,
      model: task?.model ?? '',
      effort: step.effort,
      pool: task?.pool ?? null,
      accountId: task?.accountId ?? 'default',
      escalated: false,
      switchedRoute: false,
      waiting: true,
      nextResetAt: checkCurrent.nextResetAt ?? null,
      reason: 'escalation_blocked_quota',
    };
  }

  return {
    engine: currentEngine,
    model: task?.model ?? '',
    effort: step.effort,
    pool: task?.pool ?? null,
    accountId: task?.accountId ?? 'default',
    escalated: step.escalated,
    switchedRoute: false,
    waiting: false,
    nextResetAt: null,
    reason: step.escalated ? `${reason}:effort:${step.effort}` : `${reason}:at_max_effort`,
  };
}

/**
 * Handles a failed task attempt by checkpointing its state and choosing:
 *  - `switch_route`: provider error with an authorized fallback route available
 *  - `wait_reset`: provider error (or exhausted quota) with no available route; schedules reset timer
 *  - `escalate`: non-provider failure within retry budget; escalates effort/route
 *  - `exhausted`: retries exhausted; let batch runner block/resolve
 */
export function handleTaskFailure(
  db,
  {
    batch,
    task,
    sessionId = null,
    error = '',
    maxTaskRetries = 1,
    priorRetries = 0,
    nowMs = Date.now(),
    now = new Date(nowMs).toISOString(),
    readiness = null,
    reserveThreshold = DEFAULT_RESERVE_THRESHOLD,
    staleMs = STALE_QUOTA_MS,
  },
) {
  const nowSec = Math.floor(nowMs / 1000);
  const providerErr = isProviderFailure(error);

  if (providerErr) {
    const failedEngine = normalizeEngineId(task?.engine);
    if (failedEngine) {
      markEngineCooldown(failedEngine, {
        db,
        pool: task?.pool ?? null,
        accountId: task?.accountId ?? null,
        reason: 'provider_error',
        nowMs,
      });
    }

    const allowFallback = task?.allowFallback !== false && !isEnginePinned(task);
    const alt = selectRouteForTask({
      db,
      task: {
        ...task,
        engine: allowFallback ? undefined : task?.engine,
        model: allowFallback ? undefined : task?.model,
      },
      ...(allowFallback ? {} : { fallbackChain: [] }),
      minRemainingThreshold: reserveThreshold,
      staleMs,
      nowSec,
      readiness,
    });

    const cp = checkpointTask(db, {
      batchId: batch.id,
      taskId: task.id,
      sessionId,
      reason: alt.launchWorker && !alt.waiting ? 'provider_switch' : 'waiting_reset',
      route: { engine: task?.engine ?? null, model: task?.model ?? null, effort: task?.effort ?? null },
      error: String(error ?? '').slice(0, 500),
      summary: String(error ?? '').slice(0, 300),
      resetAt: alt.nextResetAt ? alt.nextResetAt * 1000 : null,
      nowMs,
      now,
    });

    if (alt.launchWorker && !alt.waiting && (alt.engine !== failedEngine || alt.model !== task?.model)) {
      return {
        action: 'switch_route',
        route: {
          engine: alt.engine,
          model: alt.model,
          effort: task?.effort ?? null,
          pool: alt.pool ?? null,
          accountId: alt.accountId ?? 'default',
          reason: alt.reason,
        },
        checkpoint: cp.checkpoint,
        reason: 'provider_quota_switch',
      };
    }

    const resetMs = alt.nextResetAt ? alt.nextResetAt * 1000 : nowMs + 5 * 60_000;
    scheduleReset(db, cp.checkpoint.id, { resetAt: resetMs, nowMs, now });
    return {
      action: 'wait_reset',
      resetAt: resetMs,
      checkpoint: cp.checkpoint,
      reason: 'all_routes_exhausted',
    };
  }

  // Non-provider / verification failure: escalate within retry budget.
  if (priorRetries >= maxTaskRetries) {
    return {
      action: 'exhausted',
      reason: 'max_task_retries_reached',
    };
  }

  const escalated = escalateTaskRoute(db, {
    task,
    reason: 'verification_failure',
    nowSec,
    readiness,
    reserveThreshold,
    staleMs,
  });

  const cp = checkpointTask(db, {
    batchId: batch.id,
    taskId: task.id,
    sessionId,
    reason: escalated.waiting ? 'waiting_reset' : 'escalated_retry',
    route: { engine: escalated.engine, model: escalated.model, effort: escalated.effort },
    error: String(error ?? '').slice(0, 500),
    summary: `Escalated after failure: ${String(error ?? '').slice(0, 200)}`,
    resetAt: escalated.nextResetAt ? escalated.nextResetAt * 1000 : null,
    nowMs,
    now,
  });

  if (escalated.waiting) {
    const resetMs = escalated.nextResetAt ? escalated.nextResetAt * 1000 : nowMs + 5 * 60_000;
    scheduleReset(db, cp.checkpoint.id, { resetAt: resetMs, nowMs, now });
    return {
      action: 'wait_reset',
      resetAt: resetMs,
      checkpoint: cp.checkpoint,
      reason: escalated.reason,
    };
  }

  return {
    action: 'escalate',
    route: escalated,
    checkpoint: cp.checkpoint,
    reason: escalated.reason,
  };
}

/**
 * Claims due reset-waiting checkpoints and invokes `onClaim` for each so workers
 * or the batch runner can resume individual tasks without blocking peers.
 */
export function recoverWaitingTasks(
  db,
  {
    nowMs = Date.now(),
    now = new Date(nowMs).toISOString(),
    workerId = 'worker',
    limit = 50,
    onClaim = null,
  } = {},
) {
  if (!db) return { claimed: [], blocked: [], skipped: [] };
  return processDueResets(db, { nowMs, now, workerId, limit, onClaim });
}
