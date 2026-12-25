/**
 * Goal Autopilot planner: decides what to do with each `autopilot:on` open goal.
 * Ported from `plan_goal` in relie/server/src/app/autopilot.rs.
 */
import { awaitingDelegates } from './delegate-results.mjs';
import { pendingTurnReview } from './turn-review.mjs';
import { isWaveStep } from '../domain/batches.mjs';
import { listBatchPlans } from './batch-draft.mjs';
import { matchedHardStops } from '../domain/coordinator.mjs';
import { getGoalLoop, getLoopTemplate } from '../infra/db/loops.mjs';
import { getSession } from '../infra/db/sessions.mjs';

function clip(s, n) {
  const chars = Array.from(String(s ?? ''));
  if (chars.length <= n) return chars.join('');
  return `${chars.slice(0, n).join('')}…`;
}

function hasGateText(text) {
  return /\[gate\]/i.test(String(text ?? ''));
}

function hasDoneText(text) {
  return /\[done\]/i.test(String(text ?? ''));
}

function hasReviewText(text) {
  return /\[review\]/i.test(String(text ?? ''));
}

function hasBatchRunning(db, goalId) {
  try {
    const row = db
      .prepare("SELECT EXISTS(SELECT 1 FROM batches WHERE goal_id = ?1 AND status = 'running') AS running")
      .get(goalId);
    return Boolean(row?.running);
  } catch {
    return false;
  }
}

/**
 * True when a loop template lists the `launch-batch` hard stop: its plans stay drafts for you to
 * launch while the loop carries on; autopilot never launches them (read-only and review-first loops). A bare "batch" would also
 * match `/batch-plan` in the coordinator's step text and pause the planning step itself.
 */
export function templateStopsBatches(template) {
  const stops = Array.isArray(template?.hardStops) ? template.hardStops : [];
  return stops.some((s) => /^\s*launch-batch\s*$/i.test(typeof s === 'string' ? s : String(s?.id ?? s?.label ?? '')));
}

/** Claude runs unattended; agy and codex only when the workspace opted in. */
function engineAllowed(engine, { allowAgy = false, allowCodex = false } = {}) {
  const e = String(engine ?? '').toLowerCase();
  return e === 'claude' || (allowAgy && e === 'agy') || (allowCodex && (e === 'codex' || e === 'chatgpt'));
}

/** The goal's most recently updated idle top-level session that is not a batch worker or reviewer. */
function latestReviewCandidate(db, goalId) {
  try {
    const hasTable = (name) => Boolean(db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name));
    const batchFilter = [
      hasTable('batch_tasks') ? 'AND id NOT IN (SELECT session_id FROM batch_tasks WHERE session_id IS NOT NULL)' : '',
      hasTable('batch_reviews') ? 'AND id NOT IN (SELECT session_id FROM batch_reviews WHERE session_id IS NOT NULL)' : '',
    ].join(' ');
    return db.prepare(`SELECT id, engine FROM sessions WHERE goal_id = ?1 AND parent_id IS NULL AND status = 'idle' ${batchFilter}
      ORDER BY updated_at DESC, created_at DESC, rowid DESC LIMIT 1`).get(goalId) ?? null;
  } catch {
    return null;
  }
}

/** The goal's newest batch when it is waiting on a person (completed or blocked, not yet merged). */
function batchAwaitingYou(db, goalId) {
  try {
    const row = db
      .prepare('SELECT id, status FROM batches WHERE goal_id = ?1 ORDER BY id DESC LIMIT 1')
      .get(goalId);
    return row && (row.status === 'completed' || row.status === 'blocked') ? row : null;
  } catch {
    return null;
  }
}

/**
 * Decides the next autopilot action for one goal.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} goalId
 * @param {string} status
 * @param {{ live?: (sid: string) => boolean, waiting?: (sid: string) => boolean }} [opts]
 * @returns {{ goalId: number, type: 'run' | 'pause' | 'idle' | 'batch' | 'review', proposalId: number | null, reason: string | null, planSessionId?: string }}
 *   `batch` (loop goals only): launch the batch plan written by `planSessionId`.
 */
export function planGoal(db, goalId, status, { live = () => false, waiting = () => false, allowAgy = false, allowCodex = false } = {}) {
  if (status === 'blocked') {
    return { goalId, type: 'pause', proposalId: null, reason: 'the goal is blocked' };
  }

  const sessions = db
    .prepare("SELECT id, status FROM sessions WHERE goal_id = ?1 AND status != 'closed'")
    .all(goalId);

  const waitingSession = sessions.find((s) => waiting(s.id));
  if (waitingSession) {
    return {
      goalId,
      type: 'pause',
      proposalId: null,
      reason: `session ${waitingSession.id} is waiting on your answer`,
    };
  }

  if (sessions.some((s) => s.status === 'running' || live(s.id) || awaitingDelegates(db,s.id))) {
    return { goalId, type: 'idle', proposalId: null, reason: null };
  }

  let loop = null;
  let template = null;
  try {
    loop = getGoalLoop(db, goalId);
    if (loop) {
      template = getLoopTemplate(db, loop.templateId);
    }
  } catch {
    loop = null;
    template = null;
  }

  if (loop?.coordinatorSessionId) {
    if (waiting(loop.coordinatorSessionId)) {
      return {
        goalId,
        type: 'pause',
        proposalId: null,
        reason: `coordinator session ${loop.coordinatorSessionId} is waiting on your answer`,
      };
    }
    const coordSession = getSession(db, loop.coordinatorSessionId);
    if (live(loop.coordinatorSessionId) || coordSession?.status === 'running' || awaitingDelegates(db,loop.coordinatorSessionId)) {
      return { goalId, type: 'idle', proposalId: null, reason: null };
    }
  }

  if (hasBatchRunning(db, goalId)) {
    return { goalId, type: 'idle', proposalId: null, reason: null };
  }

  // An auto batch moves itself on (its resolver/merge shows as running); one left completed or
  // blocked is waiting for you, and running more steps would stack work on an unmerged branch.
  const waitingBatch = batchAwaitingYou(db, goalId);
  if (waitingBatch) {
    return {
      goalId,
      type: 'pause',
      proposalId: null,
      reason:
        waitingBatch.status === 'completed'
          ? `batch #${waitingBatch.id} is ready to merge (or switch it to auto)`
          : `batch #${waitingBatch.id} is blocked; resolve it (or switch it to auto)`,
    };
  }

  if (loop && loop.consecutiveFailures >= 2) {
    return {
      goalId,
      type: 'pause',
      proposalId: null,
      reason: `loop paused after ${loop.consecutiveFailures} consecutive failures`,
    };
  }

  if (loop && loop.state?.paused) {
    return {
      goalId,
      type: 'pause',
      proposalId: null,
      reason: loop.state.pauseReason || 'loop is paused',
    };
  }

  const latestSession = db
    .prepare(
      'SELECT id, status FROM sessions WHERE goal_id = ?1 ORDER BY updated_at DESC, created_at DESC, rowid DESC LIMIT 1',
    )
    .get(goalId);
  if (latestSession && latestSession.status === 'error') {
    return {
      goalId,
      type: 'pause',
      proposalId: null,
      reason: `latest session ${latestSession.id} has status 'error'`,
    };
  }

  const proposals = db
    .prepare(
      `SELECT p.id, p.session_id AS sessionId, p.text, p.kind, s.engine
       FROM proposals p
       JOIN sessions s ON s.id = p.session_id
       WHERE p.goal_id = ?1 AND (s.status != 'closed' OR p.kind IN ('gate', 'done', 'review'))
       ORDER BY p.id`,
    )
    .all(goalId);

  // User decisions come first: running further steps would stack edits past a gate, done, or review.
  const gate = proposals.find((p) => p.kind === 'gate' || hasGateText(p.text));
  if (gate) {
    return {
      goalId,
      type: 'pause',
      proposalId: null,
      reason: `gate waiting for you: ${clip(gate.text, 120)}`,
    };
  }

  // Edits get an independent review before done claims and next steps build on them. A waiting
  // gate wins: resuming the session there could edit past a human decision. Batch sessions have
  // their own review rounds, and the nudge obeys the same unattended-engine rules as steps.
  const reviewSession = latestReviewCandidate(db, goalId);
  const reviewFiles = reviewSession ? pendingTurnReview(db, reviewSession.id) : null;
  if (reviewFiles) {
    if (!engineAllowed(reviewSession.engine, { allowAgy, allowCodex })) {
      return {
        goalId,
        type: 'pause',
        proposalId: null,
        reason: `session ${reviewSession.id} needs a review; engine ${reviewSession.engine} requires manual approval`,
      };
    }
    return {
      goalId,
      type: 'review',
      proposalId: null,
      reason: `session ${reviewSession.id} changed ${reviewFiles.length} file(s) without a review`,
      sessionId: reviewSession.id,
    };
  }

  if (proposals.some((p) => p.kind === 'done' || hasDoneText(p.text))) {
    return {
      goalId,
      type: 'pause',
      proposalId: null,
      reason: 'an agent says the goal is met; confirm or reopen it',
    };
  }

  if (proposals.some((p) => p.kind === 'review' || hasReviewText(p.text))) {
    return {
      goalId,
      type: 'pause',
      proposalId: null,
      reason: 'the chain reached its step budget; review it to continue',
    };
  }

  if (proposals.some((p) => p.kind === 'step' && isWaveStep(p.text))) {
    let plan = null;
    try {
      [plan] = listBatchPlans(db, { goalId });
    } catch {
      plan = null;
    }
    // A `launch-batch` loop leaves its plans as drafts in the Batches tab and keeps going (e.g. on to
    // the next ticket); any other loop launches the plan as its next step.
    if (plan && loop && !templateStopsBatches(template)) {
      // A loop asked for this plan (its step ran /batch-plan): launch it as the loop's next step.
      return { goalId, type: 'batch', proposalId: null, reason: null, planSessionId: plan.sessionId };
    }
    if (plan && !loop) {
      return {
        goalId,
        type: 'pause',
        proposalId: null,
        reason: 'batch plan ready — launch it from the Batches tab',
      };
    }
  }

  // Wave-tagged steps without a written plan aren't a batch, and aren't single steps either.
  const nextStep = proposals.find((p) => p.kind === 'step' && !isWaveStep(p.text));
  if (!nextStep) {
    if (loop) {
      return { goalId, type: 'run', proposalId: null, reason: null };
    }
    return { goalId, type: 'idle', proposalId: null, reason: null };
  }

  if (!engineAllowed(nextStep.engine, { allowAgy, allowCodex })) {
    return {
      goalId,
      type: 'pause',
      proposalId: null,
      reason: `engine ${nextStep.engine} requires manual approval (claude only)`,
    };
  }

  if (loop) {
    // Stops the human approved on resume let this step run once (the worker clears them after).
    const stops = matchedHardStops(
      { text: nextStep.text, consecutiveFailures: loop.consecutiveFailures ?? 0 },
      template?.hardStops ?? [],
      { approved: loop.state?.approvedStops ?? [] },
    );
    if (stops.length > 0) {
      return {
        goalId,
        type: 'pause',
        proposalId: null,
        reason: `hard stop matched: ${clip(nextStep.text, 120)}`,
        stops,
      };
    }
  }

  return { goalId, type: 'run', proposalId: nextStep.id, reason: null };
}

/**
 * Plans the next autopilot action for every open goal with `autopilot` enabled, oldest first.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ live?: (sid: string) => boolean, waiting?: (sid: string) => boolean }} [opts]
 * @returns {Array<{ goalId: number, type: 'run' | 'pause' | 'idle', proposalId: number | null, reason: string | null }>}
 */
export function planGoals(db, opts = {}) {
  const goals = db
    .prepare(
      "SELECT id, status FROM goals WHERE autopilot != 0 AND kind = 'goal' AND status NOT IN ('done', 'dropped') ORDER BY id",
    )
    .all();
  return goals.map((g) => planGoal(db, g.id, g.status, opts));
}
