/**
 * Swappable brain detector behind `decide(context, candidates, opts) -> { items, overflow, confidence, stats }`.
 *
 * Pass 1: deterministic scope / check / always / keyword / path triggers (<1ms).
 * Pass 2: wink-nlp lemma overlap + SQLite FTS5 BM25 scores + `does_not_apply` penalty (<5ms).
 * Priority: applicable approved checks (`kind === 'check'`, unless `triggers.inject === false`)
 *   receive priority ahead of `always` rules and semantic/keyword matches in their budget bucket.
 * Ranking: relevance * log2(2 + evidenceCount) * recencyDecay(updatedAt).
 * Session dedup: skips entries already injected in this session unless `triggers.repeat === true`
 *   or an eligible entry (global check, `always` rule, or matching goal/loop/step rule/check)
 *   refreshes on a correction or every fifth turn (`DEFAULT_REFRESH_EVERY = 5`).
 * Overflow: exposes per-item overflow reasons (`token_budget`, `scoped_token_budget`, `max_triggered`).
 * Fail-open: any unexpected error returns `{ items: [], overflow: [], confidence: 0 }`.
 */
import { estimateTokens, tokenizeText } from './nlp.mjs';

export const DEFAULT_BRAIN_TOKEN_BUDGET = 600;
export const DEFAULT_SCOPED_TOKEN_BUDGET = 1500;
export const DEFAULT_MAX_TRIGGERED = 4;
export const DEFAULT_REFRESH_EVERY = 5;

const APPROVED_STATUSES = new Set(['active', 'approved']);
const REFRESHABLE_SCOPED_KINDS = new Set(['rule', 'check']);
const REFRESHABLE_ALWAYS_KINDS = new Set(['rule', 'gotcha', 'pitfall', 'lesson', 'check']);

function isRefreshableEntry(entry, normalizedKind, triggers, scope) {
  if (
    REFRESHABLE_SCOPED_KINDS.has(normalizedKind) &&
    Boolean(entry.stepKey || entry.goalId != null || entry.loopId != null)
  ) {
    return true;
  }
  if (normalizedKind === 'check' && scope.tier === 'global') {
    return true;
  }
  if (triggers.always === true && REFRESHABLE_ALWAYS_KINDS.has(normalizedKind)) {
    return true;
  }
  return false;
}

export function isApprovedStatus(status) {
  return APPROVED_STATUSES.has(String(status ?? '').trim().toLowerCase());
}

export function parseTriggers(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function recencyDecay(updatedAt, nowMs) {
  if (!updatedAt) return 0.85;
  const ts = Date.parse(updatedAt);
  if (!Number.isFinite(ts)) return 0.85;
  const ageDays = Math.max(0, (nowMs - ts) / 86_400_000);
  // Half-life ~90 days, floor at 0.55 so durable rules never vanish.
  return Math.max(0.55, Math.pow(0.5, ageDays / 90));
}

function jaccardOverlap(lemmasA, lemmasB) {
  if (!lemmasA.length || !lemmasB.length) return 0;
  const setA = new Set(lemmasA);
  let hits = 0;
  const seenB = new Set();
  for (const l of lemmasB) {
    if (seenB.has(l)) continue;
    seenB.add(l);
    if (setA.has(l)) hits += 1;
  }
  return hits / Math.max(1, Math.min(setA.size, seenB.size));
}

function scopeMatches(entry, ctx) {
  // Enforce strict constraints first: if an entry is pinned to a step, goal, loop, repo, or project,
  // it must NOT leak into a different scope.
  if (entry.stepKey) {
    if (!ctx.stepKey || entry.stepKey !== ctx.stepKey) {
      return { matched: false, tier: 'other', bonus: 0, reason: null };
    }
  }
  if (entry.goalId != null) {
    if (ctx.goalId == null || Number(entry.goalId) !== Number(ctx.goalId)) {
      return { matched: false, tier: 'other', bonus: 0, reason: null };
    }
  }
  if (entry.loopId != null) {
    if (ctx.loopId == null || Number(entry.loopId) !== Number(ctx.loopId)) {
      return { matched: false, tier: 'other', bonus: 0, reason: null };
    }
  }
  const repoSet = new Set(
    [ctx.repo, ...(Array.isArray(ctx.repos) ? ctx.repos : [])]
      .map((r) => (typeof r === 'string' ? r.trim().toLowerCase() : ''))
      .filter(Boolean),
  );
  if (entry.repo) {
    if (!repoSet.has(entry.repo.trim().toLowerCase())) {
      return { matched: false, tier: 'other', bonus: 0, reason: null };
    }
  }
  if (entry.project) {
    if (!ctx.project || entry.project.trim().toLowerCase() !== String(ctx.project).trim().toLowerCase()) {
      return { matched: false, tier: 'other', bonus: 0, reason: null };
    }
  }

  if (entry.stepKey) return { matched: true, tier: 'scoped', scopeRank: 0, bonus: 0.65, reason: 'scope:step' };
  if (entry.goalId != null) return { matched: true, tier: 'scoped', scopeRank: 1, bonus: 0.6, reason: 'scope:goal' };
  if (entry.loopId != null) return { matched: true, tier: 'scoped', scopeRank: 2, bonus: 0.5, reason: 'scope:loop' };
  if (entry.repo) return { matched: true, tier: 'scoped', scopeRank: 3, bonus: 0.45, reason: 'scope:repo' };
  if (entry.project) return { matched: true, tier: 'scoped', scopeRank: 4, bonus: 0.35, reason: 'scope:project' };
  return { matched: true, tier: 'global', scopeRank: 5, bonus: 0.15, reason: 'scope:global' };
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchDeterministicTriggers(triggers, promptText) {
  const reasons = [];
  let score = 0;

  if (triggers.always === true) {
    return { core: true, score: 1.0, reasons: ['trigger:always'] };
  }

  if (Array.isArray(triggers.keywords) && triggers.keywords.length > 0) {
    for (const kw of triggers.keywords) {
      const k = String(kw ?? '').trim().toLowerCase();
      if (!k) continue;
      const re = new RegExp(`\\b${escapeRegex(k)}\\b`, 'i');
      if (re.test(promptText)) {
        score = Math.max(score, 0.75);
        reasons.push(`keyword:${k}`);
      }
    }
  }

  if (Array.isArray(triggers.pathGlobs) && triggers.pathGlobs.length > 0) {
    const lower = promptText.toLowerCase();
    for (const g of triggers.pathGlobs) {
      const fragment = String(g ?? '').replace(/[*?]/g, '').trim().toLowerCase();
      if (fragment && lower.includes(fragment)) {
        score = Math.max(score, 0.7);
        reasons.push(`path:${fragment}`);
      }
    }
  }

  return { core: false, score, reasons };
}

/**
 * Evaluates candidate approved brain entries against turn context and returns
 * ranked, deduplicated, token-budgeted items to inject.
 *
 * @param {object} context
 * @param {Array<object>} candidates
 * @param {{ ftsScores?: Map<number, number>, scorer?: Function, nowMs?: number }} [opts]
 */
export function decide(context = {}, candidates = [], opts = {}) {
  try {
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return {
        items: [],
        overflow: [],
        confidence: 0,
        stats: {
          evaluated: 0,
          selected: 0,
          skippedDedup: 0,
          refreshed: 0,
          overflowed: 0,
          overflow: [],
          overflowReasons: {},
          usedTokens: 0,
          usedScopedTokens: 0,
          budgetTokens: context.tokenBudget ?? DEFAULT_BRAIN_TOKEN_BUDGET,
          scopedBudgetTokens: context.scopedTokenBudget ?? DEFAULT_SCOPED_TOKEN_BUDGET,
        },
      };
    }

    // Allow custom swappable detector override.
    if (typeof opts.scorer === 'function') {
      return opts.scorer(context, candidates, opts);
    }

    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const tokenBudget =
      Number.isFinite(context.tokenBudget) && context.tokenBudget > 0
        ? context.tokenBudget
        : DEFAULT_BRAIN_TOKEN_BUDGET;
    const scopedTokenBudget =
      Number.isFinite(context.scopedTokenBudget) && context.scopedTokenBudget > 0
        ? context.scopedTokenBudget
        : DEFAULT_SCOPED_TOKEN_BUDGET;
    const maxTriggered =
      Number.isFinite(context.maxTriggered) && context.maxTriggered >= 0
        ? Math.floor(context.maxTriggered)
        : DEFAULT_MAX_TRIGGERED;

    const isCorrection = context.isCorrection === true;
    const turnNumber =
      Number.isFinite(context.turnNumber) && context.turnNumber > 0
        ? Math.floor(context.turnNumber)
        : 0;
    const refreshEvery =
      context.refreshEvery === false
        ? 0
        : Number.isFinite(context.refreshEvery) && context.refreshEvery >= 0
          ? Math.floor(context.refreshEvery)
          : DEFAULT_REFRESH_EVERY;
    const isCadenceRefresh = turnNumber > 0 && refreshEvery > 0 && turnNumber % refreshEvery === 0;
    const shouldRefresh = isCorrection || isCadenceRefresh;

    const alreadyInjected = new Set(
      Array.isArray(context.alreadyInjectedIds)
        ? context.alreadyInjectedIds.map((id) => Number(id))
        : context.alreadyInjectedIds instanceof Set
          ? [...context.alreadyInjectedIds].map((id) => Number(id))
          : [],
    );

    // Only the user's prompt drives matching: the agent's previous reply must never trigger rules.
    const promptText = String(context.prompt ?? '').trim();
    const queryTok = tokenizeText(promptText);
    const ftsScores = opts.ftsScores instanceof Map ? opts.ftsScores : new Map();

    const checkItems = [];
    const coreItems = [];
    const scopedItems = [];
    const triggeredItems = [];
    const refreshedIds = new Set();
    let skippedDedup = 0;

    for (const raw of candidates) {
      if (!raw || !isApprovedStatus(raw.status)) continue;
      // Approved checks are injected by default unless explicitly opted out via `triggers.inject === false`.
      const triggers = parseTriggers(raw.triggers ?? raw.triggersJson ?? raw.triggers_json);
      const kind = String(raw.kind ?? 'rule').trim().toLowerCase();
      const isCheck = kind === 'check';
      if (isCheck && triggers.inject === false) continue;

      const scope = scopeMatches(raw, context);
      if (!scope.matched) continue;

      const id = Number(raw.id);
      const wasPreviouslyInjected = alreadyInjected.has(id);
      const canRefresh = shouldRefresh && isRefreshableEntry(raw, kind, triggers, scope);
      if (wasPreviouslyInjected && triggers.repeat !== true && !canRefresh) {
        skippedDedup += 1;
        continue;
      }
      const isRefreshed = wasPreviouslyInjected && triggers.repeat !== true && canRefresh;
      if (isRefreshed) refreshedIds.add(id);

      const det = matchDeterministicTriggers(triggers, promptText);
      const hasPromptFilter =
        (Array.isArray(triggers.keywords) && triggers.keywords.length > 0) ||
        (Array.isArray(triggers.pathGlobs) && triggers.pathGlobs.length > 0);
      const checkAppliesByDefault = isCheck && (!hasPromptFilter || det.core || isRefreshed);

      const reasons = [...det.reasons];
      if (isCheck) reasons.unshift('check:approved');
      if (scope.reason) reasons.push(scope.reason);
      if (isRefreshed) {
        if (isCorrection) reasons.push('refresh:correction');
        if (isCadenceRefresh) reasons.push('refresh:cadence');
      }

      const appliesText = [raw.applies ?? '', raw.title ?? '', raw.body ?? ''].filter(Boolean).join(' ');
      const appliesTok = tokenizeText(appliesText);
      const overlap = jaccardOverlap(queryTok.lemmas, appliesTok.lemmas);

      const ftsNorm = ftsScores.has(id) ? Math.min(1, Math.max(0, Number(ftsScores.get(id)))) : 0;
      if (ftsNorm > 0) reasons.push(`fts:${ftsNorm.toFixed(2)}`);
      if (overlap >= 0.25) reasons.push(`nlp:${overlap.toFixed(2)}`);

      // Negative example penalty (`does_not_apply`).
      let negativePenalty = 0;
      if (raw.doesNotApply || raw.does_not_apply) {
        const negTok = tokenizeText(raw.doesNotApply ?? raw.does_not_apply);
        const negOverlap = jaccardOverlap(queryTok.lemmas, negTok.lemmas);
        if (!det.core && negOverlap >= 0.5) continue;
        if (negOverlap >= 0.4) {
          negativePenalty = negOverlap * 0.6;
          reasons.push(`neg_penalty:${negOverlap.toFixed(2)}`);
        }
      }

      const semanticScore = Math.max(ftsNorm * 0.85, overlap * 0.8);
      const effectiveDetScore =
        isCheck && (checkAppliesByDefault || det.score > 0) ? Math.max(det.score, 0.85) : det.score;
      const rawRelevance = Math.max(
        0,
        Math.max(effectiveDetScore, semanticScore) + (det.core ? 0 : scope.bonus * 0.35) - negativePenalty,
      );

      const evidenceCount = Math.max(1, Number(raw.evidenceCount ?? raw.evidence_count ?? 1));
      const evidenceFactor = Math.log2(2 + evidenceCount);
      const decay = recencyDecay(raw.updatedAt ?? raw.updated_at, nowMs);
      const finalScore = Number((rawRelevance * evidenceFactor * decay).toFixed(4));

      const tokenEst =
        Number(raw.tokenEst ?? raw.token_est) > 0
          ? Number(raw.tokenEst ?? raw.token_est)
          : estimateTokens(`${raw.title ?? ''}: ${raw.body ?? ''}`) + 10;

      const scored = {
        ...raw,
        id,
        kind,
        isCheck,
        triggers,
        score: finalScore,
        relevance: Number(rawRelevance.toFixed(4)),
        triggerReason: reasons.join(', ') || 'matched',
        tokenEst,
        scopeRank: scope.scopeRank,
      };

      if (isCheck) {
        const checkMatchesPrompt = checkAppliesByDefault || det.score > 0 || semanticScore >= 0.22;
        if (!checkMatchesPrompt) continue;
        if (scope.tier === 'scoped') {
          if (negativePenalty < 0.35) {
            scopedItems.push(scored);
          }
        } else if (det.core || negativePenalty < 0.35) {
          checkItems.push(scored);
        }
      } else if (det.core) {
        coreItems.push(scored);
      } else if (scope.tier === 'scoped' && (raw.stepKey || raw.goalId != null || raw.loopId != null || raw.repo)) {
        // Active goal/loop/step/repo items qualify even on short follow-up prompts, as long as not strongly penalized.
        if (negativePenalty < 0.35) {
          scopedItems.push(scored);
        }
      } else if (det.score > 0 || semanticScore >= 0.22) {
        if (rawRelevance >= 0.2) {
          triggeredItems.push(scored);
        }
      }
    }

    const byScoreDesc = (a, b) => b.score - a.score || a.id - b.id;
    const byCheckThenScopeThenScore = (a, b) =>
      Number(b.isCheck) - Number(a.isCheck) ||
      a.scopeRank - b.scopeRank ||
      b.score - a.score ||
      a.id - b.id;
    checkItems.sort(byScoreDesc);
    coreItems.sort(byScoreDesc);
    scopedItems.sort(byCheckThenScopeThenScore);
    triggeredItems.sort(byScoreDesc);

    const selected = [];
    const overflow = [];
    const overflowReasons = {};
    const used = { coreAndTriggered: 0, scoped: 0 };
    const seen = new Set();

    const recordOverflow = (item, bucket, reason, detail) => {
      overflow.push({
        id: item.id,
        kind: item.kind,
        title: item.title ?? '',
        score: item.score,
        tokenEst: item.tokenEst,
        bucket,
        reason,
        detail,
      });
      overflowReasons[reason] = (overflowReasons[reason] ?? 0) + 1;
    };

    const tryAdd = (item, budget, usageKey, bucketLabel, overflowReason) => {
      if (seen.has(item.id)) return false;
      if (used[usageKey] + item.tokenEst > budget) {
        const budgetLabel = overflowReason === 'scoped_token_budget' ? 'scopedTokenBudget' : 'tokenBudget';
        recordOverflow(
          item,
          bucketLabel,
          overflowReason,
          `exceeds ${budgetLabel} (${used[usageKey]} + ${item.tokenEst} > ${budget})`,
        );
        return false;
      }
      seen.add(item.id);
      selected.push(item);
      used[usageKey] += item.tokenEst;
      return true;
    };

    for (const item of checkItems) {
      tryAdd(item, tokenBudget, 'coreAndTriggered', 'check', 'token_budget');
    }
    for (const item of coreItems) {
      tryAdd(item, tokenBudget, 'coreAndTriggered', 'core', 'token_budget');
    }
    for (const item of scopedItems) {
      tryAdd(item, scopedTokenBudget, 'scoped', 'scoped', 'scoped_token_budget');
    }
    let trigCount = 0;
    for (const item of triggeredItems) {
      if (seen.has(item.id)) continue;
      if (trigCount >= maxTriggered) {
        recordOverflow(
          item,
          'triggered',
          'max_triggered',
          `exceeds maxTriggered (${maxTriggered})`,
        );
        continue;
      }
      if (tryAdd(item, tokenBudget, 'coreAndTriggered', 'triggered', 'token_budget')) {
        trigCount += 1;
      }
    }

    const confidence =
      selected.length > 0
        ? Number(Math.min(1, selected.reduce((acc, i) => acc + i.relevance, 0) / selected.length).toFixed(3))
        : 0;

    return {
      items: selected,
      overflow,
      confidence,
      stats: {
        evaluated: candidates.length,
        selected: selected.length,
        skippedDedup,
        refreshed: selected.filter((i) => refreshedIds.has(i.id)).length,
        overflowed: overflow.length,
        overflow,
        overflowReasons,
        usedTokens: used.coreAndTriggered + used.scoped,
        usedScopedTokens: used.scoped,
        budgetTokens: tokenBudget,
        scopedBudgetTokens: scopedTokenBudget,
      },
    };
  } catch (err) {
    // Fail open: never block a turn on brain errors.
    return {
      items: [],
      overflow: [],
      confidence: 0,
      stats: {
        error: err?.message ?? String(err),
        overflowed: 0,
        overflow: [],
        overflowReasons: {},
      },
    };
  }
}
