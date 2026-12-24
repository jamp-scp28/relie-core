/**
 * Shared read/resolve helpers for loop pause state, parsed `<loop-questions>`,
 * and follow-up turns since a pause.
 */

import { isClosed } from '../domain/goals.mjs';
import { normalizeTemplateSteps } from '../domain/loop-ledger.mjs';
import { parseLoopQuestions } from '../domain/loop-questions.mjs';
import { parseReview } from '../domain/review.mjs';
import { getGoal } from '../infra/db/goals.mjs';
import { getGoalLoop, getLoopTemplate } from '../infra/db/loops.mjs';
import { getSession, getTurns } from '../infra/db/sessions.mjs';

function cleanStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isTimestampAfter(candidate, baseline) {
  if (!candidate || !baseline) return false;
  const cMs = Date.parse(candidate);
  const bMs = Date.parse(baseline);
  if (Number.isFinite(cMs) && Number.isFinite(bMs)) return cMs > bMs;
  return String(candidate) > String(baseline);
}

export function isTimestampAtOrBefore(candidate, baseline) {
  if (!baseline || !candidate) return true;
  const cMs = Date.parse(candidate);
  const bMs = Date.parse(baseline);
  if (Number.isFinite(cMs) && Number.isFinite(bMs)) return cMs <= bMs;
  return String(candidate) <= String(baseline);
}

function emptyPauseState() {
  return {
    paused: false,
    reason: null,
    kind: null,
    sessionId: null,
    batchId: null,
    at: null,
    session: null,
    summary: '',
    questions: [],
    followUp: [],
    resumeAfter: false,
  };
}

function readBlockedEventReason(db, goalId) {
  try {
    const row = db
      .prepare("SELECT data FROM goal_events WHERE goal_id = ?1 AND kind = 'status' ORDER BY id DESC LIMIT 1")
      .get(goalId);
    const data = cleanStr(row?.data);
    if (!data) return null;
    const m = /reason:\s*(.+)$/i.exec(data);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

function normalizeBatchId(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  return Number.isInteger(num) ? num : raw;
}

/**
 * Resolves the ledger step key corresponding to the loop's current paused/active step.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Record<string, unknown> | null} loop
 * @returns {string | null}
 */
export function resolveCurrentStepKey(db, loop) {
  if (!loop) return null;
  const pauseStepKey = cleanStr(loop.state?.pause?.stepKey);
  if (pauseStepKey) return pauseStepKey;

  const stateStepKey = cleanStr(loop.state?.stepKey);
  if (stateStepKey) return stateStepKey;

  let template = null;
  try {
    template = getLoopTemplate(db, loop.templateId);
  } catch {
    template = null;
  }
  const steps = normalizeTemplateSteps(template?.steps ?? []);

  if (typeof loop.currentStep === 'number' && Number.isInteger(loop.currentStep)) {
    if (steps[loop.currentStep]?.key) return steps[loop.currentStep].key;
  } else if (typeof loop.currentStep === 'string' && loop.currentStep.trim()) {
    const target = loop.currentStep.trim();
    const match = steps.find((s) => s.key === target);
    return match ? match.key : target;
  }

  return steps[0]?.key ?? (loop.currentStep != null ? `step-${loop.currentStep}` : null);
}

/**
 * Reads the current pause state for a goal, including session metadata, `<loop-questions>`
 * parsed from the newest assistant turn of `pause.sessionId`, and follow-up turns since pause.
 * Returns `null` when the goal does not exist.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 */
export function readGoalPause(db, goalId) {
  const goal = getGoal(db, Number(goalId));
  if (!goal) return null;
  if (isClosed(goal.status)) return emptyPauseState();

  let loop = null;
  try {
    loop = getGoalLoop(db, goal.id);
  } catch {
    loop = null;
  }

  const rawPause = loop?.state?.pause;
  const pauseMeta = rawPause && typeof rawPause === 'object' && !Array.isArray(rawPause) ? rawPause : null;

  // `state.pause` outlives a resume (the coordinator still needs `pause.at`), so it alone is not a pause.
  const paused = Boolean(
    loop?.state?.paused ||
      (loop?.consecutiveFailures ?? 0) >= 2 ||
      goal.status === 'blocked',
  );
  if (!paused) return emptyPauseState();

  const reason =
    cleanStr(pauseMeta?.reason) ||
    cleanStr(loop?.state?.pauseReason) ||
    (loop && loop.consecutiveFailures >= 2
      ? `loop paused after ${loop.consecutiveFailures} consecutive failures`
      : '') ||
    (goal.status === 'blocked' ? readBlockedEventReason(db, goal.id) || 'goal is blocked' : '') ||
    'loop is paused';

  const kind = cleanStr(pauseMeta?.kind) || null;
  const sessionId = cleanStr(pauseMeta?.sessionId) || null;
  const batchId = normalizeBatchId(pauseMeta?.batchId);
  const at = cleanStr(pauseMeta?.at) || null;

  let session = null;
  let summary = cleanStr(pauseMeta?.summary);
  let questions = [];
  let followUp = [];
  let review = null;

  if (sessionId) {
    const sess = getSession(db, sessionId);
    if (sess) {
      session = {
        id: sess.id,
        title: sess.title,
        status: sess.status,
        last: sess.last ?? null,
      };
    }

    const turns = getTurns(db, sessionId);
    let newestAssistant = null;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].role === 'assistant') {
        newestAssistant = turns[i];
        break;
      }
    }
    const parsed = newestAssistant ? parseLoopQuestions(newestAssistant.text) : null;
    if (parsed) {
      summary = parsed.summary || summary;
      questions = parsed.questions;
    }
    // Optional v1 review the coordinator appends after its decision (rendered in Pause Review).
    review = newestAssistant ? parseReview(String(newestAssistant.text ?? '')) : null;

    const afterTurnId =
      typeof pauseMeta?.afterTurnId === 'number' && Number.isFinite(pauseMeta.afterTurnId)
        ? pauseMeta.afterTurnId
        : null;
    followUp = turns
      .filter((t) => (afterTurnId !== null && t.id > afterTurnId) || isTimestampAfter(t.createdAt, at))
      .map((t) => ({
        role: t.role,
        text: t.text,
        at: t.createdAt,
      }));
  }

  return {
    paused: true,
    reason,
    kind,
    sessionId,
    batchId,
    at,
    session,
    summary,
    questions,
    review,
    followUp,
    resumeAfter: Boolean(loop?.state?.resumeAfter),
  };
}
