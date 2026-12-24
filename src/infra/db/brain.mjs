/**
 * Unified Learning Brain SQLite store (`src/infra/db/brain.mjs`).
 *
 * Tables (all idempotent, preserving `PRAGMA user_version`):
 *  - `brain_items`: single typed, scoped knowledge store
 *      kind   : gotcha | rule | postmortem | note | check | decision | reference
 *      status : inbox | approved | retired
 *      scope  : global | project | repo | goal | loop | step
 *  - `brain_items_fts`: SQLite FTS5 virtual table (lemmatized via wink-nlp) for <5ms BM25 lookup
 *  - `brain_cases`: turn-N+1 correction inbox (strictly local, never exported)
 *  - `brain_injections`: per-session, per-turn injection telemetry & dedup
 *  - `brain_turn_deliveries`: per-session, per-turn delivery & cadence tracking
 *  - `brain_turn_metrics`: per-turn token instrumentation by context source
 *  - `brain_gate_log`: per-tool gate evaluation telemetry (allowed & blocked)
 *  - `brain_meta`: migration & state metadata
 *
 * NEVER drops or modifies `goals`, `sessions`, `turns`, or `loop_*` work tables.
 */
import { buildFtsQuery, buildFtsText, estimateTokens } from '../../domain/brain/nlp.mjs';
import { parseTriggers } from '../../domain/brain/decide.mjs';
import { buildPortableExport, parsePortableImport } from '../../domain/brain/hooks.mjs';
import { buildRouteKey } from '../../domain/brain/adaptive.mjs';

export const BRAIN_KINDS = Object.freeze([
  'gotcha',
  'rule',
  'postmortem',
  'note',
  'check',
  'decision',
  'reference',
]);

export const BRAIN_STATUSES = Object.freeze(['inbox', 'approved', 'retired']);

const VALID_KINDS = new Set(BRAIN_KINDS);
const VALID_STATUSES = new Set(BRAIN_STATUSES);

const ITEM_COLUMNS =
  'id, goal_id, loop_id, project, repo, step_key, kind, title, body, applies, does_not_apply, ' +
  'triggers_json, check_id, status, evidence_count, use_count, last_used_at, token_est, ' +
  'source_kind, source_ref, retired_at, retired_reason, created_at, updated_at';

function normalizeOptional(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeOptionalInt(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num)) {
    throw new Error(`Brain ${label} must be an integer`);
  }
  return num;
}

function normalizeDeliveryTurnId(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value <= 0) return null;
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isSafeInteger(num) && num > 0) return num;
    }
    if (/^-\d+$/.test(trimmed) || trimmed === '0') return null;
    return trimmed;
  }
  return null;
}

function normalizeDeliveryTurnNumber(value) {
  if (value === null || value === undefined || value === '' || value === 0 || value === '0') {
    return null;
  }
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error('Brain turnNumber must be a positive integer');
  }
  return num;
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

function normalizeKind(raw) {
  const k = normalizeOptional(String(raw ?? 'rule')).toLowerCase();
  if (k === 'pitfall') return 'gotcha';
  if (k === 'lesson') return 'rule';
  if (!VALID_KINDS.has(k)) {
    throw new Error(`Invalid brain kind "${raw}": expected one of ${BRAIN_KINDS.join(', ')}`);
  }
  return k;
}

function normalizeStatus(raw) {
  const s = normalizeOptional(String(raw ?? 'approved')).toLowerCase();
  if (s === 'active') return 'approved';
  if (s === 'archived') return 'retired';
  if (!VALID_STATUSES.has(s)) {
    throw new Error(`Invalid brain status "${raw}": expected one of ${BRAIN_STATUSES.join(', ')}`);
  }
  return s;
}

function serializeTriggers(raw) {
  if (!raw) return '{}';
  if (typeof raw === 'string') {
    const parsed = parseTriggers(raw);
    return JSON.stringify(parsed);
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return JSON.stringify(raw);
  }
  return '{}';
}

function itemFromRow(row) {
  if (!row) return null;
  const triggers = parseTriggers(row.triggers_json);
  return {
    id: Number(row.id),
    goalId: row.goal_id == null ? null : Number(row.goal_id),
    loopId: row.loop_id == null ? null : Number(row.loop_id),
    project: row.project ?? null,
    repo: row.repo ?? null,
    stepKey: row.step_key ?? null,
    kind: row.kind,
    title: row.title,
    body: row.body ?? '',
    applies: row.applies ?? '',
    doesNotApply: row.does_not_apply ?? '',
    triggers,
    triggersJson: row.triggers_json ?? '{}',
    checkId: row.check_id ?? null,
    status: row.status,
    evidenceCount: Number(row.evidence_count ?? 1),
    useCount: Number(row.use_count ?? 0),
    lastUsedAt: row.last_used_at ?? null,
    tokenEst: Number(row.token_est ?? 0),
    sourceKind: row.source_kind ?? 'manual',
    sourceRef: row.source_ref ?? null,
    retiredAt: row.retired_at ?? null,
    retiredReason: row.retired_reason ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function caseFromRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    sessionId: row.session_id ?? null,
    goalId: row.goal_id == null ? null : Number(row.goal_id),
    loopId: row.loop_id == null ? null : Number(row.loop_id),
    stepKey: row.step_key ?? null,
    project: row.project ?? null,
    turnNId: row.turn_n_id == null ? null : Number(row.turn_n_id),
    turnN1Id: row.turn_n1_id == null ? null : Number(row.turn_n1_id),
    signalSource: row.signal_source,
    signalScore: Number(row.signal_score ?? 0),
    category: row.category ?? null,
    reasons: (() => {
      try {
        return JSON.parse(row.reasons_json || '[]');
      } catch {
        return [];
      }
    })(),
    promptNExcerpt: row.prompt_n_excerpt ?? '',
    replyNExcerpt: row.reply_n_excerpt ?? '',
    correctionText: row.correction_text ?? '',
    status: row.status,
    promotedItemId: row.promoted_item_id == null ? null : Number(row.promoted_item_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function gateEventFromRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    sessionId: row.session_id ?? null,
    itemId: row.item_id == null ? null : Number(row.item_id),
    toolName: row.tool_name ?? '',
    blocked: Boolean(row.blocked),
    reason: row.reason ?? '',
    createdAt: row.created_at,
  };
}

function tableExists(db, name) {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?1")
    .get(name);
  return Boolean(row);
}

/**
 * Ensures all learning brain tables and indexes exist.
 * Idempotent and safe on fresh or existing databases.
 */
export function ensureBrainSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS brain_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      goal_id INTEGER,
      loop_id INTEGER,
      project TEXT,
      repo TEXT,
      step_key TEXT,
      kind TEXT NOT NULL DEFAULT 'rule'
        CHECK (kind IN ('gotcha', 'rule', 'postmortem', 'note', 'check', 'decision', 'reference')),
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      applies TEXT NOT NULL DEFAULT '',
      does_not_apply TEXT NOT NULL DEFAULT '',
      triggers_json TEXT NOT NULL DEFAULT '{}',
      check_id TEXT,
      status TEXT NOT NULL DEFAULT 'approved'
        CHECK (status IN ('inbox', 'approved', 'retired')),
      evidence_count INTEGER NOT NULL DEFAULT 1,
      use_count INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT,
      token_est INTEGER NOT NULL DEFAULT 0,
      source_kind TEXT NOT NULL DEFAULT 'manual',
      source_ref TEXT,
      retired_at TEXT,
      retired_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS brain_items_status_updated
      ON brain_items(status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS brain_items_scope
      ON brain_items(project, repo, goal_id, loop_id, step_key);
    CREATE INDEX IF NOT EXISTS brain_items_kind_status
      ON brain_items(kind, status);
    CREATE UNIQUE INDEX IF NOT EXISTS brain_items_source_ref
      ON brain_items(source_kind, source_ref)
      WHERE source_ref IS NOT NULL;

    CREATE TABLE IF NOT EXISTS brain_cases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      goal_id INTEGER,
      loop_id INTEGER,
      step_key TEXT,
      project TEXT,
      turn_n_id INTEGER,
      turn_n1_id INTEGER,
      signal_source TEXT NOT NULL DEFAULT 'wink_heuristic',
      signal_score REAL NOT NULL DEFAULT 0,
      category TEXT,
      reasons_json TEXT NOT NULL DEFAULT '[]',
      prompt_n_excerpt TEXT NOT NULL DEFAULT '',
      reply_n_excerpt TEXT NOT NULL DEFAULT '',
      correction_text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'inbox'
        CHECK (status IN ('inbox', 'distilled', 'dismissed')),
      promoted_item_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS brain_cases_status_created
      ON brain_cases(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS brain_cases_session
      ON brain_cases(session_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS brain_injections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      turn_id INTEGER,
      item_id INTEGER NOT NULL,
      score REAL NOT NULL DEFAULT 0,
      trigger_reason TEXT NOT NULL DEFAULT '',
      token_est INTEGER NOT NULL DEFAULT 0,
      turn_number INTEGER,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS brain_injections_session
      ON brain_injections(session_id, item_id);

    CREATE TABLE IF NOT EXISTS brain_turn_deliveries (
      session_id TEXT NOT NULL,
      turn_id INTEGER NOT NULL,
      turn_number INTEGER NOT NULL,
      omitted_checks_json TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (session_id, turn_id)
    );

    CREATE INDEX IF NOT EXISTS brain_turn_deliveries_session
      ON brain_turn_deliveries(session_id, turn_number DESC);

    CREATE TABLE IF NOT EXISTS brain_turn_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      goal_id INTEGER,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      by_source_json TEXT NOT NULL DEFAULT '{}',
      brain_injected_count INTEGER NOT NULL DEFAULT 0,
      task_id TEXT,
      attempt_id TEXT,
      role TEXT,
      difficulty TEXT,
      engine TEXT,
      model TEXT,
      effort TEXT,
      pool TEXT,
      provider_account TEXT,
      outcome TEXT,
      accepted INTEGER,
      duration_ms INTEGER,
      retry_count INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL,
      input_tokens INTEGER,
      output_tokens INTEGER,
      evidence_json TEXT,
      route_key TEXT,
      decision_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS brain_turn_metrics_created
      ON brain_turn_metrics(created_at DESC);

    CREATE TABLE IF NOT EXISTS brain_routing_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      decision_id TEXT NOT NULL UNIQUE,
      task_id TEXT,
      session_id TEXT,
      goal_id INTEGER,
      role TEXT NOT NULL,
      difficulty TEXT NOT NULL,
      selected_route_key TEXT,
      engine TEXT,
      model TEXT,
      effort TEXT,
      pool TEXT,
      adaptive_enabled INTEGER NOT NULL DEFAULT 1,
      override_applied INTEGER NOT NULL DEFAULT 0,
      stats_scope TEXT,
      candidates_json TEXT NOT NULL DEFAULT '[]',
      explanation_json TEXT NOT NULL DEFAULT '{}',
      weights_json TEXT NOT NULL DEFAULT '{}',
      budget_json TEXT NOT NULL DEFAULT '{}',
      policy_version TEXT NOT NULL DEFAULT 'v1',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS brain_routing_decisions_role_created
      ON brain_routing_decisions(role, difficulty, created_at DESC);

    CREATE TABLE IF NOT EXISTS brain_gate_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      item_id INTEGER,
      tool_name TEXT NOT NULL DEFAULT '',
      blocked INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS brain_gate_log_session
      ON brain_gate_log(session_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS brain_gate_log_item
      ON brain_gate_log(item_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS brain_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // Non-destructive upgrades for existing databases: preserve all historical rows.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('brain_turn_deliveries') WHERE name='omitted_checks_json'").get()) {
    db.exec('ALTER TABLE brain_turn_deliveries ADD COLUMN omitted_checks_json TEXT');
  }
  const injectionCols = db.prepare("SELECT name FROM pragma_table_info('brain_injections')").all();
  if (!injectionCols.some((c) => c.name === 'turn_number')) {
    db.exec('ALTER TABLE brain_injections ADD COLUMN turn_number INTEGER');
  }
  const metricsCols = new Set(
    db.prepare("SELECT name FROM pragma_table_info('brain_turn_metrics')").all().map((c) => c.name),
  );
  const metricsAdditions = [
    ['task_id', 'TEXT'],
    ['attempt_id', 'TEXT'],
    ['role', 'TEXT'],
    ['difficulty', 'TEXT'],
    ['engine', 'TEXT'],
    ['model', 'TEXT'],
    ['effort', 'TEXT'],
    ['pool', 'TEXT'],
    ['provider_account', 'TEXT'],
    ['outcome', 'TEXT'],
    ['accepted', 'INTEGER'],
    ['duration_ms', 'INTEGER'],
    ['retry_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['cost_usd', 'REAL'],
    ['input_tokens', 'INTEGER'],
    ['output_tokens', 'INTEGER'],
    ['evidence_json', 'TEXT'],
    ['route_key', 'TEXT'],
    ['decision_id', 'TEXT'],
  ];
  for (const [col, def] of metricsAdditions) {
    if (!metricsCols.has(col)) {
      db.exec(`ALTER TABLE brain_turn_metrics ADD COLUMN ${col} ${def}`);
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS brain_turn_metrics_route_lookup
      ON brain_turn_metrics(role, difficulty, route_key, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS brain_turn_metrics_attempt_id
      ON brain_turn_metrics(attempt_id)
      WHERE attempt_id IS NOT NULL;
  `);
  try {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS brain_injections_session_turn_item
        ON brain_injections(session_id, turn_id, item_id)
        WHERE turn_id IS NOT NULL;
    `);
  } catch {
    // Existing DB already contains duplicate non-null (session_id, turn_id, item_id) rows;
    // keep historical rows intact and add a non-unique index for transactional dedup lookups.
    db.exec(`
      CREATE INDEX IF NOT EXISTS brain_injections_session_turn_lookup
        ON brain_injections(session_id, turn_id, item_id);
    `);
  }

  // FTS5 virtual table for fast BM25 search over lemmatized text.
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS brain_items_fts USING fts5(
        item_id UNINDEXED,
        search_text
      );
    `);
  } catch {
    // Fail open if SQLite build lacks FTS5; decide() still works via wink-nlp overlap.
  }
}

export function syncBrainItemFts(db, item) {
  if (!item || item.id == null) return;
  try {
    const triggers = parseTriggers(item.triggers ?? item.triggersJson);
    const kwText = Array.isArray(triggers.keywords) ? triggers.keywords.join(' ') : '';
    const searchText = buildFtsText(item.title, item.body, item.applies, kwText);
    db.prepare('DELETE FROM brain_items_fts WHERE item_id = ?1').run(String(item.id));
    if (searchText) {
      db.prepare('INSERT INTO brain_items_fts (item_id, search_text) VALUES (?1, ?2)').run(
        String(item.id),
        searchText,
      );
    }
  } catch {
    // Fail open if FTS5 is unavailable.
  }
}

export function rebuildBrainFts(db) {
  ensureBrainSchema(db);
  try {
    db.exec('DELETE FROM brain_items_fts');
    const rows = db.prepare(`SELECT ${ITEM_COLUMNS} FROM brain_items`).all();
    for (const row of rows) {
      syncBrainItemFts(db, itemFromRow(row));
    }
  } catch {
    // Fail open.
  }
}

/**
 * Searches `brain_items_fts` with BM25 and returns a `Map<itemId, normalizedScore (0..1]>`.
 */
export function searchBrainFts(db, text, limit = 25) {
  const scores = new Map();
  const query = buildFtsQuery(text);
  if (!query) return scores;
  try {
    const rows = db
      .prepare(
        `SELECT item_id, bm25(brain_items_fts) AS rank
         FROM brain_items_fts
         WHERE brain_items_fts MATCH ?1
         ORDER BY rank ASC
         LIMIT ?2`,
      )
      .all(query, limit);
    if (rows.length === 0) return scores;
    // SQLite bm25() returns negative numbers where more negative = better match.
    const magnitudes = rows.map((r) => Math.abs(Number(r.rank ?? 0)));
    const maxMag = Math.max(0.0001, ...magnitudes);
    for (let i = 0; i < rows.length; i += 1) {
      const id = Number(rows[i].item_id);
      if (!Number.isInteger(id)) continue;
      // Scale to [0.35, 1.0] based on relative BM25 strength.
      const norm = 0.35 + 0.65 * (magnitudes[i] / maxMag);
      scores.set(id, Number(norm.toFixed(4)));
    }
  } catch {
    // Fail open on malformed FTS query or missing FTS5.
  }
  return scores;
}

/**
 * Adds a typed, scoped item to `brain_items` and syncs its FTS index.
 */
export function addBrainItem(db, input = {}) {
  ensureBrainSchema(db);
  const now = input.now ?? new Date().toISOString();
  const kind = normalizeKind(input.kind ?? 'rule');
  const status = normalizeStatus(input.status ?? 'approved');
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title) throw new Error('Brain item title is required');
  const body = input.body != null ? String(input.body).trim() : '';
  const applies = input.applies != null ? String(input.applies).trim() : '';
  const doesNotApply = input.doesNotApply != null ? String(input.doesNotApply).trim() : '';
  const triggersJson = serializeTriggers(input.triggers ?? input.triggersJson);
  const checkId = normalizeOptional(input.checkId);
  const goalId = normalizeOptionalInt(input.goalId, 'goalId');
  const loopId = normalizeOptionalInt(input.loopId, 'loopId');
  const project = normalizeOptional(input.project);
  const repo = normalizeOptional(input.repo);
  const stepKey = normalizeOptional(input.stepKey);
  const evidenceCount = Math.max(1, Number.isFinite(Number(input.evidenceCount)) ? Math.trunc(Number(input.evidenceCount)) : 1);
  const sourceKind = normalizeOptional(input.sourceKind) ?? 'manual';
  const sourceRef = normalizeOptional(input.sourceRef);
  const retiredReason = normalizeOptional(input.retiredReason);
  const retiredAt = status === 'retired' ? now : null;
  const tokenEst =
    Number.isFinite(Number(input.tokenEst)) && Number(input.tokenEst) > 0
      ? Math.trunc(Number(input.tokenEst))
      : estimateTokens(`${title}: ${body}`) + 10;

  const row = db
    .prepare(
      `INSERT INTO brain_items (
         goal_id, loop_id, project, repo, step_key, kind, title, body, applies, does_not_apply,
         triggers_json, check_id, status, evidence_count, token_est, source_kind, source_ref,
         retired_at, retired_reason, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?20)
       RETURNING ${ITEM_COLUMNS}`,
    )
    .get(
      goalId,
      loopId,
      project,
      repo,
      stepKey,
      kind,
      title,
      body,
      applies,
      doesNotApply,
      triggersJson,
      checkId,
      status,
      evidenceCount,
      tokenEst,
      sourceKind,
      sourceRef,
      retiredAt,
      retiredReason,
      now,
    );

  const item = itemFromRow(row);
  syncBrainItemFts(db, item);
  return item;
}

export function getBrainItem(db, id) {
  const numId = typeof id === 'number' ? id : Number(id);
  if (!Number.isInteger(numId)) return null;
  try {
    const row = db.prepare(`SELECT ${ITEM_COLUMNS} FROM brain_items WHERE id = ?1`).get(numId);
    return itemFromRow(row);
  } catch {
    return null;
  }
}

export function updateBrainItem(db, id, patch = {}, nowArg) {
  ensureBrainSchema(db);
  const existing = getBrainItem(db, id);
  if (!existing) return null;

  const now = nowArg ?? patch?.now ?? new Date().toISOString();
  const sets = ['updated_at = ?2'];
  const params = [existing.id, now];
  const addSet = (col, val) => {
    params.push(val);
    sets.push(`${col} = ?${params.length}`);
  };

  if (patch.goalId !== undefined) addSet('goal_id', normalizeOptionalInt(patch.goalId, 'goalId'));
  if (patch.loopId !== undefined) addSet('loop_id', normalizeOptionalInt(patch.loopId, 'loopId'));
  if (patch.project !== undefined) addSet('project', normalizeOptional(patch.project));
  if (patch.repo !== undefined) addSet('repo', normalizeOptional(patch.repo));
  if (patch.stepKey !== undefined) addSet('step_key', normalizeOptional(patch.stepKey));
  if (patch.kind !== undefined) addSet('kind', normalizeKind(patch.kind));
  if (patch.title !== undefined) {
    const t = String(patch.title ?? '').trim();
    if (!t) throw new Error('Brain item title is required');
    addSet('title', t);
  }
  if (patch.body !== undefined) addSet('body', String(patch.body ?? '').trim());
  if (patch.applies !== undefined) addSet('applies', String(patch.applies ?? '').trim());
  if (patch.doesNotApply !== undefined) addSet('does_not_apply', String(patch.doesNotApply ?? '').trim());
  if (patch.triggers !== undefined || patch.triggersJson !== undefined) {
    addSet('triggers_json', serializeTriggers(patch.triggers ?? patch.triggersJson));
  }
  if (patch.checkId !== undefined) addSet('check_id', normalizeOptional(patch.checkId));
  if (patch.evidenceCount !== undefined) {
    addSet('evidence_count', Math.max(1, Math.trunc(Number(patch.evidenceCount))));
  }
  if (patch.retiredReason !== undefined) addSet('retired_reason', normalizeOptional(patch.retiredReason));
  if (patch.status !== undefined) {
    const nextStatus = normalizeStatus(patch.status);
    addSet('status', nextStatus);
    if (nextStatus === 'retired' && existing.status !== 'retired') {
      addSet('retired_at', now);
    } else if (nextStatus !== 'retired' && existing.status === 'retired') {
      addSet('retired_at', null);
      if (patch.retiredReason === undefined) addSet('retired_reason', null);
    }
  }

  const nextTitle = patch.title !== undefined ? String(patch.title).trim() : existing.title;
  const nextBody = patch.body !== undefined ? String(patch.body ?? '').trim() : existing.body;
  addSet('token_est', estimateTokens(`${nextTitle}: ${nextBody}`) + 10);

  const row = db
    .prepare(`UPDATE brain_items SET ${sets.join(', ')} WHERE id = ?1 RETURNING ${ITEM_COLUMNS}`)
    .get(...params);
  const updated = itemFromRow(row);
  if (updated) syncBrainItemFts(db, updated);
  return updated;
}

export function approveBrainItem(db, id, patch = {}) {
  ensureBrainSchema(db);
  const existing = getBrainItem(db, id);
  if (!existing) return null;
  const { revive = false, ...rest } = patch ?? {};
  if (existing.status === 'retired' && !revive) {
    throw new Error(
      `Brain item #${existing.id} is retired; pass { revive: true } or --revive to revive it`,
    );
  }
  const approved = updateBrainItem(db, id, { ...rest, status: 'approved' });
  // A distilled draft that replaces older items retires them once it goes live, so no duplicates stay active.
  if (approved) {
    const t = approved.triggers ?? {};
    const ids = [t.supersedesItemId, ...(Array.isArray(t.supersedesItemIds) ? t.supersedesItemIds : [])]
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0 && n !== approved.id);
    for (const oldId of new Set(ids)) {
      const old = getBrainItem(db, oldId);
      if (old && old.status === 'approved' && old.kind !== 'check') {
        retireBrainItem(db, oldId, `superseded by B#${approved.id}`);
      }
    }
  }
  return approved;
}

export function retireBrainItem(db, id, reason = null) {
  return updateBrainItem(db, id, { status: 'retired', retiredReason: reason });
}

export function deleteBrainItem(db, id) {
  ensureBrainSchema(db);
  const numId = Number(id);
  if (!Number.isInteger(numId)) return false;
  const info = db.prepare('DELETE FROM brain_items WHERE id = ?1').run(numId);
  try {
    db.prepare('DELETE FROM brain_items_fts WHERE item_id = ?1').run(String(numId));
  } catch {
    // ignore if FTS unavailable
  }
  return Number(info.changes ?? 0) > 0;
}

export function listBrainItems(db, filters = {}) {
  ensureBrainSchema(db);
  const where = [];
  const params = [];
  const addEq = (col, val) => {
    params.push(val);
    where.push(`${col} = ?${params.length}`);
  };

  if (filters.status) {
    const list = (Array.isArray(filters.status) ? filters.status : [filters.status]).map(normalizeStatus);
    const ph = list.map((s) => {
      params.push(s);
      return `?${params.length}`;
    });
    where.push(`status IN (${ph.join(', ')})`);
  }
  if (filters.kind) {
    const list = (Array.isArray(filters.kind) ? filters.kind : [filters.kind]).map(normalizeKind);
    const ph = list.map((k) => {
      params.push(k);
      return `?${params.length}`;
    });
    where.push(`kind IN (${ph.join(', ')})`);
  }
  if (filters.goalId !== undefined && filters.goalId !== null) addEq('goal_id', Number(filters.goalId));
  if (filters.loopId !== undefined && filters.loopId !== null) addEq('loop_id', Number(filters.loopId));
  if (filters.project) addEq('project', String(filters.project).trim());
  if (filters.repo) addEq('repo', String(filters.repo).trim());
  if (filters.stepKey) addEq('step_key', String(filters.stepKey).trim());

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Number.isFinite(Number(filters.limit)) && Number(filters.limit) > 0 ? Math.trunc(Number(filters.limit)) : 500;
  params.push(limit);

  const rows = db
    .prepare(`SELECT ${ITEM_COLUMNS} FROM brain_items ${whereSql} ORDER BY updated_at DESC, id DESC LIMIT ?${params.length}`)
    .all(...params);
  return rows.map(itemFromRow);
}

/**
 * Adds a turn-N+1 correction case to the local `brain_cases` inbox.
 */
export function addBrainCase(db, input = {}) {
  ensureBrainSchema(db);
  const now = input.now ?? new Date().toISOString();
  const correctionText = String(input.correctionText ?? '').trim();
  if (!correctionText) throw new Error('Brain case correctionText is required');

  const row = db
    .prepare(
      `INSERT INTO brain_cases (
         session_id, goal_id, loop_id, step_key, project, turn_n_id, turn_n1_id,
         signal_source, signal_score, category, reasons_json,
         prompt_n_excerpt, reply_n_excerpt, correction_text, status, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 'inbox', ?15, ?15)
       RETURNING *`,
    )
    .get(
      normalizeOptional(input.sessionId),
      normalizeOptionalInt(input.goalId, 'goalId'),
      normalizeOptionalInt(input.loopId, 'loopId'),
      normalizeOptional(input.stepKey),
      normalizeOptional(input.project),
      normalizeOptionalInt(input.turnNId, 'turnNId'),
      normalizeOptionalInt(input.turnN1Id, 'turnN1Id'),
      normalizeOptional(input.signalSource) ?? 'wink_heuristic',
      Number.isFinite(Number(input.signalScore)) ? Number(input.signalScore) : 0,
      normalizeOptional(input.category),
      JSON.stringify(Array.isArray(input.reasons) ? input.reasons : []),
      String(input.promptNExcerpt ?? '').slice(0, 600),
      String(input.replyNExcerpt ?? '').slice(0, 800),
      correctionText.slice(0, 1200),
      now,
    );
  return caseFromRow(row);
}

export function listBrainCases(db, { status = 'inbox', sessionId = null, goalId = null, limit = 100 } = {}) {
  ensureBrainSchema(db);
  const where = [];
  const params = [];
  if (status && status !== 'all') {
    params.push(status);
    where.push(`status = ?${params.length}`);
  }
  if (sessionId) {
    params.push(sessionId);
    where.push(`session_id = ?${params.length}`);
  }
  if (goalId != null) {
    params.push(Number(goalId));
    where.push(`goal_id = ?${params.length}`);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  params.push(Math.max(1, Math.trunc(Number(limit) || 100)));
  const rows = db
    .prepare(`SELECT * FROM brain_cases ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?${params.length}`)
    .all(...params);
  return rows.map(caseFromRow);
}

export function updateBrainCaseStatus(db, id, status, promotedItemId = null, now = new Date().toISOString()) {
  ensureBrainSchema(db);
  const numId = Number(id);
  if (!Number.isInteger(numId)) return null;
  const row = db
    .prepare(
      `UPDATE brain_cases
       SET status = ?2, promoted_item_id = COALESCE(?3, promoted_item_id), updated_at = ?4
       WHERE id = ?1
       RETURNING *`,
    )
    .get(numId, status, promotedItemId == null ? null : Number(promotedItemId), now);
  return caseFromRow(row);
}

export function deleteBrainCase(db, id) {
  ensureBrainSchema(db);
  const numId = Number(id);
  if (!Number.isInteger(numId)) return false;
  const info = db.prepare('DELETE FROM brain_cases WHERE id = ?1').run(numId);
  return Number(info.changes ?? 0) > 0;
}

export function recordBrainInjections(db, { sessionId, turnId = null, items = [], now = new Date().toISOString() } = {}) {
  const sid = normalizeOptional(sessionId == null ? null : String(sessionId));
  if (!sid || !Array.isArray(items) || items.length === 0) return;
  ensureBrainSchema(db);
  const cleanTurnId = normalizeDeliveryTurnId(turnId);
  const exists =
    cleanTurnId === null
      ? null
      : db.prepare(
          'SELECT 1 FROM brain_injections WHERE session_id = ?1 AND turn_id = ?2 AND item_id = ?3 LIMIT 1',
        );
  const insert = db.prepare(
    `INSERT INTO brain_injections (session_id, turn_id, item_id, score, trigger_reason, token_est, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
  );
  const bump = db.prepare(
    `UPDATE brain_items SET use_count = use_count + 1, last_used_at = ?2 WHERE id = ?1`,
  );
  for (const item of items) {
    const itemId = Number(item.id);
    if (!Number.isInteger(itemId)) continue;
    if (exists && exists.get(sid, cleanTurnId, itemId)) continue;
    insert.run(
      sid,
      cleanTurnId,
      itemId,
      Number(item.score ?? 0),
      String(item.triggerReason ?? ''),
      Number(item.tokenEst ?? 0),
      now,
    );
    bump.run(itemId, now);
  }
}

/**
 * Atomically and idempotently records a successfully delivered turn's Brain injections,
 * item usage increments (`use_count`, `last_used_at`), and session turn cadence
 * (`brain_turn_deliveries` + `brain_meta` `session_turn_count:<sessionId>`).
 *
 * Keyed by `(sessionId, turnId, itemId)` so duplicate delivery callbacks and retries on the
 * same turn never insert duplicate rows or double-increment usage/cadence, while historical
 * rows (including `turn_id IS NULL` rows and earlier refresh turns in the same session) are preserved.
 */
export function recordBrainDelivery(
  db,
  { sessionId, turnId = null, items = [], turnNumber = null, omittedChecks = [], now = new Date().toISOString() } = {},
) {
  const sid = normalizeOptional(sessionId == null ? null : String(sessionId));
  const cleanTurnId = normalizeDeliveryTurnId(turnId);
  const explicitTurnNumber = normalizeDeliveryTurnNumber(turnNumber);
  if (!sid || cleanTurnId === null) {
    return {
      recorded: false,
      turnRecorded: false,
      sessionId: sid,
      turnId: cleanTurnId,
      turnNumber: null,
      sessionTurnCount: 0,
      insertedCount: 0,
      duplicateCount: 0,
      insertedItemIds: [],
    };
  }

  const normalizedItems = [];
  if (Array.isArray(items)) {
    for (const entry of items) {
      const rawObj = typeof entry === 'object' && entry !== null ? entry : { id: entry };
      const itemId = Number(rawObj.id ?? rawObj.itemId ?? rawObj.item_id);
      if (!Number.isInteger(itemId) || itemId <= 0) continue;
      const score = Number.isFinite(Number(rawObj.score)) ? Number(rawObj.score) : 0;
      const triggerReason = String(rawObj.triggerReason ?? rawObj.trigger_reason ?? '');
      const tokenEst = Number.isFinite(Number(rawObj.tokenEst ?? rawObj.token_est))
        ? Math.max(0, Math.trunc(Number(rawObj.tokenEst ?? rawObj.token_est)))
        : 0;
      normalizedItems.push({ itemId, score, triggerReason, tokenEst });
    }
  }

  ensureBrainSchema(db);

  return withSavepoint(db, 'brain_delivery', () => {
    const metaKey = `session_turn_count:${sid}`;
    const metaRow = db.prepare('SELECT value FROM brain_meta WHERE key = ?1').get(metaKey);
    const metaCount =
      Number.isFinite(Number(metaRow?.value)) && Number(metaRow?.value) > 0
        ? Math.floor(Number(metaRow.value))
        : 0;
    const maxDeliveryRow = db
      .prepare(
        'SELECT COALESCE(MAX(turn_number), 0) AS max_turn FROM brain_turn_deliveries WHERE session_id = ?1',
      )
      .get(sid);
    const maxInjRow = db
      .prepare(
        'SELECT COALESCE(MAX(turn_number), 0) AS max_turn FROM brain_injections WHERE session_id = ?1',
      )
      .get(sid);
    const priorCount = Math.max(
      metaCount,
      Math.max(0, Math.trunc(Number(maxDeliveryRow?.max_turn ?? 0))),
      Math.max(0, Math.trunc(Number(maxInjRow?.max_turn ?? 0))),
    );

    const existingDelivery = db
      .prepare('SELECT turn_number FROM brain_turn_deliveries WHERE session_id = ?1 AND turn_id = ?2')
      .get(sid, cleanTurnId);

    let turnRecorded = false;
    let effectiveTurnNumber;

    if (existingDelivery) {
      effectiveTurnNumber = Number(existingDelivery.turn_number);
    } else {
      const legacyTurnRow = db
        .prepare('SELECT turn_number FROM brain_injections WHERE session_id = ?1 AND turn_id = ?2 LIMIT 1')
        .get(sid, cleanTurnId);
      if (legacyTurnRow) {
        effectiveTurnNumber =
          explicitTurnNumber ??
          (legacyTurnRow.turn_number != null && Number(legacyTurnRow.turn_number) > 0
            ? Math.trunc(Number(legacyTurnRow.turn_number))
            : Math.max(1, priorCount));
      } else {
        turnRecorded = true;
        effectiveTurnNumber = explicitTurnNumber ?? priorCount + 1;
      }
      db.prepare(
        `INSERT INTO brain_turn_deliveries (session_id, turn_id, turn_number, created_at, omitted_checks_json)
         VALUES (?1, ?2, ?3, ?4, ?5)`,
      ).run(sid, cleanTurnId, effectiveTurnNumber, now, omittedChecks.length ? JSON.stringify(omittedChecks) : null);
    }

    const sessionTurnCount = Math.max(priorCount, effectiveTurnNumber);
    db.prepare(
      `INSERT INTO brain_meta (key, value) VALUES (?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(metaKey, String(sessionTurnCount));

    const existsStmt = db.prepare(
      'SELECT 1 FROM brain_injections WHERE session_id = ?1 AND turn_id = ?2 AND item_id = ?3 LIMIT 1',
    );
    const insertStmt = db.prepare(
      `INSERT INTO brain_injections (
         session_id, turn_id, item_id, score, trigger_reason, token_est, turn_number, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    );
    const bumpStmt = db.prepare(
      'UPDATE brain_items SET use_count = use_count + 1, last_used_at = ?2 WHERE id = ?1',
    );

    let insertedCount = 0;
    let duplicateCount = 0;
    const insertedItemIds = [];

    for (const item of normalizedItems) {
      if (existsStmt.get(sid, cleanTurnId, item.itemId)) {
        duplicateCount += 1;
        continue;
      }
      insertStmt.run(
        sid,
        cleanTurnId,
        item.itemId,
        item.score,
        item.triggerReason,
        item.tokenEst,
        effectiveTurnNumber,
        now,
      );
      bumpStmt.run(item.itemId, now);
      insertedCount += 1;
      insertedItemIds.push(item.itemId);
    }

    return {
      recorded: true,
      turnRecorded,
      sessionId: sid,
      turnId: cleanTurnId,
      turnNumber: effectiveTurnNumber,
      sessionTurnCount,
      insertedCount,
      duplicateCount,
      insertedItemIds,
    };
  });
}

export function listSessionInjectedIds(db, sessionId) {
  if (!sessionId) return [];
  ensureBrainSchema(db);
  const rows = db
    .prepare('SELECT DISTINCT item_id FROM brain_injections WHERE session_id = ?1')
    .all(String(sessionId));
  return rows.map((r) => Number(r.item_id)).filter(Number.isInteger);
}

export function clearSessionInjections(db, sessionId) {
  if (!sessionId) return;
  ensureBrainSchema(db);
  db.prepare('DELETE FROM brain_injections WHERE session_id = ?1').run(String(sessionId));
}

export function recordBrainGateEvent(
  db,
  { sessionId = null, itemId = null, toolName = '', blocked = false, reason = '', now = new Date().toISOString() } = {},
) {
  ensureBrainSchema(db);
  const row = db
    .prepare(
      `INSERT INTO brain_gate_log (session_id, item_id, tool_name, blocked, reason, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       RETURNING *`,
    )
    .get(
      normalizeOptional(sessionId),
      normalizeOptionalInt(itemId, 'itemId'),
      String(toolName ?? ''),
      blocked ? 1 : 0,
      String(reason ?? ''),
      now,
    );
  return gateEventFromRow(row);
}

export function listBrainGateEvents(
  db,
  { sessionId = null, itemId = null, toolName = null, blocked = null, limit = 100 } = {},
) {
  ensureBrainSchema(db);
  const where = [];
  const params = [];
  const normSession = normalizeOptional(sessionId);
  if (normSession) {
    params.push(normSession);
    where.push(`session_id = ?${params.length}`);
  }
  const normItem = normalizeOptionalInt(itemId, 'itemId');
  if (normItem != null) {
    params.push(normItem);
    where.push(`item_id = ?${params.length}`);
  }
  const normTool = normalizeOptional(toolName);
  if (normTool) {
    params.push(normTool);
    where.push(`tool_name = ?${params.length}`);
  }
  if (blocked !== null && blocked !== undefined) {
    params.push(blocked ? 1 : 0);
    where.push(`blocked = ?${params.length}`);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  params.push(Math.max(1, Math.trunc(Number(limit) || 100)));
  const rows = db
    .prepare(`SELECT * FROM brain_gate_log ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?${params.length}`)
    .all(...params);
  return rows.map(gateEventFromRow);
}

const VALID_ATTEMPT_OUTCOMES = new Set([
  'accepted',
  'rejected',
  'failed',
  'timeout',
  'cancelled',
  'interrupted',
  'retry',
  'pending',
]);

function normalizeOutcome(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const clean = String(raw).trim().toLowerCase();
  if (!clean) return null;
  if (!VALID_ATTEMPT_OUTCOMES.has(clean)) {
    throw new Error(
      `Invalid attempt outcome "${raw}": expected one of ${[...VALID_ATTEMPT_OUTCOMES].join(', ')}`,
    );
  }
  return clean;
}

function normalizeAccepted(rawAccepted, outcome) {
  if (rawAccepted === true || rawAccepted === 1) return 1;
  if (rawAccepted === false || rawAccepted === 0) return 0;
  if (rawAccepted === null) return null;
  if (outcome === 'accepted') return 1;
  if (outcome === 'rejected' || outcome === 'failed' || outcome === 'timeout') return 0;
  return null;
}

function normalizeOptionalNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function normalizeOptionalNonNegInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.trunc(num));
}

function attemptFromRow(row) {
  if (!row) return null;
  let bySource = {};
  let evidence = null;
  try {
    bySource = JSON.parse(row.by_source_json || '{}');
  } catch {
    bySource = {};
  }
  if (row.evidence_json) {
    try {
      evidence = JSON.parse(row.evidence_json);
    } catch {
      evidence = row.evidence_json;
    }
  }
  return {
    id: Number(row.id),
    sessionId: row.session_id ?? null,
    goalId: row.goal_id == null ? null : Number(row.goal_id),
    totalTokens: Number(row.total_tokens ?? 0),
    bySource,
    brainInjectedCount: Number(row.brain_injected_count ?? 0),
    taskId: row.task_id ?? null,
    attemptId: row.attempt_id ?? null,
    role: row.role ?? null,
    difficulty: row.difficulty ?? null,
    engine: row.engine ?? null,
    model: row.model ?? null,
    effort: row.effort ?? null,
    pool: row.pool ?? null,
    providerAccount: row.provider_account ?? null,
    outcome: row.outcome ?? null,
    accepted: row.accepted === null || row.accepted === undefined ? null : Boolean(row.accepted),
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    retryCount: Number(row.retry_count ?? 0),
    costUsd: row.cost_usd == null ? null : Number(row.cost_usd),
    inputTokens: row.input_tokens == null ? null : Number(row.input_tokens),
    outputTokens: row.output_tokens == null ? null : Number(row.output_tokens),
    evidence,
    routeKey: row.route_key ?? null,
    decisionId: row.decision_id ?? null,
    createdAt: row.created_at,
  };
}

function decisionFromRow(row) {
  if (!row) return null;
  const parseJson = (raw, fallback) => {
    try {
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  };
  return {
    id: Number(row.id),
    decisionId: row.decision_id,
    taskId: row.task_id ?? null,
    sessionId: row.session_id ?? null,
    goalId: row.goal_id == null ? null : Number(row.goal_id),
    role: row.role,
    difficulty: row.difficulty,
    selected: row.selected_route_key
      ? {
          routeKey: row.selected_route_key,
          engine: row.engine ?? null,
          model: row.model ?? null,
          effort: row.effort ?? null,
          pool: row.pool ?? null,
        }
      : null,
    adaptiveEnabled: Boolean(row.adaptive_enabled),
    overrideApplied: Boolean(row.override_applied),
    statsScope: row.stats_scope ?? null,
    candidates: parseJson(row.candidates_json || '[]', []),
    explanation: parseJson(row.explanation_json || '{}', {}),
    weights: parseJson(row.weights_json || '{}', {}),
    budget: parseJson(row.budget_json || '{}', {}),
    policyVersion: row.policy_version ?? 'v1',
    createdAt: row.created_at,
  };
}

export function recordTurnMetrics(
  db,
  {
    sessionId = null,
    goalId = null,
    totalTokens = 0,
    bySource = {},
    brainInjectedCount = 0,
    taskId = null,
    attemptId = null,
    role = null,
    difficulty = null,
    engine = null,
    model = null,
    effort = null,
    pool = null,
    providerAccount = null,
    outcome = null,
    accepted = undefined,
    durationMs = null,
    retryCount = 0,
    costUsd = null,
    inputTokens = null,
    outputTokens = null,
    evidence = null,
    routeKey = null,
    decisionId = null,
    now = new Date().toISOString(),
  } = {},
) {
  ensureBrainSchema(db);
  const normEngine = normalizeOptional(engine)?.toLowerCase() ?? null;
  const normModel = normalizeOptional(model)?.toLowerCase() ?? null;
  const normEffort = normalizeOptional(effort)?.toLowerCase() ?? null;
  const normPool = normalizeOptional(pool)?.toLowerCase() ?? null;
  const normOutcome = normalizeOutcome(outcome);
  const normAccepted = normalizeAccepted(accepted, normOutcome);
  const normRouteKey =
    normalizeOptional(routeKey)?.toLowerCase() ??
    (normEngine ? buildRouteKey({ engine: normEngine, model: normModel, effort: normEffort }) : null);
  const normAttemptId = normalizeOptional(attemptId);
  const normEvidenceJson =
    evidence === null || evidence === undefined
      ? null
      : typeof evidence === 'string'
        ? evidence
        : JSON.stringify(evidence);

  const row = db
    .prepare(
      `INSERT INTO brain_turn_metrics (
         session_id, goal_id, total_tokens, by_source_json, brain_injected_count,
         task_id, attempt_id, role, difficulty, engine, model, effort, pool, provider_account,
         outcome, accepted, duration_ms, retry_count, cost_usd, input_tokens, output_tokens,
         evidence_json, route_key, decision_id, created_at
       ) VALUES (
         ?1, ?2, ?3, ?4, ?5,
         ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
         ?15, ?16, ?17, ?18, ?19, ?20, ?21,
         ?22, ?23, ?24, ?25
       )
       ON CONFLICT(attempt_id) WHERE attempt_id IS NOT NULL DO UPDATE SET
         session_id = COALESCE(excluded.session_id, brain_turn_metrics.session_id),
         goal_id = COALESCE(excluded.goal_id, brain_turn_metrics.goal_id),
         total_tokens = CASE WHEN excluded.total_tokens > 0 THEN excluded.total_tokens ELSE brain_turn_metrics.total_tokens END,
         by_source_json = CASE WHEN excluded.by_source_json != '{}' THEN excluded.by_source_json ELSE brain_turn_metrics.by_source_json END,
         brain_injected_count = CASE WHEN excluded.brain_injected_count > 0 THEN excluded.brain_injected_count ELSE brain_turn_metrics.brain_injected_count END,
         task_id = COALESCE(excluded.task_id, brain_turn_metrics.task_id),
         role = COALESCE(excluded.role, brain_turn_metrics.role),
         difficulty = COALESCE(excluded.difficulty, brain_turn_metrics.difficulty),
         engine = COALESCE(excluded.engine, brain_turn_metrics.engine),
         model = COALESCE(excluded.model, brain_turn_metrics.model),
         effort = COALESCE(excluded.effort, brain_turn_metrics.effort),
         pool = COALESCE(excluded.pool, brain_turn_metrics.pool),
         provider_account = COALESCE(excluded.provider_account, brain_turn_metrics.provider_account),
         outcome = COALESCE(excluded.outcome, brain_turn_metrics.outcome),
         accepted = COALESCE(excluded.accepted, brain_turn_metrics.accepted),
         duration_ms = COALESCE(excluded.duration_ms, brain_turn_metrics.duration_ms),
         retry_count = MAX(brain_turn_metrics.retry_count, excluded.retry_count),
         cost_usd = COALESCE(excluded.cost_usd, brain_turn_metrics.cost_usd),
         input_tokens = COALESCE(excluded.input_tokens, brain_turn_metrics.input_tokens),
         output_tokens = COALESCE(excluded.output_tokens, brain_turn_metrics.output_tokens),
         evidence_json = COALESCE(excluded.evidence_json, brain_turn_metrics.evidence_json),
         route_key = COALESCE(excluded.route_key, brain_turn_metrics.route_key),
         decision_id = COALESCE(excluded.decision_id, brain_turn_metrics.decision_id)
       RETURNING *`,
    )
    .get(
      normalizeOptional(sessionId),
      normalizeOptionalInt(goalId, 'goalId'),
      Math.max(0, Math.trunc(Number(totalTokens) || 0)),
      JSON.stringify(bySource && typeof bySource === 'object' ? bySource : {}),
      Math.max(0, Math.trunc(Number(brainInjectedCount) || 0)),
      normalizeOptional(taskId),
      normAttemptId,
      normalizeOptional(role)?.toLowerCase() ?? null,
      normalizeOptional(difficulty)?.toLowerCase() ?? null,
      normEngine,
      normModel,
      normEffort,
      normPool,
      normalizeOptional(providerAccount),
      normOutcome,
      normAccepted,
      normalizeOptionalNonNegInt(durationMs),
      Math.max(0, Math.trunc(Number(retryCount) || 0)),
      normalizeOptionalNumber(costUsd),
      normalizeOptionalNonNegInt(inputTokens),
      normalizeOptionalNonNegInt(outputTokens),
      normEvidenceJson,
      normRouteKey,
      normalizeOptional(decisionId),
      now,
    );
  return attemptFromRow(row);
}

/**
 * Attributes a final or review outcome to an attempt (upserting by `attemptId`).
 */
export function recordAttemptOutcome(db, input = {}) {
  const attemptId = normalizeOptional(input.attemptId);
  if (!attemptId) {
    throw new Error('recordAttemptOutcome requires attemptId');
  }
  return recordTurnMetrics(db, { ...input, attemptId });
}

/**
 * Lists attempt history rows from `brain_turn_metrics` with deterministic ordering.
 */
export function listAttemptHistory(
  db,
  {
    role = null,
    difficulty = null,
    engine = null,
    model = null,
    effort = null,
    routeKey = null,
    taskId = null,
    sessionId = null,
    goalId = null,
    outcome = null,
    acceptedOnly = false,
    resolvedOnly = false,
    withRouteOnly = false,
    since = null,
    order = 'asc',
    limit = 1000,
  } = {},
) {
  ensureBrainSchema(db);
  const where = [];
  const params = [];
  const addEq = (col, val) => {
    params.push(val);
    where.push(`${col} = ?${params.length}`);
  };
  if (role) addEq('role', String(role).trim().toLowerCase());
  if (difficulty) addEq('difficulty', String(difficulty).trim().toLowerCase());
  if (engine) addEq('engine', String(engine).trim().toLowerCase());
  if (model) addEq('model', String(model).trim().toLowerCase());
  if (effort) addEq('effort', String(effort).trim().toLowerCase());
  if (routeKey) addEq('route_key', String(routeKey).trim().toLowerCase());
  if (taskId) addEq('task_id', String(taskId).trim());
  if (sessionId) addEq('session_id', String(sessionId).trim());
  if (goalId != null) addEq('goal_id', Number(goalId));
  if (outcome) addEq('outcome', normalizeOutcome(outcome));
  if (acceptedOnly) where.push('accepted = 1');
  if (resolvedOnly) where.push('accepted IS NOT NULL');
  if (withRouteOnly) where.push('route_key IS NOT NULL');
  if (since) {
    params.push(String(since));
    where.push(`created_at >= ?${params.length}`);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const dir = String(order).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  params.push(Math.max(1, Math.trunc(Number(limit) || 1000)));
  const rows = db
    .prepare(
      `SELECT * FROM brain_turn_metrics ${whereSql} ORDER BY created_at ${dir}, id ${dir} LIMIT ?${params.length}`,
    )
    .all(...params);
  return rows.map(attemptFromRow);
}

export function recordRoutingDecision(db, decision = {}) {
  ensureBrainSchema(db);
  const decisionId = normalizeOptional(decision.decisionId);
  if (!decisionId) throw new Error('recordRoutingDecision requires decisionId');
  const now = decision.now ?? decision.createdAt ?? new Date().toISOString();
  const sel = decision.selected ?? null;
  const row = db
    .prepare(
      `INSERT INTO brain_routing_decisions (
         decision_id, task_id, session_id, goal_id, role, difficulty,
         selected_route_key, engine, model, effort, pool,
         adaptive_enabled, override_applied, stats_scope,
         candidates_json, explanation_json, weights_json, budget_json, policy_version, created_at
       ) VALUES (
         ?1, ?2, ?3, ?4, ?5, ?6,
         ?7, ?8, ?9, ?10, ?11,
         ?12, ?13, ?14,
         ?15, ?16, ?17, ?18, ?19, ?20
       )
       RETURNING *`,
    )
    .get(
      decisionId,
      normalizeOptional(decision.taskId),
      normalizeOptional(decision.sessionId),
      normalizeOptionalInt(decision.goalId, 'goalId'),
      String(decision.role ?? 'implement').toLowerCase(),
      String(decision.difficulty ?? 'medium').toLowerCase(),
      sel?.routeKey ?? null,
      sel?.engine ?? null,
      sel?.model ?? null,
      sel?.effort ?? null,
      sel?.pool ?? null,
      decision.adaptiveEnabled === false ? 0 : 1,
      decision.overrideApplied ? 1 : 0,
      normalizeOptional(decision.statsScope),
      JSON.stringify(Array.isArray(decision.candidates) ? decision.candidates : []),
      JSON.stringify(decision.explanation && typeof decision.explanation === 'object' ? decision.explanation : {}),
      JSON.stringify(decision.weights && typeof decision.weights === 'object' ? decision.weights : {}),
      JSON.stringify(decision.budget && typeof decision.budget === 'object' ? decision.budget : {}),
      String(decision.policyVersion ?? 'v1'),
      now,
    );
  return decisionFromRow(row);
}

export function getRoutingDecision(db, decisionId) {
  ensureBrainSchema(db);
  const id = normalizeOptional(decisionId);
  if (!id) return null;
  const row = db.prepare('SELECT * FROM brain_routing_decisions WHERE decision_id = ?1').get(id);
  return decisionFromRow(row);
}

export function listRoutingDecisions(
  db,
  { role = null, difficulty = null, taskId = null, sessionId = null, order = 'desc', limit = 100 } = {},
) {
  ensureBrainSchema(db);
  const where = [];
  const params = [];
  const addEq = (col, val) => {
    params.push(val);
    where.push(`${col} = ?${params.length}`);
  };
  if (role) addEq('role', String(role).trim().toLowerCase());
  if (difficulty) addEq('difficulty', String(difficulty).trim().toLowerCase());
  if (taskId) addEq('task_id', String(taskId).trim());
  if (sessionId) addEq('session_id', String(sessionId).trim());
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const dir = String(order).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  params.push(Math.max(1, Math.trunc(Number(limit) || 100)));
  const rows = db
    .prepare(
      `SELECT * FROM brain_routing_decisions ${whereSql} ORDER BY created_at ${dir}, id ${dir} LIMIT ?${params.length}`,
    )
    .all(...params);
  return rows.map(decisionFromRow);
}

/**
 * Computes brain effectiveness metrics:
 *  - `correctionsPerSession`: total correction cases divided by distinct sessions observed
 *  - `itemStats`: per-item count of injections vs. sessions where a correction followed that injection
 */
export function getBrainEffectivenessMetrics(db, limit = 20) {
  ensureBrainSchema(db);
  const totalCases = Number(db.prepare('SELECT COUNT(*) AS n FROM brain_cases').get()?.n ?? 0);
  const sessionsRow = db
    .prepare(
      `SELECT COUNT(*) AS n FROM (
         SELECT session_id FROM brain_turn_metrics WHERE session_id IS NOT NULL AND session_id != ''
         UNION
         SELECT session_id FROM brain_injections WHERE session_id IS NOT NULL AND session_id != ''
         UNION
         SELECT session_id FROM brain_cases WHERE session_id IS NOT NULL AND session_id != ''
       )`,
    )
    .get();
  const totalSessions = Number(sessionsRow?.n ?? 0);
  const correctionsPerSession =
    totalSessions > 0 ? Number((totalCases / totalSessions).toFixed(2)) : 0;

  const itemRows = db
    .prepare(
      `SELECT
         i.id AS item_id,
         i.title AS title,
         COUNT(DISTINCT inj.session_id) AS injected_sessions,
         COUNT(DISTINCT CASE WHEN c.id IS NOT NULL THEN inj.session_id END) AS corrected_sessions
       FROM brain_injections inj
       JOIN brain_items i ON i.id = inj.item_id
       LEFT JOIN brain_cases c
         ON c.session_id = inj.session_id
        AND c.created_at >= inj.created_at
       GROUP BY i.id, i.title
       ORDER BY corrected_sessions DESC, injected_sessions DESC, i.id ASC
       LIMIT ?1`,
    )
    .all(Math.max(1, Math.trunc(Number(limit) || 20)));

  const baselineStmt = db.prepare(
    `WITH turn_sessions AS (
       SELECT DISTINCT session_id
       FROM brain_turn_metrics
       WHERE session_id IS NOT NULL AND session_id != ''
     ),
     corrected_sessions AS (
       SELECT DISTINCT session_id
       FROM brain_cases
       WHERE session_id IS NOT NULL AND session_id != ''
     )
     SELECT
       COUNT(*) AS baseline_sessions,
       COUNT(CASE WHEN cs.session_id IS NOT NULL THEN 1 END) AS baseline_corrected_sessions
     FROM turn_sessions ts
     LEFT JOIN corrected_sessions cs ON cs.session_id = ts.session_id
     WHERE NOT EXISTS (
       SELECT 1 FROM brain_injections inj
       WHERE inj.item_id = ?1 AND inj.session_id = ts.session_id
     )`,
  );

  const itemStats = itemRows.map((r) => {
    const itemId = Number(r.item_id);
    const injectedSessions = Number(r.injected_sessions ?? 0);
    const correctedSessions = Number(r.corrected_sessions ?? 0);
    const correctionRate =
      injectedSessions > 0 ? Number((correctedSessions / injectedSessions).toFixed(2)) : 0;

    const baseRow = baselineStmt.get(itemId);
    const baselineSessions = Number(baseRow?.baseline_sessions ?? 0);
    const baselineCorrectedSessions = Number(baseRow?.baseline_corrected_sessions ?? 0);
    const baselineRate =
      baselineSessions > 0 ? Number((baselineCorrectedSessions / baselineSessions).toFixed(2)) : 0;
    const lift =
      baselineSessions > 0 ? Number((baselineRate - correctionRate).toFixed(2)) : 0;

    return {
      itemId,
      title: String(r.title ?? ''),
      injectedSessions,
      correctedSessions,
      correctionRate,
      baselineRate,
      lift,
    };
  });

  return {
    totalSessions,
    totalCases,
    correctionsPerSession,
    itemStats,
  };
}

export function getTurnMetricsSummary(db, limit = 100) {
  ensureBrainSchema(db);
  const rows = db
    .prepare('SELECT * FROM brain_turn_metrics ORDER BY id DESC LIMIT ?1')
    .all(Math.max(1, Math.trunc(Number(limit) || 100)));
  if (rows.length === 0) {
    return { turns: 0, avgTotalTokens: 0, avgBrainItems: 0, avgBySource: {} };
  }
  let totalSum = 0;
  let brainSum = 0;
  const sourceSums = {};
  for (const r of rows) {
    totalSum += Number(r.total_tokens ?? 0);
    brainSum += Number(r.brain_injected_count ?? 0);
    try {
      const parsed = JSON.parse(r.by_source_json || '{}');
      for (const [k, v] of Object.entries(parsed)) {
        sourceSums[k] = (sourceSums[k] ?? 0) + Number(v ?? 0);
      }
    } catch {
      // ignore
    }
  }
  const avgBySource = {};
  for (const [k, v] of Object.entries(sourceSums)) {
    avgBySource[k] = Math.round(v / rows.length);
  }
  return {
    turns: rows.length,
    avgTotalTokens: Math.round(totalSum / rows.length),
    avgBrainItems: Number((brainSum / rows.length).toFixed(2)),
    avgBySource,
  };
}

/**
 * Collapses legacy knowledge tables (`playbook_entries`, `memories`, `postmortems`, `goals.rules`)
 * into `brain_items` idempotently.
 *
 * When `dropLegacyContent` is true, clears rows from legacy `memories` and `postmortems`
 * (and clears migrated `goals.rules` text) after importing, while NEVER touching
 * `goals` rows, `sessions`, `turns`, or `loop_*` work.
 */
export function collapseLegacyKnowledge(db, { dropLegacyContent = false, now = new Date().toISOString() } = {}) {
  ensureBrainSchema(db);
  const counts = { playbook: 0, memories: 0, postmortems: 0, goalRules: 0, clearedLegacy: false };

  const upsertFromLegacy = (sourceKind, sourceRef, payload, legacyUpdatedAt = null) => {
    const exists = db
      .prepare(
        'SELECT id, status, updated_at, title, body, project FROM brain_items WHERE source_kind = ?1 AND source_ref = ?2',
      )
      .get(sourceKind, sourceRef);
    const effectiveNow = legacyUpdatedAt || now;
    if (!exists) {
      addBrainItem(db, { ...payload, sourceKind, sourceRef, now: effectiveNow });
      return true;
    }
    // Never overwrite rows that have been explicitly retired in brain_items.
    if (exists.status === 'retired') {
      return false;
    }
    // Playbook retirement overrides newer Brain timestamps and repairs revived source-linked rows.
    if (sourceKind === 'playbook_migration' && payload.status === 'retired') {
      const retireNow =
        exists.updated_at && String(effectiveNow) <= String(exists.updated_at)
          ? String(now) >= String(exists.updated_at)
            ? now
            : exists.updated_at
          : effectiveNow;
      updateBrainItem(db, exists.id, payload, retireNow);
      return true;
    }
    if (legacyUpdatedAt) {
      if (exists.updated_at && String(legacyUpdatedAt) <= String(exists.updated_at)) {
        return false;
      }
      updateBrainItem(db, exists.id, payload, effectiveNow);
      return true;
    }
    const nextProject = normalizeOptional(payload.project);
    const nextBody = payload.body != null ? String(payload.body).trim() : '';
    const nextTitle = typeof payload.title === 'string' ? payload.title.trim() : '';
    if (
      exists.body === nextBody &&
      exists.title === nextTitle &&
      (exists.project ?? null) === nextProject
    ) {
      return false;
    }
    updateBrainItem(db, exists.id, payload, now);
    return true;
  };

  if (tableExists(db, 'playbook_entries')) {
    const rows = db.prepare('SELECT * FROM playbook_entries').all();
    for (const r of rows) {
      const added = upsertFromLegacy(
        'playbook_migration',
        `playbook:${r.id}`,
        {
          goalId: r.goal_id,
          loopId: r.loop_id,
          project: r.project,
          repo: r.repo,
          stepKey: r.step_key,
          kind: r.kind === 'pitfall' ? 'gotcha' : r.kind,
          title: r.title,
          body: r.body ?? '',
          status: r.status === 'retired' ? 'retired' : 'approved',
          retiredReason: r.retired_reason ?? null,
        },
        r.updated_at ?? null,
      );
      if (added) counts.playbook += 1;
    }
  }

  if (tableExists(db, 'memories')) {
    const rows = db.prepare('SELECT * FROM memories').all();
    for (const r of rows) {
      const added = upsertFromLegacy(
        'memory_migration',
        `memory:${r.id}`,
        {
          project: r.project ?? null,
          repo: r.repo ?? null,
          kind: 'note',
          title: r.key,
          body: r.content ?? '',
          status: 'approved',
        },
        r.updated_at ?? null,
      );
      if (added) counts.memories += 1;
    }
  }

  if (tableExists(db, 'postmortems')) {
    const rows = db.prepare('SELECT * FROM postmortems').all();
    for (const r of rows) {
      const body = [r.summary, r.lesson && r.lesson !== r.summary ? `Lesson: ${r.lesson}` : '']
        .filter(Boolean)
        .join('\n');
      const added = upsertFromLegacy(
        'postmortem_migration',
        `postmortem:${r.id}`,
        {
          goalId: r.goal_id,
          loopId: r.loop_id,
          project: r.project,
          repo: r.repo,
          kind: r.kind === 'lesson' ? 'rule' : r.kind === 'gotcha' ? 'gotcha' : 'postmortem',
          title: r.title,
          body,
          status: r.status === 'archived' ? 'retired' : 'approved',
        },
        r.updated_at ?? null,
      );
      if (added) counts.postmortems += 1;
    }
  }

  if (tableExists(db, 'goals')) {
    const cols = db.prepare('PRAGMA table_info(goals)').all();
    if (cols.some((c) => c.name === 'rules')) {
      const rows = db.prepare("SELECT id, project, rules FROM goals WHERE rules IS NOT NULL AND TRIM(rules) != ''").all();
      for (const r of rows) {
        const added = upsertFromLegacy('goal_rule_migration', `goal_rules:${r.id}`, {
          goalId: r.id,
          project: r.project ?? null,
          kind: 'rule',
          title: `Goal #${r.id} rules`,
          body: String(r.rules).trim(),
          status: 'approved',
        });
        if (added) counts.goalRules += 1;
      }
    }
  }

  if (dropLegacyContent) {
    if (tableExists(db, 'memories')) db.exec('DELETE FROM memories');
    if (tableExists(db, 'postmortems')) db.exec('DELETE FROM postmortems');
    counts.clearedLegacy = true;
  }

  db.prepare(
    `INSERT INTO brain_meta (key, value) VALUES ('legacy_collapsed_at', ?1)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(now);

  return counts;
}

function loadTitleMap(db, table, column, ids) {
  const map = new Map();
  if (ids.length === 0 || !tableExists(db, table)) return map;
  try {
    const stmt = db.prepare(`SELECT id, ${column} AS label FROM ${table} WHERE id = ?1`);
    for (const id of ids) {
      const row = stmt.get(id);
      if (row?.label) map.set(id, String(row.label));
    }
  } catch {
    // Optional context tables (`goals`, `loop_templates`) may be absent in minimal DBs.
  }
  return map;
}

export function exportBrain(db, { scope = 'global', now = new Date().toISOString() } = {}) {
  ensureBrainSchema(db);
  const items = listBrainItems(db, { status: 'approved', limit: 2000 });
  const goalIds = [...new Set(items.map((i) => i.goalId).filter((v) => v != null))];
  const loopIds = [...new Set(items.map((i) => i.loopId).filter((v) => v != null))];
  const goalTitles = loadTitleMap(db, 'goals', 'title', goalIds);
  const loopTitles = loadTitleMap(db, 'loop_templates', 'name', loopIds);

  const enriched = items.map((item) => {
    const goalTitle = item.goalId != null ? (goalTitles.get(item.goalId) ?? null) : null;
    const loopTitle = item.loopId != null ? (loopTitles.get(item.loopId) ?? null) : null;
    return {
      ...item,
      ...(goalTitle ? { goalTitle } : {}),
      ...(loopTitle ? { loopTitle } : {}),
    };
  });

  return buildPortableExport(enriched, now, { scope });
}

export function importBrain(db, rawPayload, { now = new Date().toISOString(), dryRun = false } = {}) {
  if (!dryRun) {
    ensureBrainSchema(db);
  }
  const parsed = parsePortableImport(rawPayload);
  const hasTable = tableExists(db, 'brain_items');
  const existingStmt = hasTable
    ? db.prepare(
        `SELECT id FROM brain_items
         WHERE LOWER(title) = LOWER(?1)
           AND COALESCE(project, '') = COALESCE(?2, '')
           AND COALESCE(repo, '') = COALESCE(?3, '')
           AND status != 'retired'`,
      )
    : null;

  let imported = 0;
  let review = 0;
  let skipped = 0;
  const preview = [];
  const seenKeys = new Set();

  for (const entry of parsed) {
    const kind = normalizeKind(entry.kind);
    const dedupKey = `${entry.title.toLowerCase()}\0${entry.project ?? ''}\0${entry.repo ?? ''}`;
    const existing = seenKeys.has(dedupKey)
      ? true
      : existingStmt
        ? existingStmt.get(entry.title, entry.project ?? '', entry.repo ?? '')
        : null;

    if (existing) {
      skipped += 1;
      preview.push({ title: entry.title, kind, action: 'skip' });
      continue;
    }

    seenKeys.add(dedupKey);
    const isScoped = entry.scoped != null;
    if (isScoped) {
      review += 1;
      preview.push({ title: entry.title, kind, action: 'review' });
      if (!dryRun) {
        addBrainItem(db, { ...entry, kind, goalId: null, loopId: null, status: 'inbox', now });
      }
    } else {
      imported += 1;
      preview.push({ title: entry.title, kind, action: 'import' });
      if (!dryRun) {
        addBrainItem(db, { ...entry, kind, goalId: null, loopId: null, status: 'approved', now });
      }
    }
  }

  return { imported, review, skipped, total: parsed.length, preview };
}
