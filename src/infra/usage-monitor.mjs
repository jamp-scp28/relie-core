/**
 * Independent local usage monitor and normalizer.
 *
 * Collects provider quota windows (subscription vs. context separately),
 * normalizes account/pool/model membership, optionally probes local CLI
 * readiness, and persists results to SQLite (`usage_windows`, `usage_limits`,
 * `usage_readiness`) without requiring Relie Desktop.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeEngineId } from '../domain/engines.mjs';
import { checkAgentReadiness } from './agent-readiness.mjs';
import { upsertReadiness, upsertUsageWindows } from './db/usage.mjs';

export const DEFAULT_RESERVE_THRESHOLD = 0.05;
export const STALE_QUOTA_MS = 30 * 60 * 1000;
export const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;

const POOL_ALIASES = Object.freeze({
  anthropic: 'claude',
  'claude-pool': 'claude',
  google: 'gemini',
  'gemini-pool': 'gemini',
  openai: 'codex',
  chatgpt: 'codex',
  'codex-pool': 'codex',
});

const CONTEXT_WINDOW_NAMES = new Set(['context', 'ctx', 'context_window', 'context-window']);

/**
 * Normalizes an account identifier (defaults to `'default'`).
 */
export function normalizeAccountId(accountId) {
  if (typeof accountId !== 'string') return 'default';
  const clean = accountId.trim();
  return clean ? clean : 'default';
}

/**
 * Normalizes a model ID for matching (lowercase, trimmed).
 */
export function normalizeModelId(model) {
  if (typeof model !== 'string') return '';
  return model.trim().toLowerCase();
}

/**
 * Infers the quota pool for a `(engine, model)` pair.
 * Checks explicit `modelToPool` membership first, then falls back to known
 * model-prefix conventions for multi-pool engines (`agy`).
 */
export function inferPoolForModel(engine, model, modelToPool = null) {
  const normEngine = normalizeEngineId(engine);
  const normModel = normalizeModelId(model);
  if (!normModel) return null;

  if (modelToPool) {
    if (modelToPool instanceof Map) {
      if (modelToPool.has(normModel)) return modelToPool.get(normModel);
    } else if (typeof modelToPool === 'object' && Object.prototype.hasOwnProperty.call(modelToPool, normModel)) {
      return modelToPool[normModel];
    }
  }

  if (normEngine === 'agy') {
    if (normModel.startsWith('claude')) return 'claude';
    if (normModel.startsWith('gemini')) return 'gemini';
    if (
      normModel.startsWith('gpt') ||
      normModel.startsWith('codex') ||
      normModel.startsWith('o1') ||
      normModel.startsWith('o3') ||
      normModel.startsWith('o4')
    ) {
      return 'codex';
    }
  }

  return null;
}

/**
 * Normalizes a pool name using aliases and optional model inference.
 */
export function normalizePoolName(pool, { engine = '', model = '', modelToPool = null } = {}) {
  const raw = typeof pool === 'string' ? pool.trim().toLowerCase() : '';
  if (engine === 'agy' && raw === 'gemini models') return 'gemini';
  if (engine === 'agy' && raw === 'claude and gpt models') return 'claude';
  if (raw && raw !== 'default') {
    return POOL_ALIASES[raw] ?? raw;
  }
  const inferred = inferPoolForModel(engine, model, modelToPool);
  if (inferred) return inferred;
  return 'default';
}

/**
 * Normalizes a timestamp into epoch seconds (supports seconds, ms, or ISO strings).
 */
export function normalizeEpochSec(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return null;
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum > 1e12 ? Math.floor(asNum / 1000) : Math.floor(asNum);
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed) && parsed > 0) {
      return Math.floor(parsed / 1000);
    }
  }
  return null;
}

/**
 * Normalizes a remaining fraction into `[0, 1]` (or `null` if unknown).
 * Explicitly supports `remainingPercent` (0..100) or `used`/`limit` computation.
 */
export function normalizeRemaining(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw > 1 && raw <= 100) return Math.max(0, Math.min(1, raw / 100));
    return Math.max(0, Math.min(1, raw));
  }
  if (raw && typeof raw === 'object') {
    if (typeof raw.remaining === 'number' && Number.isFinite(raw.remaining)) {
      return normalizeRemaining(raw.remaining);
    }
    if (typeof raw.remainingPercent === 'number' && Number.isFinite(raw.remainingPercent)) {
      return Math.max(0, Math.min(1, raw.remainingPercent / 100));
    }
    if (typeof raw.remaining_pct === 'number' && Number.isFinite(raw.remaining_pct)) {
      return Math.max(0, Math.min(1, raw.remaining_pct / 100));
    }
    if (typeof raw.usedPercent === 'number' && Number.isFinite(raw.usedPercent)) {
      return Math.max(0, Math.min(1, 1 - raw.usedPercent / 100));
    }
    if (typeof raw.used_pct === 'number' && Number.isFinite(raw.used_pct)) {
      return Math.max(0, Math.min(1, 1 - raw.used_pct / 100));
    }
    const used = typeof raw.used === 'number' && Number.isFinite(raw.used) ? raw.used : null;
    const limit = typeof raw.limitValue === 'number' && Number.isFinite(raw.limitValue)
      ? raw.limitValue
      : (typeof raw.limit_value === 'number' && Number.isFinite(raw.limit_value)
          ? raw.limit_value
          : (typeof raw.limit === 'number' && Number.isFinite(raw.limit) ? raw.limit : null));
    if (used !== null && limit !== null && limit > 0) {
      return Math.max(0, Math.min(1, (limit - used) / limit));
    }
  }
  return null;
}

function normalizeScope(rawScope, winName) {
  const s = typeof rawScope === 'string' ? rawScope.trim().toLowerCase() : '';
  if (s === 'context' || s === 'ctx') return 'context';
  if (s === 'subscription' || s === 'quota' || s === 'rate_limit') return 'subscription';
  if (CONTEXT_WINDOW_NAMES.has(winName)) return 'context';
  return 'subscription';
}

function parseModelsList(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = raw.split(',').map((s) => s.trim());
    }
  }
  return [...new Set(list.map((m) => normalizeModelId(String(m))).filter(Boolean))];
}

function deriveStatus(rawStatus, remaining, reserveThreshold = DEFAULT_RESERVE_THRESHOLD) {
  const s = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  if (s === 'exhausted' || s === 'depleted' || s === 'rate_limited' || s === 'limited') return 'exhausted';
  if (s === 'low' || s === 'warning') return 'low';
  if (s === 'ok' || s === 'healthy' || s === 'available') {
    if (remaining !== null && remaining <= 0) return 'exhausted';
    if (remaining !== null && remaining <= reserveThreshold) return 'low';
    return 'ok';
  }
  if (remaining !== null) {
    if (remaining <= 0) return 'exhausted';
    if (remaining <= reserveThreshold) return 'low';
    return 'ok';
  }
  return 'unknown';
}

/**
 * Normalizes a single raw usage window object into the canonical shape.
 */
export function normalizeWindow(raw, defaults = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const engine = normalizeEngineId(raw.engine ?? defaults.engine ?? '');
  if (!engine) return null;

  const accountId = normalizeAccountId(raw.accountId ?? raw.account_id ?? raw.account ?? defaults.accountId ?? 'default');
  const win = String(raw.win ?? raw.window ?? defaults.win ?? 'default').trim().toLowerCase() || 'default';
  const scope = normalizeScope(raw.scope ?? defaults.scope, win);
  const models = parseModelsList(raw.models ?? raw.models_json ?? defaults.models);
  const firstModel = models[0] ?? raw.model ?? defaults.model ?? '';
  const pool = normalizePoolName(raw.pool ?? defaults.pool, { engine, model: firstModel });

  const used = typeof raw.used === 'number' && Number.isFinite(raw.used) ? raw.used : null;
  const limitValue = typeof raw.limitValue === 'number' && Number.isFinite(raw.limitValue)
    ? raw.limitValue
    : (typeof raw.limit_value === 'number' && Number.isFinite(raw.limit_value)
        ? raw.limit_value
        : (typeof raw.limit === 'number' && Number.isFinite(raw.limit) ? raw.limit : null));

  const remaining = normalizeRemaining(raw);
  const reserveThreshold = typeof defaults.reserveThreshold === 'number'
    ? defaults.reserveThreshold
    : DEFAULT_RESERVE_THRESHOLD;
  const status = deriveStatus(raw.status, remaining, reserveThreshold);
  const resetsAt = normalizeEpochSec(raw.resetsAt ?? raw.resets_at ?? raw.resetAt ?? raw.reset_at);
  const updatedAt = normalizeEpochSec(raw.updatedAt ?? raw.updated_at) ??
    normalizeEpochSec(defaults.updatedAt) ?? normalizeEpochSec(defaults.nowSec) ??
    Math.floor(Date.now() / 1000);
  const source = String(raw.source ?? defaults.source ?? 'local').trim() || 'local';
  const metadata = raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
    ? { ...raw.metadata }
    : (raw.metadata_json && typeof raw.metadata_json === 'string'
        ? (() => { try { return JSON.parse(raw.metadata_json); } catch { return {}; } })()
        : {});

  return {
    engine,
    accountId,
    pool,
    win,
    scope,
    remaining,
    used,
    limitValue,
    status,
    resetsAt,
    models,
    source,
    metadata,
    updatedAt,
  };
}

/**
 * Normalizes a flexible usage payload into an array of canonical window objects.
 * Supports:
 *  - JSON string
 *  - Array of window objects
 *  - `{ windows: [...] }`
 *  - `{ pools: { gemini: [...], claude: [...] } }`
 *  - `{ [engine]: { pools: ... } | [...] }`
 *  - Single window object
 */
export function normalizeUsagePayload(payload, defaults = {}) {
  let data = payload;
  if (typeof data === 'string') {
    const trimmed = data.trim();
    if (!trimmed) return [];
    data = JSON.parse(trimmed);
  }
  if (!data) return [];

  const out = [];
  const push = (item, extra = {}) => {
    const norm = normalizeWindow(item, { ...defaults, ...extra });
    if (norm) out.push(norm);
  };

  if (Array.isArray(data)) {
    for (const item of data) push(item);
    return out;
  }

  if (typeof data !== 'object') return out;

  if (Array.isArray(data.windows)) {
    const base = {
      engine: data.engine ?? defaults.engine,
      accountId: data.accountId ?? data.account_id ?? defaults.accountId,
      pool: data.pool ?? defaults.pool,
      source: data.source ?? defaults.source,
      updatedAt: data.updatedAt ?? data.updated_at,
    };
    for (const item of data.windows) push(item, base);
    return out;
  }

  if (data.pools && typeof data.pools === 'object' && !Array.isArray(data.pools)) {
    const base = {
      engine: data.engine ?? defaults.engine,
      accountId: data.accountId ?? data.account_id ?? defaults.accountId,
      source: data.source ?? defaults.source,
    };
    for (const [poolName, poolVal] of Object.entries(data.pools)) {
      if (Array.isArray(poolVal)) {
        for (const item of poolVal) push(item, { ...base, pool: poolName });
      } else if (poolVal && typeof poolVal === 'object') {
        if (Array.isArray(poolVal.windows)) {
          for (const item of poolVal.windows) push(item, { ...base, pool: poolName, models: poolVal.models });
        } else {
          push(poolVal, { ...base, pool: poolName });
        }
      }
    }
    return out;
  }

  // Single window object with an explicit engine (or default engine + remaining/status/win).
  if (
    (data.engine || defaults.engine) &&
    (Object.prototype.hasOwnProperty.call(data, 'remaining') ||
      Object.prototype.hasOwnProperty.call(data, 'remainingPercent') ||
      Object.prototype.hasOwnProperty.call(data, 'status') ||
      Object.prototype.hasOwnProperty.call(data, 'win') ||
      Object.prototype.hasOwnProperty.call(data, 'window') ||
      Object.prototype.hasOwnProperty.call(data, 'used'))
  ) {
    push(data);
    return out;
  }

  // Map keyed by engine name: `{ claude: [...], agy: { pools: ... } }`
  for (const [key, val] of Object.entries(data)) {
    if (!val || (typeof val !== 'object' && !Array.isArray(val))) continue;
    const nested = normalizeUsagePayload(val, { ...defaults, engine: key });
    out.push(...nested);
  }

  return out;
}

/**
 * Computes the earliest future reset timestamp (epoch seconds) across blocked/exhausted windows.
 */
export function computeNextReset(
  windows,
  { nowSec = Math.floor(Date.now() / 1000), reserveThreshold = DEFAULT_RESERVE_THRESHOLD, onlyBlocked = true } = {},
) {
  if (!Array.isArray(windows) || windows.length === 0) return null;
  let earliest = null;
  for (const w of windows) {
    if (!w) continue;
    const resetsAt = w.resetsAt ?? w.resets_at ?? null;
    if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= nowSec) continue;
    if (onlyBlocked) {
      const rem = typeof w.remaining === 'number' ? w.remaining : null;
      const blocked = w.exhausted === true || w.status === 'exhausted' || (rem !== null && rem <= reserveThreshold);
      if (!blocked) continue;
    }
    if (earliest === null || resetsAt < earliest) {
      earliest = resetsAt;
    }
  }
  return earliest;
}

function discoverUsageFiles({ usageFiles = null, env = process.env, workspace = null } = {}) {
  if (Array.isArray(usageFiles)) return usageFiles.filter((p) => typeof p === 'string' && p.trim());
  const files = [];
  if (typeof env?.RELIE_USAGE_FILE === 'string' && env.RELIE_USAGE_FILE.trim()) {
    files.push(env.RELIE_USAGE_FILE.trim());
  }
  if (workspace) {
    const wsFile = join(workspace, '.relie-core', 'usage.json');
    if (existsSync(wsFile)) files.push(wsFile);
  }
  return files;
}

/**
 * Collects fresh provider usage and optional readiness independently of Desktop.
 * When `db` is provided, persists collected windows and readiness into SQLite.
 */
export async function collectLocalUsage({
  db = null,
  collectors = null,
  usageFiles = null,
  workspace = null,
  env = process.env,
  cwd = process.cwd(),
  readiness = null,
  checkReadiness = false,
  readinessFn = checkAgentReadiness,
  readinessAgents = undefined,
  reserveThreshold = DEFAULT_RESERVE_THRESHOLD,
  nowSec = Math.floor(Date.now() / 1000),
  syncLegacy = true,
} = {}) {
  const windows = [];
  const errors = [];
  const sources = [];
  const readinessOut = {};

  // 1. Local usage snapshot files (e.g., RELIE_USAGE_FILE or <workspace>/.relie-core/usage.json)
  for (const filePath of discoverUsageFiles({ usageFiles, env, workspace })) {
    try {
      if (!existsSync(filePath)) continue;
      const raw = readFileSync(filePath, 'utf8');
      const parsed = normalizeUsagePayload(raw, { source: `file:${filePath}`, nowSec: Math.min(nowSec, Math.floor(statSync(filePath).mtimeMs / 1000)), reserveThreshold });
      windows.push(...parsed);
      sources.push(`file:${filePath}`);
    } catch (err) {
      errors.push({ source: `file:${filePath}`, message: String(err?.message ?? err) });
    }
  }

  // 2. Pluggable local collectors (array of functions or `{ [engine]: fn }`)
  if (Array.isArray(collectors)) {
    for (let i = 0; i < collectors.length; i += 1) {
      const fn = collectors[i];
      if (typeof fn !== 'function') continue;
      try {
        const payload = await fn({ env, cwd, workspace, nowSec });
        const normalized = normalizeUsagePayload(payload, { source: `collector:${i}`, nowSec, reserveThreshold });
        windows.push(...normalized);
        sources.push(`collector:${i}`);
      } catch (err) {
        errors.push({ source: `collector:${i}`, message: String(err?.message ?? err) });
      }
    }
  } else if (collectors && typeof collectors === 'object') {
    for (const [engine, fn] of Object.entries(collectors)) {
      if (typeof fn !== 'function') continue;
      try {
        const payload = await fn({ engine, env, cwd, workspace, nowSec });
        const normalized = normalizeUsagePayload(payload, {
          engine,
          source: `collector:${engine}`,
          nowSec,
          reserveThreshold,
        });
        windows.push(...normalized);
        sources.push(`collector:${engine}`);
      } catch (err) {
        errors.push({ source: `collector:${engine}`, message: String(err?.message ?? err) });
      }
    }
  }

  // 3. Readiness (passed directly or probed locally via non-billable CLI checks)
  const recordReadiness = (entry) => {
    if (!entry || !entry.engine) return;
    const normEngine = normalizeEngineId(entry.engine);
    if (!normEngine) return;
    const normalized = {
      engine: normEngine,
      accountId: normalizeAccountId(entry.accountId ?? entry.account_id ?? 'default'),
      status: String(entry.status ?? 'unknown').trim().toLowerCase() || 'unknown',
      ready: entry.ready === true || entry.status === 'ready',
      summary: String(entry.summary ?? ''),
      action: entry.action ?? null,
      checkedAt: normalizeEpochSec(entry.checkedAt ?? entry.checked_at) ?? nowSec,
    };
    readinessOut[normEngine] = normalized;
    if (db) {
      upsertReadiness(db, normalized);
    }
  };

  if (readiness) {
    if (Array.isArray(readiness)) {
      for (const item of readiness) recordReadiness(item);
    } else if (readiness.agents && typeof readiness.agents === 'object') {
      for (const item of Object.values(readiness.agents)) recordReadiness(item);
    } else if (typeof readiness === 'object') {
      for (const [eng, val] of Object.entries(readiness)) {
        if (val && typeof val === 'object') {
          recordReadiness({ engine: eng, ...val });
        } else if (typeof val === 'string') {
          recordReadiness({ engine: eng, status: val, ready: val === 'ready' });
        } else if (typeof val === 'boolean') {
          recordReadiness({ engine: eng, status: val ? 'ready' : 'unknown', ready: val });
        }
      }
    }
  } else if (checkReadiness && typeof readinessFn === 'function') {
    try {
      const report = await readinessFn({
        ...(readinessAgents ? { agents: readinessAgents } : {}),
        env,
        cwd,
      });
      const list = Array.isArray(report?.list)
        ? report.list
        : (report?.agents && typeof report.agents === 'object' ? Object.values(report.agents) : []);
      for (const item of list) recordReadiness(item);
      sources.push('readiness:probe');
    } catch (err) {
      errors.push({ source: 'readiness:probe', message: String(err?.message ?? err) });
    }
  }

  // 4. Persist windows when DB is available
  const persisted = db && windows.length > 0 ? upsertUsageWindows(db, windows, { syncLegacy }) : windows;

  return {
    collectedAt: nowSec,
    windows: persisted,
    readiness: readinessOut,
    errors,
    sources,
  };
}
