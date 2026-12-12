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
import { evaluateBrainGates } from '../domain/brain/gates.mjs';
import { formatHookOutput, normalizeHookInput } from '../domain/brain/hooks.mjs';
import { detectCorrectionSignal } from '../domain/brain/nlp.mjs';
import {
  addBrainCase,
  collapseLegacyKnowledge,
  ensureBrainSchema,
  listBrainItems,
  listSessionInjectedIds,
  recordBrainInjections,
  recordTurnMetrics,
  searchBrainFts,
} from '../infra/db/brain.mjs';

function ensureCollapsedOnce(db) {
  ensureBrainSchema(db);
  const done = db.prepare("SELECT value FROM brain_meta WHERE key = 'legacy_collapsed_at'").get();
  if (!done) {
    collapseLegacyKnowledge(db, { dropLegacyContent: false });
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
    record = true,
  } = {},
) {
  try {
    ensureCollapsedOnce(db);
    const candidates = listBrainItems(db, { status: 'approved', limit: 500 });
    if (candidates.length === 0) {
      return { block: '', items: [], injectedIds: [], tokenEst: 0, confidence: 0 };
    }

    const tpl = loopTemplate || loop?.template || null;
    const stepKey = loop ? resolveLoopStepKey({ loop, template: tpl, ledger }) : null;
    const queryText = [prompt, prevReplyTail].filter(Boolean).join('\n');
    const ftsScores = searchBrainFts(db, queryText, 30);
    const alreadyInjectedIds = sessionId ? listSessionInjectedIds(db, sessionId) : [];

    const decision = decide(
      {
        prompt,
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
      },
      candidates,
      { ftsScores },
    );

    const { block, injectedIds, tokenEst } = assembleBrainBlock(decision.items);
    if (record && sessionId && decision.items.length > 0) {
      recordBrainInjections(db, { sessionId, items: decision.items });
    }

    return {
      block,
      items: decision.items,
      injectedIds,
      tokenEst,
      confidence: decision.confidence,
      stats: decision.stats,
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
  } = {},
) {
  try {
    const signal = detectCorrectionSignal({ prompt, prevReplyTail });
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
      correctionText: prompt,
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
  { toolName = '', input = {}, command = null, goal = null, loop = null, ledger = null, goalFacts = null } = {},
) {
  try {
    ensureCollapsedOnce(db);
    const checks = listBrainItems(db, { kind: 'check', status: 'approved', limit: 200 });
    if (checks.length === 0) {
      return { blocked: false, reason: null, entryId: null };
    }
    // Filter checks to global or matching active scope.
    const scoped = checks.filter((c) => {
      if (c.goalId != null && (!goal || Number(c.goalId) !== Number(goal.id))) return false;
      if (c.loopId != null && (!loop || Number(c.loopId) !== Number(loop.templateId ?? loop.loopId))) return false;
      if (c.project && goal?.project && c.project.toLowerCase() !== String(goal.project).toLowerCase()) return false;
      return true;
    });
    return evaluateBrainGates({
      entries: scoped,
      toolName,
      input,
      command,
      goal,
      ledger,
      goalFacts,
    });
  } catch {
    return { blocked: false, reason: null, entryId: null };
  }
}

/**
 * Executes a Claude Code or Antigravity CLI (`agy`) hook invocation against Relie's brain.
 * Always fails open with the engine's safe pass-through response.
 */
export function runBrainHook(db, { engine = 'claude', rawInput = {} } = {}) {
  const normalized = normalizeHookInput(engine, rawInput);
  try {
    if (normalized.event === 'gate') {
      const gate = checkBrainGatesForTool(db, {
        toolName: normalized.toolName,
        input: normalized.toolInput,
      });
      return formatHookOutput(normalized.engine, 'gate', gate);
    }

    if (normalized.event === 'pre') {
      if (normalized.prompt) {
        captureCorrectionIfNeeded(db, {
          sessionId: normalized.sessionId,
          prompt: normalized.prompt,
        });
      }
      const assembled = assembleBrainForTurn(db, {
        sessionId: normalized.sessionId,
        prompt: normalized.prompt,
      });
      return formatHookOutput(normalized.engine, 'pre', { block: assembled.block });
    }

    return formatHookOutput(normalized.engine, 'post', {});
  } catch {
    // Fail open (returns `{ decision: 'allow' }` for agy gates, `{}` otherwise).
    return formatHookOutput(normalized.engine, normalized.event, { blocked: false, block: '' });
  }
}
