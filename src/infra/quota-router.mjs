/**
 * Quota-aware pre-flight router backed by `usage_limits` in `relie.db`.
 * Chooses `(engine, model)` as a matched pair per role, respects per-pool limits,
 * treats stale snapshots as unknown, and never falls back to tool-less chat engines.
 */

export const STALE_QUOTA_MS = 30 * 60 * 1000;
export const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;

export const DEFAULT_TIER_MAP = Object.freeze({
  plan: Object.freeze({
    primary: Object.freeze({ engine: 'claude', model: 'opus', pool: null }),
    fallback: Object.freeze({ engine: 'agy', model: 'claude-opus-5-5-medium', pool: 'claude' }),
  }),
  review: Object.freeze({
    primary: Object.freeze({ engine: 'claude', model: 'opus', pool: null }),
    fallback: Object.freeze({ engine: 'agy', model: 'claude-opus-5-5-medium', pool: 'claude' }),
  }),
  heavy: Object.freeze({
    primary: Object.freeze({ engine: 'claude', model: 'opus', pool: null }),
    fallback: Object.freeze({ engine: 'agy', model: 'claude-opus-5-5-medium', pool: 'claude' }),
  }),
  search: Object.freeze({
    primary: Object.freeze({ engine: 'agy', model: 'gemini-4-hydrogen-medium', pool: 'gemini' }),
    fallback: Object.freeze({ engine: 'claude', model: 'haiku', pool: null }),
  }),
  fast: Object.freeze({
    primary: Object.freeze({ engine: 'agy', model: 'gemini-4-hydrogen-low', pool: 'gemini' }),
    fallback: Object.freeze({ engine: 'claude', model: 'haiku', pool: null }),
  }),
  execute: Object.freeze({
    primary: Object.freeze({ engine: 'agy', model: 'gemini-4-neon-medium', pool: 'gemini' }),
    fallback: Object.freeze({ engine: 'claude', model: 'sonnet', pool: null }),
  }),
  medium: Object.freeze({
    primary: Object.freeze({ engine: 'agy', model: 'gemini-4-neon-medium', pool: 'gemini' }),
    fallback: Object.freeze({ engine: 'claude', model: 'sonnet', pool: null }),
  }),
});

/** Fallback chain for repo tasks (never includes tool-less chat providers like deepseek). */
export const DEFAULT_FALLBACK_CHAIN = Object.freeze([
  Object.freeze({ engine: 'claude', model: 'sonnet', pool: null }),
  Object.freeze({ engine: 'agy', model: 'gemini-4-neon-medium', pool: 'gemini' }),
]);

/** In-memory cooldown map keyed by `engine` or `engine:pool` -> expiry epoch ms. */
const cooldowns = new Map();

export function markEngineCooldown(engine, { pool = null, durationMs = DEFAULT_COOLDOWN_MS, nowMs = Date.now() } = {}) {
  if (!engine) return;
  const key = pool ? `${engine}:${pool}` : engine;
  cooldowns.set(key, nowMs + Math.max(0, durationMs));
}

export function clearCooldowns() {
  cooldowns.clear();
}

function isCoolingDown(engine, pool = null, nowMs = Date.now()) {
  const engineUntil = cooldowns.get(engine) ?? 0;
  if (engineUntil > nowMs) return true;
  if (pool) {
    const poolUntil = cooldowns.get(`${engine}:${pool}`) ?? 0;
    if (poolUntil > nowMs) return true;
  }
  return false;
}

/**
 * Reads `usage_limits` rows from `relie.db`, grouped by engine and per pool.
 * Stale rows (older than `staleMs`) or rows whose `resets_at` has already passed
 * are treated as unknown (`remaining: null, exhausted: false`) rather than full.
 */
export function readQuotaSnapshot(db, nowSec = Math.floor(Date.now() / 1000), { staleMs = STALE_QUOTA_MS } = {}) {
  const byEngine = {};
  if (!db) return byEngine;
  let rows = [];
  try {
    rows = db
      .prepare('SELECT engine, pool, win, remaining, status, resets_at, models, updated_at FROM usage_limits')
      .all();
  } catch {
    return byEngine;
  }

  const staleSec = Math.floor(staleMs / 1000);
  for (const row of rows) {
    const engine = row.engine;
    if (!engine) continue;
    const updatedAt = typeof row.updated_at === 'number' ? row.updated_at : null;
    const isStale = updatedAt !== null && updatedAt > 0 && nowSec - updatedAt > staleSec;
    const resetPassed = typeof row.resets_at === 'number' && row.resets_at > 0 && row.resets_at <= nowSec;

    // Stale or post-reset windows are unknown, never assumed full or exhausted.
    const remaining = isStale || resetPassed ? null : (typeof row.remaining === 'number' ? row.remaining : null);
    const exhausted = !isStale && !resetPassed && (row.status === 'exhausted' || (remaining !== null && remaining <= 0));

    if (!byEngine[engine]) {
      byEngine[engine] = { exhausted: false, minRemaining: null, pools: {}, windows: [] };
    }
    const entry = byEngine[engine];
    const poolName = String(row.pool || 'default').toLowerCase();
    if (!entry.pools[poolName]) {
      entry.pools[poolName] = { exhausted: false, minRemaining: null, windows: [] };
    }
    const winObj = { pool: poolName, win: row.win, remaining, status: row.status, resetsAt: row.resets_at ?? null, stale: isStale };
    entry.windows.push(winObj);
    entry.pools[poolName].windows.push(winObj);
    if (exhausted) {
      entry.pools[poolName].exhausted = true;
      if (Object.keys(entry.pools).length === 1) entry.exhausted = true;
    }
    if (remaining !== null) {
      if (entry.pools[poolName].minRemaining === null || remaining < entry.pools[poolName].minRemaining) {
        entry.pools[poolName].minRemaining = remaining;
      }
      if (entry.minRemaining === null || remaining < entry.minRemaining) {
        entry.minRemaining = remaining;
      }
    }
  }
  for (const entry of Object.values(byEngine)) {
    const poolList = Object.values(entry.pools);
    if (poolList.length > 0 && poolList.every((p) => p.exhausted)) {
      entry.exhausted = true;
    }
  }
  return byEngine;
}

function isCandidateAvailable(snapshot, candidate, { minThreshold = 0.05, nowMs = Date.now() } = {}) {
  const { engine, pool = null } = candidate;
  if (isCoolingDown(engine, pool, nowMs)) return false;
  const info = snapshot?.[engine];
  if (!info) return true;
  if (pool && info.pools?.[pool]) {
    const p = info.pools[pool];
    if (p.exhausted) return false;
    if (p.minRemaining !== null && p.minRemaining <= minThreshold) return false;
    return true;
  }
  if (info.exhausted) return false;
  if (info.minRemaining !== null && info.minRemaining <= minThreshold) return false;
  return true;
}

/**
 * Selects `{ engine, model, fallbackUsed, reason }` as a matched `(engine, model)` pair.
 * Never assigns a Claude model name to `agy` or vice versa on fallback.
 */
export function selectRouteForTask({
  db,
  task = {},
  fallbackChain = DEFAULT_FALLBACK_CHAIN,
  tierMap = DEFAULT_TIER_MAP,
  minRemainingThreshold = 0.05,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  const nowMs = nowSec * 1000;
  const snapshot = readQuotaSnapshot(db, nowSec);
  const role = typeof task.role === 'string' && tierMap[task.role] ? task.role : null;

  const hasExplicitEngine = typeof task.engine === 'string' && task.engine.trim().length > 0;
  const hasExplicitModel = typeof task.model === 'string' && task.model.trim().length > 0;

  let primary;
  let roleFallback = null;

  if (hasExplicitEngine) {
    primary = {
      engine: task.engine.trim(),
      model: hasExplicitModel ? task.model.trim() : '',
      pool: null,
    };
  } else if (role) {
    primary = {
      engine: tierMap[role].primary.engine,
      model: hasExplicitModel ? task.model.trim() : tierMap[role].primary.model,
      pool: tierMap[role].primary.pool ?? null,
    };
    roleFallback = tierMap[role].fallback ?? null;
  } else {
    primary = {
      engine: 'claude',
      model: hasExplicitModel ? task.model.trim() : '',
      pool: null,
    };
  }

  if (isCandidateAvailable(snapshot, primary, { minThreshold: minRemainingThreshold, nowMs })) {
    return {
      engine: primary.engine,
      model: primary.model,
      fallbackUsed: false,
      reason: role ? `tier:${role}` : 'preferred',
    };
  }

  const fallbacks = roleFallback ? [roleFallback, ...fallbackChain] : fallbackChain;
  for (const candidate of fallbacks) {
    if (candidate.engine === primary.engine && (candidate.pool ?? null) === (primary.pool ?? null)) continue;
    if (isCandidateAvailable(snapshot, candidate, { minThreshold: minRemainingThreshold, nowMs })) {
      return {
        engine: candidate.engine,
        model: candidate.model ?? '',
        fallbackUsed: true,
        reason: `quota_fallback:${primary.engine}->${candidate.engine}`,
      };
    }
  }

  return {
    engine: primary.engine,
    model: primary.model,
    fallbackUsed: false,
    reason: 'all_exhausted_default',
  };
}
