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
const HUMAN_EVENT_KINDS = new Set([
  'note',
  'human',
  'intervention',
  'approval',
  'approved',
  'pause',
  'paused',
  'resume',
  'resumed',
  'override',
  'reopen',
]);
const RESUME_EVENT_KINDS = new Set(['resume', 'resumed', 'handoff', 'handover']);
const ERROR_EVENT_KINDS = new Set(['error', 'failed', 'failure', 'crash', 'timeout']);
const RETRY_EVENT_KINDS = new Set(['retry', 'retrying']);

const AUTOPILOT_LOG_NOTE_RE = /^autopilot (?:started|paused):/i;
const RESUME_TEXT_RE = /\b(?:resumed by human|resume[-_\s]?note|handoff|handover)\b|<resume-note>|##\s*resume\b/i;
const RESUME_EVENT_TEXT_RE = /\bresum(?:e|ed|ing)\b|\bhand(?:off|over)\b/i;
const HUMAN_TEXT_RE = /\bresumed by human\b|<human-reply>|\bhuman approved\b/i;
const ERROR_TEXT_RE = /\b(?:error|exception|fatal|failed|enoent|typeerror|syntaxerror|referenceerror)\b|exit code [1-9]\d*/i;
const RETRY_TEXT_RE = /\bretr(?:y|ied|ying)\b|"action"\s*:\s*"retry"/i;
const CONFLICT_TEXT_RE = /\b(?:merge|rebase|worktree|file)\s+conflict\b|CONFLICT\s*\(/i;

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

function isHumanTurn(turn, sessionOrigin) {
  const author = lowerToken(turn?.author);
  const role = lowerToken(turn?.role);
  const text = cleanString(turn?.text);

  if (HUMAN_AUTHORS.has(author) || role === 'human') return true;
  if (author && NON_HUMAN_AUTHORS.has(author)) return false;
  if (role === 'user') {
    if (HUMAN_ORIGINS.has(sessionOrigin)) return true;
    if (HUMAN_TEXT_RE.test(text)) return true;
  }
  return false;
}

function isErrorTurn(turn) {
  const author = lowerToken(turn?.author);
  const role = lowerToken(turn?.role);
  const text = cleanString(turn?.text);
  if (role === 'error' || author === 'error' || cleanString(turn?.error)) return true;
  return ERROR_TEXT_RE.test(text);
}

function isResumeTurn(turn) {
  const role = lowerToken(turn?.role);
  const kind = lowerToken(turn?.kind);
  const text = cleanString(turn?.text);
  if (role === 'resume' || kind === 'resume') return true;
  return RESUME_TEXT_RE.test(text);
}

function isRetryTurn(turn) {
  return RETRY_TEXT_RE.test(cleanString(turn?.text));
}

function isConflictTurn(turn) {
  return CONFLICT_TEXT_RE.test(cleanString(turn?.text));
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

    if (HUMAN_EVENT_KINDS.has(kind) && !(kind === 'note' && AUTOPILOT_LOG_NOTE_RE.test(data))) {
      const summary = oneLine(data || kind, 200);
      dedupePush(humanInterventions, humanSeen, `event:${evId ?? `${kind}:${summary}`}`, {
        source: 'event',
        kind,
        eventId: evId,
        sessionId,
        at,
        text: summary,
      });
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

    if (ERROR_EVENT_KINDS.has(kind) || (kind !== 'note' && ERROR_TEXT_RE.test(data))) {
      const summary = oneLine(data || kind, 200);
      dedupePush(errors, errorSeen, `event:${summary}`, {
        source: 'event',
        id: evId,
        sessionId,
        status: kind,
        text: summary,
      });
    }

    if (RETRY_EVENT_KINDS.has(kind) || RETRY_TEXT_RE.test(data)) {
      retryTotal += 1;
      retryItems.push({
        source: 'event',
        id: evId,
        sessionId,
        count: 1,
        detail: oneLine(data || kind, 160),
      });
    }

    if (kind === 'conflict' || /\bconflict\b/i.test(data)) {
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
    let hasError = ERROR_STATUSES.has(status) || Boolean(sessionErr);
    let hasResume = Boolean(sessionResume);
    let hasRetry = origin === 'retry' || nonNegInt(s.retries, 0) > 0 || s.retryOf != null;
    let hasConflict = CONFLICT_TEXT_RE.test(sessionErr);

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

      if (isHumanTurn(t, origin)) {
        hasHumanTurn = true;
        turnSignals.push('human');
        dedupePush(humanInterventions, humanSeen, `turn:${id}:${t.id ?? text}`, {
          source: 'turn',
          sessionId: id,
          turnId: t.id ?? null,
          text: oneLine(text, 200),
        });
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
      if (isRetryTurn(t)) {
        hasRetry = true;
        turnSignals.push('retry');
      }
      if (isConflictTurn(t)) {
        hasConflict = true;
        turnSignals.push('conflict');
        dedupePush(conflicts, conflictSeen, `turn:${id}:${t.id ?? text}`, {
          source: 'turn',
          id: t.id ?? null,
          sessionId: id,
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
      dedupePush(humanInterventions, humanSeen, `session:${id}`, {
        source: 'session',
        sessionId: id,
        text: oneLine(title || `human session ${id}`, 200),
      });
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
    `- Signals: humanInterventions=${asArray(d.humanInterventions).length}, resumeNotes=${asArray(d.resumeNotes).length}, errors=${asArray(d.errors).length}, retries=${d.retries?.total ?? 0}, conflicts=${asArray(d.conflicts).length}`,
    `- Sessions: kept=${counts.keptSessions ?? asArray(d.sessions).length}, omitted=${d.omittedSessions ?? counts.omittedSessions ?? 0}`,
  ];
  sections.push(summaryLines.join('\n'));

  // Human interventions
  const interventions = asArray(d.humanInterventions);
  if (interventions.length > 0) {
    const lines = ['## Human Interventions'];
    for (const item of interventions.slice(0, maxListItems)) {
      const ref = item.sessionId ? ` [${item.sessionId}]` : '';
      lines.push(`- (${item.source}${ref}) ${oneLine(item.text, 200)}`);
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
    for (const s of sessions) {
      const sigPart = asArray(s.signals).length > 0 ? ` [${s.signals.join(',')}]` : '';
      lines.push(
        `- session ${s.id ?? '(no-id)'} (origin=${s.origin}, status=${s.status}, turns=${s.turnCount ?? asArray(s.turns).length})${sigPart}${s.title ? `: ${oneLine(s.title, 80)}` : ''}`,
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
