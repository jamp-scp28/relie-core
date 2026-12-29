/**
 * Application-layer Learning Brain service (`src/app/brain.mjs`).
 *
 * Ties together:
 *  - PRE: `assembleBrainForTurn()` (wink-nlp + SQLite FTS5 + session dedup + token budget)
 *  - GATES: `checkBrainGatesForTool()` (deterministic <1ms checks for Claude & agy tools)
 *  - LEARNING: `captureCorrectionIfNeeded()` (turn-N+1 correction detection -> brain_cases inbox)
 *  - HOOKS: `runBrainHook()` (unified stdin/stdout adapter for Claude Code & agy CLI)
 *
 * Every entry point is fail-open: errors never block or crash a Relie turn.
 */
import { resolveLoopStepKey } from '../domain/coordinator.mjs';
import { assembleBrainBlock, measureTurnContextSources } from '../domain/brain/assembler.mjs';
import { decide, DEFAULT_BRAIN_TOKEN_BUDGET } from '../domain/brain/decide.mjs';
import { evaluateBrainGates, isProtectedShellRequest } from '../domain/brain/gates.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import {
  buildDistillPrompt,
  formatHookOutput,
  normalizeHookEngine,
  normalizeHookInput,
  parseDistillResponse,
} from '../domain/brain/hooks.mjs';
import { resolveCodexBin } from '../infra/codex-config.mjs';
import { detectCorrectionSignal, estimateTokens, extractUserIntent, tokenizeText } from '../domain/brain/nlp.mjs';
import { computeFollowRate } from '../domain/brain/suggestions.mjs';
import {
  addBrainCase,
  addBrainItem,
  collapseLegacyKnowledge,
  ensureBrainSchema,
  getBrainItem,
  listBrainCases,
  listBrainItems,
  listSessionInjectedIds,
  recordBrainGateEvent,
  recordBrainInjections,
  recordBrainDelivery,
  retireBrainItem,
  recordTurnMetrics,
  searchBrainFts,
  updateBrainCaseStatus,
  updateBrainItem,
} from '../infra/db/brain.mjs';
import { ensureGitChecks } from '../infra/db/git-checks.mjs';
import { listSuggestionOutcomes } from '../infra/db/suggestions.mjs';
import { listGoalFacts } from '../infra/db/goal-facts.mjs';
import { getGoal } from '../infra/db/goals.mjs';
import { getGoalLoop, getLoopTemplate } from '../infra/db/loops.mjs';
import { getSession } from '../infra/db/sessions.mjs';
import { getLoopLedger } from './loop-ledger.mjs';

const LEGACY_FINGERPRINT_VERSION = 'v2';

const LEGACY_TIMESTAMPED_TABLES = [
  ['playbook', 'playbook_entries'],
  ['memories', 'memories'],
  ['postmortems', 'postmortems'],
];

function computeLegacyFingerprint(db) {
  const existing = new Set(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name IN ('playbook_entries', 'memories', 'postmortems', 'goals')",
      )
      .all()
      .map((r) => r.name),
  );

  const parts = [];
  for (const [label, table] of LEGACY_TIMESTAMPED_TABLES) {
    if (!existing.has(table)) {
      parts.push(`${label}:missing`);
      continue;
    }
    const row = db
      .prepare(`SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), '') AS max_u FROM ${table}`)
      .get();
    parts.push(`${label}:${Number(row?.cnt ?? 0)}:${row?.max_u ?? ''}`);
  }

  if (!existing.has('goals')) {
    parts.push('goals:missing');
  } else {
    const cols = db.prepare('PRAGMA table_info(goals)').all();
    if (!cols.some((c) => c.name === 'rules')) {
      parts.push('goals:no_rules');
    } else {
      const rows = db
        .prepare(
          "SELECT id, COALESCE(project, '') AS project, rules FROM goals WHERE rules IS NOT NULL AND TRIM(rules) != '' ORDER BY id",
        )
        .all();
      if (rows.length === 0) {
        parts.push('goals:0:');
      } else {
        const hash = createHash('sha256')
          .update(rows.map((r) => `${r.id}\0${r.project}\0${r.rules}`).join('\n'))
          .digest('hex')
          .slice(0, 16);
        parts.push(`goals:${rows.length}:${hash}`);
      }
    }
  }

  return `${LEGACY_FINGERPRINT_VERSION}|${parts.join('|')}`;
}

export function ensureCollapsedOnce(db) {
  ensureBrainSchema(db);
  const fingerprint = computeLegacyFingerprint(db);
  const prev = db.prepare("SELECT value FROM brain_meta WHERE key = 'legacy_sync_fingerprint'").get();
  if (prev?.value === fingerprint) {
    ensureGitChecks(db);
    return false;
  }
  collapseLegacyKnowledge(db, { dropLegacyContent: false });
  ensureGitChecks(db);
  db.prepare(
    `INSERT INTO brain_meta (key, value) VALUES ('legacy_sync_fingerprint', ?1)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(fingerprint);
  return true;
}

function getSessionPriorTurnCount(db, sessionId, includeAttempts = true) {
  if (!sessionId) return 0;
  let count = 0;
  try {
    const metaRow = db
      .prepare('SELECT value FROM brain_meta WHERE key = ?1')
      .get(`session_turn_count:${sessionId}`);
    const metaVal = Number(metaRow?.value);
    if (Number.isFinite(metaVal) && metaVal > count) count = Math.floor(metaVal);
  } catch {
    // ignore
  }
  try {
    const metricsRow = db
      .prepare('SELECT COUNT(*) AS cnt FROM brain_turn_metrics WHERE session_id = ?1')
      .get(sessionId);
    const metricsVal = Number(metricsRow?.cnt);
    if (Number.isFinite(metricsVal) && metricsVal > count) count = Math.floor(metricsVal);
  } catch {
    // ignore
  }
  if (!includeAttempts) return count;
  try {
    const turnsRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM turns WHERE session_id = ?1 AND role = 'user'")
      .get(sessionId);
    const turnsVal = Number(turnsRow?.cnt);
    if (Number.isFinite(turnsVal) && turnsVal > count) count = Math.floor(turnsVal);
  } catch {
    // turns table may not exist in minimal DBs
  }
  return count;
}

// A persisted user message can precede a failed transport write. Only count handoffs.
export function prepareBrainDelivery(db, options) {
  const { sessionId } = options;
  const turnNumber = getSessionPriorTurnCount(db, sessionId, false) + 1;
  const result = assembleBrainForTurn(db, {
    ...resolveHookSessionScope(db, sessionId), ...options, turnNumber, record: false,
  });
  function onPromptDelivered(event, sources = {}) {
    if (event?.sessionId !== sessionId || !event.turnId) return;
    const delivery = recordBrainDelivery(db, {
      sessionId, turnId: event.turnId, items: result.items, turnNumber,
      omittedChecks: (result.stats?.overflow ?? []).filter(x => x.kind === 'check')
        .map(({id, reason, detail}) => ({id, reason, detail})),
    });
    if (delivery.turnRecorded) {
      instrumentTurnContext(db, {
        sessionId, goalId: options.goal?.id ?? options.goalId,
        sources: { ...sources, brain: result.block },
        brainInjectedCount: result.injectedIds.length,
      });
    }
  }
  return { ...result, onPromptDelivered };
}

function advanceSessionTurnNumber(db, { sessionId = null, turnNumber = null, record = true } = {}) {
  const explicit =
    turnNumber != null && Number.isFinite(Number(turnNumber)) && Number(turnNumber) > 0
      ? Math.floor(Number(turnNumber))
      : null;
  const sid =
    typeof sessionId === 'string'
      ? sessionId.trim()
      : sessionId != null
        ? String(sessionId).trim()
        : '';
  if (!sid) {
    return explicit ?? 1;
  }
  const nextTurn = explicit ?? getSessionPriorTurnCount(db, sid) + 1;
  if (record) {
    try {
      db.prepare(
        `INSERT INTO brain_meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(`session_turn_count:${sid}`, String(nextTurn));
    } catch {
      // fail-open
    }
  }
  return nextTurn;
}

const SUGGESTION_CALIBRATION_MIN_ELIGIBLE = 5;
const SUGGESTION_CALIBRATION_WINDOW = 20;
const SUGGESTION_CALIBRATION_SCAN_LIMIT = 500;
const SUGGESTION_CALIBRATION_THRESHOLD = 0.5;
const MAX_REPLY_EXCERPT_CHARS = 800;

function formatSuggestionRecommended(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (Array.isArray(value)) return value.map((item) => String(item ?? '').trim()).filter(Boolean).join(', ');
  return String(value).trim();
}

function buildSuggestionRedirectExcerpt(suggestion, fallback = '') {
  if (!suggestion || typeof suggestion !== 'object') return fallback;
  const questions = Array.isArray(suggestion.review?.questions) ? suggestion.review.questions : [];
  const primary =
    questions.find(
      (q) =>
        q &&
        typeof q === 'object' &&
        Object.hasOwn(q, 'recommended') &&
        q.recommended !== undefined &&
        q.recommended !== null,
    ) ??
    questions[0] ??
    null;

  const question = String(suggestion.question ?? suggestion.questionText ?? primary?.text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const rawOptions = suggestion.options ?? primary?.options ?? null;
  const optionsList = Array.isArray(rawOptions)
    ? rawOptions.map((opt) => String(opt ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean)
    : typeof rawOptions === 'string' && rawOptions.trim()
      ? [rawOptions.replace(/\s+/g, ' ').trim()]
      : null;
  const rawRecommended =
    Object.hasOwn(suggestion, 'recommended') && suggestion.recommended !== undefined && suggestion.recommended !== null
      ? suggestion.recommended
      : primary && Object.hasOwn(primary, 'recommended')
        ? primary.recommended
        : null;
  const recommended = formatSuggestionRecommended(rawRecommended).replace(/\s+/g, ' ').trim();

  if ((!optionsList || optionsList.length === 0) && !recommended) {
    return fallback;
  }

  const cap = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
  for (const [qMax, oMax, rMax] of [[200, 140, 160], [120, 90, 120], [80, 60, 80], [60, 40, 60]]) {
    const payload = {};
    if (question) payload.question = cap(question, qMax);
    if (optionsList && optionsList.length > 0) payload.options = optionsList.map((o) => cap(o, oMax));
    if (recommended) payload.recommended = cap(recommended, rMax);
    const serialized = JSON.stringify(payload);
    if (serialized.length <= MAX_REPLY_EXCERPT_CHARS) return serialized;
  }

  const minimal = {};
  if (question) minimal.question = cap(question, 80);
  if (recommended) minimal.recommended = cap(recommended, 120);
  if (optionsList && optionsList.length > 0) {
    minimal.options = [];
    for (const opt of optionsList) {
      const next = [...minimal.options, cap(opt, 40)];
      if (JSON.stringify({ ...minimal, options: next }).length <= MAX_REPLY_EXCERPT_CHARS) {
        minimal.options = next;
      } else {
        break;
      }
    }
    if (minimal.options.length === 0) delete minimal.options;
  }
  const serialized = JSON.stringify(minimal);
  return serialized.length <= MAX_REPLY_EXCERPT_CHARS ? serialized : fallback;
}

function buildSuggestionCalibrationLine(db, { goalId = null, sessionId = null } = {}) {
  try {
    const filter = goalId != null ? { goalId } : sessionId ? { sessionId } : {};
    const rows = listSuggestionOutcomes(db, { ...filter, limit: SUGGESTION_CALIBRATION_SCAN_LIMIT });
    const eligibleRows = [];
    for (const row of rows) {
      const effective = row.relabel ?? row.outcome;
      if (effective === 'changed_mind' || effective === 'unclear') continue;
      eligibleRows.push(row);
      if (eligibleRows.length >= SUGGESTION_CALIBRATION_WINDOW) break;
    }
    const stats = computeFollowRate(eligibleRows);
    if (
      stats.eligible < SUGGESTION_CALIBRATION_MIN_ELIGIBLE ||
      stats.rate === null ||
      stats.rate >= SUGGESTION_CALIBRATION_THRESHOLD
    ) {
      return '';
    }
    const pct = Math.round(stats.rate * 100);
    return `Suggestion calibration: ${stats.followed}/${stats.eligible} (${pct}%) recent recommendations followed; re-check assumptions and explain trade-offs before recommending a default.`;
  } catch {
    return '';
  }
}

/**
 * Selects, deduplicates (once per session), formats, and records brain items for a turn.
 */
export function assembleBrainForTurn(
  db,
  {
    sessionId = null,
    prompt = '',
    prevReplyTail = '',
    goal = null,
    loop = null,
    loopTemplate = null,
    ledger = null,
    project = null,
    repos = [],
    tokenBudget = DEFAULT_BRAIN_TOKEN_BUDGET,
    isCorrection = null,
    turnNumber = null,
    refreshEvery = undefined,
    record = true,
  } = {},
) {
  try {
    ensureCollapsedOnce(db);
    const resolvedTurnNumber = advanceSessionTurnNumber(db, { sessionId, turnNumber, record });
    const intentPrompt = extractUserIntent(prompt);
    const resolvedIsCorrection =
      typeof isCorrection === 'boolean'
        ? isCorrection
        : detectCorrectionSignal({ prompt: intentPrompt, prevReplyTail }).isCorrection;

    const calibrationLine = buildSuggestionCalibrationLine(db, {
      goalId: goal?.id ?? null,
      sessionId,
    });

    const candidates = listBrainItems(db, { status: 'approved', limit: 500 });
    if (candidates.length === 0) {
      const block = calibrationLine ? `## Playbook & Brain context\n- ${calibrationLine}` : '';
      return {
        block,
        items: [],
        injectedIds: [],
        tokenEst: block ? estimateTokens(block) : 0,
        confidence: 0,
        turnNumber: resolvedTurnNumber,
        isCorrection: resolvedIsCorrection,
      };
    }

    const tpl = loopTemplate || loop?.template || null;
    const stepKey = loop ? resolveLoopStepKey({ loop, template: tpl, ledger }) : null;
    const ftsScores = intentPrompt ? searchBrainFts(db, intentPrompt, 30) : new Map();
    const alreadyInjectedIds = sessionId ? listSessionInjectedIds(db, sessionId) : [];

    const decision = decide(
      {
        prompt: intentPrompt,
        prevReplyTail,
        goalId: goal?.id ?? null,
        loopId: loop?.templateId ?? loop?.loopId ?? tpl?.id ?? null,
        stepKey,
        project: project ?? goal?.project ?? null,
        repo: goal?.repo ?? null,
        repos,
        sessionId,
        alreadyInjectedIds,
        tokenBudget,
        isCorrection: resolvedIsCorrection,
        turnNumber: resolvedTurnNumber,
        ...(refreshEvery !== undefined ? { refreshEvery } : {}),
      },
      candidates,
      { ftsScores },
    );

    const assembled = assembleBrainBlock(decision.items);
    const block = calibrationLine
      ? assembled.block
        ? `${assembled.block}\n- ${calibrationLine}`
        : `## Playbook & Brain context\n- ${calibrationLine}`
      : assembled.block;
    const tokenEst = calibrationLine ? estimateTokens(block) : assembled.tokenEst;
    if (record && sessionId && decision.items.length > 0) {
      recordBrainInjections(db, { sessionId, items: decision.items });
    }

    return {
      block,
      items: decision.items,
      injectedIds: assembled.injectedIds,
      tokenEst,
      confidence: decision.confidence,
      stats: decision.stats,
      turnNumber: resolvedTurnNumber,
      isCorrection: resolvedIsCorrection,
    };
  } catch (err) {
    return {
      block: '',
      items: [],
      injectedIds: [],
      tokenEst: 0,
      confidence: 0,
      error: err?.message ?? String(err),
    };
  }
}

/**
 * Records per-source token instrumentation for a prepared turn (fail-open).
 */
export function instrumentTurnContext(
  db,
  { sessionId = null, goalId = null, sources = {}, brainInjectedCount = 0 } = {},
) {
  try {
    const metrics = measureTurnContextSources(sources);
    recordTurnMetrics(db, {
      sessionId,
      goalId,
      totalTokens: metrics.totalTokens,
      bySource: metrics.bySource,
      brainInjectedCount,
    });
    return metrics;
  } catch {
    return { totalTokens: 0, bySource: {} };
  }
}

/**
 * Evaluates turn N+1 for user correction signals via `wink-nlp` and logs to `brain_cases` inbox.
 * Fast (<2ms), local, and fail-open.
 */
export function captureCorrectionIfNeeded(
  db,
  {
    sessionId = null,
    prompt = '',
    prevPrompt = '',
    prevReplyTail = '',
    goalId = null,
    loopId = null,
    stepKey = null,
    project = null,
    turnNId = null,
    turnN1Id = null,
    suggestion = null,
  } = {},
) {
  try {
    const intentPrompt = extractUserIntent(prompt);
    const signal = detectCorrectionSignal({ prompt: intentPrompt, prevReplyTail });
    if (suggestion && typeof suggestion === 'object') {
      const outcome = String(suggestion.outcome ?? '').trim().toLowerCase();
      if (outcome === 'changed_mind' || outcome === 'answered_in_chat' || outcome === 'answered') {
        return { logged: false, signal, brainCase: null };
      }
      if (outcome === 'redirect') {
        ensureBrainSchema(db);
        const reasons = Array.from(
          new Set([
            ...(Array.isArray(suggestion.reasons) ? suggestion.reasons : []),
            ...(Array.isArray(signal?.reasons) ? signal.reasons : []),
          ]),
        );
        const score = Math.max(Number(signal?.score ?? 0), 0.7);
        const brainCase = addBrainCase(db, {
          sessionId,
          goalId,
          loopId,
          stepKey,
          project,
          turnNId,
          turnN1Id,
          signalSource: 'suggestion_redirect',
          signalScore: score,
          category: 'suggestion_redirect',
          reasons,
          promptNExcerpt: prevPrompt,
          replyNExcerpt: buildSuggestionRedirectExcerpt(suggestion, prevReplyTail),
          correctionText: intentPrompt || prompt,
        });
        return {
          logged: true,
          signal: { ...signal, isCorrection: true, category: 'suggestion_redirect', score, reasons },
          brainCase,
        };
      }
    }
    if (!signal.isCorrection) {
      return { logged: false, signal, brainCase: null };
    }
    ensureBrainSchema(db);
    const brainCase = addBrainCase(db, {
      sessionId,
      goalId,
      loopId,
      stepKey,
      project,
      turnNId,
      turnN1Id,
      signalSource: 'wink_heuristic',
      signalScore: signal.score,
      category: signal.category,
      reasons: signal.reasons,
      promptNExcerpt: prevPrompt,
      replyNExcerpt: prevReplyTail,
      correctionText: intentPrompt || prompt,
    });
    return { logged: true, signal, brainCase };
  } catch (err) {
    return { logged: false, signal: null, brainCase: null, error: err?.message ?? String(err) };
  }
}

/**
 * Evaluates deterministic `kind = 'check'` brain gates for a pending tool call (Claude or agy).
 */
export function checkBrainGatesForTool(
  db,
  { sessionId = null, toolName = '', input = {}, command = null, goal = null, loop = null, ledger = null, goalFacts = null } = {},
) {
  try {
    ensureCollapsedOnce(db);
    const checks = listBrainItems(db, { kind: 'check', status: 'approved', limit: 200 });
    // Filter checks to global or matching active scope.
    const scoped = checks.filter((c) => {
      if (c.goalId != null && (!goal || Number(c.goalId) !== Number(goal.id))) return false;
      if (c.loopId != null && (!loop || Number(c.loopId) !== Number(loop.templateId ?? loop.loopId))) return false;
      if (c.project && goal?.project && c.project.toLowerCase() !== String(goal.project).toLowerCase()) return false;
      return true;
    });
    const result =
      scoped.length === 0
        ? { blocked: false, reason: null, entryId: null }
        : evaluateBrainGates({
            entries: scoped,
            toolName,
            input,
            command,
            goal,
            ledger,
            goalFacts,
          });
    const blocked = Boolean(result?.blocked);
    try {
      recordBrainGateEvent(db, {
        sessionId,
        itemId: blocked ? (result?.entryId ?? null) : null,
        toolName,
        blocked,
        reason: blocked ? (result?.reason ?? '') : (result?.reason ?? 'allowed'),
      });
    } catch {
      // fail-open: telemetry failure must not hinder gate evaluation
    }
    return result;
  } catch {
    if (isProtectedShellRequest(toolName, input, command)) {
      return {
        blocked: true,
        reason: '[B#9/B#27] Gate evaluation failed on a protected git push/commit request; denied.',
        entryId: null,
      };
    }
    return { blocked: false, reason: null, entryId: null };
  }
}

function resolveHookSessionScope(db, relieSessionId) {
  const empty = {
    session: null,
    goal: null,
    loop: null,
    loopTemplate: null,
    ledger: null,
    goalFacts: null,
    project: null,
    repos: [],
    stepKey: null,
  };
  const sid = typeof relieSessionId === 'string' ? relieSessionId.trim() : '';
  if (!sid) return empty;

  let session = null;
  try {
    session = getSession(db, sid);
  } catch {
    try {
      const row = db
        .prepare('SELECT id, project, goal_id FROM sessions WHERE id = ?1')
        .get(sid);
      if (row) {
        session = {
          id: row.id,
          project: row.project ?? null,
          goalId: row.goal_id ?? null,
        };
      }
    } catch {
      session = null;
    }
  }
  if (!session) return empty;

  let goal = null;
  if (session.goalId != null) {
    try {
      goal = getGoal(db, session.goalId);
    } catch {
      goal = null;
    }
  }

  let loop = null;
  let loopTemplate = null;
  let ledger = null;
  let goalFacts = null;
  if (goal) {
    try {
      loop = getGoalLoop(db, goal.id);
      if (loop?.templateId != null) {
        try {
          loopTemplate = getLoopTemplate(db, loop.templateId);
        } catch {
          loopTemplate = null;
        }
      }
      if (loop) {
        try {
          ledger = getLoopLedger(db, goal.id);
        } catch {
          ledger = null;
        }
      }
    } catch {
      // loops tables may not exist in minimal DBs
    }
    try {
      const rawFacts = listGoalFacts(db, goal.id);
      if (rawFacts && typeof rawFacts === 'object' && !Array.isArray(rawFacts)) {
        const flatFacts = { ...rawFacts };
        for (const val of Object.values(rawFacts)) {
          if (val && typeof val === 'object' && !Array.isArray(val)) {
            Object.assign(flatFacts, val);
          }
        }
        goalFacts = flatFacts;
      } else {
        goalFacts = rawFacts;
      }
    } catch {
      goalFacts = null;
    }
  }

  const project = session.project ?? goal?.project ?? null;
  const repos = goal?.repo ? [goal.repo] : [];
  const stepKey = loop ? resolveLoopStepKey({ loop, template: loopTemplate, ledger }) : null;

  return {
    session,
    goal,
    loop,
    loopTemplate,
    ledger,
    goalFacts,
    project,
    repos,
    stepKey,
  };
}

/**
 * Executes a Claude Code or Antigravity CLI (`agy`) hook invocation against Relie's brain.
 * Always fails open with the engine's safe pass-through response.
 */
export function runBrainHook(db, { engine = 'claude', rawInput = {}, env = process.env } = {}) {
  const normalized = normalizeHookInput(engine, rawInput);
  try {
    const relieSessionId = String(env?.RELIE_SESSION_ID ?? '').trim() || null;
    const hookScope = resolveHookSessionScope(db, relieSessionId);
    const effectiveSessionId =
      (hookScope.session ? relieSessionId : null) || normalized.sessionId || relieSessionId || null;

    if (normalized.event === 'gate') {
      const gate = checkBrainGatesForTool(db, {
        sessionId: effectiveSessionId,
        toolName: normalized.toolName,
        input: normalized.toolInput,
        goal: hookScope.goal,
        loop: hookScope.loop,
        ledger: hookScope.ledger,
        goalFacts: hookScope.goalFacts,
      });
      return formatHookOutput(normalized.engine, 'gate', gate);
    }

    if (normalized.event === 'pre') {
      let prevReplyTail = '';
      let isCorrection = false;
      if (normalized.prompt) {
        const transcriptCtx = readLastTurnFromTranscript(normalized.transcriptPath);
        prevReplyTail = transcriptCtx.prevReplyTail;
        const captureRes = captureCorrectionIfNeeded(db, {
          sessionId: effectiveSessionId,
          prompt: normalized.prompt,
          prevPrompt: transcriptCtx.prevPrompt,
          prevReplyTail,
          goalId: hookScope.goal?.id ?? null,
          loopId: hookScope.loop?.templateId ?? hookScope.loop?.loopId ?? hookScope.loopTemplate?.id ?? null,
          stepKey: hookScope.stepKey,
          project: hookScope.project,
        });
        isCorrection = Boolean(captureRes?.signal?.isCorrection);
      }
      const assembled = assembleBrainForTurn(db, {
        sessionId: effectiveSessionId,
        prompt: normalized.prompt,
        prevReplyTail,
        isCorrection,
        goal: hookScope.goal,
        loop: hookScope.loop,
        loopTemplate: hookScope.loopTemplate,
        ledger: hookScope.ledger,
        project: hookScope.project,
        repos: hookScope.repos,
      });
      return formatHookOutput(normalized.engine, 'pre', { block: assembled.block });
    }

    return formatHookOutput(normalized.engine, 'post', {});
  } catch {
    // Fail open (returns `{ decision: 'allow' }` for agy gates, `{}` otherwise).
    return formatHookOutput(normalized.engine, normalized.event, { blocked: false, block: '' });
  }
}

function extractTranscriptText(msg) {
  if (!msg) return '';
  const content = msg?.message?.content ?? msg?.content ?? msg?.text ?? '';
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join(' ')
      .trim();
  }
  return '';
}

/**
 * Reads the tail of a Claude Code / agy JSONL transcript (up to 64KB, fail-open)
 * to recover the last assistant reply and prior user prompt for hook-mode correction cases.
 */
export function readLastTurnFromTranscript(transcriptPath, maxBytes = 65536) {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return { prevPrompt: '', prevReplyTail: '' };
  }
  let fd = null;
  try {
    fd = openSync(transcriptPath, 'r');
    const size = fstatSync(fd).size;
    if (size <= 0) return { prevPrompt: '', prevReplyTail: '' };
    const readLen = Math.min(size, maxBytes);
    const buf = Buffer.alloc(readLen);
    readSync(fd, buf, 0, readLen, size - readLen);
    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
    let prevReplyTail = '';
    let prevPrompt = '';
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let entry;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      const role = String(entry?.type ?? entry?.role ?? entry?.message?.role ?? '').toLowerCase();
      const text = extractTranscriptText(entry);
      if (!text) continue;
      if (!prevReplyTail && (role === 'assistant' || role === 'model')) {
        prevReplyTail = text.slice(-500);
      } else if (prevReplyTail && !prevPrompt && role === 'user') {
        prevPrompt = text.slice(0, 400);
        break;
      }
    }
    return { prevPrompt, prevReplyTail };
  } catch {
    return { prevPrompt: '', prevReplyTail: '' };
  } finally {
    if (fd != null) {
      try { closeSync(fd); } catch {}
    }
  }
}

function extractCodexOneShotText(rawStdout) {
  const lines = String(rawStdout ?? '').split(/\r?\n/);
  let finalAnswer = '';
  let fallbackText = '';
  let sawJson = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const event = JSON.parse(trimmed);
      if (event && typeof event === 'object') {
        sawJson = true;
        if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
          if (event.item.phase === 'commentary') {
            fallbackText = event.item.text;
          } else {
            finalAnswer = event.item.text;
          }
        }
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }
  if (finalAnswer) return finalAnswer;
  if (fallbackText) return fallbackText;
  return sawJson ? '' : String(rawStdout ?? '');
}

function runCliOneShot(engine, prompt, { cwd = process.cwd(), timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const eng = normalizeHookEngine(engine);
    const env = { ...process.env };
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE_ENTRYPOINT;
    let cmd;
    let args;
    if (eng === 'agy') {
      cmd = process.env.RELIE_AGY_BIN || 'agy';
      args = ['-p', String(prompt), '--output-format', 'text'];
      env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    } else if (eng === 'codex') {
      cmd = resolveCodexBin(env);
      args = [
        'exec',
        '--json',
        '--ephemeral',
        '--skip-git-repo-check',
        '-s',
        'read-only',
        '-c',
        'approval_policy="never"',
        '-',
      ];
    } else {
      cmd = process.env.RELIE_CLAUDE_BIN || 'claude';
      // Pipe the prompt over stdin for Claude so Windows never mangles multi-line prompts or quotes,
      // and keep shell: false (matching runner.mjs and EDR guardrails).
      args = ['-p', '--output-format', 'text'];
    }
    const child = spawn(cmd, args, {
      cwd,
      shell: false,
      windowsHide: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });
    if (eng === 'agy') {
      child.stdin?.end?.();
    } else {
      child.stdin?.end?.(String(prompt));
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error(`Distill timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout?.on('data', (d) => { stdout += String(d); });
    child.stderr?.on('data', (d) => { stderr += String(d); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const output = eng === 'codex' ? extractCodexOneShotText(stdout) : stdout;
      if (code !== 0 && !output.trim()) {
        reject(new Error(stderr.trim() || `${cmd} exited with code ${code}`));
        return;
      }
      resolve(output);
    });
  });
}

/**
 * Automatically reads pending `brain_cases`, runs distillation via Claude or `agy` CLI
 * (no separate API key), updates/improves matching rules or creates new ones, and marks
 * processed cases as `distilled`.
 */
export async function runAutoDistill(
  db,
  {
    engine = 'claude',
    autoApprove = false,
    cwd = process.cwd(),
    runModel = null,
    limit = 40,
    goalId = null,
    sessionId = null,
    priorItemIds = [],
  } = {},
) {
  ensureCollapsedOnce(db);
  const cases = listBrainCases(db, { status: 'inbox', goalId, sessionId, limit });
  if (cases.length === 0) {
    return { ok: true, engine, autoApprove, distilledCases: 0, created: [], updated: [], message: 'No inbox cases to distill.' };
  }

  const existingItems = listBrainItems(db, { status: 'approved', limit: 200 });
  const prompt = buildDistillPrompt(cases, existingItems, {
    goalTitles: loadGoalTitles(db, cases),
    priorItemIds,
  });
  const rawOutput =
    typeof runModel === 'function'
      ? await runModel(prompt, { engine, cases, existingItems })
      : await runCliOneShot(engine, prompt, { cwd, timeoutMs: 280_000 });

  const candidates = parseDistillResponse(rawOutput);
  const created = [];
  const updated = [];
  const retired = [];
  const nextStatus = autoApprove ? 'approved' : 'inbox';
  const validCaseIds = new Set(cases.map((c) => Number(c.id)));
  const caseById = new Map(cases.map((c) => [Number(c.id), c]));
  const caseToItemId = new Map();
  let alwaysBudget = MAX_ALWAYS_PER_DISTILL;

  for (const cand of candidates) {
    const matchedCaseIds = (Array.isArray(cand.caseIds) ? cand.caseIds : []).filter((cid) =>
      validCaseIds.has(Number(cid)),
    );
    const evidenceDelta = Math.max(1, matchedCaseIds.length);
    const scope = resolveDistillScope(cand, matchedCaseIds.map((cid) => caseById.get(Number(cid))).filter(Boolean));
    // Only a few always-on principles per run, so the per-session brain budget stays small.
    if (cand.triggers?.always === true) {
      if (scope.goalId == null && scope.project == null && alwaysBudget > 0) {
        alwaysBudget -= 1;
      } else {
        cand.triggers = { ...cand.triggers, always: false };
      }
    }

    let target = cand.updateId != null ? getBrainItem(db, cand.updateId) : null;
    // Never let a goal decision overwrite a global principle, or vice versa.
    if (target && (target.goalId ?? null) !== (scope.goalId ?? null)) target = null;
    if (!target) {
      // Dedup: same title, or a near-identical rule in the same scope, improves that rule instead of adding another.
      target =
        existingItems.find((e) => e.title.trim().toLowerCase() === cand.title.trim().toLowerCase()) ??
        findSimilarItem(cand, existingItems, scope) ??
        null;
    }

    let savedItem = null;
    if (target && autoApprove) {
      const mergedKeywords = Array.from(
        new Set([
          ...(Array.isArray(target.triggers?.keywords) ? target.triggers.keywords : []),
          ...(Array.isArray(cand.triggers?.keywords) ? cand.triggers.keywords : []),
        ]),
      );
      const mergedTriggers = {
        ...(target.triggers ?? {}),
        ...(cand.triggers ?? {}),
        ...(mergedKeywords.length > 0 ? { keywords: mergedKeywords } : {}),
      };
      savedItem = updateBrainItem(db, target.id, {
        // The distiller is told to generalize when it updates, so take its (more general) title too.
        title: cand.title || target.title,
        body: cand.body || target.body,
        applies: cand.applies || target.applies,
        doesNotApply: cand.doesNotApply || target.doesNotApply,
        triggers: mergedTriggers,
        evidenceCount: (target.evidenceCount ?? 1) + evidenceDelta,
        status: 'approved',
      });
      if (savedItem) updated.push(savedItem);
    } else {
      // When autoApprove is false, never overwrite an approved rule silently — save as an inbox draft.
      const triggers = { ...(cand.triggers ?? {}) };
      if (target) triggers.supersedesItemId = target.id;
      if (cand.supersedes.length > 0) triggers.supersedesItemIds = cand.supersedes;
      if (cand.rootCause) triggers.rootCause = cand.rootCause;
      savedItem = addBrainItem(db, {
        kind: cand.kind,
        title: cand.title,
        body: cand.body,
        applies: cand.applies,
        doesNotApply: cand.doesNotApply,
        triggers,
        goalId: scope.goalId,
        project: scope.project,
        repo: cand.repo,
        stepKey: cand.stepKey,
        // A scope the distiller asked for but we could not resolve is never auto-approved.
        status: scope.unresolved ? 'inbox' : nextStatus,
        evidenceCount: evidenceDelta,
        sourceKind: 'distill',
      });
      created.push(savedItem);
    }

    // Retire topic-bound items the new principle subsumes, but only when it went live (autoApprove).
    if (autoApprove && savedItem?.status === 'approved') {
      for (const oldId of cand.supersedes) {
        if (oldId === savedItem.id) continue;
        const old = getBrainItem(db, oldId);
        if (!old || old.status !== 'approved' || old.kind === 'check') continue;
        const r = retireBrainItem(db, oldId, `superseded by B#${savedItem.id} (distill)`);
        if (r) retired.push(r);
      }
    }

    if (savedItem?.id != null) {
      for (const cid of matchedCaseIds) {
        if (!caseToItemId.has(cid)) caseToItemId.set(cid, savedItem.id);
      }
    }
  }

  const fallbackItemId = created[0]?.id ?? updated[0]?.id ?? null;
  for (const c of cases) {
    const linkedItemId = caseToItemId.get(Number(c.id)) ?? fallbackItemId;
    updateBrainCaseStatus(db, c.id, 'distilled', linkedItemId);
  }

  return {
    ok: true,
    engine,
    autoApprove,
    distilledCases: cases.length,
    created,
    updated,
    retired,
  };
}

const MAX_ALWAYS_PER_DISTILL = 2;
export const DEDUP_SIMILARITY = 0.6;

function itemLemmas(item) {
  return new Set(tokenizeText(`${item.title ?? ''} ${item.body ?? ''}`).lemmas);
}

/** Lemma overlap of title+body (0..1, relative to the smaller set). */
export function brainItemSimilarity(a, b) {
  const la = itemLemmas(a);
  const lb = itemLemmas(b);
  if (la.size === 0 || lb.size === 0) return 0;
  let hits = 0;
  for (const l of la) if (lb.has(l)) hits += 1;
  return hits / Math.min(la.size, lb.size);
}

function findSimilarItem(cand, items, scope) {
  let best = null;
  let bestScore = 0;
  for (const e of items) {
    if (e.kind === 'check') continue;
    if ((e.goalId ?? null) !== (scope.goalId ?? null)) continue;
    const sim = brainItemSimilarity(cand, e);
    if (sim >= DEDUP_SIMILARITY && sim > bestScore) {
      best = e;
      bestScore = sim;
    }
  }
  return best;
}

/**
 * Re-learns from past pushbacks with the current detector and distiller, without duplicating:
 *  1. rescans the target sessions' turns and logs pushbacks no case exists for yet;
 *  2. reopens already-distilled cases in scope (dismissed ones stay dismissed);
 *  3. distills only those cases, telling the model which rules came from them before so it
 *     improves or supersedes them instead of adding parallel copies.
 */
export async function redistill(db, { goalId = null, sessionId = null, all = false, ...distillOpts } = {}) {
  if (goalId == null && !sessionId && !all) {
    throw new Error('redistill needs a goal, a session, or all');
  }
  ensureBrainSchema(db);
  const sessions = listTargetSessions(db, { goalId, sessionId, all });
  let scanned = 0;
  const logged = [];
  for (const s of sessions) {
    const turns = db
      .prepare('SELECT id, role, text FROM turns WHERE session_id = ?1 ORDER BY id')
      .all(s.id);
    const res = rescanSessionCorrections(db, { sessionId: s.id, turns, goalId: s.goalId, project: s.project });
    scanned += res.scanned;
    logged.push(...res.logged);
  }

  const scopeFilter = all ? {} : { goalId, sessionId };
  const previous = listBrainCases(db, { status: 'distilled', ...scopeFilter, limit: 5000 });
  const priorItemIds = [...new Set(previous.map((c) => c.promotedItemId).filter((v) => v != null))];
  for (const c of previous) updateBrainCaseStatus(db, c.id, 'inbox');

  const result = await runAutoDistill(db, {
    ...distillOpts,
    ...scopeFilter,
    priorItemIds,
    limit: Math.max(40, logged.length + previous.length),
  });
  return {
    ...result,
    sessionsScanned: sessions.length,
    turnsScanned: scanned,
    newCases: logged,
    reopenedCases: previous.length,
    priorItemIds,
  };
}

function listTargetSessions(db, { goalId, sessionId, all }) {
  try {
    if (sessionId) {
      return db.prepare('SELECT id, goal_id AS goalId, project FROM sessions WHERE id = ?1').all(sessionId);
    }
    if (goalId != null) {
      return db
        .prepare('SELECT id, goal_id AS goalId, project FROM sessions WHERE goal_id = ?1 ORDER BY created_at')
        .all(Number(goalId));
    }
    if (all) {
      // Only sessions that already produced a case; a full-history scan is opt-in per goal/session.
      return db
        .prepare('SELECT DISTINCT s.id, s.goal_id AS goalId, s.project FROM sessions s JOIN brain_cases c ON c.session_id = s.id')
        .all();
    }
  } catch {
    // sessions table missing in minimal DBs
  }
  return [];
}

function loadGoalTitles(db, cases) {
  const ids = [...new Set(cases.map((c) => c.goalId).filter((v) => v != null))];
  const out = {};
  if (ids.length === 0) return out;
  try {
    const stmt = db.prepare('SELECT id, title FROM goals WHERE id = ?1');
    for (const id of ids) {
      const row = stmt.get(id);
      if (row?.title) out[id] = row.title;
    }
  } catch {
    // goals table may not exist in minimal DBs; titles are optional context.
  }
  return out;
}

/**
 * Decides where a distilled entry lives. Global principles are stripped of goal/project;
 * goal entries must resolve to a goal one of their own cases came from.
 */
export function resolveDistillScope(cand, supportingCases = []) {
  const caseGoalIds = [...new Set(supportingCases.map((c) => c.goalId).filter((v) => v != null))];
  const caseProjects = [...new Set(supportingCases.map((c) => c.project).filter(Boolean))];
  const scope = cand.scope ?? (cand.project ? 'project' : 'global');

  if (scope === 'goal') {
    const goalId =
      cand.goalId != null && caseGoalIds.includes(cand.goalId)
        ? cand.goalId
        : caseGoalIds.length === 1
          ? caseGoalIds[0]
          : null;
    if (goalId != null) return { goalId, project: null, unresolved: false };
    return { goalId: null, project: cand.project ?? caseProjects[0] ?? null, unresolved: true };
  }
  if (scope === 'project') {
    const project = cand.project ?? (caseProjects.length === 1 ? caseProjects[0] : null);
    return { goalId: null, project, unresolved: project == null };
  }
  return { goalId: null, project: null, unresolved: false };
}

/**
 * Re-runs correction detection over a session's stored turns and logs pushbacks that were
 * never captured (e.g. missed by an older detector). Skips turns that already have a case.
 */
export function rescanSessionCorrections(db, { sessionId, turns = [], goalId = null, project = null } = {}) {
  ensureBrainSchema(db);
  const existing = listBrainCases(db, { status: 'all', sessionId, limit: 5000 });
  const seenTurnIds = new Set(existing.map((c) => c.turnN1Id).filter((v) => v != null));
  const seenTexts = new Set(existing.map((c) => String(c.correctionText ?? '').slice(0, 300)));
  const logged = [];
  let prevUser = null;
  let prevAssistant = null;
  for (const t of turns) {
    if (t.role === 'assistant') {
      prevAssistant = t;
      continue;
    }
    if (t.role !== 'user') continue;
    if (prevAssistant) {
      const text = String(t.text ?? '');
      const intentText = extractUserIntent(text);
      const dup =
        seenTurnIds.has(Number(t.id)) ||
        seenTexts.has(text.trim().slice(0, 300)) ||
        (Boolean(intentText) && seenTexts.has(intentText.trim().slice(0, 300)));
      if (!dup) {
        const signal = detectCorrectionSignal({
          prompt: intentText,
          prevReplyTail: String(prevAssistant.text ?? '').slice(-800),
        });
        if (signal.isCorrection) {
          logged.push(
            addBrainCase(db, {
              sessionId,
              goalId,
              project,
              turnNId: prevAssistant.id,
              turnN1Id: t.id,
              signalSource: 'wink_heuristic_rescan',
              signalScore: signal.score,
              category: signal.category,
              reasons: signal.reasons,
              promptNExcerpt: String(prevUser?.text ?? '').slice(0, 600),
              replyNExcerpt: String(prevAssistant.text ?? '').slice(-800),
              correctionText: intentText || text,
            }),
          );
        }
      }
    }
    prevUser = t;
    prevAssistant = null;
  }
  return { scanned: turns.length, logged };
}
