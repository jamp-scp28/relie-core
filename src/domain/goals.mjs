/**
 * Domain rules for goals: valid statuses, open/closed predicates, and state transitions.
 * Ported from relie/server/src/infra/db/goals.rs and relie/server/src/app/goals.rs.
 */

export const GOAL_STATUSES = Object.freeze([
  'open',
  'working',
  'waiting',
  'blocked',
  'reopened',
  'done',
  'dropped',
]);

const VALID_STATUS_SET = new Set(GOAL_STATUSES);

export function isValidStatus(status) {
  return VALID_STATUS_SET.has(status);
}

/** Whether a status represents a closed goal (`done` or `dropped`). */
export function isClosed(status) {
  return status === 'done' || status === 'dropped';
}

/** A real goal that isn't closed. Groups never count: nothing works "toward" a bucket. */
export function isOpen(goal) {
  return Boolean(goal && goal.kind === 'goal' && !isClosed(goal.status));
}

/**
 * Whether `goal` can transition to `to`.
 * Groups only move when closing (`done` / `dropped`); no-op transitions return false.
 */
export function canTransition(goal, to) {
  if (!goal || !isValidStatus(to)) return false;
  if (goal.kind !== 'goal' && !isClosed(to)) return false;
  return goal.status !== to;
}

/**
 * Whether Rust/Relie can automatically transition `goal` to `to`:
 * closed goals stay put, and a `blocked` goal only moves when a session picks it up (`working`).
 */
export function canAutoTransition(goal, to) {
  if (!isOpen(goal)) return false;
  if (goal.status === 'blocked' && to !== 'working') return false;
  return canTransition(goal, to);
}

/** Only real goals can be reopened (groups don't close, so they can't be reopened). */
export function canReopen(goal) {
  return Boolean(goal && goal.kind === 'goal');
}
