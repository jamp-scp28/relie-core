/**
 * Pure domain logic for continuous execution checkpoints and task recovery ([R5]).
 *
 * Covers:
 * - Bounded context handoff history
 * - Normalized Git state, actions, and verification checks
 * - Uncertain external action classification & explicit reconciliation
 * - Stale-attempt / fence-token completion rejection
 * - Quota/cooldown reset scheduling and claim eligibility
 */

export const CHECKPOINT_STATUSES = Object.freeze([
  'saved',
  'waiting_reset',
  'claimed',
  'reconciling',
  'resumed',
  'completed',
  'failed',
  'cancelled',
]);

export const TERMINAL_CHECKPOINT_STATUSES = Object.freeze(new Set(['completed', 'cancelled']));
export const ACTIVE_CHECKPOINT_STATUSES = Object.freeze(new Set(['claimed', 'resumed']));

export const ACTION_STATUSES = Object.freeze([
  'pending',
  'in_flight',
  'completed',
  'failed',
  'uncertain',
  'reconciled_applied',
  'reconciled_not_applied',
  'skipped',
]);

export const RECONCILIATION_DECISIONS = Object.freeze([
  'confirmed_applied',
  'confirmed_not_applied',
  'retry_safe',
  'skipped',
]);

const RECONCILIATION_STATUS_MAP = Object.freeze({
  confirmed_applied: 'reconciled_applied',
  confirmed_not_applied: 'reconciled_not_applied',
  retry_safe: 'pending',
  skipped: 'skipped',
});

export const DEFAULT_HISTORY_LIMITS = Object.freeze({
  maxEntries: 20,
  maxChars: 8000,
  maxEntryChars: 1000,
});

export const DEFAULT_LEASE_MS = 5 * 60 * 1000;

function truncateText(value, maxChars) {
  const str = String(value ?? '');
  if (!Number.isFinite(maxChars) || maxChars <= 0 || str.length <= maxChars) return str;
  if (maxChars <= 3) return str.slice(0, maxChars);
  return `${str.slice(0, maxChars - 3)}...`;
}

function toEpochMs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    // Heuristic: values below 1e12 are Unix epoch seconds; convert to ms.
    return value < 1e12 ? Math.trunc(value * 1000) : Math.trunc(value);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Normalizes a checkpoint's Git state snapshot while deduplicating and sorting dirty paths.
 */
export function normalizeGitState(gitState = {}) {
  const raw = gitState && typeof gitState === 'object' ? gitState : {};
  const dirtySet = new Set();
  if (Array.isArray(raw.dirtyPaths)) {
    for (const p of raw.dirtyPaths) {
      const cleaned = String(p ?? '').trim();
      if (cleaned) dirtySet.add(cleaned);
    }
  }
  return {
    worktreePath: String(raw.worktreePath ?? raw.worktree ?? '').trim(),
    branch: String(raw.branch ?? raw.branchName ?? '').trim(),
    head: String(raw.head ?? raw.HEAD ?? '').trim(),
    baseHead: String(raw.baseHead ?? '').trim(),
    dirtyPaths: [...dirtySet].sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * Normalizes a single recorded action entry.
 */
export function normalizeAction(action, idx = 0) {
  const raw = action && typeof action === 'object' ? action : {};
  const statusRaw = String(raw.status ?? 'pending').trim().toLowerCase();
  const status = ACTION_STATUSES.includes(statusRaw) ? statusRaw : 'pending';
  const id = String(raw.id ?? `action-${idx + 1}`).trim() || `action-${idx + 1}`;
  return {
    id,
    kind: String(raw.kind ?? 'generic').trim() || 'generic',
    target: String(raw.target ?? '').trim(),
    external: Boolean(raw.external),
    idempotencyKey: raw.idempotencyKey ? String(raw.idempotencyKey).trim() : null,
    status,
    result: raw.result ?? null,
    error: raw.error != null ? String(raw.error) : null,
    updatedAt: raw.updatedAt ? String(raw.updatedAt) : null,
    reconciliation: raw.reconciliation && typeof raw.reconciliation === 'object'
      ? { ...raw.reconciliation }
      : null,
  };
}

/**
 * Normalizes a list of actions.
 */
export function normalizeActions(actions) {
  if (!Array.isArray(actions)) return [];
  return actions.map((action, idx) => normalizeAction(action, idx));
}

/**
 * Normalizes a verification check entry.
 */
export function normalizeCheck(check, idx = 0) {
  const raw = check && typeof check === 'object' ? check : {};
  const statusRaw = String(raw.status ?? 'pending').trim().toLowerCase();
  const exitCode = Number.isInteger(raw.exitCode) ? raw.exitCode : null;
  return {
    id: String(raw.id ?? `check-${idx + 1}`).trim() || `check-${idx + 1}`,
    name: String(raw.name ?? raw.command ?? `check-${idx + 1}`).trim(),
    command: String(raw.command ?? '').trim(),
    status: statusRaw || 'pending',
    exitCode,
    output: truncateText(raw.output ?? '', 2000),
    head: String(raw.head ?? '').trim(),
    at: raw.at ? String(raw.at) : null,
  };
}

/**
 * Normalizes a list of verification checks.
 */
export function normalizeChecks(checks) {
  if (!Array.isArray(checks)) return [];
  return checks.map((check, idx) => normalizeCheck(check, idx));
}

/**
 * Deterministically bounds history entries by count and total character budget,
 * retaining the most recent entries and recording dropped counts when compacted.
 */
export function boundHistory(entries, limits = DEFAULT_HISTORY_LIMITS) {
  const maxEntries = Math.max(1, Number(limits?.maxEntries ?? DEFAULT_HISTORY_LIMITS.maxEntries));
  const maxChars = Math.max(64, Number(limits?.maxChars ?? DEFAULT_HISTORY_LIMITS.maxChars));
  const maxEntryChars = Math.max(32, Number(limits?.maxEntryChars ?? DEFAULT_HISTORY_LIMITS.maxEntryChars));

  const list = Array.isArray(entries) ? entries : [];
  let droppedCount = 0;
  let truncated = false;

  const normalized = list.map((item, idx) => {
    if (typeof item === 'string') {
      const text = truncateText(item, maxEntryChars);
      if (text !== item) truncated = true;
      return { role: 'event', text, at: null, seq: idx + 1 };
    }
    const raw = item && typeof item === 'object' ? item : {};
    const origText = String(raw.text ?? raw.summary ?? raw.message ?? '');
    const text = truncateText(origText, maxEntryChars);
    if (text !== origText) truncated = true;
    return {
      role: String(raw.role ?? raw.kind ?? 'event'),
      text,
      at: raw.at ? String(raw.at) : null,
      ...(raw.meta && typeof raw.meta === 'object' ? { meta: raw.meta } : {}),
    };
  });

  let kept = normalized;
  if (kept.length > maxEntries) {
    droppedCount += kept.length - maxEntries;
    kept = kept.slice(kept.length - maxEntries);
  }

  const measure = (arr) => arr.reduce((sum, entry) => sum + JSON.stringify(entry).length, 0);
  while (kept.length > 1 && measure(kept) > maxChars) {
    kept.shift();
    droppedCount += 1;
  }

  if (kept.length === 1 && measure(kept) > maxChars) {
    const budgetForText = Math.max(16, maxChars - 64);
    kept = [{ ...kept[0], text: truncateText(kept[0].text, budgetForText) }];
    truncated = true;
  }

  return {
    entries: kept,
    droppedCount,
    truncated,
    totalChars: measure(kept),
  };
}

/**
 * Classifies actions into uncertain (requiring explicit reconciliation before replay),
 * pending, completed, failed, and skipped buckets.
 */
export function classifyUncertainActions(actions) {
  const list = normalizeActions(actions);
  const uncertain = [];
  const pending = [];
  const completed = [];
  const failed = [];
  const skipped = [];

  for (const action of list) {
    if (action.status === 'uncertain' || (action.status === 'in_flight' && action.external)) {
      uncertain.push(action);
    } else if (action.status === 'pending' || action.status === 'in_flight' || action.status === 'reconciled_not_applied') {
      pending.push(action);
    } else if (action.status === 'completed' || action.status === 'reconciled_applied') {
      completed.push(action);
    } else if (action.status === 'failed') {
      failed.push(action);
    } else if (action.status === 'skipped') {
      skipped.push(action);
    }
  }

  return {
    uncertain,
    pending,
    completed,
    failed,
    skipped,
    requiresReconciliation: uncertain.length > 0,
  };
}

/**
 * Returns true if `action` can be reconciled with `decision`.
 */
export function canReconcileAction(action, decision) {
  if (!action || typeof action !== 'object') return false;
  if (!RECONCILIATION_DECISIONS.includes(decision)) return false;
  return action.status === 'uncertain' || action.status === 'in_flight';
}

/**
 * Explicitly reconciles a single uncertain/in-flight external action.
 * Throws when the action does not exist, is not reconcilable, or `decision` is invalid.
 */
export function applyActionReconciliation(
  actions,
  actionId,
  decision,
  { note = '', evidence = null, now = new Date().toISOString() } = {},
) {
  if (!RECONCILIATION_DECISIONS.includes(decision)) {
    throw new Error(`Invalid reconciliation decision: ${String(decision)}`);
  }
  const list = normalizeActions(actions);
  const idx = list.findIndex((a) => a.id === String(actionId));
  if (idx === -1) {
    throw new Error(`Action not found: ${String(actionId)}`);
  }
  const current = list[idx];
  if (!canReconcileAction(current, decision)) {
    throw new Error(`Action "${current.id}" in status "${current.status}" cannot be reconciled`);
  }

  const nextStatus = RECONCILIATION_STATUS_MAP[decision];
  const updated = {
    ...current,
    status: nextStatus,
    updatedAt: now,
    reconciliation: {
      decision,
      note: String(note ?? '').trim(),
      evidence: evidence ?? null,
      reconciledAt: now,
      previousStatus: current.status,
    },
  };

  const nextList = list.slice();
  nextList[idx] = updated;
  return {
    actions: nextList,
    action: updated,
    classification: classifyUncertainActions(nextList),
  };
}

/**
 * Rejects stale or mismatched completion submissions based on active attempt ID,
 * fence token, and checkpoint lifecycle status.
 */
export function evaluateStaleCompletion({
  activeAttemptId = null,
  activeFenceToken = null,
  submittedAttemptId = null,
  submittedFenceToken = null,
  checkpointStatus = null,
} = {}) {
  if (TERMINAL_CHECKPOINT_STATUSES.has(checkpointStatus)) {
    return { ok: false, reason: `checkpoint_already_${checkpointStatus}` };
  }
  if (!ACTIVE_CHECKPOINT_STATUSES.has(checkpointStatus)) {
    return { ok: false, reason: `checkpoint_not_active:${String(checkpointStatus ?? 'unknown')}` };
  }
  if (!activeAttemptId || !submittedAttemptId || submittedAttemptId !== activeAttemptId) {
    return { ok: false, reason: 'attempt_id_mismatch' };
  }
  if (
    activeFenceToken != null &&
    (submittedFenceToken == null || Number(submittedFenceToken) !== Number(activeFenceToken))
  ) {
    return { ok: false, reason: 'fence_token_mismatch' };
  }
  return { ok: true, reason: null };
}

/**
 * Computes a deterministic reset/resume schedule from a quota reset timestamp.
 */
export function computeResetSchedule({ resetAt, nowMs = Date.now(), minDelayMs = 0, jitterMs = 0 } = {}) {
  const parsed = toEpochMs(resetAt);
  if (parsed == null) {
    return { resumeAtMs: null, resumeAtIso: null, delayMs: 0, isDue: true };
  }
  const floorMs = nowMs + Math.max(0, Number(minDelayMs) || 0);
  const resumeAtMs = Math.max(parsed, floorMs) + Math.max(0, Math.trunc(Number(jitterMs) || 0));
  const delayMs = Math.max(0, resumeAtMs - nowMs);
  return {
    resumeAtMs,
    resumeAtIso: new Date(resumeAtMs).toISOString(),
    delayMs,
    isDue: resumeAtMs <= nowMs,
  };
}

/**
 * Determines whether a checkpoint can be claimed at `nowMs`.
 */
export function isCheckpointClaimable(checkpoint, { nowMs = Date.now(), leaseExpired = false } = {}) {
  if (!checkpoint || typeof checkpoint !== 'object') {
    return { claimable: false, reason: 'not_found' };
  }
  const status = String(checkpoint.status ?? '');
  if (TERMINAL_CHECKPOINT_STATUSES.has(status)) {
    return { claimable: false, reason: `terminal_status:${status}` };
  }
  if (ACTIVE_CHECKPOINT_STATUSES.has(status)) {
    const expiry = toEpochMs(checkpoint.leaseExpiresAt ?? checkpoint.lease_expires_at);
    const expired = leaseExpired || (expiry != null && expiry <= nowMs);
    if (!expired) {
      return { claimable: false, reason: 'already_claimed' };
    }
    return { claimable: true, reason: 'lease_expired' };
  }
  if (status === 'waiting_reset') {
    const resetAtMs = toEpochMs(checkpoint.resetAt ?? checkpoint.reset_at);
    if (resetAtMs != null && resetAtMs > nowMs) {
      return { claimable: false, reason: 'waiting_reset' };
    }
    return { claimable: true, reason: 'reset_due' };
  }
  if (status === 'saved' || status === 'failed' || status === 'reconciling') {
    return { claimable: true, reason: null };
  }
  return { claimable: false, reason: `unsupported_status:${status}` };
}

/**
 * Builds a bounded, deterministic continuation handoff payload preserving
 * Git state, actions, verification checks, and compacted history.
 */
export function buildContinuationHandoff(
  checkpoint,
  { task = null, limits = DEFAULT_HISTORY_LIMITS } = {},
) {
  const git = normalizeGitState(checkpoint?.gitState ?? {
    worktreePath: checkpoint?.worktreePath ?? task?.worktreePath ?? '',
    branch: checkpoint?.branchName ?? task?.branchName ?? '',
    head: checkpoint?.gitHead ?? '',
    baseHead: checkpoint?.baseHead ?? '',
    dirtyPaths: checkpoint?.dirtyPaths ?? [],
  });
  const actions = classifyUncertainActions(checkpoint?.actions ?? []);
  const checks = normalizeChecks(checkpoint?.checks ?? []);
  const history = boundHistory(checkpoint?.history ?? [], limits);

  const lines = [
    `# Continuation Handoff (checkpoint #${checkpoint?.id ?? '?'})`,
    `- Batch: ${checkpoint?.batchId ?? task?.batchId ?? '?'} | Task: ${checkpoint?.taskId ?? task?.id ?? '?'}`,
    `- Attempt: ${checkpoint?.attemptId ?? 'unclaimed'} | Fence token: ${checkpoint?.fenceToken ?? 0}`,
    `- Reason: ${checkpoint?.reason || 'interrupted'}`,
  ];

  if (checkpoint?.route) {
    lines.push(
      `- Route: ${checkpoint.route.engine ?? '?'}${checkpoint.route.model ? `/${checkpoint.route.model}` : ''}${checkpoint.route.effort ? ` (${checkpoint.route.effort})` : ''}`,
    );
  }

  lines.push(
    '',
    '## Git State',
    `- Worktree: ${git.worktreePath || '(none)'}`,
    `- Branch: ${git.branch || '(detached)'}`,
    `- HEAD: ${git.head || '(unknown)'}`,
    `- Dirty paths (${git.dirtyPaths.length}): ${git.dirtyPaths.length ? git.dirtyPaths.join(', ') : 'clean'}`,
  );

  if (actions.requiresReconciliation) {
    lines.push(
      '',
      '## Reconciliation Required',
      `Do NOT blindly re-execute these uncertain external actions (${actions.uncertain.length}):`,
      ...actions.uncertain.map((a) => `- [${a.id}] ${a.kind} -> ${a.target || '(no target)'} (status: ${a.status})`),
    );
  }

  if (actions.pending.length > 0) {
    lines.push(
      '',
      '## Pending Actions',
      ...actions.pending.map((a) => `- [${a.id}] ${a.kind} -> ${a.target || '(no target)'} (${a.status})`),
    );
  }

  if (checks.length > 0) {
    lines.push(
      '',
      '## Verification Checks',
      ...checks.map((c) => `- [${c.status}] ${c.name}${c.exitCode != null ? ` (exit ${c.exitCode})` : ''}`),
    );
  }

  if (history.entries.length > 0) {
    lines.push(
      '',
      `## Bounded History (${history.entries.length} kept, ${history.droppedCount} compacted)`,
      ...history.entries.map((h) => `- ${h.role}: ${h.text}`),
    );
  }

  return {
    checkpointId: checkpoint?.id ?? null,
    batchId: checkpoint?.batchId ?? task?.batchId ?? null,
    taskId: checkpoint?.taskId ?? task?.id ?? null,
    attemptId: checkpoint?.attemptId ?? null,
    fenceToken: Number(checkpoint?.fenceToken ?? 0),
    reason: checkpoint?.reason ?? '',
    route: checkpoint?.route ?? null,
    git,
    actions,
    checks,
    history,
    summary: checkpoint?.summary || `${git.branch || 'worktree'} @ ${git.head || 'unknown'} (${git.dirtyPaths.length} dirty, ${actions.pending.length} pending, ${actions.uncertain.length} uncertain)`,
    prompt: lines.join('\n'),
  };
}
