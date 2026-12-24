/**
 * SQLite persistence for usage windows, persistent cooldowns, and engine readiness.
 *
 * All tables are created idempotently via `ensureUsageSchema(db)` without bumping
 * `PRAGMA user_version` or altering the Desktop-owned `usage_limits` table.
 */

export const USAGE_SCOPES = Object.freeze(['subscription', 'context']);
export const USAGE_STATUSES = Object.freeze(['ok', 'low', 'exhausted', 'unknown']);

const VALID_SCOPES = new Set(USAGE_SCOPES);
const VALID_STATUSES = new Set(USAGE_STATUSES);

function tableExists(db, name) {
  if (!db) return false;
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1")
      .get(name);
    return Boolean(row);
  } catch {
    return false;
  }
}

function withSavepoint(db, name, fn) {
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`);
    } catch {
      // Ignore rollback errors if savepoint is no longer active.
    }
    throw err;
  }
}

function normalizeScope(scope) {
  const s = typeof scope === 'string' ? scope.trim().toLowerCase() : 'subscription';
  return VALID_SCOPES.has(s) ? s : 'subscription';
}

function normalizeStatus(status, remaining = null) {
  const s = typeof status === 'string' ? status.trim().toLowerCase() : '';
  if (VALID_STATUSES.has(s)) return s;
  if (typeof remaining === 'number' && Number.isFinite(remaining)) {
    if (remaining <= 0) return 'exhausted';
    if (remaining <= 0.05) return 'low';
    return 'ok';
  }
  return 'unknown';
}

function parseJsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function buildCooldownKey({ engine, accountId = null, pool = null } = {}) {
  const eng = String(engine ?? '').trim().toLowerCase();
  const acc = accountId && String(accountId).trim() && String(accountId).trim().toLowerCase() !== 'default'
    ? String(accountId).trim().toLowerCase()
    : null;
  const pl = pool && String(pool).trim() ? String(pool).trim().toLowerCase() : null;
  if (acc && pl) return `${eng}@${acc}:${pl}`;
  if (acc) return `${eng}@${acc}`;
  if (pl) return `${eng}:${pl}`;
  return eng;
}

/**
 * Ensures usage persistence tables exist idempotently without changing `PRAGMA user_version`.
 */
export function ensureUsageSchema(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_windows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      engine TEXT NOT NULL,
      account_id TEXT NOT NULL DEFAULT 'default',
      pool TEXT NOT NULL DEFAULT 'default',
      win TEXT NOT NULL DEFAULT 'default',
      scope TEXT NOT NULL DEFAULT 'subscription',
      remaining REAL,
      used REAL,
      limit_value REAL,
      status TEXT NOT NULL DEFAULT 'unknown',
      resets_at INTEGER,
      models_json TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL DEFAULT 'local',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      updated_at INTEGER NOT NULL,
      UNIQUE (engine, account_id, pool, win, scope)
    );

    CREATE INDEX IF NOT EXISTS usage_windows_engine_pool
      ON usage_windows(engine, pool, scope);

    CREATE TABLE IF NOT EXISTS usage_cooldowns (
      cooldown_key TEXT PRIMARY KEY,
      engine TEXT NOT NULL,
      account_id TEXT,
      pool TEXT,
      reason TEXT NOT NULL DEFAULT 'rate_limit',
      until_ms INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS usage_cooldowns_engine
      ON usage_cooldowns(engine, until_ms);

    CREATE TABLE IF NOT EXISTS usage_readiness (
      engine TEXT NOT NULL,
      account_id TEXT NOT NULL DEFAULT 'default',
      status TEXT NOT NULL DEFAULT 'unknown',
      ready INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '',
      action TEXT,
      checked_at INTEGER NOT NULL,
      PRIMARY KEY (engine, account_id)
    );
  `);
}

function rowToWindow(row) {
  return {
    id: row.id,
    engine: row.engine,
    accountId: row.account_id || 'default',
    pool: row.pool || 'default',
    win: row.win || 'default',
    scope: normalizeScope(row.scope),
    remaining: typeof row.remaining === 'number' && Number.isFinite(row.remaining) ? row.remaining : null,
    used: typeof row.used === 'number' && Number.isFinite(row.used) ? row.used : null,
    limitValue: typeof row.limit_value === 'number' && Number.isFinite(row.limit_value) ? row.limit_value : null,
    status: normalizeStatus(row.status, row.remaining),
    resetsAt: typeof row.resets_at === 'number' && Number.isFinite(row.resets_at) ? row.resets_at : null,
    models: parseJsonArray(row.models_json).map((m) => String(m).trim().toLowerCase()).filter(Boolean),
    source: row.source || 'local',
    metadata: parseJsonObject(row.metadata_json),
    updatedAt: typeof row.updated_at === 'number' && Number.isFinite(row.updated_at) ? row.updated_at : 0,
  };
}

/**
 * Upserts a normalized usage window into `usage_windows` and mirrors default-account
 * subscription windows into legacy `usage_limits` when present.
 */
export function upsertUsageWindow(db, winInput, { syncLegacy = true } = {}) {
  if (!db) throw new Error('Database is required');
  ensureUsageSchema(db);

  const engine = String(winInput?.engine ?? '').trim().toLowerCase();
  if (!engine) throw new Error('usage window engine is required');

  const accountId = String(winInput?.accountId ?? winInput?.account_id ?? 'default').trim() || 'default';
  const pool = String(winInput?.pool ?? 'default').trim().toLowerCase() || 'default';
  const win = String(winInput?.win ?? winInput?.window ?? 'default').trim().toLowerCase() || 'default';
  const scope = normalizeScope(winInput?.scope);
  const remaining = typeof winInput?.remaining === 'number' && Number.isFinite(winInput.remaining)
    ? Math.max(0, Math.min(1, winInput.remaining))
    : null;
  const used = typeof winInput?.used === 'number' && Number.isFinite(winInput.used) ? winInput.used : null;
  const limitValue = typeof winInput?.limitValue === 'number' && Number.isFinite(winInput.limitValue)
    ? winInput.limitValue
    : (typeof winInput?.limit_value === 'number' && Number.isFinite(winInput.limit_value) ? winInput.limit_value : null);
  const status = normalizeStatus(winInput?.status, remaining);
  const resetsAtRaw = winInput?.resetsAt ?? winInput?.resets_at ?? null;
  const resetsAt = typeof resetsAtRaw === 'number' && Number.isFinite(resetsAtRaw) && resetsAtRaw > 0
    ? Math.floor(resetsAtRaw)
    : null;
  const models = parseJsonArray(winInput?.models ?? winInput?.models_json)
    .map((m) => String(m).trim().toLowerCase())
    .filter(Boolean);
  const uniqueModels = [...new Set(models)];
  const source = String(winInput?.source ?? 'local').trim() || 'local';
  const metadata = parseJsonObject(winInput?.metadata ?? winInput?.metadata_json);
  const updatedAtRaw = winInput?.updatedAt ?? winInput?.updated_at;
  const updatedAt = typeof updatedAtRaw === 'number' && Number.isFinite(updatedAtRaw) && updatedAtRaw > 0
    ? Math.floor(updatedAtRaw)
    : Math.floor(Date.now() / 1000);

  db.prepare(`
    INSERT INTO usage_windows (
      engine, account_id, pool, win, scope, remaining, used, limit_value,
      status, resets_at, models_json, source, metadata_json, updated_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
    ON CONFLICT (engine, account_id, pool, win, scope) DO UPDATE SET
      remaining = excluded.remaining,
      used = excluded.used,
      limit_value = excluded.limit_value,
      status = excluded.status,
      resets_at = excluded.resets_at,
      models_json = CASE
        WHEN excluded.models_json = '[]' AND usage_windows.models_json != '[]'
        THEN usage_windows.models_json
        ELSE excluded.models_json
      END,
      source = excluded.source,
      metadata_json = excluded.metadata_json,
      updated_at = excluded.updated_at
    WHERE excluded.updated_at >= usage_windows.updated_at
  `).run(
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
    JSON.stringify(uniqueModels),
    source,
    JSON.stringify(metadata),
    updatedAt,
  );

  if (syncLegacy && scope === 'subscription' && accountId === 'default' && tableExists(db, 'usage_limits')) {
    db.prepare(`
      INSERT INTO usage_limits (engine, pool, win, remaining, status, resets_at, models, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
      ON CONFLICT (engine, pool, win) DO UPDATE SET
        remaining = excluded.remaining,
        status = excluded.status,
        resets_at = excluded.resets_at,
        models = CASE
          WHEN excluded.models = '[]' AND usage_limits.models != '[]'
          THEN usage_limits.models
          ELSE excluded.models
        END,
        updated_at = excluded.updated_at
      WHERE excluded.updated_at >= COALESCE(usage_limits.updated_at, 0)
    `).run(
      engine,
      pool,
      win,
      remaining,
      status,
      resetsAt,
      JSON.stringify(uniqueModels),
      updatedAt,
    );
  }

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
    models: uniqueModels,
    source,
    metadata,
    updatedAt,
  };
}

/**
 * Batch-upserts normalized usage windows in a savepoint.
 */
export function upsertUsageWindows(db, windows, opts = {}) {
  if (!db) throw new Error('Database is required');
  if (!Array.isArray(windows) || windows.length === 0) return [];
  ensureUsageSchema(db);
  return withSavepoint(db, 'sp_upsert_usage_windows', () =>
    windows.map((w) => upsertUsageWindow(db, w, opts)),
  );
}

/**
 * Lists normalized usage windows from `usage_windows`.
 */
export function listUsageWindows(db, { engine = null, accountId = null, pool = null, scope = null } = {}) {
  if (!db || !tableExists(db, 'usage_windows')) return [];
  const clauses = [];
  const params = [];
  if (engine) {
    clauses.push(`engine = ?${params.length + 1}`);
    params.push(String(engine).trim().toLowerCase());
  }
  if (accountId) {
    clauses.push(`account_id = ?${params.length + 1}`);
    params.push(String(accountId).trim());
  }
  if (pool) {
    clauses.push(`pool = ?${params.length + 1}`);
    params.push(String(pool).trim().toLowerCase());
  }
  if (scope) {
    clauses.push(`scope = ?${params.length + 1}`);
    params.push(normalizeScope(scope));
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT id, engine, account_id, pool, win, scope, remaining, used, limit_value,
              status, resets_at, models_json, source, metadata_json, updated_at
       FROM usage_windows
       ${where}
       ORDER BY engine, account_id, pool, scope, win`,
    )
    .all(...params);
  return rows.map(rowToWindow);
}

/**
 * Persists a cooldown entry in `usage_cooldowns`.
 */
export function setPersistedCooldown(
  db,
  {
    engine,
    accountId = null,
    pool = null,
    durationMs = 5 * 60 * 1000,
    untilMs = null,
    reason = 'rate_limit',
    nowMs = Date.now(),
  } = {},
) {
  if (!db) return null;
  const eng = String(engine ?? '').trim().toLowerCase();
  if (!eng) return null;
  ensureUsageSchema(db);
  const acc = accountId && String(accountId).trim() && String(accountId).trim().toLowerCase() !== 'default'
    ? String(accountId).trim().toLowerCase()
    : null;
  const pl = pool && String(pool).trim() ? String(pool).trim().toLowerCase() : null;
  const key = buildCooldownKey({ engine: eng, accountId: acc, pool: pl });
  const targetUntilMs = typeof untilMs === 'number' && Number.isFinite(untilMs)
    ? Math.floor(untilMs)
    : Math.floor(nowMs + Math.max(0, durationMs));
  const nowInt = Math.floor(nowMs);
  const cleanReason = String(reason ?? 'rate_limit').trim() || 'rate_limit';

  db.prepare(`
    INSERT INTO usage_cooldowns (cooldown_key, engine, account_id, pool, reason, until_ms, created_at_ms, updated_at_ms)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
    ON CONFLICT (cooldown_key) DO UPDATE SET
      reason = CASE WHEN excluded.until_ms >= usage_cooldowns.until_ms THEN excluded.reason ELSE usage_cooldowns.reason END,
      until_ms = MAX(usage_cooldowns.until_ms, excluded.until_ms),
      updated_at_ms = excluded.updated_at_ms
  `).run(key, eng, acc, pl, cleanReason, targetUntilMs, nowInt, nowInt);

  const row = db
    .prepare(`SELECT reason, until_ms, updated_at_ms FROM usage_cooldowns WHERE cooldown_key = ?1`)
    .get(key);
  return {
    key,
    engine: eng,
    accountId: acc,
    pool: pl,
    reason: row?.reason ?? cleanReason,
    untilMs: row?.until_ms ?? targetUntilMs,
    updatedAtMs: row?.updated_at_ms ?? nowInt,
  };
}

/**
 * Lists persisted cooldowns from `usage_cooldowns`.
 */
export function listPersistedCooldowns(db, { nowMs = Date.now(), includeExpired = false } = {}) {
  if (!db || !tableExists(db, 'usage_cooldowns')) return [];
  const rows = includeExpired
    ? db
        .prepare(
          `SELECT cooldown_key, engine, account_id, pool, reason, until_ms, created_at_ms, updated_at_ms
           FROM usage_cooldowns ORDER BY until_ms ASC`,
        )
        .all()
    : db
        .prepare(
          `SELECT cooldown_key, engine, account_id, pool, reason, until_ms, created_at_ms, updated_at_ms
           FROM usage_cooldowns WHERE until_ms > ?1 ORDER BY until_ms ASC`,
        )
        .all(Math.floor(nowMs));
  return rows.map((r) => ({
    key: r.cooldown_key,
    engine: r.engine,
    accountId: r.account_id ?? null,
    pool: r.pool ?? null,
    reason: r.reason,
    untilMs: r.until_ms,
    createdAtMs: r.created_at_ms,
    updatedAtMs: r.updated_at_ms,
  }));
}

/**
 * Returns the longest active cooldown matching `(engine, accountId, pool)`, or `null`.
 */
export function getActiveCooldown(db, { engine, accountId = null, pool = null, nowMs = Date.now() } = {}) {
  if (!db || !engine || !tableExists(db, 'usage_cooldowns')) return null;
  const eng = String(engine).trim().toLowerCase();
  const acc = accountId && String(accountId).trim() && String(accountId).trim().toLowerCase() !== 'default'
    ? String(accountId).trim().toLowerCase()
    : null;
  const pl = pool && String(pool).trim() ? String(pool).trim().toLowerCase() : null;

  const keys = [buildCooldownKey({ engine: eng })];
  if (pl) keys.push(buildCooldownKey({ engine: eng, pool: pl }));
  if (acc) keys.push(buildCooldownKey({ engine: eng, accountId: acc }));
  if (acc && pl) keys.push(buildCooldownKey({ engine: eng, accountId: acc, pool: pl }));

  const placeholders = keys.map((_, i) => `?${i + 2}`).join(', ');
  const row = db
    .prepare(
      `SELECT cooldown_key, engine, account_id, pool, reason, until_ms, created_at_ms, updated_at_ms
       FROM usage_cooldowns
       WHERE until_ms > ?1 AND cooldown_key IN (${placeholders})
       ORDER BY until_ms DESC
       LIMIT 1`,
    )
    .get(Math.floor(nowMs), ...keys);

  if (!row) return null;
  return {
    key: row.cooldown_key,
    engine: row.engine,
    accountId: row.account_id ?? null,
    pool: row.pool ?? null,
    reason: row.reason,
    untilMs: row.until_ms,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

/**
 * Clears persisted cooldowns (all, or filtered by engine/accountId/pool).
 */
export function clearPersistedCooldowns(db, { engine = null, accountId = null, pool = null } = {}) {
  if (!db || !tableExists(db, 'usage_cooldowns')) return 0;
  if (!engine && !accountId && !pool) {
    return db.prepare('DELETE FROM usage_cooldowns').run().changes;
  }
  const key = buildCooldownKey({ engine, accountId, pool });
  if (engine && (accountId || pool)) {
    return db.prepare('DELETE FROM usage_cooldowns WHERE cooldown_key = ?1').run(key).changes;
  }
  const clauses = [];
  const params = [];
  if (engine) {
    clauses.push(`engine = ?${params.length + 1}`);
    params.push(String(engine).trim().toLowerCase());
  }
  if (accountId) {
    clauses.push(`account_id = ?${params.length + 1}`);
    params.push(String(accountId).trim().toLowerCase());
  }
  if (pool) {
    clauses.push(`pool = ?${params.length + 1}`);
    params.push(String(pool).trim().toLowerCase());
  }
  return db.prepare(`DELETE FROM usage_cooldowns WHERE ${clauses.join(' AND ')}`).run(...params).changes;
}

/**
 * Deletes expired cooldown entries.
 */
export function pruneExpiredCooldowns(db, nowMs = Date.now()) {
  if (!db || !tableExists(db, 'usage_cooldowns')) return 0;
  return db.prepare('DELETE FROM usage_cooldowns WHERE until_ms <= ?1').run(Math.floor(nowMs)).changes;
}

/**
 * Persists an agent readiness record.
 */
export function upsertReadiness(db, entry) {
  if (!db) throw new Error('Database is required');
  ensureUsageSchema(db);
  const engine = String(entry?.engine ?? '').trim().toLowerCase();
  if (!engine) throw new Error('readiness engine is required');
  const accountId = String(entry?.accountId ?? entry?.account_id ?? 'default').trim() || 'default';
  const status = String(entry?.status ?? 'unknown').trim().toLowerCase() || 'unknown';
  const ready = entry?.ready === true || status === 'ready' ? 1 : 0;
  const summary = String(entry?.summary ?? '').trim();
  const action = entry?.action != null && String(entry.action).trim() ? String(entry.action).trim() : null;
  const checkedAtRaw = entry?.checkedAt ?? entry?.checked_at;
  const checkedAt = typeof checkedAtRaw === 'number' && Number.isFinite(checkedAtRaw)
    ? (checkedAtRaw > 1e12 ? Math.floor(checkedAtRaw / 1000) : Math.floor(checkedAtRaw))
    : (typeof checkedAtRaw === 'string' && !Number.isNaN(Date.parse(checkedAtRaw))
        ? Math.floor(Date.parse(checkedAtRaw) / 1000)
        : Math.floor(Date.now() / 1000));

  db.prepare(`
    INSERT INTO usage_readiness (engine, account_id, status, ready, summary, action, checked_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
    ON CONFLICT (engine, account_id) DO UPDATE SET
      status = excluded.status,
      ready = excluded.ready,
      summary = excluded.summary,
      action = excluded.action,
      checked_at = excluded.checked_at
  `).run(engine, accountId, status, ready, summary, action, checkedAt);

  return { engine, accountId, status, ready: Boolean(ready), summary, action, checkedAt };
}

/**
 * Lists persisted readiness entries.
 */
export function listReadiness(db, { engine = null } = {}) {
  if (!db || !tableExists(db, 'usage_readiness')) return [];
  const rows = engine
    ? db
        .prepare(
          `SELECT engine, account_id, status, ready, summary, action, checked_at
           FROM usage_readiness WHERE engine = ?1 ORDER BY engine, account_id`,
        )
        .all(String(engine).trim().toLowerCase())
    : db
        .prepare(
          `SELECT engine, account_id, status, ready, summary, action, checked_at
           FROM usage_readiness ORDER BY engine, account_id`,
        )
        .all();
  return rows.map((r) => ({
    engine: r.engine,
    accountId: r.account_id || 'default',
    status: r.status,
    ready: Boolean(r.ready),
    summary: r.summary,
    action: r.action ?? null,
    checkedAt: r.checked_at,
  }));
}

/**
 * Returns a `{ [engine]: readinessEntry }` map for default accounts (and keeps account map when non-default).
 */
export function getReadinessMap(db) {
  const map = {};
  for (const entry of listReadiness(db)) {
    if (entry.accountId === 'default' || !map[entry.engine]) {
      map[entry.engine] = entry;
    }
  }
  return map;
}
