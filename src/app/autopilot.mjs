/**
 * Goal Autopilot planner: decides what to do with each `autopilot:on` open goal.
 * Ported from `plan_goal` in relie/server/src/app/autopilot.rs.
 */
import { isWaveStep } from '../domain/batches.mjs';
import { matchesHardStop } from '../domain/coordinator.mjs';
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
 * Decides the next autopilot action for one goal.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} goalId
 * @param {string} status
 * @param {{ live?: (sid: string) => boolean, waiting?: (sid: string) => boolean }} [opts]
 * @returns {{ goalId: number, type: 'run' | 'pause' | 'idle', proposalId: number | null, reason: string | null }}
 */
export function planGoal(db, goalId, status, { live = () => false, waiting = () => false, allowAgy = false } = {}) {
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

  if (sessions.some((s) => s.status === 'running' || live(s.id))) {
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
    if (live(loop.coordinatorSessionId) || coordSession?.status === 'running') {
      return { goalId, type: 'idle', proposalId: null, reason: null };
    }
  }

  if (hasBatchRunning(db, goalId)) {
    return { goalId, type: 'idle', proposalId: null, reason: null };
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
    return {
      goalId,
      type: 'pause',
      proposalId: null,
      reason: 'wave plan ready — review and click Run All in Parallel',
    };
  }

  const nextStep = proposals.find((p) => p.kind === 'step');
  if (!nextStep) {
    if (loop) {
      return { goalId, type: 'run', proposalId: null, reason: null };
    }
    return { goalId, type: 'idle', proposalId: null, reason: null };
  }

  const stepEngine = String(nextStep.engine ?? '').toLowerCase();
  if (stepEngine !== 'claude' && !(allowAgy && stepEngine === 'agy')) {
    return {
      goalId,
      type: 'pause',
      proposalId: null,
      reason: `engine ${nextStep.engine} requires manual approval (claude only)`,
    };
  }

  if (
    loop &&
    matchesHardStop(
      { text: nextStep.text, consecutiveFailures: loop.consecutiveFailures ?? 0 },
      template?.hardStops ?? [],
    )
  ) {
    return {
      goalId,
      type: 'pause',
      proposalId: null,
      reason: `hard stop matched: ${clip(nextStep.text, 120)}`,
    };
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
