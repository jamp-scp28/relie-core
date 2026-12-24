/**
 * Application orchestration layer for task checkpointing, transactional recovery claims,
 * bounded context handoffs, quota reset scheduling, stale-completion rejection, and
 * uncertain external action reconciliation.
 *
 * Wired against `getBatch` from `src/infra/db/batches.mjs`.
 */
import {
  buildContinuationHandoff,
  classifyUncertainActions,
  DEFAULT_HISTORY_LIMITS,
  DEFAULT_LEASE_MS,
} from '../domain/recovery.mjs';
import { getBatch } from '../infra/db/batches.mjs';
import {
  claimCheckpoint,
  getLatestCheckpoint,
  listCheckpointAttempts,
  listDueCheckpoints,
  reconcileCheckpointAction,
  recordCheckpointCompletion,
  releaseCheckpointClaim,
  saveCheckpoint,
  scheduleCheckpointReset,
} from '../infra/db/checkpoints.mjs';

function findBatchTask(db, batchId, taskId) {
  const batch = getBatch(db, Number(batchId));
  if (!batch) {
    throw new Error(`Batch not found: ${String(batchId)}`);
  }
  const task = batch.tasks.find((t) => Number(t.id) === Number(taskId));
  if (!task) {
    throw new Error(`Task ${String(taskId)} not found in batch ${String(batchId)}`);
  }
  return { batch, task };
}

/**
 * Captures a durable checkpoint for a batch task, hydrating missing Git/route metadata
 * from `getBatch(db, batchId)`.
 */
export function checkpointTask(
  db,
  {
    batchId,
    taskId,
    sessionId = undefined,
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
  const { batch, task } = findBatchTask(db, batchId, taskId);
  const mergedGit = {
    worktreePath: gitState.worktreePath ?? gitState.worktree ?? task.worktreePath ?? '',
    branch: gitState.branch ?? gitState.branchName ?? task.branchName ?? '',
    head: gitState.head ?? gitState.HEAD ?? '',
    baseHead: gitState.baseHead ?? '',
    dirtyPaths: gitState.dirtyPaths ?? [],
  };
  const mergedRoute = route ?? (task.engine || task.model
    ? { engine: task.engine ?? null, model: task.model ?? null }
    : null);

  const checkpoint = saveCheckpoint(db, {
    batchId: batch.id,
    taskId: task.id,
    sessionId: sessionId !== undefined ? sessionId : task.sessionId,
    reason,
    gitState: mergedGit,
    actions,
    checks,
    history,
    route: mergedRoute,
    resetAt,
    summary,
    error: error ?? task.error,
    historyLimits,
    nowMs,
    now,
  });

  return {
    checkpoint,
    batch,
    task,
    handoff: buildContinuationHandoff(checkpoint, { task, limits: historyLimits }),
  };
}

/**
 * Transactionally claims a checkpoint for continuation and returns the bounded handoff
 * plus any uncertain external actions requiring reconciliation before replay.
 */
export function claimContinuation(
  db,
  checkpointId,
  {
    workerId = 'worker',
    attemptId = undefined,
    leaseMs = DEFAULT_LEASE_MS,
    nowMs = Date.now(),
    now = new Date(nowMs).toISOString(),
    allowReclaimExpired = true,
    historyLimits = DEFAULT_HISTORY_LIMITS,
  } = {},
) {
  const res = claimCheckpoint(db, checkpointId, {
    workerId,
    attemptId,
    leaseMs,
    nowMs,
    now,
    allowReclaimExpired,
  });
  if (!res.claimed) {
    return {
      claimed: false,
      reason: res.reason,
      checkpoint: res.checkpoint,
    };
  }

  const batch = getBatch(db, res.checkpoint.batchId);
  const task = batch?.tasks.find((t) => Number(t.id) === Number(res.checkpoint.taskId)) ?? null;
  const classification = classifyUncertainActions(res.checkpoint.actions);
  const handoff = buildContinuationHandoff(res.checkpoint, { task, limits: historyLimits });

  return {
    claimed: true,
    attemptId: res.attemptId,
    fenceToken: res.fenceToken,
    reclaimed: res.reclaimed,
    checkpoint: res.checkpoint,
    batch,
    task,
    handoff,
    requiresReconciliation: classification.requiresReconciliation,
    uncertainActions: classification.uncertain,
  };
}

/**
 * Completes an active continuation attempt, rejecting stale attempts whose
 * `attemptId` or `fenceToken` does not match the current active claim.
 */
export function completeContinuation(db, checkpointId, options = {}) {
  return recordCheckpointCompletion(db, checkpointId, options);
}

/**
 * Releases an active continuation claim back to `saved` or `waiting_reset`.
 */
export function releaseContinuation(db, checkpointId, options = {}) {
  return releaseCheckpointClaim(db, checkpointId, options);
}

/**
 * Schedules a quota/cooldown reset timer so recovery automatically resumes when due.
 */
export function scheduleReset(db, checkpointId, options = {}) {
  return scheduleCheckpointReset(db, checkpointId, options);
}

/**
 * Explicitly reconciles an uncertain external action on a checkpoint.
 */
export function reconcileAction(db, checkpointId, { actionId, decision, note = '', evidence = null, now = new Date().toISOString() } = {}) {
  return reconcileCheckpointAction(db, checkpointId, actionId, decision, { note, evidence, now });
}

/**
 * Scans due checkpoints (elapsed reset timers, saved checkpoints, expired leases)
 * and claims those that do not have unresolved uncertain external actions.
 */
export function processDueResets(
  db,
  {
    nowMs = Date.now(),
    now = new Date(nowMs).toISOString(),
    workerId = 'scheduler',
    limit = 50,
    leaseMs = DEFAULT_LEASE_MS,
    onClaim = null,
  } = {},
) {
  const due = listDueCheckpoints(db, { nowMs, limit });
  const claimed = [];
  const blocked = [];
  const skipped = [];

  for (const cp of due) {
    const classification = classifyUncertainActions(cp.actions);
    if (classification.requiresReconciliation) {
      blocked.push({ checkpoint: cp, reason: 'requires_reconciliation', uncertainActions: classification.uncertain });
      continue;
    }
    const res = claimContinuation(db, cp.id, { workerId, leaseMs, nowMs, now });
    if (!res.claimed) {
      skipped.push({ checkpoint: cp, reason: res.reason });
      continue;
    }
    claimed.push(res);
    if (typeof onClaim === 'function') {
      onClaim(res);
    }
  }

  return { claimed, blocked, skipped };
}

/**
 * Returns the full recovery state for a `(batchId, taskId)` pair.
 */
export function getTaskRecoveryState(db, { batchId, taskId, historyLimits = DEFAULT_HISTORY_LIMITS }) {
  const { batch, task } = findBatchTask(db, batchId, taskId);
  const checkpoint = getLatestCheckpoint(db, { batchId: batch.id, taskId: task.id });
  if (!checkpoint) {
    return { batch, task, checkpoint: null, attempts: [], handoff: null, requiresReconciliation: false };
  }
  const attempts = listCheckpointAttempts(db, checkpoint.id);
  const classification = classifyUncertainActions(checkpoint.actions);
  const handoff = buildContinuationHandoff(checkpoint, { task, limits: historyLimits });
  return {
    batch,
    task,
    checkpoint,
    attempts,
    handoff,
    requiresReconciliation: classification.requiresReconciliation,
    uncertainActions: classification.uncertain,
  };
}
