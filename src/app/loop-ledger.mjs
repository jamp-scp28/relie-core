/**
 * Application-layer loop progress ledger service and ONLY writer for `loop_progress`.
 */

import {
  mergeLedger,
  normalizeLedgerStatus,
  normalizeProgressUpdates,
  normalizeTemplateSteps,
} from '../domain/loop-ledger.mjs';
import { getBatch } from '../infra/db/batches.mjs';
import {
  LOOP_PROGRESS_SOURCES,
  clearLoopProgress,
  ensureLoopProgressSchema,
  listLoopProgress,
  normalizeStepNotes,
  normalizeStepSubtasks,
  upsertLoopProgress,
} from '../infra/db/loop-progress.mjs';
import { getGoalLoop, getLoopTemplate } from '../infra/db/loops.mjs';

const VALID_SOURCES = new Set(LOOP_PROGRESS_SOURCES);
const LANDED_BATCH_STATUSES = new Set(['merged', 'pr_open']);

function isMissingTableError(err) {
  return typeof err?.message === 'string' && err.message.includes('no such table');
}

function normalizeStatusToken(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function isRunningStatus(status) {
  const token = normalizeStatusToken(status);
  return token === 'running' || token === 'in_progress';
}

function resolveStatusInput(raw, fallback = undefined) {
  if (raw === undefined || raw === null) return fallback;
  const normalized = normalizeLedgerStatus(raw);
  if (normalized) return normalized;
  const token = normalizeStatusToken(raw);
  if (token === 'interrupted') return 'interrupted';
  return fallback;
}

function normalizeLiveSessionIds(liveSessionIds) {
  const liveSet = new Set();
  if (!liveSessionIds) return liveSet;
  for (const id of liveSessionIds) {
    if (typeof id === 'string') {
      const trimmed = id.trim();
      if (trimmed) liveSet.add(trimmed);
    } else if (typeof id === 'number' && Number.isFinite(id)) {
      liveSet.add(String(id));
    }
  }
  return liveSet;
}

function readGoalTemplateSteps(db, goalId) {
  try {
    const loop = getGoalLoop(db, goalId);
    if (!loop) return [];
    const template = getLoopTemplate(db, loop.templateId);
    return Array.isArray(template?.steps) ? template.steps : [];
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

function readRowsSafe(db, goalId) {
  try {
    return listLoopProgress(db, goalId);
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

function getBatchCached(db, cache, batchId) {
  const num = typeof batchId === 'number' ? batchId : Number(batchId);
  if (!Number.isInteger(num) || num <= 0) return null;
  if (cache.has(num)) return cache.get(num);
  let batch = null;
  try {
    batch = getBatch(db, num);
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
  }
  cache.set(num, batch);
  return batch;
}

function inspectRowBatches(db, batchIds, batchCache, liveSet) {
  if (!Array.isArray(batchIds) || batchIds.length === 0) {
    return {
      landedBatch: null,
      hasRunningBatch: false,
      hasAliveBatchSession: false,
      hasDeadBatchSession: false,
      hasCancelledBatch: false,
    };
  }

  const resolved = [];
  for (const bid of batchIds) {
    const batch = getBatchCached(db, batchCache, bid);
    if (batch) resolved.push(batch);
  }

  if (resolved.length === 0) {
    return {
      landedBatch: null,
      hasRunningBatch: false,
      hasAliveBatchSession: false,
      hasDeadBatchSession: false,
      hasCancelledBatch: false,
    };
  }

  const latest = resolved[resolved.length - 1];
  const landedBatch = LANDED_BATCH_STATUSES.has(latest.status) ? latest : null;
  const hasRunningBatch = resolved.some((b) => b.status === 'running');
  const hasCancelledBatch = !hasRunningBatch && !landedBatch && latest.status === 'cancelled';

  let hasAliveBatchSession = false;
  let hasDeadBatchSession = false;
  for (const batch of resolved) {
    if (batch.status !== 'running') continue;
    const activeItems = [...(batch.tasks ?? []), ...(batch.reviews ?? [])].filter(
      (item) => item?.status === 'running',
    );
    if (activeItems.some((item) => item.sessionId && liveSet.has(item.sessionId))) {
      hasAliveBatchSession = true;
    } else if (activeItems.length > 0) {
      hasDeadBatchSession = true;
    }
  }

  return {
    landedBatch,
    hasRunningBatch,
    hasAliveBatchSession,
    hasDeadBatchSession,
    hasCancelledBatch,
  };
}

function cloneRefs(refs) {
  const obj = refs && typeof refs === 'object' && !Array.isArray(refs) ? refs : {};
  return {
    sessions: Array.isArray(obj.sessions) ? [...obj.sessions] : [],
    batches: Array.isArray(obj.batches) ? [...obj.batches] : [],
    prUrl: typeof obj.prUrl === 'string' && obj.prUrl.trim() ? obj.prUrl.trim() : null,
  };
}

/** Notes (`notes` array or a single `note`) and subtasks an agent attached to a progress entry. */
function extractDetails(entry) {
  if (!entry || typeof entry !== 'object') return { notes: [], subtasks: [] };
  return {
    notes: normalizeStepNotes([
      ...normalizeStepNotes(entry.notes),
      ...normalizeStepNotes(entry.note),
    ]),
    subtasks: normalizeStepSubtasks(entry.subtasks ?? entry.subTasks ?? entry.tasks),
  };
}

function buildRefsPatch({ refs, sessionId, batchId, prUrl, notes, subtasks } = {}) {
  const out = {};
  const sessions = [];
  const batches = [];
  let nextPrUrl;
  if (Array.isArray(notes) && notes.length) out.notes = notes;
  if (Array.isArray(subtasks) && subtasks.length) out.subtasks = subtasks;

  if (refs && typeof refs === 'object' && !Array.isArray(refs)) {
    if (Array.isArray(refs.sessions)) sessions.push(...refs.sessions);
    if (Array.isArray(refs.batches)) batches.push(...refs.batches);
    if (typeof refs.prUrl === 'string' && refs.prUrl.trim()) {
      nextPrUrl = refs.prUrl.trim();
    }
  }
  if (sessionId !== undefined && sessionId !== null && String(sessionId).trim() !== '') {
    sessions.push(String(sessionId).trim());
  }
  if (batchId !== undefined && batchId !== null && String(batchId).trim() !== '') {
    const num = Number(batchId);
    batches.push(Number.isInteger(num) ? num : String(batchId).trim());
  }
  if (typeof prUrl === 'string' && prUrl.trim()) {
    nextPrUrl = prUrl.trim();
  }

  if (sessions.length > 0) out.sessions = sessions;
  if (batches.length > 0) out.batches = batches;
  if (nextPrUrl !== undefined) out.prUrl = nextPrUrl;
  return Object.keys(out).length > 0 ? out : undefined;
}

function getTemplateStepMap(db, goalId) {
  const normalized = normalizeTemplateSteps(readGoalTemplateSteps(db, goalId));
  return new Map(normalized.map((step) => [step.key, step]));
}

function getExistingRowMap(db, goalId) {
  const rows = listLoopProgress(db, goalId);
  return new Map(rows.map((row) => [row.stepKey, row]));
}

function resolveSourceForWrite(explicitSource, existingRow, templateStep, { forceOrchestrator = false } = {}) {
  if (typeof explicitSource === 'string' && VALID_SOURCES.has(explicitSource.trim())) {
    return explicitSource.trim();
  }
  if (existingRow) return undefined;
  if (forceOrchestrator || !templateStep) return 'orchestrator';
  return 'template';
}

/**
 * Returns the live loop ledger for `goalId` by merging the goal's live template
 * steps with persisted `loop_progress` rows.
 * - Preserves structured `{ sessions, batches, prUrl }` refs and `'interrupted'` status.
 * - Keeps `'orchestrator'`-sourced rows active (`retired: false`).
 * - Items whose latest batch ref is `'merged'` or `'pr_open'` read as `'done'`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 */
export function getLoopLedger(db, goalId) {
  const rows = readRowsSafe(db, goalId);
  const templateSteps = readGoalTemplateSteps(db, goalId);
  const merged = mergeLedger(templateSteps, rows);

  const rowByKey = new Map(rows.map((row) => [row.stepKey, row]));
  const batchCache = new Map();
  const emptyLiveSet = new Set();

  return merged.map((item) => {
    const row = rowByKey.get(item.key);
    const refs = cloneRefs(row?.refs);
    const rawStatusToken = normalizeStatusToken(row?.status);
    let status = rawStatusToken === 'interrupted' ? 'interrupted' : item.status;
    const retired = row?.source === 'orchestrator' ? false : item.retired;

    if (refs.batches.length > 0) {
      const { landedBatch } = inspectRowBatches(db, refs.batches, batchCache, emptyLiveSet);
      if (landedBatch) {
        if (status !== 'skipped') {
          status = 'done';
        }
        if (!refs.prUrl && landedBatch.prUrl) {
          refs.prUrl = landedBatch.prUrl;
        }
      }
    }

    return {
      ...item,
      status,
      refs,
      notes: normalizeStepNotes(row?.refs?.notes),
      subtasks: normalizeStepSubtasks(row?.refs?.subtasks),
      retired,
    };
  });
}

/**
 * Reconciles persisted `loop_progress` rows for `goalId`:
 * - Items whose batch ref has landed (`'merged'` or `'pr_open'`) are updated to `'done'`.
 * - Running items (`'running'` / `'in_progress'`) without a live session (or active batch)
 *   are marked `'interrupted'`.
 * Returns the updated `getLoopLedger(db, goalId)` view.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {{ liveSessionIds?: Iterable<string> | null, now?: string }} [options]
 */
export function reconcileLoopLedger(
  db,
  goalId,
  { liveSessionIds = [], now = new Date().toISOString() } = {},
) {
  ensureLoopProgressSchema(db);
  const rows = listLoopProgress(db, goalId);
  const liveSet = normalizeLiveSessionIds(liveSessionIds);
  const batchCache = new Map();

  for (const row of rows) {
    const batchInfo = inspectRowBatches(db, row.refs?.batches, batchCache, liveSet);

    if (batchInfo.landedBatch) {
      const needsStatusUpdate = row.status !== 'done' && row.status !== 'skipped';
      const prUrlToAdd =
        batchInfo.landedBatch.prUrl && !row.refs?.prUrl ? batchInfo.landedBatch.prUrl : undefined;
      if (needsStatusUpdate || prUrlToAdd) {
        upsertLoopProgress(db, goalId, row.stepKey, {
          ...(needsStatusUpdate ? { status: 'done' } : {}),
          ...(prUrlToAdd ? { refs: { prUrl: prUrlToAdd } } : {}),
          now,
        });
      }
      continue;
    }

    if (!isRunningStatus(row.status)) continue;

    const hasLiveSession = (row.refs?.sessions ?? []).some((sid) => liveSet.has(sid));
    if (hasLiveSession) continue;

    if (row.refs?.batches?.length > 0) {
      if (batchInfo.hasAliveBatchSession) continue;
      if (batchInfo.hasRunningBatch && !batchInfo.hasDeadBatchSession) continue;
      if (!batchInfo.hasDeadBatchSession && !batchInfo.hasCancelledBatch && !batchInfo.hasRunningBatch) {
        // E.g. batch is 'completed' or 'blocked' (awaiting merge/resolution, not interrupted)
        continue;
      }
    }

    upsertLoopProgress(db, goalId, row.stepKey, {
      status: 'interrupted',
      now,
    });
  }

  return getLoopLedger(db, goalId);
}

/**
 * Records that a loop step has started (sets status to `'in_progress'`, bumps attempts
 * unless `bumpAttempt: false`, and attaches `sessionId` / `refs`).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {string} stepKey
 * @param {{
 *   sessionId?: string | null,
 *   batchId?: number | string | null,
 *   prUrl?: string | null,
 *   title?: string,
 *   summary?: string,
 *   source?: 'template' | 'orchestrator',
 *   status?: string,
 *   bumpAttempt?: boolean,
 *   refs?: { sessions?: unknown[], batches?: unknown[], prUrl?: string | null },
 *   now?: string,
 * }} [options]
 */
export function recordStepStarted(db, goalId, stepKey, options = {}) {
  ensureLoopProgressSchema(db);
  const opts = options ?? {};
  const existingMap = getExistingRowMap(db, goalId);
  const templateMap = getTemplateStepMap(db, goalId);
  const cleanKey = typeof stepKey === 'string' ? stepKey.trim() : stepKey;
  const existing = existingMap.get(cleanKey);
  const templateStep = templateMap.get(cleanKey);

  const source = resolveSourceForWrite(opts.source, existing, templateStep);
  const title = opts.title !== undefined ? opts.title : existing?.title ? undefined : templateStep?.title;
  const status = resolveStatusInput(opts.status, 'in_progress');
  const refs = buildRefsPatch({
    refs: opts.refs,
    sessionId: opts.sessionId,
    batchId: opts.batchId,
    prUrl: opts.prUrl,
  });

  return upsertLoopProgress(db, goalId, stepKey, {
    status,
    ...(title !== undefined ? { title } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(opts.summary !== undefined ? { summary: opts.summary } : {}),
    ...(refs ? { refs } : {}),
    bumpAttempt: opts.bumpAttempt !== undefined ? Boolean(opts.bumpAttempt) : true,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
}

/**
 * Records that a loop step finished (`'done'` by default, or `'failed'` when `ok: false`
 * or an explicit `status` is given).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {string} stepKey
 * @param {{
 *   status?: string,
 *   ok?: boolean,
 *   summary?: string,
 *   sessionId?: string | null,
 *   batchId?: number | string | null,
 *   prUrl?: string | null,
 *   title?: string,
 *   source?: 'template' | 'orchestrator',
 *   bumpAttempt?: boolean,
 *   refs?: { sessions?: unknown[], batches?: unknown[], prUrl?: string | null },
 *   now?: string,
 * }} [options]
 */
export function recordStepFinished(db, goalId, stepKey, options = {}) {
  ensureLoopProgressSchema(db);
  const opts = options ?? {};
  const existingMap = getExistingRowMap(db, goalId);
  const templateMap = getTemplateStepMap(db, goalId);
  const cleanKey = typeof stepKey === 'string' ? stepKey.trim() : stepKey;
  const existing = existingMap.get(cleanKey);
  const templateStep = templateMap.get(cleanKey);

  const defaultStatus = opts.ok === false ? 'failed' : 'done';
  const status = resolveStatusInput(opts.status, defaultStatus);
  const source = resolveSourceForWrite(opts.source, existing, templateStep);
  const title = opts.title !== undefined ? opts.title : existing?.title ? undefined : templateStep?.title;
  const refs = buildRefsPatch({
    refs: opts.refs,
    sessionId: opts.sessionId,
    batchId: opts.batchId,
    prUrl: opts.prUrl,
  });

  return upsertLoopProgress(db, goalId, stepKey, {
    status,
    ...(title !== undefined ? { title } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(opts.summary !== undefined ? { summary: opts.summary } : {}),
    ...(refs ? { refs } : {}),
    bumpAttempt: opts.bumpAttempt === true,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
}

/**
 * Records that a step launched a batch (`refs.batches` + `'in_progress'` status).
 * Bumps `attempts` when the step was not already running.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {string} stepKey
 * @param {number | string | {
 *   batchId?: number | string,
 *   id?: number | string,
 *   sessionId?: string | null,
 *   prUrl?: string | null,
 *   title?: string,
 *   summary?: string,
 *   source?: 'template' | 'orchestrator',
 *   status?: string,
 *   bumpAttempt?: boolean,
 *   refs?: { sessions?: unknown[], batches?: unknown[], prUrl?: string | null },
 *   now?: string,
 * }} [options]
 */
export function recordBatchLaunched(db, goalId, stepKey, options = {}) {
  ensureLoopProgressSchema(db);
  const opts =
    typeof options === 'number' || typeof options === 'string'
      ? { batchId: options }
      : (options ?? {});
  const existingMap = getExistingRowMap(db, goalId);
  const templateMap = getTemplateStepMap(db, goalId);
  const cleanKey = typeof stepKey === 'string' ? stepKey.trim() : stepKey;
  const existing = existingMap.get(cleanKey);
  const templateStep = templateMap.get(cleanKey);

  const batchId = opts.batchId ?? opts.id;
  const status = resolveStatusInput(opts.status, 'in_progress');
  const source = resolveSourceForWrite(opts.source, existing, templateStep);
  const title = opts.title !== undefined ? opts.title : existing?.title ? undefined : templateStep?.title;
  const bumpAttempt =
    opts.bumpAttempt !== undefined
      ? Boolean(opts.bumpAttempt)
      : !existing || !isRunningStatus(existing.status);
  const refs = buildRefsPatch({
    refs: opts.refs,
    sessionId: opts.sessionId,
    batchId,
    prUrl: opts.prUrl,
  });

  return upsertLoopProgress(db, goalId, stepKey, {
    status,
    ...(title !== undefined ? { title } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(opts.summary !== undefined ? { summary: opts.summary } : {}),
    ...(refs ? { refs } : {}),
    bumpAttempt,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
}

function extractRawUpdateEntries(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'object') {
    const nested = raw.updates ?? raw.progress ?? raw.items ?? raw.steps;
    if (Array.isArray(nested)) return nested;
    return [raw];
  }
  return [];
}

function extractRawKey(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  for (const field of [entry.key, entry.stepKey, entry.step_key]) {
    if (typeof field === 'string' && field.trim()) return field.trim();
  }
  if (typeof entry.step === 'number' && Number.isInteger(entry.step) && entry.step >= 0) {
    return `step-${entry.step}`;
  }
  if (typeof entry.step === 'string' && entry.step.trim()) return entry.step.trim();
  if (typeof entry.id === 'string' && entry.id.trim()) return entry.id.trim();
  return null;
}

/**
 * Normalizes and persists coordinator/step progress updates into `loop_progress`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {unknown} updates
 * @param {{ bumpAttempt?: boolean, now?: string }} [options]
 */
export function applyProgressUpdates(db, goalId, updates, options = {}) {
  ensureLoopProgressSchema(db);
  if (updates == null) return [];

  const opts = options ?? {};
  const normalized = normalizeProgressUpdates(updates);
  const rawEntries = extractRawUpdateEntries(updates);

  const extraByKey = new Map();
  for (const entry of rawEntries) {
    const key = extractRawKey(entry);
    if (!key) continue;
    const prev = extraByKey.get(key) ?? {};
    const statusToken = normalizeStatusToken(entry.status ?? entry.state ?? entry.outcome);
    const details = extractDetails(entry);
    const refsPatch = buildRefsPatch({
      refs: entry.refs && typeof entry.refs === 'object' && !Array.isArray(entry.refs) ? entry.refs : undefined,
      sessionId: entry.sessionId,
      batchId: entry.batchId,
      prUrl: entry.prUrl,
      notes: details.notes,
      subtasks: details.subtasks,
    });
    extraByKey.set(key, {
      ...prev,
      add: prev.add === true || entry.add === true,
      hasExplicitSummary:
        prev.hasExplicitSummary || typeof entry.summary === 'string',
      interrupted: statusToken === 'interrupted' ? true : prev.interrupted,
      title: typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : prev.title,
      bumpAttempt: entry.bumpAttempt ?? prev.bumpAttempt,
      refs: refsPatch
        ? buildRefsPatch({
            refs: {
              sessions: [...(prev.refs?.sessions ?? []), ...(refsPatch.sessions ?? [])],
              batches: [...(prev.refs?.batches ?? []), ...(refsPatch.batches ?? [])],
              prUrl: refsPatch.prUrl ?? prev.refs?.prUrl,
            },
            notes: [...(prev.refs?.notes ?? []), ...(refsPatch.notes ?? [])],
            subtasks: [...(prev.refs?.subtasks ?? []), ...(refsPatch.subtasks ?? [])],
          })
        : prev.refs,
    });
  }

  const ordered = [];
  const seenKeys = new Set();
  for (const item of normalized) {
    seenKeys.add(item.key);
    ordered.push(item);
  }
  for (const [key, extra] of extraByKey) {
    if (seenKeys.has(key)) continue;
    if (extra.add || extra.interrupted || extra.refs) {
      ordered.push({
        key,
        status: extra.interrupted ? 'interrupted' : extra.add ? 'pending' : null,
        summary: '',
        refs: [],
        ...(extra.title ? { title: extra.title } : {}),
      });
    }
  }

  if (ordered.length === 0) return [];

  const existingMap = getExistingRowMap(db, goalId);
  const templateMap = getTemplateStepMap(db, goalId);
  const results = [];

  for (const item of ordered) {
    const extra = extraByKey.get(item.key) ?? {};
    const existing = existingMap.get(item.key);
    const templateStep = templateMap.get(item.key);

    const status = extra.interrupted
      ? 'interrupted'
      : (item.status ?? (existing ? undefined : 'pending'));
    const source = resolveSourceForWrite(item.source, existing, templateStep, {
      forceOrchestrator: extra.add === true,
    });
    const title = item.title ?? extra.title ?? (existing?.title ? undefined : templateStep?.title);
    const summary =
      item.summary
        ? item.summary
        : !existing || extra.hasExplicitSummary
          ? item.summary
          : undefined;
    const bumpAttempt =
      extra.bumpAttempt !== undefined ? Boolean(extra.bumpAttempt) : opts.bumpAttempt === true;

    const upserted = upsertLoopProgress(db, goalId, item.key, {
      ...(status !== undefined ? { status } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(extra.refs ? { refs: extra.refs } : {}),
      bumpAttempt,
      ...(opts.now !== undefined ? { now: opts.now } : {}),
    });
    existingMap.set(item.key, upserted);
    results.push(upserted);
  }

  return results;
}

/**
 * Copies the attached template's steps into `loop_progress` as the goal's own checklist
 * (status `pending`, source `template`). Existing rows are kept, so it is safe to call again.
 * With `reset: true` the goal's previous rows are dropped first (a loop was replaced).
 * Returns the resulting ledger.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {{ reset?: boolean, now?: string }} [options]
 */
export function seedLoopLedger(db, goalId, { reset = false, now } = {}) {
  ensureLoopProgressSchema(db);
  if (reset) clearLoopProgress(db, goalId);
  const existing = new Set(listLoopProgress(db, goalId).map((row) => row.stepKey));
  for (const step of normalizeTemplateSteps(readGoalTemplateSteps(db, goalId))) {
    if (existing.has(step.key)) continue;
    upsertLoopProgress(db, goalId, step.key, {
      status: 'pending',
      title: step.title,
      source: 'template',
      ...(now !== undefined ? { now } : {}),
    });
  }
  return getLoopLedger(db, goalId);
}

/** Drops the goal's loop progress (its loop was detached). */
export function clearLoopLedger(db, goalId) {
  return clearLoopProgress(db, goalId);
}

const SETTLEABLE_STATUSES = new Set(['pending', 'in_progress', 'interrupted']);
const SETTLED_ON_ADVANCE = 'Marked done: the loop moved on past this step.';
const SETTLED_ON_FINISH = 'Closed out when the coordinator reported the loop finished.';

/**
 * Brings the ledger in line with where the loop actually is, so finished work never reads as
 * pending:
 * - `finished: true` (the coordinator said `done`): every open step becomes `done`.
 * - otherwise every open step before the target step (`throughKey`, else `throughIndex`) becomes
 *   `done`, except one still running in a live session.
 * Open means `pending`, `in_progress` or `interrupted`; `failed`/`skipped`/`done` are left as
 * reported. Steps without a summary get one saying why. Returns the keys it settled.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {{ throughKey?: string | null, throughIndex?: number | null, finished?: boolean,
 *   liveSessionIds?: Iterable<string> | null, now?: string }} [options]
 */
export function settleLoopLedger(
  db,
  goalId,
  { throughKey = null, throughIndex = null, finished = false, liveSessionIds = [], now } = {},
) {
  ensureLoopProgressSchema(db);
  const ledger = getLoopLedger(db, goalId).filter((item) => !item.retired);
  let target = ledger.length;
  if (!finished) {
    const byKey = typeof throughKey === 'string' && throughKey.trim() ? ledger.findIndex((i) => i.key === throughKey.trim()) : -1;
    if (byKey !== -1) target = byKey;
    else if (Number.isInteger(throughIndex) && throughIndex >= 0) target = Math.min(throughIndex, ledger.length);
    else return [];
  }

  const live = normalizeLiveSessionIds(liveSessionIds);
  const existingMap = getExistingRowMap(db, goalId);
  const templateMap = getTemplateStepMap(db, goalId);
  const settled = [];
  for (const item of ledger.slice(0, target)) {
    if (!SETTLEABLE_STATUSES.has(item.status)) continue;
    if (!finished && item.status === 'in_progress' && (item.refs?.sessions ?? []).some((sid) => live.has(sid))) continue;
    const existing = existingMap.get(item.key);
    const source = resolveSourceForWrite(undefined, existing, templateMap.get(item.key));
    upsertLoopProgress(db, goalId, item.key, {
      status: 'done',
      ...(existing?.title ? {} : { title: item.title }),
      ...(source !== undefined ? { source } : {}),
      ...(item.summary ? {} : { summary: finished ? SETTLED_ON_FINISH : SETTLED_ON_ADVANCE }),
      ...(now !== undefined ? { now } : {}),
    });
    settled.push(item.key);
  }
  return settled;
}
