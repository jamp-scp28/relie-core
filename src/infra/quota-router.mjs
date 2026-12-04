/**
 * Quota-aware pre-flight router backed by `usage_limits` in `relie.db`.
 * Routes tasks between `claude` and `agy` based on task `role` and live quota.
 */

export const DEFAULT_TIER_MAP = Object.freeze({
  plan: { engine: 'claude', model: '' },
  heavy: { engine: 'claude', model: '' },
  search: { engine: 'agy', model: '' },
  fast: { engine: 'agy', model: '' },
  execute: { engine: 'agy', model: '' },
  medium: { engine: 'claude', model: '' },
});

export const DEFAULT_FALLBACK_CHAIN = Object.freeze([
  { engine: 'claude', model: '' },
  { engine: 'agy', model: '' },
  { engine: 'deepseek', model: 'deepseek-chat' },
]);

/**
 * Reads the current `usage_limits` rows from `relie.db`, grouped by engine.
 * Returns `{ [engine]: { exhausted, minRemaining, windows } }`.
 */
export function readQuotaSnapshot(db, nowSec = Math.floor(Date.now() / 1000)) {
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

  for (const row of rows) {
    const engine = row.engine;
    if (!engine) continue;
    const resetPassed = typeof row.resets_at === 'number' && row.resets_at > 0 && row.resets_at <= nowSec;
    const remaining = resetPassed ? 1 : (typeof row.remaining === 'number' ? row.remaining : null);
    const exhausted = !resetPassed && (row.status === 'exhausted' || (remaining !== null && remaining <= 0));

    if (!byEngine[engine]) {
      byEngine[engine] = { exhausted: false, minRemaining: null, windows: [] };
    }
    const entry = byEngine[engine];
    entry.windows.push({ pool: row.pool, win: row.win, remaining, status: row.status, resetsAt: row.resets_at ?? null });
    if (exhausted) entry.exhausted = true;
    if (remaining !== null && (entry.minRemaining === null || remaining < entry.minRemaining)) {
      entry.minRemaining = remaining;
    }
  }
  return byEngine;
}

function isEngineAvailable(snapshot, engine, minThreshold = 0.05) {
  const info = snapshot?.[engine];
  if (!info) return true;
  if (info.exhausted) return false;
  if (info.minRemaining !== null && info.minRemaining <= minThreshold) return false;
  return true;
}

/**
 * Selects `{ engine, model, fallbackUsed, reason }` for a task or session based
 * on explicit task overrides, `role` tier defaults, and live `usage_limits`.
 */
export function selectRouteForTask({
  db,
  task = {},
  fallbackChain = DEFAULT_FALLBACK_CHAIN,
  tierMap = DEFAULT_TIER_MAP,
  minRemainingThreshold = 0.05,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  const snapshot = readQuotaSnapshot(db, nowSec);
  const role = typeof task.role === 'string' && tierMap[task.role] ? task.role : null;
  const preferredEngine =
    typeof task.engine === 'string' && task.engine
      ? task.engine
      : role
        ? tierMap[role].engine
        : 'claude';
  const preferredModel =
    typeof task.model === 'string' && task.model
      ? task.model
      : role
        ? tierMap[role].model
        : '';

  if (isEngineAvailable(snapshot, preferredEngine, minRemainingThreshold)) {
    return {
      engine: preferredEngine,
      model: preferredModel,
      fallbackUsed: false,
      reason: role ? `tier:${role}` : 'preferred',
    };
  }

  for (const candidate of fallbackChain) {
    if (candidate.engine === preferredEngine) continue;
    if (isEngineAvailable(snapshot, candidate.engine, minRemainingThreshold)) {
      return {
        engine: candidate.engine,
        model: candidate.model ?? '',
        fallbackUsed: true,
        reason: `quota_fallback:${preferredEngine}->${candidate.engine}`,
      };
    }
  }

  return {
    engine: preferredEngine,
    model: preferredModel,
    fallbackUsed: false,
    reason: 'all_exhausted_default',
  };
}
