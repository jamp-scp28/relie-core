/**
 * SQLite persistence for task checkpoints, transactional continuation claims,
 * reset timers, stale completion rejection, and uncertain-action reconciliation.
 *
 * Self-initializes tables without modifying `PRAGMA user_version`.
 */
import { randomUUID } from 'node:crypto';
import {
  applyActionReconciliation,
  boundHistory,
  classifyUncertainActions,
  computeResetSchedule,
  DEFAULT_HISTORY_LIMITS,
  DEFAULT_LEASE_MS,
  evaluateStaleCompletion,
  isCheckpointClaimable,
  normalizeActions,
  normalizeChecks,
  normalizeGitState,
} from '../../domain/recovery.mjs';

const ensuredDbs = new WeakSet();

function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function runImmediate(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error when transaction is already aborted
    }
    throw err;
  }
}

function checkpointFromRow(row) {
  if (!row) return null;
  const dirtyPaths = parseJson(row.dirty_paths_json, []);
  const actions = parseJson(row.actions_json, []);
  const checks = parseJson(row.checks_json, []);
  const history = parseJson(row.history_json, []);
  const route = parseJson(row.route_json, null);

  return {
    id: Number(row.id),
    batchId: Number(row.batch_id),
    taskId: Number(row.task_id),
    sessionId: row.session_id ?? null,
    status: row.status,
    reason: row.reason ?? '',
    attemptId: row.attempt_id ?? null,
    fenceToken: Number(row.fence_token ?? 0),
    claimedBy: row.claimed_by ?? null,
    claimedAt: row.claimed_at ?? null,
    leaseExpiresAt: row.lease_expires_at != null ? Number(row.lease_expires_at) : null,
    resetAt: row.reset_at != null ? Number(row.reset_at) : null,
    worktreePath: row.worktree_path ?? '',
    branchName: row.branch_name ?? '',
    gitHead: row.git_head ?? '',
    baseHead: row.base_head ?? '',
    dirtyPaths: Array.isArray(dirtyPaths) ? dirtyPaths : [],
    gitState: {
      worktreePath: row.worktree_path ?? '',
      branch: row.branch_name ?? '',
      head: row.git_head ?? '',
      baseHead: row.base_head ?? '',
      dirtyPaths: Array.isArray(dirtyPaths) ? dirtyPaths : [],
    },
    actions: Array.isArray(actions) ? actions : [],
    checks: Array.isArray(checks) ? checks : [],
    history: Array.isArray(history) ? history : [],
    route: route && typeof route === 'object' ? route : null,
    summary: row.summary ?? '',
    error: row.error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function attemptFromRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    checkpointId: Number(row.checkpoint_id),
    attemptId: row.attempt_id,
    fenceToken: Number(row.fence_token),
    workerId: row.worker_id,
    status: row.status,
    reason: row.reason ?? null,
    createdAt: row.created_at,
    finishedAt: row.finished_at ?? null,
  };
}

/**
 * Ensures `task_checkpoints` and `checkpoint_attempts` exist without changing `user_version`.
 */
export function ensureCheckpointsSchema(db) {
  if (!db || ensuredDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_checkpoints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER NOT NULL,
      task_id INTEGER NOT NULL,
      session_id TEXT,
      status TEXT NOT NULL DEFAULT 'saved',
      reason TEXT NOT NULL DEFAULT '',
      attempt_id TEXT,
      fence_token INTEGER NOT NULL DEFAULT 0,
      claimed_by TEXT,
      claimed_at TEXT,
      lease_expires_at INTEGER,
      reset_at INTEGER,
      worktree_path TEXT NOT NULL DEFAULT '',
      branch_name TEXT NOT NULL DEFAULT '',
      git_head TEXT NOT NULL DEFAULT '',
      base_head TEXT NOT NULL DEFAULT '',
      dirty_paths_json TEXT NOT NULL DEFAULT '[]',
      actions_json TEXT NOT NULL DEFAULT '[]',
      checks_json TEXT NOT NULL DEFAULT '[]',
      history_json TEXT NOT NULL DEFAULT '[]',
      route_json TEXT,
      summary TEXT NOT NULL DEFAULT '',
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_checkpoints_batch_task
      ON task_checkpoints(batch_id, task_id, id);
    CREATE INDEX IF NOT EXISTS task_checkpoints_status_reset
      ON task_checkpoints(status, reset_at);

    CREATE TABLE IF NOT EXISTS checkpoint_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      checkpoint_id INTEGER NOT NULL REFERENCES task_checkpoints(id) ON DELETE CASCADE,
      attempt_id TEXT NOT NULL,
      fence_token INTEGER NOT NULL,
      worker_id TEXT NOT NULL,
      status TEXT NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS checkpoint_attempts_fence
      ON checkpoint_attempts(checkpoint_id, fence_token);
    CREATE INDEX IF NOT EXISTS checkpoint_attempts_cp
      ON checkpoint_attempts(checkpoint_id, id);
  `);
  ensuredDbs.add(db);
}

/**
 * Inserts a new checkpoint row preserving Git state, actions, checks, and bounded history.
 */
export function saveCheckpoint(
  db,
  {
    batchId,
    taskId,
    sessionId = null,
    status = null,
    reason = 'interrupted',
    gitState = {},
    actions = [],
    checks = [],
    history = [],
    route = null,
    resetAt = null,
    summary = '',
    error = null,
    historyLimits = DEFAULT_HISTORY_LIMITS,
    nowMs = Date.now(),
    now = new Date(nowMs).toISOString(),
  },
) {
  ensureCheckpointsSchema(db);
  const git = normalizeGitState(gitState);
  const normActions = normalizeActions(actions);
  const normChecks = normalizeChecks(checks);
  const bounded = boundHistory(history, historyLimits);
  const uncertain = classifyUncertainActions(normActions);
  const schedule = resetAt != null ? computeResetSchedule({ resetAt, nowMs }) : { resumeAtMs: null, isDue: true };

  let resolvedStatus = status;
  if (!resolvedStatus) {
    if (schedule.resumeAtMs != null && !schedule.isDue) {
      resolvedStatus = 'waiting_reset';
    } else if (uncertain.requiresReconciliation) {
      resolvedStatus = 'reconciling';
    } else {
      resolvedStatus = 'saved';
    }
  }

  const res = db
    .prepare(
      `INSERT INTO task_checkpoints (
         batch_id, task_id, session_id, status, reason,
         attempt_id, fence_token, claimed_by, claimed_at, lease_expires_at, reset_at,
         worktree_path, branch_name, git_head, base_head, dirty_paths_json,
         actions_json, checks_json, history_json, route_json, summary, error,
         created_at, updated_at
       ) VALUES (
         ?1, ?2, ?3, ?4, ?5,
         NULL, 0, NULL, NULL, NULL, ?6,
         ?7, ?8, ?9, ?10, ?11,
         ?12, ?13, ?14, ?15, ?16, ?17,
         ?18, ?18
       )`,
    )
    .run(
      Number(batchId),
      Number(taskId),
      sessionId ?? null,
      resolvedStatus,
      String(reason ?? ''),
      schedule.resumeAtMs,
      git.worktreePath,
      git.branch,
      git.head,
      git.baseHead,
      JSON.stringify(git.dirtyPaths),
      JSON.stringify(normActions),
      JSON.stringify(normChecks),
      JSON.stringify(bounded.entries),
      route && typeof route === 'object' ? JSON.stringify(route) : null,
      String(summary ?? ''),
      error != null ? String(error) : null,
      now,
    );

  return getCheckpoint(db, Number(res.lastInsertRowid));
}

/**
 * Fetches a checkpoint by id, or `null` if missing.
 */
export function getCheckpoint(db, id) {
  ensureCheckpointsSchema(db);
  const row = db.prepare('SELECT * FROM task_checkpoints WHERE id = ?1').get(Number(id));
  return checkpointFromRow(row);
}

/**
 * Fetches the most recent checkpoint for a `(batchId, taskId)` pair.
 */
export function getLatestCheckpoint(db, { batchId, taskId }) {
  ensureCheckpointsSchema(db);
  const row = db
    .prepare(
      `SELECT * FROM task_checkpoints
       WHERE batch_id = ?1 AND task_id = ?2
       ORDER BY id DESC LIMIT 1`,
    )
    .get(Number(batchId), Number(taskId));
  return checkpointFromRow(row);
}

/**
 * Lists checkpoints optionally filtered by `batchId`, `taskId`, or `status`.
 */
export function listCheckpoints(db, { batchId = null, taskId = null, status = null, limit = 50 } = {}) {
  ensureCheckpointsSchema(db);
  const clauses = [];
  const params = [];
  if (batchId != null) {
    clauses.push(`batch_id = ?${params.length + 1}`);
    params.push(Number(batchId));
  }
  if (taskId != null) {
    clauses.push(`task_id = ?${params.length + 1}`);
    params.push(Number(taskId));
  }
  if (status != null) {
    clauses.push(`status = ?${params.length + 1}`);
    params.push(String(status));
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const maxRows = Math.max(1, Number(limit) || 50);
  params.push(maxRows);
  return db
    .prepare(`SELECT * FROM task_checkpoints ${where} ORDER BY id DESC LIMIT ?${params.length}`)
    .all(...params)
    .map(checkpointFromRow);
}

/**
 * Lists checkpoints that are ready to claim at `nowMs`:
 * - `waiting_reset` whose `reset_at <= nowMs`
 * - `saved` or `reconciling`
 * - `claimed` / `resumed` whose lease expired (`lease_expires_at <= nowMs`)
 */
export function listDueCheckpoints(db, { nowMs = Date.now(), limit = 50 } = {}) {
  ensureCheckpointsSchema(db);
  const maxRows = Math.max(1, Number(limit) || 50);
  return db
    .prepare(
      `SELECT * FROM task_checkpoints
       WHERE (status = 'waiting_reset' AND reset_at IS NOT NULL AND reset_at <= ?1)
          OR status IN ('saved', 'reconciling')
          OR (status IN ('claimed', 'resumed') AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?1)
       ORDER BY COALESCE(reset_at, 0) ASC, id ASC
       LIMIT ?2`,
    )
    .all(Number(nowMs), maxRows)
    .map(checkpointFromRow);
}

/**
 * Lists recorded attempts (claims, completions, expirations, stale rejections) for a checkpoint.
 */
export function listCheckpointAttempts(db, checkpointId) {
  ensureCheckpointsSchema(db);
  return db
    .prepare('SELECT * FROM checkpoint_attempts WHERE checkpoint_id = ?1 ORDER BY fence_token ASC, id ASC')
    .all(Number(checkpointId))
    .map(attemptFromRow);
}

/**
 * Transactionally claims a checkpoint for continuation using `BEGIN IMMEDIATE`
 * and a fenced conditional `UPDATE`. Two simultaneous claims yield exactly one winner.
 */
export function claimCheckpoint(
  db,
  checkpointId,
  {
    workerId = 'worker',
    attemptId = randomUUID(),
    leaseMs = DEFAULT_LEASE_MS,
    nowMs = Date.now(),
    now = new Date(nowMs).toISOString(),
    allowReclaimExpired = true,
  } = {},
) {
  ensureCheckpointsSchema(db);
  const id = Number(checkpointId);
  return runImmediate(db, () => {
    const row = db.prepare('SELECT * FROM task_checkpoints WHERE id = ?1').get(id);
    if (!row) {
      return { claimed: false, reason: 'not_found', checkpoint: null };
    }
    const current = checkpointFromRow(row);
    const leaseExpired = allowReclaimExpired &&
      current.leaseExpiresAt != null &&
      current.leaseExpiresAt <= nowMs;

    const eligibility = isCheckpointClaimable(current, { nowMs, leaseExpired });
    if (!eligibility.claimable) {
      return { claimed: false, reason: eligibility.reason, checkpoint: current };
    }

    const nextFence = current.fenceToken + 1;
    const leaseExpiresAt = nowMs + Math.max(1, Number(leaseMs) || DEFAULT_LEASE_MS);
    const updateRes = db
      .prepare(
        `UPDATE task_checkpoints
         SET status = 'claimed',
             attempt_id = ?2,
             fence_token = ?3,
             claimed_by = ?4,
             claimed_at = ?5,
             lease_expires_at = ?6,
             updated_at = ?5
         WHERE id = ?1 AND fence_token = ?7 AND status = ?8`,
      )
      .run(
        id,
        String(attemptId),
        nextFence,
        String(workerId),
        now,
        leaseExpiresAt,
        current.fenceToken,
        current.status,
      );

    if (updateRes.changes !== 1) {
      const latest = checkpointFromRow(db.prepare('SELECT * FROM task_checkpoints WHERE id = ?1').get(id));
      return { claimed: false, reason: 'already_claimed', checkpoint: latest };
    }

    if (eligibility.reason === 'lease_expired') {
      db.prepare(
        `UPDATE checkpoint_attempts
         SET status = 'expired', reason = 'lease_expired', finished_at = ?2
         WHERE checkpoint_id = ?1 AND status = 'claimed'`,
      ).run(id, now);
    }

    db.prepare(
      `INSERT INTO checkpoint_attempts (
         checkpoint_id, attempt_id, fence_token, worker_id, status, reason, created_at
       ) VALUES (?1, ?2, ?3, ?4, 'claimed', ?5, ?6)`,
    ).run(id, String(attemptId), nextFence, String(workerId), eligibility.reason, now);

    const updated = checkpointFromRow(db.prepare('SELECT * FROM task_checkpoints WHERE id = ?1').get(id));
    return {
      claimed: true,
      attemptId: String(attemptId),
      fenceToken: nextFence,
      reclaimed: eligibility.reason === 'lease_expired',
      checkpoint: updated,
    };
  });
}

/**
 * Records a continuation attempt completion inside a transaction.
 * Rejects stale completions whose `attemptId` or `fenceToken` does not match the active claim.
 */
export function recordCheckpointCompletion(
  db,
  checkpointId,
  {
    attemptId,
    fenceToken,
    status = 'completed',
    summary = null,
    error = null,
    gitState = null,
    actions = null,
    checks = null,
    history = null,
    historyLimits = DEFAULT_HISTORY_LIMITS,
    now = new Date().toISOString(),
  } = {},
) {
  ensureCheckpointsSchema(db);
  const id = Number(checkpointId);
  return runImmediate(db, () => {
    const row = db.prepare('SELECT * FROM task_checkpoints WHERE id = ?1').get(id);
    if (!row) {
      return { accepted: false, stale: false, reason: 'not_found', checkpoint: null };
    }
    const current = checkpointFromRow(row);
    const guard = evaluateStaleCompletion({
      activeAttemptId: current.attemptId,
      activeFenceToken: current.fenceToken,
      submittedAttemptId: attemptId,
      submittedFenceToken: fenceToken,
      checkpointStatus: current.status,
    });

    if (!guard.ok) {
      if (attemptId != null && fenceToken != null) {
        db.prepare(
          `UPDATE checkpoint_attempts
           SET status = 'stale_rejected', reason = ?3, finished_at = ?4
           WHERE checkpoint_id = ?1 AND attempt_id = ?2 AND status IN ('claimed', 'expired')`,
        ).run(id, String(attemptId), guard.reason, now);
      }
      return { accepted: false, stale: true, reason: guard.reason, checkpoint: current };
    }

    const nextGit = gitState ? normalizeGitState(gitState) : current.gitState;
    const nextActions = actions != null ? normalizeActions(actions) : current.actions;
    const nextChecks = checks != null ? normalizeChecks(checks) : current.checks;
    const nextHistory = history != null ? boundHistory(history, historyLimits).entries : current.history;
    const nextSummary = summary != null ? String(summary) : current.summary;
    const nextError = error != null ? String(error) : null;

    db.prepare(
      `UPDATE task_checkpoints
       SET status = ?2,
           lease_expires_at = NULL,
           worktree_path = ?3,
           branch_name = ?4,
           git_head = ?5,
           base_head = ?6,
           dirty_paths_json = ?7,
           actions_json = ?8,
           checks_json = ?9,
           history_json = ?10,
           summary = ?11,
           error = ?12,
           updated_at = ?13
       WHERE id = ?1 AND fence_token = ?14 AND attempt_id = ?15`,
    ).run(
      id,
      String(status),
      nextGit.worktreePath,
      nextGit.branch,
      nextGit.head,
      nextGit.baseHead,
      JSON.stringify(nextGit.dirtyPaths),
      JSON.stringify(nextActions),
      JSON.stringify(nextChecks),
      JSON.stringify(nextHistory),
      nextSummary,
      nextError,
      now,
      current.fenceToken,
      current.attemptId,
    );

    db.prepare(
      `UPDATE checkpoint_attempts
       SET status = ?3, reason = ?4, finished_at = ?5
       WHERE checkpoint_id = ?1 AND fence_token = ?2`,
    ).run(id, current.fenceToken, String(status), nextError, now);

    const updated = checkpointFromRow(db.prepare('SELECT * FROM task_checkpoints WHERE id = ?1').get(id));
    return { accepted: true, stale: false, reason: null, checkpoint: updated };
  });
}

/**
 * Releases an active claim back to `saved` or `waiting_reset`, fenced by `attemptId` + `fenceToken`.
 */
export function releaseCheckpointClaim(
  db,
  checkpointId,
  {
    attemptId,
    fenceToken,
    status = 'saved',
    resetAt = null,
    reason = 'released',
    nowMs = Date.now(),
    now = new Date(nowMs).toISOString(),
  } = {},
) {
  ensureCheckpointsSchema(db);
  const id = Number(checkpointId);
  return runImmediate(db, () => {
    const row = db.prepare('SELECT * FROM task_checkpoints WHERE id = ?1').get(id);
    if (!row) return { released: false, stale: false, reason: 'not_found', checkpoint: null };
    const current = checkpointFromRow(row);
    const guard = evaluateStaleCompletion({
      activeAttemptId: current.attemptId,
      activeFenceToken: current.fenceToken,
      submittedAttemptId: attemptId,
      submittedFenceToken: fenceToken,
      checkpointStatus: current.status,
    });
    if (!guard.ok) {
      return { released: false, stale: true, reason: guard.reason, checkpoint: current };
    }

    const schedule = resetAt != null ? computeResetSchedule({ resetAt, nowMs }) : { resumeAtMs: null, isDue: true };
    const nextStatus = schedule.resumeAtMs != null && !schedule.isDue ? 'waiting_reset' : status;

    db.prepare(
      `UPDATE task_checkpoints
       SET status = ?2,
           attempt_id = NULL,
           claimed_by = NULL,
           claimed_at = NULL,
           lease_expires_at = NULL,
           reset_at = ?3,
           reason = ?4,
           updated_at = ?5
       WHERE id = ?1 AND fence_token = ?6`,
    ).run(id, nextStatus, schedule.resumeAtMs, String(reason ?? ''), now, current.fenceToken);

    db.prepare(
      `UPDATE checkpoint_attempts
       SET status = 'released', reason = ?3, finished_at = ?4
       WHERE checkpoint_id = ?1 AND fence_token = ?2`,
    ).run(id, current.fenceToken, String(reason ?? ''), now);

    const updated = checkpointFromRow(db.prepare('SELECT * FROM task_checkpoints WHERE id = ?1').get(id));
    return { released: true, stale: false, reason: null, checkpoint: updated };
  });
}

/**
 * Schedules or updates a quota/cooldown reset timer on a checkpoint.
 */
export function scheduleCheckpointReset(
  db,
  checkpointId,
  { resetAt, reason = 'quota_reset', nowMs = Date.now(), now = new Date(nowMs).toISOString() } = {},
) {
  ensureCheckpointsSchema(db);
  const id = Number(checkpointId);
  return runImmediate(db, () => {
    const row = db.prepare('SELECT * FROM task_checkpoints WHERE id = ?1').get(id);
    if (!row) return null;
    const schedule = computeResetSchedule({ resetAt, nowMs });
    const nextStatus = schedule.isDue ? 'saved' : 'waiting_reset';
    db.prepare(
      `UPDATE task_checkpoints
       SET status = ?2,
           reset_at = ?3,
           attempt_id = NULL,
           claimed_by = NULL,
           claimed_at = NULL,
           lease_expires_at = NULL,
           reason = ?4,
           updated_at = ?5
       WHERE id = ?1`,
    ).run(id, nextStatus, schedule.resumeAtMs, String(reason ?? ''), now);
    return checkpointFromRow(db.prepare('SELECT * FROM task_checkpoints WHERE id = ?1').get(id));
  });
}

/**
 * Explicitly reconciles an uncertain external action on a checkpoint and transitions
 * status from `reconciling` back to `saved` once all uncertain actions are resolved.
 */
export function reconcileCheckpointAction(
  db,
  checkpointId,
  actionId,
  decision,
  { note = '', evidence = null, historyLimits = DEFAULT_HISTORY_LIMITS, now = new Date().toISOString() } = {},
) {
  ensureCheckpointsSchema(db);
  const id = Number(checkpointId);
  return runImmediate(db, () => {
    const row = db.prepare('SELECT * FROM task_checkpoints WHERE id = ?1').get(id);
    if (!row) {
      throw new Error(`Checkpoint not found: ${id}`);
    }
    const current = checkpointFromRow(row);
    const { actions, action, classification } = applyActionReconciliation(
      current.actions,
      actionId,
      decision,
      { note, evidence, now },
    );

    const nextHistory = boundHistory(
      [
        ...current.history,
        {
          role: 'reconciliation',
          text: `Action ${action.id} (${action.kind}) reconciled as ${decision}${note ? `: ${note}` : ''}`,
          at: now,
        },
      ],
      historyLimits,
    ).entries;

    let nextStatus = current.status;
    if (classification.requiresReconciliation) {
      if (current.status === 'saved' || current.status === 'reconciling') {
        nextStatus = 'reconciling';
      }
    } else if (current.status === 'reconciling') {
      nextStatus = current.resetAt != null && current.resetAt > Date.parse(now) ? 'waiting_reset' : 'saved';
    }

    db.prepare(
      `UPDATE task_checkpoints
       SET status = ?2,
           actions_json = ?3,
           history_json = ?4,
           updated_at = ?5
       WHERE id = ?1`,
    ).run(id, nextStatus, JSON.stringify(actions), JSON.stringify(nextHistory), now);

    const updated = checkpointFromRow(db.prepare('SELECT * FROM task_checkpoints WHERE id = ?1').get(id));
    return {
      checkpoint: updated,
      action,
      decision,
      remainingUncertain: classification.uncertain.length,
      requiresReconciliation: classification.requiresReconciliation,
    };
  });
}
