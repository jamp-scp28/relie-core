/**
 * Application-layer Adaptive Brain service (`src/app/adaptive-brain.mjs`).
 *
 * Connects the pure Bayesian scoring & replay engine (`src/domain/brain/adaptive.mjs`)
 * to persistent SQLite attempt history and routing decision logs (`src/infra/db/brain.mjs`).
 */
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_BUDGET,
  DEFAULT_CANDIDATE_ROUTES,
  DEFAULT_PRIOR,
  DEFAULT_WEIGHTS,
  aggregateRouteStats,
  classifyTask,
  formatDecisionExplanation,
  normalizeBudget,
  normalizePrior,
  normalizeWeights,
  replayAdaptiveRouting,
  selectAdaptiveRoute,
} from '../domain/brain/adaptive.mjs';
import {
  ensureBrainSchema,
  getRoutingDecision,
  listAttemptHistory,
  listRoutingDecisions,
  recordAttemptOutcome,
  recordRoutingDecision,
  recordTurnMetrics,
} from '../infra/db/brain.mjs';

const POLICY_META_KEY = 'adaptive_policy_json';

export function defaultAdaptivePolicy() {
  return {
    enabled: true,
    weights: { ...DEFAULT_WEIGHTS },
    budget: { ...DEFAULT_BUDGET },
    prior: { ...DEFAULT_PRIOR },
    halfLifeMs: null,
    strictBudget: true,
    policyVersion: 'v1',
  };
}

/**
 * Reads the persisted Adaptive Brain policy from `brain_meta`, merged with defaults.
 */
export function getAdaptivePolicy(db) {
  ensureBrainSchema(db);
  const base = defaultAdaptivePolicy();
  const row = db.prepare('SELECT value FROM brain_meta WHERE key = ?1').get(POLICY_META_KEY);
  if (!row?.value) return base;
  try {
    const parsed = JSON.parse(row.value);
    return {
      enabled: parsed.enabled !== false,
      weights: normalizeWeights(parsed.weights),
      budget: normalizeBudget(parsed.budget),
      prior: normalizePrior(parsed.prior),
      halfLifeMs:
        typeof parsed.halfLifeMs === 'number' && Number.isFinite(parsed.halfLifeMs) && parsed.halfLifeMs > 0
          ? parsed.halfLifeMs
          : null,
      strictBudget: parsed.strictBudget !== false,
      policyVersion: typeof parsed.policyVersion === 'string' && parsed.policyVersion ? parsed.policyVersion : 'v1',
    };
  } catch {
    return base;
  }
}

/**
 * Updates and persists the Adaptive Brain policy in `brain_meta`.
 */
export function setAdaptivePolicy(db, patch = {}) {
  ensureBrainSchema(db);
  const current = getAdaptivePolicy(db);
  const next = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
    weights: patch.weights ? normalizeWeights(patch.weights) : current.weights,
    budget: patch.budget ? normalizeBudget({ ...current.budget, ...patch.budget }) : current.budget,
    prior: patch.prior ? normalizePrior({ ...current.prior, ...patch.prior }) : current.prior,
    halfLifeMs:
      patch.halfLifeMs === null
        ? null
        : typeof patch.halfLifeMs === 'number' && Number.isFinite(patch.halfLifeMs) && patch.halfLifeMs > 0
          ? patch.halfLifeMs
          : current.halfLifeMs,
    strictBudget: patch.strictBudget !== undefined ? Boolean(patch.strictBudget) : current.strictBudget,
    policyVersion:
      typeof patch.policyVersion === 'string' && patch.policyVersion.trim()
        ? patch.policyVersion.trim()
        : current.policyVersion,
  };
  db.prepare(
    `INSERT INTO brain_meta (key, value) VALUES (?1, ?2)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(POLICY_META_KEY, JSON.stringify(next));
  return next;
}

/**
 * Records a routed execution attempt (with optional outcome and token/cost/latency metrics).
 * Automatically classifies `role` and `difficulty` if omitted and task text is provided.
 */
export function recordAttempt(db, input = {}) {
  const needsClassify = !input.role || !input.difficulty;
  const cls = needsClassify
    ? classifyTask({
        role: input.role,
        difficulty: input.difficulty,
        title: input.title,
        prompt: input.prompt,
        text: input.text,
        fileCount: input.fileCount,
        estimatedComplexity: input.estimatedComplexity,
        tags: input.tags,
      })
    : { role: input.role, difficulty: input.difficulty };

  return recordTurnMetrics(db, {
    ...input,
    role: input.role ?? cls.role,
    difficulty: input.difficulty ?? cls.difficulty,
  });
}

/**
 * Attributes a final or review outcome to an existing attempt (idempotent upsert by `attemptId`).
 */
export function attributeOutcome(db, input = {}) {
  return recordAttemptOutcome(db, input);
}

/**
 * Chooses the best route for a task using persisted attempt history and policy.
 * Optionally persists the decision record to `brain_routing_decisions`.
 */
export function chooseRoute(
  db,
  {
    task = {},
    candidates = DEFAULT_CANDIDATE_ROUTES,
    override = null,
    policy = null,
    persist = true,
    decisionId = null,
    nowMs = null,
    now = new Date().toISOString(),
    historyLimit = 2000,
  } = {},
) {
  ensureBrainSchema(db);
  const storedPolicy = getAdaptivePolicy(db);
  const effectivePolicy = {
    enabled: policy?.enabled !== undefined ? Boolean(policy.enabled) : storedPolicy.enabled,
    weights: policy?.weights ? normalizeWeights(policy.weights) : storedPolicy.weights,
    budget: policy?.budget ? normalizeBudget({ ...storedPolicy.budget, ...policy.budget }) : storedPolicy.budget,
    prior: policy?.prior ? normalizePrior({ ...storedPolicy.prior, ...policy.prior }) : storedPolicy.prior,
    halfLifeMs: policy?.halfLifeMs !== undefined ? policy.halfLifeMs : storedPolicy.halfLifeMs,
    strictBudget: policy?.strictBudget !== undefined ? Boolean(policy.strictBudget) : storedPolicy.strictBudget,
    policyVersion: policy?.policyVersion ?? storedPolicy.policyVersion,
  };

  const history = effectivePolicy.enabled
    ? listAttemptHistory(db, { withRouteOnly: true, order: 'asc', limit: historyLimit })
    : [];

  const result = selectAdaptiveRoute({
    task,
    history,
    candidates,
    weights: effectivePolicy.weights,
    budget: effectivePolicy.budget,
    prior: effectivePolicy.prior,
    enabled: effectivePolicy.enabled,
    override,
    nowMs: nowMs ?? Date.parse(now),
    halfLifeMs: effectivePolicy.halfLifeMs,
    strictBudget: effectivePolicy.strictBudget,
  });

  const finalDecisionId = decisionId ?? `dec_${randomUUID()}`;
  const fullDecision = {
    decisionId: finalDecisionId,
    taskId: task.taskId ?? task.id ?? null,
    sessionId: task.sessionId ?? null,
    goalId: task.goalId ?? null,
    policyVersion: effectivePolicy.policyVersion,
    createdAt: now,
    ...result,
  };

  if (persist) {
    recordRoutingDecision(db, fullDecision);
  }

  return fullDecision;
}

/**
 * Returns a human-readable explanation and structured details for a decision ID or object.
 */
export function explainDecision(db, decisionOrId) {
  const decision = typeof decisionOrId === 'string' ? getRoutingDecision(db, decisionOrId) : decisionOrId;
  if (!decision) return null;
  return {
    decisionId: decision.decisionId ?? null,
    summary: decision.explanation?.summary ?? decision.reason ?? '',
    text: formatDecisionExplanation(decision),
    explanation: decision.explanation ?? {},
    selected: decision.selected ?? null,
    role: decision.role,
    difficulty: decision.difficulty,
    statsScope: decision.statsScope ?? null,
    adaptiveEnabled: decision.adaptiveEnabled,
    overrideApplied: decision.overrideApplied,
  };
}

/**
 * Deterministic replay over supplied tasks against persisted (or supplied) attempt history.
 */
export function replayDecisions(
  db,
  {
    tasks = [],
    history = null,
    candidates = DEFAULT_CANDIDATE_ROUTES,
    policy = null,
    nowMs = null,
    limit = 2000,
  } = {},
) {
  const storedPolicy = getAdaptivePolicy(db);
  const effectivePolicy = {
    enabled: policy?.enabled !== undefined ? Boolean(policy.enabled) : storedPolicy.enabled,
    weights: policy?.weights ? normalizeWeights(policy.weights) : storedPolicy.weights,
    budget: policy?.budget ? normalizeBudget({ ...storedPolicy.budget, ...policy.budget }) : storedPolicy.budget,
    prior: policy?.prior ? normalizePrior({ ...storedPolicy.prior, ...policy.prior }) : storedPolicy.prior,
    halfLifeMs: policy?.halfLifeMs !== undefined ? policy.halfLifeMs : storedPolicy.halfLifeMs,
    strictBudget: policy?.strictBudget !== undefined ? Boolean(policy.strictBudget) : storedPolicy.strictBudget,
  };

  const rows =
    Array.isArray(history)
      ? history
      : listAttemptHistory(db, { withRouteOnly: true, order: 'asc', limit });

  return replayAdaptiveRouting({
    tasks,
    history: rows,
    candidates,
    weights: effectivePolicy.weights,
    budget: effectivePolicy.budget,
    prior: effectivePolicy.prior,
    enabled: effectivePolicy.enabled,
    nowMs,
    halfLifeMs: effectivePolicy.halfLifeMs,
    strictBudget: effectivePolicy.strictBudget,
  });
}

/**
 * Returns aggregated per-route posterior statistics and current policy.
 */
export function getAdaptiveStats(db, { role = null, difficulty = null, limit = 2000, nowMs = null } = {}) {
  const policy = getAdaptivePolicy(db);
  const history = listAttemptHistory(db, {
    role,
    difficulty,
    withRouteOnly: true,
    order: 'asc',
    limit,
  });
  const statsMap = aggregateRouteStats(history, {
    role,
    difficulty,
    prior: policy.prior,
    nowMs,
    halfLifeMs: policy.halfLifeMs,
  });
  const routes = [...statsMap.values()].sort((a, b) => {
    if (b.posterior.mean !== a.posterior.mean) return b.posterior.mean - a.posterior.mean;
    return a.routeKey.localeCompare(b.routeKey);
  });
  const recentDecisions = listRoutingDecisions(db, { role, difficulty, limit: 20 });
  return {
    policy,
    totalAttempts: history.length,
    routes,
    recentDecisions,
  };
}
