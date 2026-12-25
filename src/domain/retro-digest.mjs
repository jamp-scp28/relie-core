/**
 * Pure domain builder and formatter for loop retrospective goal digests.
 * Summarizes launches, human interventions, resume notes, errors, retries,
 * conflicts, and high-signal sessions within configurable session/char budgets.
 */

export const DEFAULT_DIGEST_LIMITS = Object.freeze({
  maxSessions: 25,
  maxChars: 12000,
});

const ERROR_STATUSES = new Set(['failed', 'error', 'errored', 'crashed', 'timeout', 'timed_out']);
const REJECT_VERDICTS = new Set(['reject', 'rejected', 'changes_requested', 'fail', 'failed', 'blocked']);
const HUMAN_AUTHORS = new Set(['human', 'user']);
const NON_HUMAN_AUTHORS = new Set(['system', 'coordinator', 'autopilot', 'agent', 'assistant', 'bot', 'worker', 'loop']);
const HUMAN_ORIGINS = new Set(['human', 'manual', 'user', 'interactive']);
const HIGH_VALUE_ORIGINS = new Set(['coordinator', 'review', 'retro', 'batch', 'autopilot']);
const LAUNCH_EVENT_KINDS = new Set(['session', 'launch', 'launched', 'started', 'autopilot', 'step_start', 'batch_start']);
// Goal events written by the human. Plain notes are NOT here: most are batch/autopilot bookkeeping.
const HUMAN_EVENT_KINDS = new Set([
  'human',
  'intervention',
  'approval',
  'approved',
  'override',
  'reopen',
  'suggestion_redirect',
]);
const RESUME_EVENT_KINDS = new Set(['resume', 'resumed', 'handoff', 'handover']);
const PAUSE_EVENT_KINDS = new Set([
  'pause',
  'paused',
  'stop',
  'hard_stop',
  'gate',
  'wait',
  'job_approval',
  'round_cap',
  'plan_deviation',
  'plan_approval',
  're_approval',
  'reapproval',
]);
// Notes/status events that record a human resuming a paused goal.
const HUMAN_EVENT_TEXT_RE = /^\s*resume instructions:|\bresumed by (?:user|human)\b/i;
// Prompts written by Relie itself, never typed by the human (used when a turn has no recorded author).
const MACHINE_PROMPT_RE = /^\s*(?:you are (?:the goal loop coordinator|running a loop retrospective)|work on goal #)/i;
const INFERRED_HUMAN_ORIGINS = new Set(['unknown', 'followup']);
const ERROR_EVENT_KINDS = new Set(['error', 'failed', 'failure', 'crash', 'timeout']);
const RETRY_EVENT_KINDS = new Set(['retry', 'retrying']);

const AUTOPILOT_LOG_NOTE_RE = /^autopilot (?:started|paused):/i;
// Anchored on purpose: free-text keyword matching flagged ordinary assistant prose as errors/conflicts/resumes.
const RESUME_TEXT_RE = /^\s*(?:<resume-note>|resume instructions:|resume note\b)/i;
const RESUME_EVENT_TEXT_RE = HUMAN_EVENT_TEXT_RE;
const HUMAN_TEXT_RE = /^\s*<human-reply>/i;
const ERROR_TURN_RE = /^\s*\[(?:error|permission denied)\]/i;
const CONFLICT_TEXT_RE = /\b(?:merge|rebase|worktree|file)\s+conflicts?\b|CONFLICT\s*\(/i;

const FRICTION_PAUSE_RE = /\b(?:wait|waiting|job[_\s-]?approval|round[_\s-]?cap|plan[_\s-]?deviation)\b/i;
const GATE_PLAN_RE = /\bplan[_\s-]?(?:approval|approved|gate)\b|\bapprov(?:e|ed|ing)\s+(?:the\s+)?plan\b/i;
const GATE_STOP_KIND_RE = /^(?:plan_approval|merge|merge_stop|promote|promote_stop|deploy|deploy_stop|prod_release|gate)$/i;
const GATE_STOP_TEXT_RE = /\b(?:merge|promote|deploy|prod(?:uction)?[_\s-]?release)\b/i;
const REAPPROVAL_RE = /\bre[-_\s]?approv(?:al|ed|e)\b/i;
const NEW_INSTRUCTION_PREFIX_RE = /^\s*(?:resume instructions:|<resume-note>|resume note:|instructions:)\s*(.+)$/i;
const EMPTY_INSTRUCTION_RE = /^(?:none|n\/a|no new instructions?)$/i;
const BARE_RESUME_RE =
  /^(?:from:\s*\S+\s+to:\s*\S+\s*)?(?:reason:\s*)?(?:resumed(?:\s+by\s+(?:user|human))?|resume|handoff|handover|re[-_\s]?approv(?:al|ed|e)|approv(?:al|ed|e)(?:\s+by\s+(?:user|human))?|ok|yes|continue)(?:\s+with\s+no\s+new\s+instructions?)?[\s:.,-]*$/i;

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function oneLine(value, maxLen = 240) {
  const collapsed = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function nonNegInt(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function lowerToken(value) {
  return cleanString(value).toLowerCase();
}

function hasNewInstructions(rawText) {
  const text = cleanString(rawText);
  if (!text) return false;
  const prefixMatch = NEW_INSTRUCTION_PREFIX_RE.exec(text);
  if (prefixMatch) {
    const rest = cleanString(prefixMatch[1]).replace(/<\/resume-note>\s*$/i, '').trim();
    return Boolean(rest) && !EMPTY_INSTRUCTION_RE.test(rest);
  }
  if (/\bno new instructions?\b/i.test(text)) return false;
  if (BARE_RESUME_RE.test(text)) return false;
  return true;
}

/**
 * Classifies a human intervention or pause into `'gate'`, `'steering'`, or `'friction'`.
 * - `gate`: plan approval; merge, promote or deploy stops
 * - `steering`: a resume or note with new instructions
 * - `friction`: a resume or re-approval with no new instructions, plus `wait`, `job_approval`,
 *   `round_cap` and `plan_deviation` pauses
 */
export function classifyIntervention(item) {
  if (!item || typeof item !== 'object') return 'steering';
  const kind = lowerToken(item.kind);
  if (kind === 'suggestion_redirect') return 'steering';
  const pauseKind = lowerToken(item.pauseKind ?? item.pause_kind ?? item.stop);
  const text = cleanString(item.text ?? item.data ?? item.reason ?? '');

  // 1. Friction pauses (`wait`, `job_approval`, `round_cap`, `plan_deviation`)
  if (
    kind === 'wait' ||
    kind === 'job_approval' ||
    kind === 'round_cap' ||
    kind === 'plan_deviation' ||
    FRICTION_PAUSE_RE.test(pauseKind) ||
    ((kind === 'pause' || kind === 'paused' || kind === 'stop' || kind === 'hard_stop') &&
      FRICTION_PAUSE_RE.test(text)) ||
    (kind === 'status' && /\bpaused\b/i.test(text) && FRICTION_PAUSE_RE.test(text))
  ) {
    return 'friction';
  }

  // 2. Gate stops & approvals (`plan_approval`; `merge`, `promote`, or `deploy` stops)
  if (
    GATE_STOP_KIND_RE.test(kind) ||
    GATE_STOP_KIND_RE.test(pauseKind) ||
    GATE_PLAN_RE.test(text) ||
    ((kind === 'pause' ||
      kind === 'paused' ||
      kind === 'stop' ||
      kind === 'hard_stop' ||
      kind === 'gate' ||
      kind === 'approval' ||
      kind === 'approved') &&
      GATE_STOP_TEXT_RE.test(text))
  ) {
    return 'gate';
  }

  // 3. Re-approval without new instructions -> friction
  if (kind === 're_approval' || kind === 'reapproval' || REAPPROVAL_RE.test(text)) {
    return hasNewInstructions(text) ? 'steering' : 'friction';
  }

  // 4. Resume events / status resumes / resume turns
  if (
    RESUME_EVENT_KINDS.has(kind) ||
    (kind === 'status' && /\bresumed\b/i.test(text)) ||
    RESUME_TEXT_RE.test(text)
  ) {
    return hasNewInstructions(text) ? 'steering' : 'friction';
  }

  // 5. Generic approvals & reopens
  if (kind === 'approval' || kind === 'approved') {
    return hasNewInstructions(text) ? 'steering' : 'friction';
  }
  if (kind === 'reopen') {
    return 'friction';
  }

  // 6. Steering: notes, human turns, overrides, or human sessions with instructions
  return 'steering';
}

/** Returns 'confirmed' (recorded author), 'inferred' (unrecorded author, plausibly typed by the human) or null. */
function humanTurnKind(turn, sessionOrigin) {
  const author = lowerToken(turn?.author);
  const role = lowerToken(turn?.role);
  const text = cleanString(turn?.text);

  if (HUMAN_AUTHORS.has(author) || role === 'human') return 'confirmed';
  if (author && NON_HUMAN_AUTHORS.has(author)) return null;
  if (role !== 'user') return null;
  if (HUMAN_TEXT_RE.test(text)) return 'confirmed';
  if (MACHINE_PROMPT_RE.test(text)) return null;
  if (HUMAN_ORIGINS.has(sessionOrigin)) return 'confirmed';
  if (INFERRED_HUMAN_ORIGINS.has(sessionOrigin)) return 'inferred';
  return null;
}

function isErrorTurn(turn) {
  const author = lowerToken(turn?.author);
  const role = lowerToken(turn?.role);
  if (role === 'error' || author === 'error' || cleanString(turn?.error)) return true;
  return role === 'assistant' && ERROR_TURN_RE.test(cleanString(turn?.text));
}

function isResumeTurn(turn) {
  const role = lowerToken(turn?.role);
  const kind = lowerToken(turn?.kind);
  if (role === 'resume' || kind === 'resume') return true;
  return role === 'user' && RESUME_TEXT_RE.test(cleanString(turn?.text));
}

function dedupePush(list, seen, key, item) {
  if (seen.has(key)) return;
  seen.add(key);
  list.push(item);
}

function mergeUniqueById(primary, secondary) {
  const result = [];
  const seen = new Set();
  for (const item of [...asArray(primary), ...asArray(secondary)]) {
    if (!item || typeof item !== 'object') continue;
    const id = item.id != null ? String(item.id) : null;
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    result.push(item);
  }
  return result;
}

function normalizeGoal(goal) {
  if (!goal || typeof goal !== 'object') return null;
  return {
    id: goal.id ?? null,
    title: cleanString(goal.title),
    status: cleanString(goal.status),
    project: cleanString(goal.project) || null,
    doneWhen: cleanString(goal.doneWhen ?? goal.done_when),
    nonGoals: cleanString(goal.nonGoals ?? goal.non_goals),
    reopenCount: nonNegInt(goal.reopenCount ?? goal.reopen_count, 0),
    createdAt: cleanString(goal.createdAt ?? goal.created_at) || null,
    closedAt: cleanString(goal.closedAt ?? goal.closed_at) || null,
  };
}

function normalizeRelated(related) {
  if (Array.isArray(related)) {
    return related
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        id: item.id ?? item.goalId ?? item.goal_id ?? item.sessionId ?? item.session_id ?? null,
        kind: cleanString(item.kind ?? item.type) || 'goal',
        title: cleanString(item.title ?? item.name),
        status: cleanString(item.status),
        relation: cleanString(item.relation ?? item.reason),
      }));
  }
  if (related && typeof related === 'object') {
    const items = [];
    for (const g of asArray(related.goals)) {
      if (g && typeof g === 'object') {
        items.push({
          id: g.id ?? g.goalId ?? null,
          kind: 'goal',
          title: cleanString(g.title),
          status: cleanString(g.status),
          relation: cleanString(g.relation ?? g.reason),
        });
      }
    }
    for (const s of asArray(related.sessions)) {
      if (s && typeof s === 'object') {
        items.push({
          id: s.id ?? s.sessionId ?? null,
          kind: 'session',
          title: cleanString(s.title),
          status: cleanString(s.status),
          relation: cleanString(s.relation ?? s.reason),
        });
      }
    }
    return items;
  }
  return [];
}

/**
 * Builds a structured retrospective digest for a single goal and its execution artifacts.
 */
export function buildGoalDigest(
  {
    goal = null,
    events = [],
    progress = [],
    batches = [],
    tasks = [],
    reviews = [],
    sessions = [],
    related = [],
  } = {},
  options = {},
) {
  const maxSessions = nonNegInt(options?.maxSessions, DEFAULT_DIGEST_LIMITS.maxSessions);
  const maxChars = nonNegInt(options?.maxChars, DEFAULT_DIGEST_LIMITS.maxChars);

  const normGoal = normalizeGoal(goal);
  const eventList = asArray(events).filter((e) => e && typeof e === 'object');
  const progressList = asArray(progress).filter((p) => p && typeof p === 'object');
  const batchList = asArray(batches).filter((b) => b && typeof b === 'object');
  const sessionList = asArray(sessions).filter((s) => s && typeof s === 'object');
  const relatedList = normalizeRelated(related);

  const batchTasks = batchList.flatMap((b) => asArray(b.tasks));
  const batchReviews = batchList.flatMap((b) => asArray(b.reviews));
  const allTasks = mergeUniqueById(tasks, batchTasks);
  const allReviews = mergeUniqueById(reviews, batchReviews);

  const humanInterventions = [];
  const humanSeen = new Set();
  const resumeNotes = [];
  const resumeSeen = new Set();
  const errors = [];
  const errorSeen = new Set();
  const conflicts = [];
  const conflictSeen = new Set();
  const retryItems = [];
  let retryTotal = 0;

  // Launches tracking
  const byOrigin = {};
  const byEngine = {};
  let launchEvents = 0;
  let stepAttempts = 0;

  if (normGoal && normGoal.reopenCount > 0) {
    retryTotal += normGoal.reopenCount;
    retryItems.push({
      source: 'goal',
      id: normGoal.id,
      count: normGoal.reopenCount,
      detail: `goal reopened ${normGoal.reopenCount} time(s)`,
    });
  }

  // 1. Events
  for (const ev of eventList) {
    const kind = lowerToken(ev.kind);
    const data = cleanString(ev.data);
    const sessionId = ev.sessionId ?? ev.session_id ?? null;
    const at = cleanString(ev.at) || null;
    const evId = ev.id ?? null;

    if (LAUNCH_EVENT_KINDS.has(kind) || (kind === 'status' && /\b(?:started|launched)\b/i.test(data))) {
      launchEvents += 1;
    }

    if (
      (HUMAN_EVENT_KINDS.has(kind) ||
        RESUME_EVENT_KINDS.has(kind) ||
        PAUSE_EVENT_KINDS.has(kind) ||
        ((kind === 'note' || kind === 'status') &&
          (HUMAN_EVENT_TEXT_RE.test(data) || (/\bpaused\b/i.test(data) && (FRICTION_PAUSE_RE.test(data) || GATE_PLAN_RE.test(data) || GATE_STOP_TEXT_RE.test(data)))))) &&
      !(kind === 'note' && AUTOPILOT_LOG_NOTE_RE.test(data))
    ) {
      const summary = oneLine(data || kind, 200);
      const item = {
        source: 'event',
        kind,
        eventId: evId,
        sessionId,
        at,
        text: summary,
        confirmed: true,
      };
      item.category = classifyIntervention(item);
      dedupePush(humanInterventions, humanSeen, `event:${evId ?? `${kind}:${summary}`}`, item);
    }

    if (RESUME_EVENT_KINDS.has(kind) || ((kind === 'note' || kind === 'status') && RESUME_EVENT_TEXT_RE.test(data))) {
      const summary = oneLine(data || kind, 200);
      if (summary) {
        dedupePush(resumeNotes, resumeSeen, `event:${summary}`, {
          source: 'event',
          eventId: evId,
          sessionId,
          at,
          text: summary,
        });
      }
    }

    if (ERROR_EVENT_KINDS.has(kind)) {
      const summary = oneLine(data || kind, 200);
      dedupePush(errors, errorSeen, `event:${summary}`, {
        source: 'event',
        id: evId,
        sessionId,
        status: kind,
        text: summary,
      });
    }

    if (RETRY_EVENT_KINDS.has(kind)) {
      retryTotal += 1;
      retryItems.push({
        source: 'event',
        id: evId,
        sessionId,
        count: 1,
        detail: oneLine(data || kind, 160),
      });
    }

    if (kind === 'conflict') {
      const summary = oneLine(data || kind, 200);
      dedupePush(conflicts, conflictSeen, `event:${summary}`, {
        source: 'event',
        id: evId,
        sessionId,
        text: summary,
      });
    }
  }

  // 2. Progress
  const normProgress = progressList.map((p) => {
    const stepKey = cleanString(p.stepKey ?? p.step_key ?? p.id);
    const title = cleanString(p.title ?? p.name) || stepKey;
    const status = lowerToken(p.status) || 'pending';
    const attempts = nonNegInt(p.attempts, 0);
    const lastError = cleanString(p.lastError ?? p.last_error ?? p.error);
    const refs = p.refs && typeof p.refs === 'object' ? p.refs : {};
    const stepNotes = asArray(refs.notes).map((n) => cleanString(n)).filter(Boolean);
    const explicitResume = cleanString(p.resumeNote ?? p.resume_note);

    stepAttempts += attempts;

    if (attempts > 1) {
      const extra = attempts - 1;
      retryTotal += extra;
      retryItems.push({
        source: 'progress',
        id: stepKey || title,
        count: extra,
        detail: `step "${title}" ran ${attempts} attempts (${extra} retries)`,
      });
    }

    if (status === 'failed' || lastError) {
      const summary = oneLine(lastError || `step "${title}" ${status}`, 200);
      dedupePush(errors, errorSeen, `progress:${stepKey}:${summary}`, {
        source: 'progress',
        id: stepKey || title,
        status,
        text: summary,
      });
    }

    if (explicitResume) {
      dedupePush(resumeNotes, resumeSeen, `progress:${explicitResume}`, {
        source: 'progress',
        stepKey,
        text: oneLine(explicitResume, 200),
      });
    }
    for (const note of stepNotes) {
      if (status === 'interrupted' || RESUME_TEXT_RE.test(note) || RESUME_EVENT_TEXT_RE.test(note)) {
        dedupePush(resumeNotes, resumeSeen, `progress:${note}`, {
          source: 'progress',
          stepKey,
          text: oneLine(note, 200),
        });
      }
    }

    return {
      stepKey,
      title,
      status,
      attempts,
      lastError: lastError ? oneLine(lastError, 200) : null,
    };
  });

  // 3. Batches, Tasks, Reviews
  const normBatches = batchList.map((b) => {
    const id = b.id ?? null;
    const title = cleanString(b.title);
    const status = lowerToken(b.status);
    const err = cleanString(b.error);

    if (status === 'failed' || err) {
      dedupePush(errors, errorSeen, `batch:${id}:${err || status}`, {
        source: 'batch',
        id,
        status,
        text: oneLine(err || `batch #${id} ${status}`, 200),
      });
    }
    if (status === 'conflict' || CONFLICT_TEXT_RE.test(err)) {
      dedupePush(conflicts, conflictSeen, `batch:${id}:${err || status}`, {
        source: 'batch',
        id,
        text: oneLine(err || `batch #${id} conflict`, 200),
      });
    }

    return {
      id,
      title,
      status,
      riskTier: cleanString(b.riskTier ?? b.risk_tier) || null,
      prUrl: cleanString(b.prUrl ?? b.pr_url) || null,
    };
  });

  const normTasks = allTasks.map((t) => {
    const id = t.id ?? null;
    const title = cleanString(t.title);
    const status = lowerToken(t.status) || (t.doneAt || t.done_at ? 'done' : 'open');
    const err = cleanString(t.error);
    const taskRetries = nonNegInt(t.retries ?? t.retryCount ?? t.retry_count, 0);
    const taskAttempts = nonNegInt(t.attempts, 0);
    const effectiveRetries = taskRetries > 0 ? taskRetries : taskAttempts > 1 ? taskAttempts - 1 : 0;

    if (effectiveRetries > 0) {
      retryTotal += effectiveRetries;
      retryItems.push({
        source: 'task',
        id,
        count: effectiveRetries,
        detail: `task "${title || id}" retried ${effectiveRetries} time(s)`,
      });
    }

    if (status === 'failed' || err) {
      dedupePush(errors, errorSeen, `task:${id}:${err || status}`, {
        source: 'task',
        id,
        sessionId: t.sessionId ?? t.session_id ?? null,
        status,
        text: oneLine(err || `task "${title || id}" ${status}`, 200),
      });
    }

    if (status === 'conflict' || /\bconflict\b/i.test(err)) {
      dedupePush(conflicts, conflictSeen, `task:${id}:${err || status}`, {
        source: 'task',
        id,
        sessionId: t.sessionId ?? t.session_id ?? null,
        text: oneLine(err || `task "${title || id}" conflict`, 200),
      });
    }

    return {
      id,
      title,
      status,
      error: err ? oneLine(err, 180) : null,
    };
  });

  const normReviews = allReviews.map((r) => {
    const id = r.id ?? null;
    const status = lowerToken(r.status);
    const verdict = lowerToken(r.verdict);
    const summary = cleanString(r.summary);
    const round = nonNegInt(r.round, 1);

    if (round > 1) {
      const extra = round - 1;
      retryTotal += extra;
      retryItems.push({
        source: 'review',
        id,
        count: extra,
        detail: `review round ${round}${r.profile ? ` (${r.profile})` : ''}`,
      });
    }

    if (status === 'failed' || REJECT_VERDICTS.has(verdict)) {
      dedupePush(errors, errorSeen, `review:${id}:${verdict || status}`, {
        source: 'review',
        id,
        sessionId: r.sessionId ?? r.session_id ?? null,
        status: verdict || status,
        text: oneLine(summary || `review ${verdict || status}`, 200),
      });
    }

    if (CONFLICT_TEXT_RE.test(summary)) {
      dedupePush(conflicts, conflictSeen, `review:${id}:${summary}`, {
        source: 'review',
        id,
        sessionId: r.sessionId ?? r.session_id ?? null,
        text: oneLine(summary, 200),
      });
    }

    return {
      id,
      round,
      profile: cleanString(r.profile) || null,
      status,
      verdict: verdict || null,
      summary: summary ? oneLine(summary, 180) : null,
    };
  });

  // Sessions tied to failed/conflicted batch tasks and reviews carry those signals structurally.
  const sessionTaskErrors = new Set();
  const sessionTaskConflicts = new Set();
  for (const t of allTasks) {
    const sid = t.sessionId ?? t.session_id;
    if (!sid) continue;
    const st = lowerToken(t.status);
    const err = cleanString(t.error);
    if (st === 'conflict' || CONFLICT_TEXT_RE.test(err)) sessionTaskConflicts.add(sid);
    else if (st === 'failed') sessionTaskErrors.add(sid);
  }
  for (const r of allReviews) {
    const sid = r.sessionId ?? r.session_id;
    if (sid && (lowerToken(r.status) === 'failed' || REJECT_VERDICTS.has(lowerToken(r.verdict)))) {
      sessionTaskErrors.add(sid);
    }
  }

  // 4. Sessions & Turns (score for high-signal ordering)
  const scoredSessions = sessionList.map((s, index) => {
    const id = s.id ?? null;
    const title = cleanString(s.title);
    const origin = lowerToken(s.origin) || 'unknown';
    const engine = lowerToken(s.engine) || 'unknown';
    const status = lowerToken(s.status) || 'unknown';
    const sessionErr = cleanString(s.error);
    const sessionResume = cleanString(s.resumeNote ?? s.resume_note);
    const rawTurns = asArray(s.turns).filter((t) => t && typeof t === 'object');

    byOrigin[origin] = (byOrigin[origin] ?? 0) + 1;
    byEngine[engine] = (byEngine[engine] ?? 0) + 1;

    const signals = new Set();
    let hasHumanTurn = false;
    let hasError = ERROR_STATUSES.has(status) || Boolean(sessionErr) || sessionTaskErrors.has(id);
    let hasResume = Boolean(sessionResume);
    let hasRetry = origin === 'retry' || nonNegInt(s.retries, 0) > 0 || s.retryOf != null;
    let hasConflict = CONFLICT_TEXT_RE.test(sessionErr) || sessionTaskConflicts.has(id);
    let hasInferredHuman = false;

    if (sessionErr) {
      dedupePush(errors, errorSeen, `session:${id}:${sessionErr}`, {
        source: 'session',
        id,
        sessionId: id,
        status,
        text: oneLine(sessionErr, 200),
      });
    } else if (ERROR_STATUSES.has(status)) {
      dedupePush(errors, errorSeen, `session:${id}:${status}`, {
        source: 'session',
        id,
        sessionId: id,
        status,
        text: `session ${id ?? title} ${status}`,
      });
    }

    if (sessionResume) {
      dedupePush(resumeNotes, resumeSeen, `session:${id}:${sessionResume}`, {
        source: 'session',
        sessionId: id,
        text: oneLine(sessionResume, 200),
      });
    }

    if (hasRetry) {
      const count = Math.max(1, nonNegInt(s.retries, 0));
      retryTotal += count;
      retryItems.push({
        source: 'session',
        id,
        sessionId: id,
        count,
        detail: `session ${id ?? title} (${origin})`,
      });
    }

    const normTurns = rawTurns.map((t) => {
      const turnSignals = [];
      const text = cleanString(t.text);
      const author = cleanString(t.author) || null;
      const role = cleanString(t.role) || 'unknown';

      const humanKind = humanTurnKind(t, origin);
      if (humanKind) {
        if (humanKind === 'confirmed') hasHumanTurn = true;
        else hasInferredHuman = true;
        turnSignals.push(humanKind === 'confirmed' ? 'human' : 'human?');
        const turnItem = {
          source: 'turn',
          sessionId: id,
          turnId: t.id ?? null,
          text: oneLine(text, 240),
          confirmed: humanKind === 'confirmed',
        };
        turnItem.category = classifyIntervention(turnItem);
        dedupePush(humanInterventions, humanSeen, `turn:${id}:${t.id ?? text}`, turnItem);
      }
      if (isErrorTurn(t)) {
        hasError = true;
        turnSignals.push('error');
        dedupePush(errors, errorSeen, `turn:${id}:${t.id ?? text}`, {
          source: 'turn',
          id: t.id ?? null,
          sessionId: id,
          status: 'error',
          text: oneLine(cleanString(t.error) || text, 200),
        });
      }
      if (isResumeTurn(t)) {
        hasResume = true;
        turnSignals.push('resume');
        dedupePush(resumeNotes, resumeSeen, `turn:${id}:${text}`, {
          source: 'turn',
          sessionId: id,
          turnId: t.id ?? null,
          text: oneLine(text, 200),
        });
      }

      return {
        id: t.id ?? null,
        author,
        role,
        text,
        signals: turnSignals,
      };
    });

    if (!hasHumanTurn && HUMAN_ORIGINS.has(origin)) {
      const sessionItem = {
        source: 'session',
        sessionId: id,
        text: oneLine(title || `human session ${id}`, 200),
        confirmed: true,
      };
      sessionItem.category = classifyIntervention(sessionItem);
      dedupePush(humanInterventions, humanSeen, `session:${id}`, sessionItem);
    }

    let score = 0;
    if (hasError) {
      signals.add('error');
      score += 50;
    }
    if (hasConflict) {
      signals.add('conflict');
      score += 45;
    }
    if (hasHumanTurn || HUMAN_ORIGINS.has(origin)) {
      signals.add('human');
      score += 40;
    } else if (hasInferredHuman) {
      signals.add('human?');
      score += 25;
    }
    if (hasResume) {
      signals.add('resume');
      score += 30;
    }
    if (hasRetry) {
      signals.add('retry');
      score += 25;
    }
    if (HIGH_VALUE_ORIGINS.has(origin)) {
      score += 10;
    }
    score += Math.min(normTurns.length, 10);

    return {
      id,
      title,
      origin,
      engine,
      status,
      score,
      signals: [...signals],
      turnCount: normTurns.length,
      turns: normTurns,
      _index: index,
    };
  });

  scoredSessions.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.turnCount !== a.turnCount) return b.turnCount - a.turnCount;
    return a._index - b._index;
  });

  const keptSessions = scoredSessions.slice(0, maxSessions).map(({ _index, ...rest }) => rest);
  const omittedSessions = Math.max(0, scoredSessions.length - keptSessions.length);

  const interventions = {
    gate: humanInterventions.filter((i) => i.category === 'gate'),
    steering: humanInterventions.filter((i) => i.category === 'steering'),
    friction: humanInterventions.filter((i) => i.category === 'friction'),
  };
  const interventionCounts = {
    gate: interventions.gate.length,
    steering: interventions.steering.length,
    friction: interventions.friction.length,
    total: humanInterventions.length,
  };

  return {
    goal: normGoal,
    counts: {
      events: eventList.length,
      progress: normProgress.length,
      batches: normBatches.length,
      tasks: normTasks.length,
      reviews: normReviews.length,
      sessions: scoredSessions.length,
      keptSessions: keptSessions.length,
      omittedSessions,
      related: relatedList.length,
      interventions: interventionCounts,
    },
    launches: {
      sessions: scoredSessions.length,
      batches: normBatches.length,
      stepAttempts,
      events: launchEvents,
      byOrigin,
      byEngine,
    },
    humanInterventions,
    interventions,
    resumeNotes,
    errors,
    retries: {
      total: retryTotal,
      items: retryItems,
    },
    conflicts,
    progress: normProgress,
    batches: normBatches,
    tasks: normTasks,
    reviews: normReviews,
    sessions: keptSessions,
    omittedSessions,
    related: relatedList,
    limits: {
      maxSessions,
      maxChars,
    },
  };
}

function formatOriginCounts(byOrigin) {
  const entries = Object.entries(byOrigin ?? {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return entries.map(([origin, count]) => `${origin}:${count}`).join(', ');
}

function pickHighSignalTurns(turns, maxTurns = 4) {
  const list = asArray(turns);
  if (list.length <= maxTurns) return list;
  const flagged = list.filter((t) => asArray(t.signals).length > 0);
  const chosen = [];
  const seen = new Set();
  for (const t of flagged) {
    if (chosen.length >= maxTurns) break;
    chosen.push(t);
    seen.add(t);
  }
  for (let i = list.length - 1; i >= 0 && chosen.length < maxTurns; i -= 1) {
    if (!seen.has(list[i])) {
      chosen.push(list[i]);
      seen.add(list[i]);
    }
  }
  return chosen;
}

function renderSections(digest, { maxTurnExcerpt = 220, maxListItems = 12, maxTurnsPerSession = 4 } = {}) {
  const d = digest ?? {};
  const g = d.goal;
  const counts = d.counts ?? {};
  const launches = d.launches ?? {};
  const sections = [];

  // Header
  const headerLines = [];
  if (g) {
    const idPart = g.id != null ? `#${g.id}` : '(no-id)';
    headerLines.push(`# Goal ${idPart}: ${g.title || '(untitled)'}`);
    const meta = [
      g.status ? `status=${g.status}` : null,
      g.project ? `project=${g.project}` : null,
      g.reopenCount > 0 ? `reopens=${g.reopenCount}` : null,
    ].filter(Boolean);
    if (meta.length) headerLines.push(meta.join(' | '));
    if (g.doneWhen) headerLines.push(`Done when: ${oneLine(g.doneWhen, 240)}`);
  } else {
    headerLines.push('# Goal Digest');
  }
  sections.push(headerLines.join('\n'));

  // Launches & Summary
  const originStr = formatOriginCounts(launches.byOrigin);
  const summaryLines = [
    '## Summary',
    `- Launches: sessions=${launches.sessions ?? 0}${originStr ? ` (${originStr})` : ''}, batches=${launches.batches ?? 0}, stepAttempts=${launches.stepAttempts ?? 0}`,
    `- Signals: humanInterventions=${asArray(d.humanInterventions).length} (confirmed ${asArray(d.humanInterventions).filter((i) => i.confirmed).length}), resumeNotes=${asArray(d.resumeNotes).length}, errors=${asArray(d.errors).length}, retries=${d.retries?.total ?? 0}, conflicts=${asArray(d.conflicts).length}`,
    `- Sessions: kept=${counts.keptSessions ?? asArray(d.sessions).length}, omitted=${d.omittedSessions ?? counts.omittedSessions ?? 0}`,
  ];
  sections.push(summaryLines.join('\n'));

  // Human interventions
  const interventions = asArray(d.humanInterventions);
  if (interventions.length > 0) {
    const lines = ['## Human Interventions'];
    const ordered = [...interventions.filter((i) => i.confirmed), ...interventions.filter((i) => !i.confirmed)];
    for (const item of ordered.slice(0, maxListItems)) {
      const ref = item.sessionId ? ` [${item.sessionId}]` : '';
      const maybe = item.confirmed ? '' : ' probably-human';
      lines.push(`- (${item.source}${maybe}${ref}) ${oneLine(item.text, 200)}`);
    }
    if (interventions.length > maxListItems) {
      lines.push(`- ... and ${interventions.length - maxListItems} more`);
    }
    sections.push(lines.join('\n'));
  }

  // Resume notes
  const resumeNotes = asArray(d.resumeNotes);
  if (resumeNotes.length > 0) {
    const lines = ['## Resume Notes'];
    for (const item of resumeNotes.slice(0, maxListItems)) {
      const ref = item.sessionId ? ` [${item.sessionId}]` : item.stepKey ? ` [${item.stepKey}]` : '';
      lines.push(`- (${item.source}${ref}) ${oneLine(item.text, 200)}`);
    }
    if (resumeNotes.length > maxListItems) {
      lines.push(`- ... and ${resumeNotes.length - maxListItems} more`);
    }
    sections.push(lines.join('\n'));
  }

  // Errors
  const errs = asArray(d.errors);
  if (errs.length > 0) {
    const lines = ['## Errors'];
    for (const item of errs.slice(0, maxListItems)) {
      const ref = item.sessionId ? ` [${item.sessionId}]` : item.id != null ? ` [#${item.id}]` : '';
      lines.push(`- (${item.source}${ref}) ${oneLine(item.text, 200)}`);
    }
    if (errs.length > maxListItems) {
      lines.push(`- ... and ${errs.length - maxListItems} more`);
    }
    sections.push(lines.join('\n'));
  }

  // Retries
  const retryItems = asArray(d.retries?.items);
  if (retryItems.length > 0) {
    const lines = [`## Retries (total=${d.retries?.total ?? retryItems.length})`];
    for (const item of retryItems.slice(0, maxListItems)) {
      lines.push(`- (${item.source}) ${oneLine(item.detail, 200)}`);
    }
    if (retryItems.length > maxListItems) {
      lines.push(`- ... and ${retryItems.length - maxListItems} more`);
    }
    sections.push(lines.join('\n'));
  }

  // Conflicts
  const conflictItems = asArray(d.conflicts);
  if (conflictItems.length > 0) {
    const lines = ['## Conflicts'];
    for (const item of conflictItems.slice(0, maxListItems)) {
      const ref = item.sessionId ? ` [${item.sessionId}]` : item.id != null ? ` [#${item.id}]` : '';
      lines.push(`- (${item.source}${ref}) ${oneLine(item.text, 200)}`);
    }
    if (conflictItems.length > maxListItems) {
      lines.push(`- ... and ${conflictItems.length - maxListItems} more`);
    }
    sections.push(lines.join('\n'));
  }

  // Progress / Batches / Tasks / Reviews (compact)
  const progress = asArray(d.progress);
  if (progress.length > 0) {
    const lines = ['## Progress'];
    for (const p of progress.slice(0, maxListItems)) {
      const errPart = p.lastError ? ` — ${oneLine(p.lastError, 120)}` : '';
      lines.push(`- ${p.stepKey || p.title}: ${p.status} (attempts=${p.attempts})${errPart}`);
    }
    sections.push(lines.join('\n'));
  }

  const batches = asArray(d.batches);
  const reviews = asArray(d.reviews);
  if (batches.length > 0 || reviews.length > 0) {
    const lines = ['## Batches & Reviews'];
    for (const b of batches.slice(0, maxListItems)) {
      lines.push(`- batch #${b.id ?? '?'}: ${b.status || 'unknown'}${b.title ? ` (${oneLine(b.title, 80)})` : ''}`);
    }
    for (const r of reviews.slice(0, maxListItems)) {
      lines.push(`- review round ${r.round ?? 1}: ${r.verdict || r.status || 'unknown'}${r.summary ? ` — ${oneLine(r.summary, 120)}` : ''}`);
    }
    sections.push(lines.join('\n'));
  }

  // Sessions (high-signal first)
  const sessions = asArray(d.sessions);
  const omitted = d.omittedSessions ?? counts.omittedSessions ?? 0;
  if (sessions.length > 0 || omitted > 0) {
    const lines = ['## Sessions'];
    const goalTitle = cleanString(g?.title);
    // Interactive sessions are usually titled after the goal; show what was actually asked instead.
    const labelFor = (s) => {
      const title = cleanString(s.title);
      if (title && title !== goalTitle) return oneLine(title, 80);
      const first = asArray(s.turns).find((t) => t.role === 'user' && cleanString(t.text));
      return first ? oneLine(first.text, 80) : title ? oneLine(title, 80) : '';
    };
    for (const s of sessions) {
      const sigPart = asArray(s.signals).length > 0 ? ` [${s.signals.join(',')}]` : '';
      lines.push(
        `- session ${s.id ?? '(no-id)'} (origin=${s.origin}, status=${s.status}, turns=${s.turnCount ?? asArray(s.turns).length})${sigPart}${labelFor(s) ? `: ${labelFor(s)}` : ''}`,
      );
      if (maxTurnsPerSession > 0) {
        const picked = pickHighSignalTurns(s.turns, maxTurnsPerSession);
        for (const t of picked) {
          const who = t.author ? `${t.author}/${t.role}` : t.role;
          lines.push(`  - [${who}] ${oneLine(t.text, maxTurnExcerpt)}`);
        }
      }
    }
    if (omitted > 0) {
      lines.push(`- ... ${omitted} omitted session(s)`);
    }
    sections.push(lines.join('\n'));
  }

  // Related
  const related = asArray(d.related);
  if (related.length > 0) {
    const lines = ['## Related'];
    for (const r of related.slice(0, maxListItems)) {
      lines.push(
        `- ${r.kind} ${r.id != null ? `#${r.id}` : ''}${r.status ? ` (${r.status})` : ''}${r.title ? `: ${oneLine(r.title, 100)}` : ''}${r.relation ? ` [${r.relation}]` : ''}`,
      );
    }
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}

/**
 * Formats a digest produced by `buildGoalDigest` into a concise text block
 * bounded by `maxChars`.
 */
export function formatDigest(digest, options = {}) {
  const maxChars = nonNegInt(options?.maxChars, nonNegInt(digest?.limits?.maxChars, DEFAULT_DIGEST_LIMITS.maxChars));
  if (maxChars === 0) return '';

  const profiles = [
    { maxTurnExcerpt: 220, maxListItems: 12, maxTurnsPerSession: 4 },
    { maxTurnExcerpt: 120, maxListItems: 6, maxTurnsPerSession: 2 },
    { maxTurnExcerpt: 80, maxListItems: 4, maxTurnsPerSession: 0 },
  ];

  let rendered = '';
  for (const profile of profiles) {
    rendered = renderSections(digest, profile);
    if (rendered.length <= maxChars) return rendered;
  }

  const marker = '\n... (truncated)';
  if (maxChars <= marker.length) {
    return rendered.slice(0, maxChars);
  }
  return `${rendered.slice(0, maxChars - marker.length).trimEnd()}${marker}`;
}

/**
 * Counts interventions by category (`gate`, `steering`, `friction`, plus `total`).
 * Accepts a digest, an array of intervention items, or raw goal evidence.
 */
export function countInterventions(input) {
  const counts = { gate: 0, steering: 0, friction: 0, total: 0 };
  if (!input) return counts;

  let items;
  if (Array.isArray(input)) {
    items = input;
  } else if (typeof input === 'object') {
    if (Array.isArray(input.humanInterventions)) {
      items = input.humanInterventions;
    } else if (
      input.interventions &&
      typeof input.interventions === 'object' &&
      !Array.isArray(input.interventions) &&
      (Array.isArray(input.interventions.gate) ||
        Array.isArray(input.interventions.steering) ||
        Array.isArray(input.interventions.friction))
    ) {
      const gate = asArray(input.interventions.gate).length;
      const steering = asArray(input.interventions.steering).length;
      const friction = asArray(input.interventions.friction).length;
      return { gate, steering, friction, total: gate + steering + friction };
    } else if (Array.isArray(input.events) || Array.isArray(input.sessions)) {
      items = buildGoalDigest(input).humanInterventions;
    } else {
      return counts;
    }
  } else {
    return counts;
  }

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const cat =
      item.category === 'gate' || item.category === 'steering' || item.category === 'friction'
        ? item.category
        : classifyIntervention(item);
    counts[cat] += 1;
    counts.total += 1;
  }
  return counts;
}
