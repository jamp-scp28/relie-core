import { createHash } from 'node:crypto';
import { getSession, getTurns } from '../infra/db/sessions.mjs';
import { recordSuggestionOutcome } from '../infra/db/suggestions.mjs';
import { classifyCardSubmission } from '../domain/brain/suggestions.mjs';
import { parseReview, validateReviewDelta } from '../domain/review.mjs';
import { replyDetailBody } from '../../web/public/lib/reply-sections.mjs';

/** Error carrying an HTTP status (compatible with web/server/routes.mjs error mapping). */
export class ReviewActionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ReviewActionError';
    this.status = status;
  }
}

const MAX_CACHE = 200;
const MAX_DETAIL = 4000;

function bad(message, status = 400) {
  return new ReviewActionError(message, status);
}

/** Collect every addressable item (blocks, children, risks, disclosures) by target_id. */
function targetIndex(review) {
  const map = new Map();
  const add = (item) => { if (item && typeof item.target_id === 'string') map.set(item.target_id, item); };
  for (const block of review.blocks ?? []) {
    add(block);
    for (const child of [
      ...(block.nodes ?? []),
      ...(block.edges ?? []),
      ...(block.participants ?? []),
      ...(block.messages ?? []),
      ...(block.items ?? []),
    ]) add(child);
    for (const option of block.options ?? []) {
      add(option);
      for (const cell of option.values ?? []) add(cell);
    }
  }
  for (const item of [...(review.risks ?? []), ...(review.disclosures ?? [])]) add(item);
  return map;
}

function inlineEvidence(item) {
  return [item?.detail, item?.evidence, item?.assumption].filter((v) => typeof v === 'string' && v.trim()).join('\n\n');
}

/** Locate the latest assistant turn's review. Older turns are stale by definition. */
function currentReview(db, sessionId, turnId) {
  const turns = getTurns(db, sessionId);
  const last = [...turns].reverse().find((t) => t.role === 'assistant');
  if (!last) throw bad('No assistant turn with a review in this session', 404);
  const review = parseReview(String(last.text ?? ''));
  if (!review) throw bad('Latest assistant turn has no valid review', 409);
  if (turnId != null && String(turnId) !== String(last.id)) {
    throw bad(`Stale review: turn ${turnId} is not the latest assistant turn`, 409);
  }
  const lastTurnId = turns[turns.length - 1]?.id;
  return { review, turnId: last.id, turnText: String(last.text ?? ''), newerTurns: lastTurnId !== last.id };
}

const WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}_-]{2,}/gu;
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'are', 'was', 'not', 'but', 'you', 'our', 'its']);

function keywords(text) {
  return new Set((String(text ?? '').toLowerCase().match(WORD_RE) ?? []).filter((w) => !STOP_WORDS.has(w)));
}

/**
 * Default lazy evidence source: the agent's own reply prose around the review.
 * Picks the paragraphs that best match the target's title/summary/label, so a disclosure
 * expands into what the agent actually wrote, with no extra model call or quota use.
 * Falls back to the target's own summary text. Returns '' when nothing relevant exists.
 */
export function detailFromTurn({ turnText = '', target = {} } = {}) {
  // Sectioned replies carry the evidence for each <details> entry directly.
  const fromReply = target.title ? replyDetailBody(turnText, target.title) : '';
  if (fromReply) return fromReply;
  const prose = String(turnText)
    .replace(/<review(?:\s[^>]*)?>[\s\S]*?<\/review\s*>/gi, '')
    .replace(/<(loop-decision|loop-questions|next-steps|wave-plan|batch-plan|loop-outcome)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi, '');
  const wanted = keywords([target.title, target.summary, target.label, target.text, target.path, target.target_id].filter(Boolean).join(' '));
  const scored = prose
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p, i) => {
      const words = keywords(p);
      let hits = 0;
      for (const w of wanted) if (words.has(w)) hits += 1;
      return { p, i, hits };
    })
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits || a.i - b.i)
    .slice(0, 3)
    .sort((a, b) => a.i - b.i)
    .map((x) => x.p);
  if (scored.length) return scored.join('\n\n');
  return [target.summary, target.text].filter((v) => typeof v === 'string' && v.trim()).join('\n\n');
}

function formatDeltaMessage(delta) {
  return `<review-reply>${JSON.stringify(delta)}</review-reply>`;
}

function serializeOption(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function summarizeCardOutcomes(outcomes) {
  if (!Array.isArray(outcomes) || outcomes.length === 0) return null;
  if (outcomes.length === 1) {
    const first = outcomes[0];
    return {
      outcome: first.outcome,
      option: serializeOption(first.option),
      followedRecommended: first.followedRecommended,
      reasons: first.reasons ?? [],
    };
  }
  const allAccepted = outcomes.every((o) => o.outcome === 'accepted');
  const outcome = allAccepted ? 'accepted' : 'other_choice';
  const optionMap = Object.fromEntries(outcomes.map((o) => [o.questionId, o.option]));
  const reasons = Array.from(
    new Set(outcomes.flatMap((o) => (Array.isArray(o.reasons) ? o.reasons : []))),
  );
  return {
    outcome,
    option: serializeOption(optionMap),
    followedRecommended: allAccepted,
    reasons,
  };
}

function recordCardOutcome(db, sessionId, cur, delta) {
  try {
    const summary = summarizeCardOutcomes(classifyCardSubmission(cur.review, delta));
    if (!summary) return null;
    let goalId = null;
    try {
      goalId = getSession(db, sessionId)?.goalId ?? null;
    } catch {
      goalId = null;
    }
    return recordSuggestionOutcome(db, {
      sessionId,
      goalId,
      turnId: cur.turnId,
      artifactId: cur.review.id,
      rev: cur.review.rev,
      outcome: summary.outcome,
      option: summary.option,
      followedRecommended: summary.followedRecommended,
      reasons: summary.reasons,
    });
  } catch {
    return null;
  }
}

function deltaHash(delta) {
  return createHash('sha256').update(JSON.stringify(delta)).digest('hex');
}

/**
 * Review action handler: scoped lazy evidence expansion and validated submission.
 * Caches evidence per session/turn/artifact/rev/target, rejects stale or duplicate deltas,
 * and never grants tool permissions.
 */
export function createReviewActions({
  db,
  sendMessage,
  answerApproval = null,
  listApprovals = null,
  generateDetail = null,
} = {}) {
  const evidence = new Map();
  const pending = new Map(); // key → in-flight generation promise
  const submitted = new Set(); // session|turn|artifact|rev (one submission per revision)
  const inflight = new Set();

  function remember(key, value) {
    evidence.set(key, value);
    if (evidence.size > MAX_CACHE) evidence.delete(evidence.keys().next().value);
  }

  async function expand(sessionId, body = {}) {
    const { artifact_id: artifactId, rev, target_id: targetId, turn_id: turnId = null } = body ?? {};
    if (typeof artifactId !== 'string' || !Number.isSafeInteger(rev) || typeof targetId !== 'string') {
      throw bad('expand requires artifact_id, rev and target_id');
    }
    const cur = currentReview(db, sessionId, turnId);
    if (cur.review.id !== artifactId || cur.review.rev !== rev) {
      throw bad(`Stale review: expected ${cur.review.id} r${cur.review.rev}`, 409);
    }
    const item = targetIndex(cur.review).get(targetId);
    if (!item) throw bad(`Unknown target_id ${targetId}`, 404);

    const key = [sessionId, cur.turnId, artifactId, rev, targetId].join('|');
    if (evidence.has(key)) return { ...evidence.get(key), cached: true };
    const inline = inlineEvidence(item);
    if (inline) {
      const value = { artifact_id: artifactId, rev, target_id: targetId, text: inline, source: 'inline' };
      remember(key, value);
      return { ...value, cached: false };
    }
    if (typeof generateDetail !== 'function') {
      throw bad(`No evidence available for ${targetId}`, 404);
    }
    if (!pending.has(key)) {
      const run = (async () => {
        const text = await generateDetail({ sessionId, turnId: cur.turnId, turnText: cur.turnText, review: cur.review, target: item, targetId });
        if (typeof text !== 'string' || !text.trim()) throw bad(`No evidence generated for ${targetId}`, 404);
        const value = { artifact_id: artifactId, rev, target_id: targetId, text: text.slice(0, MAX_DETAIL), source: 'generated' };
        remember(key, value);
        return value;
      })().finally(() => pending.delete(key));
      pending.set(key, run);
    }
    return { ...(await pending.get(key)), cached: false };
  }

  async function submit(sessionId, body = {}) {
    const { turn_id: turnId = null, approval_id: approvalId = null, ...delta } = body ?? {};
    const cur = currentReview(db, sessionId, turnId);
    if (cur.newerTurns) throw bad('Stale review: the conversation moved on after this review', 409);
    try {
      validateReviewDelta(cur.review, delta);
    } catch (err) {
      const stale = /stale/.test(err?.message ?? '');
      throw bad(err?.message ?? 'Invalid review delta', stale ? 409 : 400);
    }
    const key = [sessionId, cur.turnId, delta.artifact_id, delta.rev].join('|');
    if (submitted.has(key) || inflight.has(key)) {
      throw bad('Duplicate review submission for this revision', 409);
    }
    inflight.add(key);
    try {
      let result;
      if (approvalId != null) {
        const card = typeof listApprovals === 'function' && typeof answerApproval === 'function'
          ? (await listApprovals()).find((a) => String(a.id) === String(approvalId))
          : null;
        if (!card || card.tool !== 'AskUserQuestion') {
          throw bad('approval_id is not a pending question card', 400);
        }
        const sid = card.sessionId ?? card.session_id ?? null;
        if (sid != null && String(sid) !== String(sessionId)) throw bad('Approval belongs to another session', 400);
        result = await answerApproval(approvalId, { allow: true, answers: delta.answers ?? {}, message: formatDeltaMessage(delta) });
      } else {
        if (typeof sendMessage !== 'function') throw bad('Review delivery is unavailable', 501);
        result = await sendMessage(sessionId, formatDeltaMessage(delta), { author: 'human' });
      }
      submitted.add(key);
      recordCardOutcome(db, sessionId, cur, delta);
      return { ok: true, artifact_id: delta.artifact_id, rev: delta.rev, hash: deltaHash(delta).slice(0, 16), result };
    } finally {
      inflight.delete(key);
    }
  }

  /** Dispatch `{action: 'expand'|'submit', ...}`. */
  async function handle(sessionId, body = {}) {
    const { action, ...rest } = body ?? {};
    if (action === 'expand') return expand(sessionId, rest);
    if (action === 'submit') return submit(sessionId, rest);
    throw bad(`Unknown review action: ${action}`);
  }

  return { expand, submit, handle };
}
