/**
 * Pure, deterministic Adaptive Brain domain engine (`src/domain/brain/adaptive.mjs`).
 *
 * Provides:
 *  - Role & difficulty task classification
 *  - Canonical route keys (`engine:model:effort`)
 *  - Bayesian Beta-Binomial acceptance scoring with recency decay
 *  - Efficiency (tokens/cost), latency, and retry/reliability scoring
 *  - Budget constraint enforcement
 *  - Cold-start defaults & manual overrides & opt-out (`enabled: false`)
 *  - Explainable decision records and deterministic chronological replay
 *
 * Zero I/O, zero randomness, zero wall-clock assumptions when `nowMs` is passed.
 */

export const ADAPTIVE_ROLES = Object.freeze([
  'plan',
  'implement',
  'review',
  'search',
  'debug',
  'test',
  'fast',
  'heavy',
  'execute',
  'medium',
]);

export const ADAPTIVE_DIFFICULTIES = Object.freeze(['low', 'medium', 'high', 'critical']);

export const DEFAULT_EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high']);

export const ATTEMPT_OUTCOMES = Object.freeze([
  'accepted',
  'rejected',
  'failed',
  'timeout',
  'cancelled',
  'interrupted',
  'retry',
  'pending',
]);

export const DEFAULT_WEIGHTS = Object.freeze({
  acceptance: 0.5,
  efficiency: 0.2,
  latency: 0.15,
  reliability: 0.15,
});

export const DEFAULT_PRIOR = Object.freeze({
  alpha: 2,
  beta: 2,
});

export const DEFAULT_BUDGET = Object.freeze({
  maxCostUsd: null,
  maxTokens: null,
  maxLatencyMs: null,
  maxRetries: null,
});

export const DEFAULT_CANDIDATE_ROUTES = Object.freeze([
  Object.freeze({ engine: 'claude', model: 'opus', effort: 'high', pool: null }),
  Object.freeze({ engine: 'claude', model: 'sonnet', effort: 'medium', pool: null }),
  Object.freeze({ engine: 'claude', model: 'haiku', effort: 'low', pool: null }),
  Object.freeze({ engine: 'agy', model: 'gemini-4-neon-medium', effort: 'medium', pool: 'gemini' }),
  Object.freeze({ engine: 'agy', model: 'gemini-4-hydrogen-medium', effort: 'low', pool: 'gemini' }),
  Object.freeze({ engine: 'agy', model: 'claude-opus-5-5-medium', effort: 'high', pool: 'claude' }),
]);

/**
 * Cold-start preferred routes keyed by `${role}:${difficulty}` or `${role}`.
 * Used when `enabled === false` or when no historical observations exist.
 */
export const DEFAULT_COLD_START_ROUTING = Object.freeze({
  'plan:critical': Object.freeze({ engine: 'claude', model: 'opus', effort: 'high', pool: null }),
  'plan:high': Object.freeze({ engine: 'claude', model: 'opus', effort: 'high', pool: null }),
  plan: Object.freeze({ engine: 'claude', model: 'opus', effort: 'high', pool: null }),
  'review:critical': Object.freeze({ engine: 'claude', model: 'opus', effort: 'high', pool: null }),
  review: Object.freeze({ engine: 'claude', model: 'opus', effort: 'high', pool: null }),
  heavy: Object.freeze({ engine: 'claude', model: 'opus', effort: 'high', pool: null }),
  search: Object.freeze({ engine: 'agy', model: 'gemini-4-hydrogen-medium', effort: 'low', pool: 'gemini' }),
  fast: Object.freeze({ engine: 'agy', model: 'gemini-4-hydrogen-medium', effort: 'low', pool: 'gemini' }),
  'implement:low': Object.freeze({ engine: 'claude', model: 'haiku', effort: 'low', pool: null }),
  'implement:high': Object.freeze({ engine: 'claude', model: 'opus', effort: 'high', pool: null }),
  'implement:critical': Object.freeze({ engine: 'claude', model: 'opus', effort: 'high', pool: null }),
  implement: Object.freeze({ engine: 'agy', model: 'gemini-4-neon-medium', effort: 'medium', pool: 'gemini' }),
  execute: Object.freeze({ engine: 'agy', model: 'gemini-4-neon-medium', effort: 'medium', pool: 'gemini' }),
  medium: Object.freeze({ engine: 'agy', model: 'gemini-4-neon-medium', effort: 'medium', pool: 'gemini' }),
  'debug:high': Object.freeze({ engine: 'claude', model: 'opus', effort: 'high', pool: null }),
  'debug:critical': Object.freeze({ engine: 'claude', model: 'opus', effort: 'high', pool: null }),
  debug: Object.freeze({ engine: 'claude', model: 'sonnet', effort: 'medium', pool: null }),
  test: Object.freeze({ engine: 'claude', model: 'sonnet', effort: 'medium', pool: null }),
});

const VALID_ROLES = new Set(ADAPTIVE_ROLES);
const VALID_DIFFICULTIES = new Set(ADAPTIVE_DIFFICULTIES);

const ROLE_KEYWORDS = Object.freeze([
  ['review', /\b(review|audit|inspect|critique|sign[- ]?off|acceptance)\b/i],
  ['plan', /\b(plan|architect|design|spec|rfc|roadmap|decompose)\b/i],
  ['search', /\b(search|find|locate|lookup|explore|survey|grep|scan)\b/i],
  ['test', /\b(test|tests|testing|spec|e2e|unit test|integration test|coverage|fixture)\b/i],
  ['debug', /\b(debug|fix|bug|crash|regression|hang|deadlock|flaky|error|broken|diagnose)\b/i],
  ['fast', /\b(quick|typo|rename|comment|format|lint|bump|trivial)\b/i],
]);

const HIGH_DIFFICULTY_RE = /\b(architecture|migration|security|auth|concurrency|deadlock|distributed|protocol|transaction|sqlite|schema|bayesian|adaptive|replay|orchestrat|multi[- ]agent|rollback)\b/i;
const CRITICAL_DIFFICULTY_RE = /\b(critical|production outage|data loss|credential|encryption|sandbox|permission boundary|zero[- ]downtime)\b/i;
const LOW_DIFFICULTY_RE = /\b(typo|rename|comment|format|readme|docstring|whitespace|bump|minor)\b/i;

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function round(value, digits = 6) {
  const factor = 10 ** digits;
  return Math.round((Number(value) || 0) * factor) / factor;
}

function normalizeToken(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim().toLowerCase();
  return trimmed || fallback;
}

/**
 * Builds a canonical route key `engine:model:effort` (ignoring pool unless omitted).
 */
export function buildRouteKey(route = {}) {
  const engine = normalizeToken(route.engine, 'unknown');
  const model = normalizeToken(route.model, 'default');
  const effort = normalizeToken(route.effort, 'medium');
  return `${engine}:${model}:${effort}`;
}

/**
 * Parses a canonical route key back into `{ engine, model, effort }`.
 */
export function parseRouteKey(key) {
  if (typeof key !== 'string' || !key.trim()) {
    return { engine: 'unknown', model: 'default', effort: 'medium' };
  }
  const parts = key.trim().toLowerCase().split(':');
  return {
    engine: parts[0] || 'unknown',
    model: parts[1] || 'default',
    effort: parts[2] || 'medium',
  };
}

/**
 * Normalizes a route candidate object with a stable `routeKey`.
 */
export function normalizeRoute(route = {}) {
  const engine = normalizeToken(route.engine, 'claude');
  const model = normalizeToken(route.model, 'default');
  const effort = normalizeToken(route.effort, 'medium');
  const pool = route.pool == null || route.pool === '' ? null : normalizeToken(String(route.pool));
  const routeKey = route.routeKey ? String(route.routeKey).trim().toLowerCase() : buildRouteKey({ engine, model, effort });
  return { engine, model, effort, pool, routeKey };
}

/**
 * Resolves the cold-start default route for a `(role, difficulty)` pair.
 */
export function getColdStartRoute({ role = 'implement', difficulty = 'medium' } = {}, candidates = null) {
  const r = normalizeToken(role, 'implement');
  const d = normalizeToken(difficulty, 'medium');
  const chosen =
    DEFAULT_COLD_START_ROUTING[`${r}:${d}`] ??
    DEFAULT_COLD_START_ROUTING[r] ??
    DEFAULT_COLD_START_ROUTING.implement;
  const normalized = normalizeRoute(chosen);
  if (Array.isArray(candidates) && candidates.length > 0) {
    const list = candidates.map(normalizeRoute);
    const exact = list.find((c) => c.routeKey === normalized.routeKey);
    if (exact) return exact;
    const sameEngineModel = list.find((c) => c.engine === normalized.engine && c.model === normalized.model);
    if (sameEngineModel) return sameEngineModel;
    const sameEngine = list.find((c) => c.engine === normalized.engine);
    if (sameEngine) return sameEngine;
    return list[0];
  }
  return normalized;
}

/**
 * Classifies a task into `{ role, difficulty, reasons }` deterministically.
 */
export function classifyTask(input = {}) {
  const reasons = [];
  const rawRole = normalizeToken(input.role);
  const rawDifficulty = normalizeToken(input.difficulty);
  const text = [input.title, input.prompt, input.text, Array.isArray(input.tags) ? input.tags.join(' ') : '']
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ');

  let role = VALID_ROLES.has(rawRole) ? rawRole : null;
  if (role) {
    reasons.push(`explicit role=${role}`);
  } else {
    for (const [candidate, re] of ROLE_KEYWORDS) {
      if (re.test(text)) {
        role = candidate;
        reasons.push(`keyword matched role=${candidate}`);
        break;
      }
    }
    if (!role) {
      role = 'implement';
      reasons.push('default role=implement');
    }
  }

  let difficulty = VALID_DIFFICULTIES.has(rawDifficulty) ? rawDifficulty : null;
  if (difficulty) {
    reasons.push(`explicit difficulty=${difficulty}`);
  } else if (typeof input.estimatedComplexity === 'number' && Number.isFinite(input.estimatedComplexity)) {
    if (input.estimatedComplexity >= 4) difficulty = 'critical';
    else if (input.estimatedComplexity >= 3) difficulty = 'high';
    else if (input.estimatedComplexity <= 1) difficulty = 'low';
    else difficulty = 'medium';
    reasons.push(`estimatedComplexity=${input.estimatedComplexity} -> difficulty=${difficulty}`);
  } else if (CRITICAL_DIFFICULTY_RE.test(text)) {
    difficulty = 'critical';
    reasons.push('critical keyword signal');
  } else {
    const fileCount = Number.isFinite(Number(input.fileCount)) ? Math.max(0, Math.trunc(Number(input.fileCount))) : 0;
    if (fileCount >= 8) {
      difficulty = 'high';
      reasons.push(`fileCount=${fileCount} -> difficulty=high`);
    } else if (HIGH_DIFFICULTY_RE.test(text)) {
      difficulty = 'high';
      reasons.push('high-complexity keyword signal');
    } else if (LOW_DIFFICULTY_RE.test(text) && fileCount <= 2) {
      difficulty = 'low';
      reasons.push('low-complexity keyword signal');
    } else {
      difficulty = 'medium';
      reasons.push('default difficulty=medium');
    }
  }

  return { role, difficulty, reasons };
}

/**
 * Normalizes scoring weights so they are non-negative and sum to 1.0.
 */
export function normalizeWeights(weights = null) {
  const merged = {
    acceptance: Number(weights?.acceptance ?? DEFAULT_WEIGHTS.acceptance),
    efficiency: Number(weights?.efficiency ?? DEFAULT_WEIGHTS.efficiency),
    latency: Number(weights?.latency ?? DEFAULT_WEIGHTS.latency),
    reliability: Number(weights?.reliability ?? DEFAULT_WEIGHTS.reliability),
  };
  for (const key of Object.keys(merged)) {
    merged[key] = Number.isFinite(merged[key]) && merged[key] >= 0 ? merged[key] : 0;
  }
  const sum = merged.acceptance + merged.efficiency + merged.latency + merged.reliability;
  if (sum <= 0) {
    return { ...DEFAULT_WEIGHTS };
  }
  return {
    acceptance: round(merged.acceptance / sum, 6),
    efficiency: round(merged.efficiency / sum, 6),
    latency: round(merged.latency / sum, 6),
    reliability: round(merged.reliability / sum, 6),
  };
}

/**
 * Normalizes optional budget constraints.
 */
export function normalizeBudget(budget = null) {
  const numOrNull = (val) => {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  return {
    maxCostUsd: numOrNull(budget?.maxCostUsd),
    maxTokens: numOrNull(budget?.maxTokens),
    maxLatencyMs: numOrNull(budget?.maxLatencyMs),
    maxRetries: numOrNull(budget?.maxRetries),
  };
}

/**
 * Normalizes a Beta prior (`alpha > 0`, `beta > 0`).
 */
export function normalizePrior(prior = null) {
  const alpha = Number(prior?.alpha ?? DEFAULT_PRIOR.alpha);
  const beta = Number(prior?.beta ?? DEFAULT_PRIOR.beta);
  return {
    alpha: Number.isFinite(alpha) && alpha > 0 ? alpha : DEFAULT_PRIOR.alpha,
    beta: Number.isFinite(beta) && beta > 0 ? beta : DEFAULT_PRIOR.beta,
  };
}

/**
 * Computes a Beta-Binomial posterior summary for acceptance probability.
 */
export function computeBetaPosterior({ successes = 0, failures = 0, priorAlpha = DEFAULT_PRIOR.alpha, priorBeta = DEFAULT_PRIOR.beta } = {}) {
  const s = Math.max(0, Number(successes) || 0);
  const f = Math.max(0, Number(failures) || 0);
  const alpha = Math.max(0.0001, (Number(priorAlpha) || DEFAULT_PRIOR.alpha) + s);
  const beta = Math.max(0.0001, (Number(priorBeta) || DEFAULT_PRIOR.beta) + f);
  const total = alpha + beta;
  const mean = alpha / total;
  const variance = (alpha * beta) / (total * total * (total + 1));
  const stdDev = Math.sqrt(Math.max(0, variance));
  // Normal approximation 90% interval (clamped to [0, 1]) for explainability.
  const z = 1.644854;
  return {
    alpha: round(alpha, 4),
    beta: round(beta, 4),
    mean: round(mean, 6),
    stdDev: round(stdDev, 6),
    ciLow: round(clamp(mean - z * stdDev, 0, 1), 6),
    ciHigh: round(clamp(mean + z * stdDev, 0, 1), 6),
    observations: round(s + f, 4),
  };
}

/**
 * Determines whether an attempt counts as accepted (`true`), rejected (`false`),
 * or unresolved (`null`).
 */
export function resolveAttemptAcceptance(attempt = {}) {
  if (typeof attempt.accepted === 'boolean') return attempt.accepted;
  if (attempt.accepted === 1) return true;
  if (attempt.accepted === 0) return false;
  const outcome = normalizeToken(attempt.outcome);
  if (outcome === 'accepted') return true;
  if (outcome === 'rejected' || outcome === 'failed' || outcome === 'timeout') return false;
  return null;
}

function attemptTimestampMs(attempt) {
  if (typeof attempt?.createdAtMs === 'number' && Number.isFinite(attempt.createdAtMs)) {
    return attempt.createdAtMs;
  }
  const raw = attempt?.createdAt ?? attempt?.created_at ?? attempt?.timestamp;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function attemptRouteKey(attempt) {
  const explicit = attempt?.routeKey ?? attempt?.route_key;
  if (typeof explicit === 'string' && explicit.trim()) {
    return explicit.trim().toLowerCase();
  }
  if (!attempt?.engine) return null;
  return buildRouteKey({
    engine: attempt.engine,
    model: attempt.model,
    effort: attempt.effort,
  });
}

function recencyWeight(attempt, { nowMs = null, halfLifeMs = null } = {}) {
  if (!halfLifeMs || halfLifeMs <= 0 || nowMs === null || !Number.isFinite(nowMs)) return 1;
  const ts = attemptTimestampMs(attempt);
  if (ts === null) return 1;
  const ageMs = Math.max(0, nowMs - ts);
  return 0.5 ** (ageMs / halfLifeMs);
}

/**
 * Aggregates historical attempt rows into per-route statistics.
 * Unresolved attempts (`accepted === null`) are excluded from acceptance counts.
 */
export function aggregateRouteStats(attempts = [], { role = null, difficulty = null, prior = DEFAULT_PRIOR, nowMs = null, halfLifeMs = null } = {}) {
  const normRole = role ? normalizeToken(role) : null;
  const normDifficulty = difficulty ? normalizeToken(difficulty) : null;
  const normPrior = normalizePrior(prior);

  const buckets = new Map();

  for (const attempt of Array.isArray(attempts) ? attempts : []) {
    if (!attempt || typeof attempt !== 'object') continue;
    const key = attemptRouteKey(attempt);
    if (!key) continue;

    if (normRole && normalizeToken(attempt.role) !== normRole) continue;
    if (normDifficulty && normalizeToken(attempt.difficulty) !== normDifficulty) continue;

    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        routeKey: key,
        attempts: 0,
        resolved: 0,
        accepted: 0,
        rejected: 0,
        unresolved: 0,
        weightedAccepted: 0,
        weightedRejected: 0,
        weightedTotal: 0,
        retrySum: 0,
        tokenSum: 0,
        tokenCount: 0,
        costSum: 0,
        costCount: 0,
        latencySum: 0,
        latencyCount: 0,
        lastOutcomeAt: null,
      };
      buckets.set(key, bucket);
    }

    const w = recencyWeight(attempt, { nowMs, halfLifeMs });
    bucket.attempts += 1;
    bucket.weightedTotal += w;

    const acc = resolveAttemptAcceptance(attempt);
    if (acc === true) {
      bucket.resolved += 1;
      bucket.accepted += 1;
      bucket.weightedAccepted += w;
    } else if (acc === false) {
      bucket.resolved += 1;
      bucket.rejected += 1;
      bucket.weightedRejected += w;
    } else {
      bucket.unresolved += 1;
    }

    const retries = Number(attempt.retryCount ?? attempt.retry_count ?? 0);
    if (Number.isFinite(retries) && retries > 0) {
      bucket.retrySum += retries;
    }

    const tokens = Number(attempt.totalTokens ?? attempt.total_tokens);
    if (Number.isFinite(tokens) && tokens > 0) {
      bucket.tokenSum += tokens;
      bucket.tokenCount += 1;
    }

    const cost = Number(attempt.costUsd ?? attempt.cost_usd);
    if (Number.isFinite(cost) && cost >= 0 && (attempt.costUsd !== null && attempt.costUsd !== undefined || attempt.cost_usd !== null && attempt.cost_usd !== undefined)) {
      bucket.costSum += cost;
      bucket.costCount += 1;
    }

    const duration = Number(attempt.durationMs ?? attempt.duration_ms);
    if (Number.isFinite(duration) && duration > 0) {
      bucket.latencySum += duration;
      bucket.latencyCount += 1;
    }

    const rawAt = attempt.createdAt ?? attempt.created_at ?? null;
    if (rawAt && (!bucket.lastOutcomeAt || String(rawAt) > String(bucket.lastOutcomeAt))) {
      bucket.lastOutcomeAt = String(rawAt);
    }
  }

  const statsMap = new Map();
  for (const [key, b] of buckets.entries()) {
    const posterior = computeBetaPosterior({
      successes: b.weightedAccepted,
      failures: b.weightedRejected,
      priorAlpha: normPrior.alpha,
      priorBeta: normPrior.beta,
    });
    const avgRetryCount = b.attempts > 0 ? round(b.retrySum / b.attempts, 4) : 0;
    const avgTokens = b.tokenCount > 0 ? Math.round(b.tokenSum / b.tokenCount) : null;
    const avgCostUsd = b.costCount > 0 ? round(b.costSum / b.costCount, 6) : null;
    const avgDurationMs = b.latencyCount > 0 ? Math.round(b.latencySum / b.latencyCount) : null;
    const retryRate = b.attempts > 0 ? round(clamp(avgRetryCount / 3, 0, 1), 6) : 0;
    const failureRate = b.resolved > 0 ? round(b.rejected / b.resolved, 6) : 0;

    statsMap.set(key, {
      routeKey: key,
      attempts: b.attempts,
      resolved: b.resolved,
      accepted: b.accepted,
      rejected: b.rejected,
      unresolved: b.unresolved,
      posterior,
      avgTokens,
      avgCostUsd,
      avgDurationMs,
      avgRetryCount,
      retryRate,
      failureRate,
      lastOutcomeAt: b.lastOutcomeAt,
    });
  }

  return statsMap;
}

function emptyStats(routeKey, prior) {
  return {
    routeKey,
    attempts: 0,
    resolved: 0,
    accepted: 0,
    rejected: 0,
    unresolved: 0,
    posterior: computeBetaPosterior({ successes: 0, failures: 0, priorAlpha: prior.alpha, priorBeta: prior.beta }),
    avgTokens: null,
    avgCostUsd: null,
    avgDurationMs: null,
    avgRetryCount: 0,
    retryRate: 0,
    failureRate: 0,
    lastOutcomeAt: null,
  };
}

/**
 * Scores a single candidate route given aggregated stats, reference scales,
 * scoring weights, and budget constraints.
 */
export function scoreCandidateRoute({
  candidate,
  stats = null,
  scales = {},
  weights = DEFAULT_WEIGHTS,
  budget = DEFAULT_BUDGET,
  prior = DEFAULT_PRIOR,
  coldStartKey = null,
} = {}) {
  const route = normalizeRoute(candidate);
  const w = normalizeWeights(weights);
  const b = normalizeBudget(budget);
  const p = normalizePrior(prior);
  const st = stats ?? emptyStats(route.routeKey, p);

  // Neutral priors (0.5) when observations for a metric are absent.
  const acceptanceScore = st.posterior.mean;

  const tokenScale = Math.max(1000, Number(scales.maxTokens) || 10000);
  const costScale = Math.max(0.01, Number(scales.maxCostUsd) || 1.0);
  let efficiencyScore = 0.5;
  if (st.avgTokens !== null && st.avgCostUsd !== null) {
    const tokEff = 1 - clamp(st.avgTokens / tokenScale, 0, 1);
    const costEff = 1 - clamp(st.avgCostUsd / costScale, 0, 1);
    efficiencyScore = (tokEff + costEff) / 2;
  } else if (st.avgTokens !== null) {
    efficiencyScore = 1 - clamp(st.avgTokens / tokenScale, 0, 1);
  } else if (st.avgCostUsd !== null) {
    efficiencyScore = 1 - clamp(st.avgCostUsd / costScale, 0, 1);
  }

  const latencyScale = Math.max(1000, Number(scales.maxLatencyMs) || 60000);
  const latencyScore =
    st.avgDurationMs !== null ? 1 - clamp(st.avgDurationMs / latencyScale, 0, 1) : 0.5;

  // Reliability blends retry penalty and observed acceptance stability.
  const reliabilityScore =
    st.attempts > 0 ? clamp(1 - 0.5 * st.retryRate - 0.5 * st.failureRate, 0, 1) : 0.5;

  const violations = [];
  if (b.maxCostUsd !== null && st.avgCostUsd !== null && st.avgCostUsd > b.maxCostUsd) {
    violations.push(`avgCostUsd ${st.avgCostUsd} > maxCostUsd ${b.maxCostUsd}`);
  }
  if (b.maxTokens !== null && st.avgTokens !== null && st.avgTokens > b.maxTokens) {
    violations.push(`avgTokens ${st.avgTokens} > maxTokens ${b.maxTokens}`);
  }
  if (b.maxLatencyMs !== null && st.avgDurationMs !== null && st.avgDurationMs > b.maxLatencyMs) {
    violations.push(`avgDurationMs ${st.avgDurationMs} > maxLatencyMs ${b.maxLatencyMs}`);
  }
  if (b.maxRetries !== null && st.attempts > 0 && st.avgRetryCount > b.maxRetries) {
    violations.push(`avgRetryCount ${st.avgRetryCount} > maxRetries ${b.maxRetries}`);
  }

  const eligible = violations.length === 0;
  const totalScore =
    w.acceptance * acceptanceScore +
    w.efficiency * efficiencyScore +
    w.latency * latencyScore +
    w.reliability * reliabilityScore;

  const isColdStartMatch = coldStartKey ? route.routeKey === coldStartKey : false;

  return {
    ...route,
    eligible,
    disqualifiedReason: eligible ? null : violations.join('; '),
    violations,
    totalScore: round(totalScore, 6),
    coldStartMatch: isColdStartMatch,
    breakdown: {
      acceptance: round(acceptanceScore, 6),
      efficiency: round(efficiencyScore, 6),
      latency: round(latencyScore, 6),
      reliability: round(reliabilityScore, 6),
    },
    stats: st,
  };
}

/**
 * Selects the best route for a task using Bayesian scoring over historical attempts.
 * Deterministic under identical inputs.
 */
export function selectAdaptiveRoute({
  task = {},
  history = [],
  candidates = DEFAULT_CANDIDATE_ROUTES,
  weights = DEFAULT_WEIGHTS,
  budget = DEFAULT_BUDGET,
  prior = DEFAULT_PRIOR,
  enabled = true,
  override = null,
  nowMs = null,
  halfLifeMs = null,
  strictBudget = true,
} = {}) {
  const classification = classifyTask(task);
  const { role, difficulty } = classification;
  const normWeights = normalizeWeights(weights);
  const normBudget = normalizeBudget(budget);
  const normPrior = normalizePrior(prior);

  const rawCandidates = Array.isArray(candidates) && candidates.length > 0 ? candidates : DEFAULT_CANDIDATE_ROUTES;
  const seen = new Set();
  const routeList = [];
  for (const c of rawCandidates) {
    const norm = normalizeRoute(c);
    if (!seen.has(norm.routeKey)) {
      seen.add(norm.routeKey);
      routeList.push(norm);
    }
  }

  const coldStartRoute = getColdStartRoute({ role, difficulty }, routeList);

  if (override && override.engine) {
    const forced = normalizeRoute(override);
    return {
      selected: forced,
      role,
      difficulty,
      classification,
      adaptiveEnabled: Boolean(enabled),
      overrideApplied: true,
      statsScope: 'override',
      reason: `Manual override applied: ${forced.routeKey}`,
      weights: normWeights,
      budget: normBudget,
      prior: normPrior,
      candidates: [
        {
          ...forced,
          eligible: true,
          disqualifiedReason: null,
          violations: [],
          totalScore: 1,
          coldStartMatch: forced.routeKey === coldStartRoute.routeKey,
          breakdown: { acceptance: 1, efficiency: 1, latency: 1, reliability: 1 },
          stats: emptyStats(forced.routeKey, normPrior),
        },
      ],
      explanation: {
        summary: `Selected ${forced.routeKey} via manual override for ${role}/${difficulty}.`,
        factors: ['manual_override'],
        selectedRouteKey: forced.routeKey,
        alternativeRouteKey: null,
        scoreMargin: 0,
        disqualified: [],
      },
    };
  }

  if (enabled === false) {
    return {
      selected: coldStartRoute,
      role,
      difficulty,
      classification,
      adaptiveEnabled: false,
      overrideApplied: false,
      statsScope: 'disabled',
      reason: `Adaptive routing disabled; using default ${coldStartRoute.routeKey} for ${role}/${difficulty}`,
      weights: normWeights,
      budget: normBudget,
      prior: normPrior,
      candidates: routeList.map((r) => ({
        ...r,
        eligible: true,
        disqualifiedReason: null,
        violations: [],
        totalScore: r.routeKey === coldStartRoute.routeKey ? 1 : 0,
        coldStartMatch: r.routeKey === coldStartRoute.routeKey,
        breakdown: { acceptance: 0.5, efficiency: 0.5, latency: 0.5, reliability: 0.5 },
        stats: emptyStats(r.routeKey, normPrior),
      })),
      explanation: {
        summary: `Adaptive routing disabled; defaulted to ${coldStartRoute.routeKey} for ${role}/${difficulty}.`,
        factors: ['adaptive_disabled', `cold_start:${coldStartRoute.routeKey}`],
        selectedRouteKey: coldStartRoute.routeKey,
        alternativeRouteKey: null,
        scoreMargin: 0,
        disqualified: [],
      },
    };
  }

  // Exact (role, difficulty) cohort first; fall back to role-wide only if zero resolved observations exist.
  let statsMap = aggregateRouteStats(history, {
    role,
    difficulty,
    prior: normPrior,
    nowMs,
    halfLifeMs,
  });
  let statsScope = 'role_difficulty';

  const hasExactObs = [...statsMap.values()].some((s) => s.resolved > 0 || s.attempts > 0);
  if (!hasExactObs) {
    const roleMap = aggregateRouteStats(history, {
      role,
      prior: normPrior,
      nowMs,
      halfLifeMs,
    });
    const hasRoleObs = [...roleMap.values()].some((s) => s.resolved > 0 || s.attempts > 0);
    if (hasRoleObs) {
      statsMap = roleMap;
      statsScope = 'role';
    } else {
      statsScope = 'cold_start';
    }
  }

  // Compute cohort normalization scales from observed routes.
  let maxTokens = 0;
  let maxCostUsd = 0;
  let maxLatencyMs = 0;
  for (const st of statsMap.values()) {
    if (st.avgTokens !== null && st.avgTokens > maxTokens) maxTokens = st.avgTokens;
    if (st.avgCostUsd !== null && st.avgCostUsd > maxCostUsd) maxCostUsd = st.avgCostUsd;
    if (st.avgDurationMs !== null && st.avgDurationMs > maxLatencyMs) maxLatencyMs = st.avgDurationMs;
  }
  const scales = {
    maxTokens: maxTokens > 0 ? maxTokens : 10000,
    maxCostUsd: maxCostUsd > 0 ? maxCostUsd : 1.0,
    maxLatencyMs: maxLatencyMs > 0 ? maxLatencyMs : 60000,
  };

  const scored = routeList.map((candidate) =>
    scoreCandidateRoute({
      candidate,
      stats: statsMap.get(candidate.routeKey) ?? null,
      scales,
      weights: normWeights,
      budget: normBudget,
      prior: normPrior,
      coldStartKey: coldStartRoute.routeKey,
    }),
  );

  const compare = (a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
    if (b.breakdown.acceptance !== a.breakdown.acceptance) {
      return b.breakdown.acceptance - a.breakdown.acceptance;
    }
    if (b.stats.resolved !== a.stats.resolved) return b.stats.resolved - a.stats.resolved;
    if (a.coldStartMatch !== b.coldStartMatch) return a.coldStartMatch ? -1 : 1;
    return a.routeKey.localeCompare(b.routeKey);
  };

  scored.sort(compare);

  const eligibleRoutes = scored.filter((r) => r.eligible);
  const disqualified = scored
    .filter((r) => !r.eligible)
    .map((r) => ({ routeKey: r.routeKey, reason: r.disqualifiedReason }));

  const winner = eligibleRoutes.length > 0 ? eligibleRoutes[0] : strictBudget ? null : scored[0];
  const runnerUp = eligibleRoutes.length > 1 ? eligibleRoutes[1] : null;
  const scoreMargin = winner && runnerUp ? round(winner.totalScore - runnerUp.totalScore, 6) : 0;

  if (!winner) {
    return {
      selected: null,
      role,
      difficulty,
      classification,
      adaptiveEnabled: true,
      overrideApplied: false,
      statsScope,
      reason: 'All candidate routes exceeded configured budget constraints.',
      weights: normWeights,
      budget: normBudget,
      prior: normPrior,
      candidates: scored,
      explanation: {
        summary: `No eligible route for ${role}/${difficulty}: all ${scored.length} candidates violated budget constraints.`,
        factors: ['budget_exhausted'],
        selectedRouteKey: null,
        alternativeRouteKey: null,
        scoreMargin: 0,
        disqualified,
      },
    };
  }

  const factors = [`scope:${statsScope}`];
  if (statsScope === 'cold_start') {
    factors.push(`cold_start:${coldStartRoute.routeKey}`);
  } else {
    factors.push(
      `posterior:${winner.stats.accepted}/${winner.stats.resolved} (mean=${winner.stats.posterior.mean.toFixed(3)})`,
    );
    if (runnerUp) {
      factors.push(`margin:+${scoreMargin.toFixed(3)} vs ${runnerUp.routeKey}`);
    }
    if (winner.stats.unresolved > 0) {
      factors.push(`unresolved_excluded:${winner.stats.unresolved}`);
    }
  }
  if (disqualified.length > 0) {
    factors.push(`budget_filtered:${disqualified.length}`);
  }

  const summary =
    statsScope === 'cold_start'
      ? `Selected ${winner.routeKey} (cold-start default) for ${role}/${difficulty}.`
      : `Selected ${winner.routeKey} (score=${winner.totalScore.toFixed(3)}, acceptance=${winner.stats.posterior.mean.toFixed(3)} from ${winner.stats.accepted}/${winner.stats.resolved}) for ${role}/${difficulty}${runnerUp ? ` over ${runnerUp.routeKey} (+${scoreMargin.toFixed(3)})` : ''}.`;

  return {
    selected: {
      engine: winner.engine,
      model: winner.model,
      effort: winner.effort,
      pool: winner.pool,
      routeKey: winner.routeKey,
    },
    role,
    difficulty,
    classification,
    adaptiveEnabled: true,
    overrideApplied: false,
    statsScope,
    reason: summary,
    weights: normWeights,
    budget: normBudget,
    prior: normPrior,
    candidates: scored,
    explanation: {
      summary,
      factors,
      selectedRouteKey: winner.routeKey,
      alternativeRouteKey: runnerUp?.routeKey ?? null,
      scoreMargin,
      disqualified,
    },
  };
}

/**
 * Deterministic chronological replay over a sequence of tasks and/or historical attempts.
 * Each decision only sees history strictly before its timestamp/index (no future leakage).
 */
export function replayAdaptiveRouting({
  tasks = [],
  history = [],
  candidates = DEFAULT_CANDIDATE_ROUTES,
  weights = DEFAULT_WEIGHTS,
  budget = DEFAULT_BUDGET,
  prior = DEFAULT_PRIOR,
  enabled = true,
  nowMs = null,
  halfLifeMs = null,
  strictBudget = true,
} = {}) {
  const orderedHistory = [...(Array.isArray(history) ? history : [])].sort((a, b) => {
    const ta = attemptTimestampMs(a) ?? 0;
    const tb = attemptTimestampMs(b) ?? 0;
    if (ta !== tb) return ta - tb;
    return Number(a.id ?? 0) - Number(b.id ?? 0);
  });

  const decisions = [];
  const routeDistribution = {};
  let changedVsBaseline = 0;
  let scoreSum = 0;
  let scoredCount = 0;

  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i] ?? {};
    const cutoffMs = attemptTimestampMs(task);
    const visibleHistory =
      cutoffMs !== null
        ? orderedHistory.filter((h) => {
            const ht = attemptTimestampMs(h);
            return ht !== null && ht < cutoffMs;
          })
        : orderedHistory.slice(0, i);

    const decision = selectAdaptiveRoute({
      task,
      history: visibleHistory,
      candidates,
      weights,
      budget,
      prior,
      enabled,
      nowMs: cutoffMs ?? nowMs,
      halfLifeMs,
      strictBudget,
    });

    const baseline = selectAdaptiveRoute({
      task,
      history: [],
      candidates,
      weights,
      budget,
      prior,
      enabled: false,
    });

    const selectedKey = decision.selected?.routeKey ?? null;
    const baselineKey = baseline.selected?.routeKey ?? null;
    const changed = selectedKey !== baselineKey;
    if (changed) changedVsBaseline += 1;

    if (selectedKey) {
      routeDistribution[selectedKey] = (routeDistribution[selectedKey] ?? 0) + 1;
      const winCand = decision.candidates.find((c) => c.routeKey === selectedKey);
      if (winCand) {
        scoreSum += winCand.totalScore;
        scoredCount += 1;
      }
    }

    decisions.push({
      index: i,
      taskId: task.taskId ?? task.id ?? null,
      role: decision.role,
      difficulty: decision.difficulty,
      visibleHistoryCount: visibleHistory.length,
      selectedRouteKey: selectedKey,
      baselineRouteKey: baselineKey,
      changedVsBaseline: changed,
      statsScope: decision.statsScope,
      reason: decision.reason,
      decision,
    });
  }

  return {
    decisions,
    summary: {
      total: decisions.length,
      changedVsBaseline,
      avgSelectedScore: scoredCount > 0 ? round(scoreSum / scoredCount, 6) : 0,
      routeDistribution,
    },
  };
}

/**
 * Formats a decision record as a concise human-readable explanation.
 */
export function formatDecisionExplanation(decision) {
  if (!decision) return 'No routing decision available.';
  const lines = [decision.explanation?.summary || decision.reason || ''];
  if (Array.isArray(decision.explanation?.factors) && decision.explanation.factors.length > 0) {
    lines.push(`Factors: ${decision.explanation.factors.join(' | ')}`);
  }
  if (Array.isArray(decision.candidates) && decision.candidates.length > 0) {
    const top = decision.candidates.slice(0, 4);
    for (const c of top) {
      const status = c.eligible ? `score=${c.totalScore.toFixed(3)}` : `EXCLUDED (${c.disqualifiedReason})`;
      lines.push(
        `  - ${c.routeKey}: ${status} [acc=${c.breakdown.acceptance.toFixed(3)}, eff=${c.breakdown.efficiency.toFixed(3)}, lat=${c.breakdown.latency.toFixed(3)}, rel=${c.breakdown.reliability.toFixed(3)}, n=${c.stats.accepted}/${c.stats.resolved}]`,
      );
    }
  }
  return lines.join('\n');
}
