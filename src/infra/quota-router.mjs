/**
 * Quota-aware pre-flight router backed by `usage_limits` / `usage_windows`,
 * `usage_cooldowns`, and `usage_readiness` in `relie.db`.
 *
 * Chooses `(engine, model)` as a matched pair per role, normalizes model pools
 * and accounts, keeps context windows separate from subscription quotas, honors
 * 5% reserve and 30m freshness defaults, persists cooldowns when `db` is given,
 * respects engine readiness, and returns a waiting decision when all eligible
 * routes are exhausted.
 */
import { normalizeEngineId } from '../domain/engines.mjs';
import {
  buildCooldownKey,
  clearPersistedCooldowns,
  getActiveCooldown,
  getReadinessMap,
  listPersistedCooldowns,
  listUsageWindows,
  setPersistedCooldown,
} from './db/usage.mjs';
import {
  computeNextReset,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_RESERVE_THRESHOLD,
  inferPoolForModel,
  normalizeAccountId,
  normalizeModelId,
  normalizePoolName,
  STALE_QUOTA_MS,
} from './usage-monitor.mjs';

export { DEFAULT_COOLDOWN_MS, DEFAULT_RESERVE_THRESHOLD, STALE_QUOTA_MS };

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

/** In-memory cooldown map keyed by `buildCooldownKey(...)` -> expiry epoch ms. */
const cooldowns = new Map();

export function markEngineCooldown(
  engine,
  {
    db = null,
    accountId = null,
    pool = null,
    durationMs = DEFAULT_COOLDOWN_MS,
    untilMs = null,
    reason = 'rate_limit',
    nowMs = Date.now(),
  } = {},
) {
  const normEngine = normalizeEngineId(engine);
  if (!normEngine) return null;
  const normPool = pool ? normalizePoolName(pool, { engine: normEngine }) : null;
  const normAccount = accountId && normalizeAccountId(accountId) !== 'default'
    ? normalizeAccountId(accountId)
    : null;
  const key = buildCooldownKey({ engine: normEngine, accountId: normAccount, pool: normPool });
  const targetUntilMs = typeof untilMs === 'number' && Number.isFinite(untilMs)
    ? Math.floor(untilMs)
    : Math.floor(nowMs + Math.max(0, durationMs));
  const existingUntilMs = cooldowns.get(key) ?? 0;
  const effectiveUntilMs = Math.max(existingUntilMs, targetUntilMs);
  cooldowns.set(key, effectiveUntilMs);
  let effectiveReason = reason;
  let storedUntilMs = effectiveUntilMs;
  if (db) {
    const persisted = setPersistedCooldown(db, {
      engine: normEngine,
      accountId: normAccount,
      pool: normPool,
      untilMs: targetUntilMs,
      reason,
      nowMs,
    });
    if (persisted) {
      storedUntilMs = Math.max(effectiveUntilMs, persisted.untilMs);
      effectiveReason = persisted.untilMs >= effectiveUntilMs ? persisted.reason : reason;
      cooldowns.set(key, storedUntilMs);
    }
  }
  return { key, engine: normEngine, accountId: normAccount, pool: normPool, untilMs: storedUntilMs, reason: effectiveReason };
}

export function clearCooldowns({ db = null, engine = null, accountId = null, pool = null } = {}) {
  if (!engine && !accountId && !pool) {
    cooldowns.clear();
  } else {
    const key = buildCooldownKey({
      engine: engine ? normalizeEngineId(engine) : null,
      accountId: accountId ? normalizeAccountId(accountId) : null,
      pool: pool ? normalizePoolName(pool, { engine: engine || '' }) : null,
    });
    if (engine && (accountId || pool)) {
      cooldowns.delete(key);
    } else if (engine) {
      const prefix = normalizeEngineId(engine);
      for (const k of [...cooldowns.keys()]) {
        if (k === prefix || k.startsWith(`${prefix}:`) || k.startsWith(`${prefix}@`)) {
          cooldowns.delete(k);
        }
      }
    }
  }
  if (db) {
    clearPersistedCooldowns(db, { engine, accountId, pool });
  }
}

function getEffectiveCooldownUntilMs(engine, { db = null, accountId = null, pool = null, nowMs = Date.now() } = {}) {
  const normEngine = normalizeEngineId(engine);
  const normAccount = accountId && normalizeAccountId(accountId) !== 'default'
    ? normalizeAccountId(accountId)
    : null;
  const normPool = pool ? normalizePoolName(pool, { engine: normEngine }) : null;

  const candidateKeys = [buildCooldownKey({ engine: normEngine })];
  if (normPool) candidateKeys.push(buildCooldownKey({ engine: normEngine, pool: normPool }));
  if (normAccount) candidateKeys.push(buildCooldownKey({ engine: normEngine, accountId: normAccount }));
  if (normAccount && normPool) candidateKeys.push(buildCooldownKey({ engine: normEngine, accountId: normAccount, pool: normPool }));

  let maxUntil = 0;
  for (const k of candidateKeys) {
    const memUntil = cooldowns.get(k) ?? 0;
    if (memUntil > nowMs && memUntil > maxUntil) maxUntil = memUntil;
  }

  if (db) {
    const persisted = getActiveCooldown(db, {
      engine: normEngine,
      accountId: normAccount,
      pool: normPool,
      nowMs,
    });
    if (persisted && persisted.untilMs > maxUntil) maxUntil = persisted.untilMs;
  }

  return maxUntil > nowMs ? maxUntil : null;
}

function parseModelsJson(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((m) => normalizeModelId(String(m))).filter(Boolean))];
  }
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.map((m) => normalizeModelId(String(m))).filter(Boolean))];
  } catch {
    return [];
  }
}

function createEmptyPool() {
  return {
    exhausted: false,
    available: true,
    minRemaining: null,
    nextResetAt: null,
    models: [],
    windows: [],
    contextWindows: [],
  };
}

function createEmptyEngine() {
  return {
    exhausted: false,
    available: true,
    minRemaining: null,
    nextResetAt: null,
    pools: {},
    accounts: {},
    modelToPool: {},
    windows: [],
    contextWindows: [],
    readiness: null,
    cooldowns: [],
  };
}

function finalizePool(poolObj, { nowSec, reserveThreshold }) {
  const subWindows = poolObj.windows;
  const active = subWindows.filter((w) => !w.stale && !w.resetPassed);
  const exhausted = active.some((w) => w.exhausted);
  let minRemaining = null;
  for (const w of active) {
    if (w.remaining !== null) {
      if (minRemaining === null || w.remaining < minRemaining) {
        minRemaining = w.remaining;
      }
    }
  }
  const available = !exhausted && (minRemaining === null || minRemaining > reserveThreshold);
  poolObj.exhausted = exhausted;
  poolObj.minRemaining = minRemaining;
  poolObj.available = available;
  poolObj.nextResetAt = computeNextReset(active, { nowSec, reserveThreshold, onlyBlocked: true });
}

function finalizeEngine(entry, { nowSec, reserveThreshold }) {
  const poolList = Object.values(entry.pools);
  for (const p of poolList) {
    finalizePool(p, { nowSec, reserveThreshold });
  }
  for (const acc of Object.values(entry.accounts)) {
    const accPools = Object.values(acc.pools);
    for (const p of accPools) {
      finalizePool(p, { nowSec, reserveThreshold });
    }
    acc.exhausted = accPools.length > 0 && accPools.every((p) => p.exhausted);
    acc.available = accPools.length === 0 ? true : accPools.some((p) => p.available);
  }

  if (poolList.length === 0) {
    entry.exhausted = false;
    entry.available = true;
    entry.minRemaining = null;
    entry.nextResetAt = null;
    return;
  }

  entry.exhausted = poolList.every((p) => p.exhausted);
  entry.available = poolList.some((p) => p.available);

  // For multi-pool engines, reflect the best non-exhausted pool's remaining headroom
  // so an exhausted sibling pool (e.g. gemini 0%) never hides a full pool (e.g. claude 100%).
  const healthyWithRem = poolList.filter((p) => !p.exhausted && p.minRemaining !== null);
  if (healthyWithRem.length > 0) {
    entry.minRemaining = Math.max(...healthyWithRem.map((p) => p.minRemaining));
  } else if (poolList.every((p) => p.exhausted)) {
    const allWithRem = poolList.filter((p) => p.minRemaining !== null);
    entry.minRemaining = allWithRem.length > 0 ? Math.min(...allWithRem.map((p) => p.minRemaining)) : 0;
  } else {
    entry.minRemaining = null;
  }

  const activeSub = entry.windows.filter((w) => !w.stale && !w.resetPassed);
  entry.nextResetAt = computeNextReset(activeSub, { nowSec, reserveThreshold, onlyBlocked: true });
}

function loadMergedRows(db, { accountId = null } = {}) {
  const byKey = new Map();

  // 1. Legacy Desktop `usage_limits` rows
  try {
    const legacyRows = db
      .prepare('SELECT engine, pool, win, remaining, status, resets_at, models, updated_at FROM usage_limits')
      .all();
    for (const row of legacyRows) {
      const engine = normalizeEngineId(row.engine);
      if (!engine) continue;
      const models = parseModelsJson(row.models);
      const pool = normalizePoolName(row.pool, { engine, model: models[0] ?? '' });
      const win = String(row.win || 'default').trim().toLowerCase() || 'default';
      const scope = win === 'context' || win === 'ctx' ? 'context' : 'subscription';
      const acc = 'default';
      if (accountId && normalizeAccountId(accountId) !== acc) continue;
      const key = `${engine}|${acc}|${pool}|${win}|${scope}`;
      byKey.set(key, {
        engine,
        accountId: acc,
        pool,
        win,
        scope,
        remaining: typeof row.remaining === 'number' && Number.isFinite(row.remaining) ? row.remaining : null,
        used: null,
        limitValue: null,
        status: String(row.status || 'unknown').trim().toLowerCase(),
        resetsAt: typeof row.resets_at === 'number' && Number.isFinite(row.resets_at) ? row.resets_at : null,
        models,
        source: 'legacy',
        updatedAt: typeof row.updated_at === 'number' && Number.isFinite(row.updated_at) ? row.updated_at : null,
        priority: 0,
      });
    }
  } catch {
    // Table may not exist on minimal fixtures.
  }

  // 2. Normalized `usage_windows` rows (wins on tie or newer `updated_at`)
  try {
    const extRows = listUsageWindows(db, accountId ? { accountId: normalizeAccountId(accountId) } : {});
    for (const row of extRows) {
      const engine = normalizeEngineId(row.engine);
      if (!engine) continue;
      const pool = normalizePoolName(row.pool, { engine, model: row.models[0] ?? '' });
      const win = String(row.win || 'default').trim().toLowerCase() || 'default';
      const scope = row.scope === 'context' ? 'context' : 'subscription';
      const acc = normalizeAccountId(row.accountId);
      const key = `${engine}|${acc}|${pool}|${win}|${scope}`;
      const prev = byKey.get(key);
      const rowUpdated = typeof row.updatedAt === 'number' ? row.updatedAt : 0;
      const prevUpdated = typeof prev?.updatedAt === 'number' ? prev.updatedAt : -1;
      if (!prev || rowUpdated >= prevUpdated) {
        const mergedModels = row.models.length > 0 ? row.models : (prev?.models ?? []);
        byKey.set(key, {
          engine,
          accountId: acc,
          pool,
          win,
          scope,
          remaining: row.remaining,
          used: row.used,
          limitValue: row.limitValue,
          status: row.status,
          resetsAt: row.resetsAt,
          models: mergedModels,
          source: row.source || 'local',
          updatedAt: rowUpdated,
          priority: 1,
        });
      }
    }
  } catch {
    // Table may not exist on minimal fixtures.
  }

  return [...byKey.values()];
}

/**
 * Reads quota windows from `usage_limits` / `usage_windows`, groups by engine,
 * account, and pool, keeps context windows separate from subscription quotas,
 * treats stale (> `staleMs`) or post-reset windows as unknown, and attaches
 * persisted readiness and active cooldowns.
 *
 * Aggregation is strictly order-independent across rows.
 */
export function readQuotaSnapshot(
  db,
  nowSec = Math.floor(Date.now() / 1000),
  {
    staleMs = STALE_QUOTA_MS,
    reserveThreshold = DEFAULT_RESERVE_THRESHOLD,
    accountId = null,
  } = {},
) {
  const byEngine = {};
  if (!db) return byEngine;

  const staleSec = Math.floor(staleMs / 1000);
  const nowMs = nowSec * 1000;
  const rows = loadMergedRows(db, { accountId });

  for (const row of rows) {
    const engine = row.engine;
    if (!engine) continue;

    if (!byEngine[engine]) {
      byEngine[engine] = createEmptyEngine();
    }
    const entry = byEngine[engine];
    const poolName = row.pool;
    const acc = row.accountId;

    if (!entry.pools[poolName]) entry.pools[poolName] = createEmptyPool();
    if (!entry.accounts[acc]) entry.accounts[acc] = { exhausted: false, available: true, pools: {} };
    if (!entry.accounts[acc].pools[poolName]) entry.accounts[acc].pools[poolName] = createEmptyPool();

    const poolObj = entry.pools[poolName];
    const accPoolObj = entry.accounts[acc].pools[poolName];

    for (const m of row.models) {
      if (!poolObj.models.includes(m)) poolObj.models.push(m);
      if (!accPoolObj.models.includes(m)) accPoolObj.models.push(m);
      entry.modelToPool[m] = poolName;
    }

    const updatedAt = typeof row.updatedAt === 'number' ? row.updatedAt : null;
    const isStale = updatedAt !== null && updatedAt > 0 && nowSec - updatedAt > staleSec;
    const resetPassed = typeof row.resetsAt === 'number' && row.resetsAt > 0 && row.resetsAt <= nowSec;

    // Stale or post-reset windows are unknown, never assumed full or exhausted.
    const remaining = isStale || resetPassed ? null : (typeof row.remaining === 'number' ? row.remaining : null);
    const exhausted = !isStale && !resetPassed && (row.status === 'exhausted' || (remaining !== null && remaining <= 0));

    const winObj = {
      engine,
      accountId: acc,
      pool: poolName,
      win: row.win,
      scope: row.scope,
      remaining,
      used: row.used,
      limitValue: row.limitValue,
      status: row.status,
      exhausted,
      resetsAt: row.resetsAt ?? null,
      stale: isStale,
      resetPassed,
      source: row.source,
      updatedAt,
    };

    if (row.scope === 'context') {
      entry.contextWindows.push(winObj);
      poolObj.contextWindows.push(winObj);
      accPoolObj.contextWindows.push(winObj);
    } else {
      entry.windows.push(winObj);
      poolObj.windows.push(winObj);
      accPoolObj.windows.push(winObj);
    }
  }

  // Finalize all engines strictly AFTER reading every row (guarantees row-order independence).
  for (const entry of Object.values(byEngine)) {
    finalizeEngine(entry, { nowSec, reserveThreshold });
  }

  // Attach persisted readiness records.
  try {
    const readinessMap = getReadinessMap(db);
    for (const [eng, r] of Object.entries(readinessMap)) {
      if (!byEngine[eng]) byEngine[eng] = createEmptyEngine();
      byEngine[eng].readiness = r;
    }
  } catch {
    // Ignore if table does not exist.
  }

  // Attach active persisted cooldowns.
  try {
    const activeCooldowns = listPersistedCooldowns(db, { nowMs });
    for (const cd of activeCooldowns) {
      if (!byEngine[cd.engine]) byEngine[cd.engine] = createEmptyEngine();
      byEngine[cd.engine].cooldowns.push(cd);
    }
  } catch {
    // Ignore if table does not exist.
  }

  return byEngine;
}

function getReadinessStatus(snapshot, externalReadiness, engine) {
  if (externalReadiness && Object.prototype.hasOwnProperty.call(externalReadiness, engine)) {
    const val = externalReadiness[engine];
    if (typeof val === 'string') return val.trim().toLowerCase();
    if (val && typeof val === 'object') {
      if (typeof val.status === 'string') return val.status.trim().toLowerCase();
      if (val.ready === true) return 'ready';
      if (val.ready === false) return 'missing';
    }
    if (val === false) return 'missing';
    if (val === true) return 'ready';
  }
  const persisted = snapshot?.[engine]?.readiness;
  if (persisted && typeof persisted.status === 'string') {
    return persisted.status.trim().toLowerCase();
  }
  return null;
}

function evaluateCandidate(
  snapshot,
  candidate,
  { db = null, minThreshold = DEFAULT_RESERVE_THRESHOLD, nowSec = Math.floor(Date.now() / 1000), readiness = null } = {},
) {
  const nowMs = nowSec * 1000;
  const engine = normalizeEngineId(candidate.engine);
  const model = typeof candidate.model === 'string' ? candidate.model.trim() : '';
  const accountId = normalizeAccountId(candidate.accountId);
  const info = snapshot?.[engine];
  const explicitPool = candidate.pool && String(candidate.pool).trim()
    ? normalizePoolName(candidate.pool, { engine, model, modelToPool: info?.modelToPool })
    : null;
  const pool = explicitPool || inferPoolForModel(engine, model, info?.modelToPool) || null;

  // 1. Readiness check (only blocks when explicitly non-ready and not unknown)
  const readyStatus = getReadinessStatus(snapshot, readiness, engine);
  if (readyStatus && readyStatus !== 'ready' && readyStatus !== 'unknown') {
    return { ok: false, engine, model, pool, accountId, reason: `readiness:${readyStatus}`, resetAt: null };
  }

  // 2. Cooldown check (in-memory + persisted)
  const cooldownUntilMs = getEffectiveCooldownUntilMs(engine, { db, accountId, pool, nowMs });
  if (cooldownUntilMs !== null) {
    return {
      ok: false,
      engine,
      model,
      pool,
      accountId,
      reason: 'cooldown',
      resetAt: Math.ceil(cooldownUntilMs / 1000),
    };
  }

  if (!info) {
    return { ok: true, engine, model, pool, accountId, reason: null, resetAt: null };
  }

  const pools = accountId !== 'default' && info.accounts?.[accountId]?.pools
    ? info.accounts[accountId].pools
    : info.pools;
  const poolNames = Object.keys(pools || {});

  // 3. Specific pool check (explicit or inferred from model membership)
  if (pool) {
    if (pools[pool]) {
      const p = pools[pool];
      if (p.exhausted) {
        return { ok: false, engine, model, pool, accountId, reason: 'exhausted', resetAt: p.nextResetAt ?? null };
      }
      if (p.minRemaining !== null && p.minRemaining <= minThreshold) {
        return { ok: false, engine, model, pool, accountId, reason: 'reserve', resetAt: p.nextResetAt ?? null };
      }
      return { ok: true, engine, model, pool, accountId, reason: null, resetAt: null };
    }
    // Only fall back to 'default' pool if this engine has a default pool.
    // A missing named pool (e.g. `claude` when only `gemini` exists) is NOT blocked by `gemini`.
    if (pools.default) {
      const def = pools.default;
      if (def.exhausted) {
        return { ok: false, engine, model, pool, accountId, reason: 'exhausted', resetAt: def.nextResetAt ?? null };
      }
      if (def.minRemaining !== null && def.minRemaining <= minThreshold) {
        return { ok: false, engine, model, pool, accountId, reason: 'reserve', resetAt: def.nextResetAt ?? null };
      }
    }
    return { ok: true, engine, model, pool, accountId, reason: null, resetAt: null };
  }

  // 4. Engine-wide check (no specific pool requested/inferred)
  if (poolNames.length === 0) {
    return { ok: true, engine, model, pool: null, accountId, reason: null, resetAt: null };
  }

  const scopedExhausted = accountId !== 'default' && info.accounts?.[accountId]
    ? info.accounts[accountId].exhausted
    : info.exhausted;
  const scopedAvailable = accountId !== 'default' && info.accounts?.[accountId]
    ? info.accounts[accountId].available
    : info.available;

  if (scopedExhausted) {
    return { ok: false, engine, model, pool: null, accountId, reason: 'exhausted', resetAt: info.nextResetAt ?? null };
  }
  if (!scopedAvailable) {
    return { ok: false, engine, model, pool: null, accountId, reason: 'reserve', resetAt: info.nextResetAt ?? null };
  }

  return { ok: true, engine, model, pool: null, accountId, reason: null, resetAt: null };
}

/**
 * Selects a matched `(engine, model)` route for a task.
 * Returns `{ engine, model, pool, accountId, fallbackUsed, waiting, status, launchWorker, nextResetAt, reason, rejected }`.
 * Never assigns a Claude model name to `agy` or vice versa on fallback.
 */
export function selectRouteForTask({
  db,
  task = {},
  fallbackChain = DEFAULT_FALLBACK_CHAIN,
  tierMap = DEFAULT_TIER_MAP,
  minRemainingThreshold = DEFAULT_RESERVE_THRESHOLD,
  staleMs = STALE_QUOTA_MS,
  nowSec = Math.floor(Date.now() / 1000),
  readiness = null,
} = {}) {
  const snapshot = readQuotaSnapshot(db, nowSec, { staleMs, reserveThreshold: minRemainingThreshold });
  const role = typeof task.role === 'string' && tierMap[task.role] ? task.role : null;

  const hasExplicitEngine = typeof task.engine === 'string' && task.engine.trim().length > 0;
  const hasExplicitModel = typeof task.model === 'string' && task.model.trim().length > 0;
  const taskPool = typeof task.pool === 'string' && task.pool.trim().length > 0 ? task.pool.trim() : null;
  const taskAccountId = normalizeAccountId(task.accountId ?? task.account_id);

  let primary;
  let roleFallback = null;

  if (hasExplicitEngine) {
    const eng = normalizeEngineId(task.engine);
    const mdl = hasExplicitModel ? task.model.trim() : '';
    primary = {
      engine: eng,
      model: mdl,
      pool: taskPool || inferPoolForModel(eng, mdl, snapshot[eng]?.modelToPool) || null,
      accountId: taskAccountId,
    };
  } else if (role) {
    const tierPrimary = tierMap[role].primary;
    const mdl = hasExplicitModel ? task.model.trim() : tierPrimary.model;
    primary = {
      engine: tierPrimary.engine,
      model: mdl,
      pool: taskPool || tierPrimary.pool || inferPoolForModel(tierPrimary.engine, mdl, snapshot[tierPrimary.engine]?.modelToPool) || null,
      accountId: taskAccountId,
    };
    roleFallback = tierMap[role].fallback ?? null;
  } else {
    const mdl = hasExplicitModel ? task.model.trim() : '';
    primary = {
      engine: 'claude',
      model: mdl,
      pool: taskPool || inferPoolForModel('claude', mdl, snapshot.claude?.modelToPool) || null,
      accountId: taskAccountId,
    };
  }

  const evalOpts = { db, minThreshold: minRemainingThreshold, nowSec, readiness };
  const rejected = [];

  const primaryEval = evaluateCandidate(snapshot, primary, evalOpts);
  if (primaryEval.ok) {
    return {
      engine: primaryEval.engine,
      model: primaryEval.model,
      pool: primaryEval.pool,
      accountId: primaryEval.accountId,
      fallbackUsed: false,
      waiting: false,
      status: 'ready',
      launchWorker: true,
      nextResetAt: null,
      reason: role ? `tier:${role}` : 'preferred',
      rejected,
    };
  }
  rejected.push({
    engine: primaryEval.engine,
    model: primaryEval.model,
    pool: primaryEval.pool,
    accountId: primaryEval.accountId,
    reason: primaryEval.reason,
    resetAt: primaryEval.resetAt,
  });

  const fallbacks = roleFallback ? [roleFallback, ...fallbackChain] : fallbackChain;
  for (const rawCandidate of fallbacks) {
    const candidate = {
      ...rawCandidate,
      accountId: rawCandidate.accountId ?? taskAccountId,
    };
    const candEng = normalizeEngineId(candidate.engine);
    const candPool = candidate.pool
      ? normalizePoolName(candidate.pool, { engine: candEng, model: candidate.model, modelToPool: snapshot[candEng]?.modelToPool })
      : inferPoolForModel(candEng, candidate.model, snapshot[candEng]?.modelToPool);
    if (candEng === primaryEval.engine && (candPool ?? null) === (primaryEval.pool ?? null)) continue;

    const candEval = evaluateCandidate(snapshot, candidate, evalOpts);
    if (candEval.ok) {
      return {
        engine: candEval.engine,
        model: candEval.model,
        pool: candEval.pool,
        accountId: candEval.accountId,
        fallbackUsed: true,
        waiting: false,
        status: 'ready',
        launchWorker: true,
        nextResetAt: null,
        reason: `quota_fallback:${primaryEval.engine}->${candEval.engine}`,
        rejected,
      };
    }
    rejected.push({
      engine: candEval.engine,
      model: candEval.model,
      pool: candEval.pool,
      accountId: candEval.accountId,
      reason: candEval.reason,
      resetAt: candEval.resetAt,
    });
  }

  // All eligible routes are exhausted / cooling down / unready: return a waiting decision.
  let nextResetAt = null;
  for (const r of rejected) {
    if (typeof r.resetAt === 'number' && Number.isFinite(r.resetAt) && r.resetAt > nowSec) {
      if (nextResetAt === null || r.resetAt < nextResetAt) {
        nextResetAt = r.resetAt;
      }
    }
  }

  return {
    engine: primaryEval.engine,
    model: primaryEval.model,
    pool: primaryEval.pool,
    accountId: primaryEval.accountId,
    fallbackUsed: false,
    waiting: true,
    status: 'waiting',
    launchWorker: false,
    nextResetAt,
    reason: nextResetAt !== null ? 'all_exhausted_wait' : 'all_exhausted_default',
    rejected,
  };
}
