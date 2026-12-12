/**
 * Domain rules for the goal loop coordinator: default hard stops, hard-stop matching,
 * coordinator prompt construction, and fail-safe `<loop-decision>` parsing.
 */

import { normalizeTemplateSteps } from './loop-ledger.mjs';
import { formatPlaybookBlock, selectForPrompt } from './playbook.mjs';

const CONSECUTIVE_FAILURE_EXPR_RE =
  /^consecutive[_\s-]*failures\s*(>=|>|=)\s*(\d+)$/i;

const DECISION_BLOCK_RE = /<loop-decision\b[^>]*>([\s\S]*?)<\/loop-decision>/gi;
const OUTCOME_BLOCK_RE = /<loop-outcome\b[^>]*>([\s\S]*?)<\/loop-outcome>/gi;

export const EFFECT_VOCABULARY = Object.freeze([
  'read',
  'write',
  'commit',
  'push',
  'merge',
  'promote',
  'deploy',
  'delete',
  'goal_close',
  'coursework_submit',
]);

const EFFECT_ALIASES = new Map([
  ['read', 'read'],
  ['read_only', 'read'],
  ['readonly', 'read'],
  ['inspect', 'read'],
  ['write', 'write'],
  ['edit', 'write'],
  ['commit', 'commit'],
  ['git_commit', 'commit'],
  ['push', 'push'],
  ['git_push', 'push'],
  ['merge', 'merge'],
  ['promote', 'promote'],
  ['promote_to_prod', 'promote'],
  ['prod_release', 'promote'],
  ['deploy', 'deploy'],
  ['delete', 'delete'],
  ['rm', 'delete'],
  ['goal_close', 'goal_close'],
  ['close_goal', 'goal_close'],
  ['coursework_submit', 'coursework_submit'],
  ['coursework_submit_post', 'coursework_submit'],
]);

const DEFAULT_STOP_EFFECTS = new Set([
  'merge',
  'promote',
  'deploy',
  'delete',
  'goal_close',
  'coursework_submit',
]);

const DEFAULT_STOP_OUTCOMES = new Set([
  'ticket_mismatch',
  'blocking_finding',
  'plan_deviation',
]);

export function normalizeEffectName(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/[\s/-]+/g, '_');
  if (!key) return null;
  if (EFFECT_ALIASES.has(key)) return EFFECT_ALIASES.get(key);
  if (key.startsWith('promote_')) return 'promote';
  return null;
}

export function normalizeEffectsList(raw) {
  if (raw == null) return null;
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : null;
  if (!list) return null;
  const out = [];
  for (const item of list) {
    const norm = normalizeEffectName(String(item ?? ''));
    if (norm && !out.includes(norm)) out.push(norm);
  }
  return out;
}

export function normalizeOutcomeName(raw) {
  if (typeof raw !== 'string') return null;
  const norm = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return norm || null;
}

/**
 * Normalizes a declared outcomes list (an array or comma-separated string) into canonical
 * outcome names, mirroring `normalizeEffectsList`. An empty array is preserved (not collapsed to
 * `null`) so a declared-but-empty `outcomes` still opts out of prose scanning.
 */
export function normalizeOutcomesList(raw) {
  if (raw == null) return null;
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : null;
  if (!list) return null;
  const out = [];
  for (const item of list) {
    const norm = normalizeOutcomeName(String(item ?? ''));
    if (norm && !out.includes(norm)) out.push(norm);
  }
  return out;
}

/**
 * Extracts reported `<loop-outcome>...</loop-outcome>` or `outcome: ...` tokens from step output.
 */
export function parseLoopOutcomes(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const outcomes = [];
  const add = (val) => {
    const norm = normalizeOutcomeName(val);
    if (norm && !outcomes.includes(norm)) outcomes.push(norm);
  };
  for (const match of text.matchAll(OUTCOME_BLOCK_RE)) {
    const inner = stripCodeFences(match[1]);
    if (!inner) continue;
    try {
      const parsed = JSON.parse(inner);
      if (typeof parsed === 'string') {
        add(parsed);
      } else if (parsed && typeof parsed === 'object') {
        if (typeof parsed.outcome === 'string') add(parsed.outcome);
        if (Array.isArray(parsed.outcomes)) {
          for (const item of parsed.outcomes) {
            if (typeof item === 'string') add(item);
          }
        }
      }
    } catch {
      add(inner);
    }
  }
  const lineMatch = /^\s*outcome:\s*([a-z0-9 _-]+)\s*$/im.exec(text);
  if (lineMatch) add(lineMatch[1]);
  return outcomes;
}

/**
 * Returns the first reported outcome that matches a blocking/custom stop condition, or `null`.
 */
export function matchesOutcomeStop(outcomes, customStops = []) {
  if (!Array.isArray(outcomes) || outcomes.length === 0) return null;
  const customNormalized = new Set();
  if (Array.isArray(customStops)) {
    for (const stop of customStops) {
      const str = typeof stop === 'string' ? stop : stop?.label ?? stop?.id ?? '';
      const norm = normalizeOutcomeName(str);
      if (norm && !normalizeEffectName(str)) customNormalized.add(norm);
    }
  }
  for (const outcome of outcomes) {
    const norm = normalizeOutcomeName(outcome);
    if (!norm) continue;
    if (DEFAULT_STOP_OUTCOMES.has(norm) || customNormalized.has(norm)) {
      return norm;
    }
  }
  return null;
}

export const VALID_DECISION_ACTIONS = Object.freeze([
  'continue',
  'pause',
  'stop',
  'done',
  'retry',
  'escalate',
]);

const VALID_ACTION_SET = new Set(VALID_DECISION_ACTIONS);

/**
 * Default hard stops that always require halting autonomous execution for human review.
 */
export const DEFAULT_HARD_STOPS = Object.freeze([
  Object.freeze({
    id: 'merge',
    label: 'merge',
    description: 'Merging branches or pull requests',
    patterns: Object.freeze([/\bmerg(?:e|ed|es|ing)\b/i]),
  }),
  Object.freeze({
    id: 'prod_release',
    label: 'prod release',
    description: 'Releasing or deploying to production',
    patterns: Object.freeze([
      /\bprod(?:uction)?[\s_-]+(?:release|deploy(?:ment)?|push|rollout)\b/i,
      /\b(?:release|deploy|push|ship)\s+(?:to\s+)?prod(?:uction)?\b/i,
    ]),
  }),
  Object.freeze({
    id: 'coursework_submit_post',
    label: 'coursework submit/post',
    description: 'Submitting or posting coursework, assignments, or grades',
    patterns: Object.freeze([
      /\bcoursework[\s_-]+(?:submit|post)\b/i,
      /\bcoursework\b.*\b(?:submit|post|turn\s*in|upload)\b/i,
      /\b(?:submit|post|turn\s*in)\b.*\b(?:coursework|assignment|homework|lab|quiz|exam)\b/i,
    ]),
  }),
  Object.freeze({
    id: 'delete',
    label: 'delete',
    description: 'Deleting files, branches, records, or resources',
    patterns: Object.freeze([/\bdelet(?:e|ed|es|ing|ion)\b/i]),
  }),
  Object.freeze({
    id: 'goal_close',
    label: 'goal close',
    description: 'Closing, completing, or dropping a goal',
    patterns: Object.freeze([
      /\bgoal[\s_-]+clos(?:e|ed|ing)\b/i,
      /\bclos(?:e|ed|ing)\s+(?:the\s+)?goal\b/i,
      /\bmark\s+goal\s+(?:done|closed|dropped)\b/i,
    ]),
  }),
  Object.freeze({
    id: 'consecutive_failures_2',
    label: '2 consecutive failures',
    description: 'Two or more consecutive loop failures',
    patterns: Object.freeze([
      /\b[2-9]\d*\s+consecutive\s+failures?\b/i,
      /\bconsecutive[\s_-]+failures?\s*(?:>=|:|=)\s*[2-9]\d*\b/i,
      /\b(?:two|2)\s+failures?\s+in\s+a\s+row\b/i,
    ]),
    minConsecutiveFailures: 2,
  }),
]);

function extractActionDetails(action) {
  if (typeof action === 'string') {
    return {
      text: action.trim(),
      consecutiveFailures: null,
    };
  }
  if (!action || typeof action !== 'object') {
    return { text: '', consecutiveFailures: null };
  }

  const textParts = [
    action.action,
    action.type,
    action.kind,
    action.label,
    action.command,
    action.summary,
    action.description,
    action.reason,
    action.nextPrompt,
    action.text,
  ]
    .filter((v) => typeof v === 'string' && v.trim())
    .map((v) => v.trim());

  const failuresRaw = action.consecutiveFailures ?? action.consecutive_failures;
  const consecutiveFailures =
    typeof failuresRaw === 'number' && Number.isFinite(failuresRaw)
      ? failuresRaw
      : null;

  return {
    text: textParts.join(' '),
    consecutiveFailures,
  };
}

function matchesFailureThreshold(expr, consecutiveFailures) {
  if (consecutiveFailures === null) return false;
  const match = CONSECUTIVE_FAILURE_EXPR_RE.exec(expr.trim());
  if (!match) return false;
  const op = match[1];
  const threshold = Number.parseInt(match[2], 10);
  if (op === '>=') return consecutiveFailures >= threshold;
  if (op === '>') return consecutiveFailures > threshold;
  return consecutiveFailures === threshold;
}

// "without closing the goal", "no commit", or "do not merge or delete" forbids the action, so it is not a hard stop.
// The negator must sit right before the mention, or chain to it with "or"/"nor" inside one clause.
const NEGATOR = "\\b(?:without|never|do not|don't|must not|should not|no)";
const NEGATED_DIRECT_RE = new RegExp(`${NEGATOR}\\s+$`, 'i');
const NEGATED_LIST_RE = new RegExp(
  `${NEGATOR}\\s+(?:(?!(?:and|then|but)\\b)[\\w#'-]+\\s+){1,4}?(?:or|nor)\\s+$`,
  'i',
);

function isNegated(text, index, mention) {
  const before = text.slice(0, index).replace(/’/g, "'");
  if (NEGATED_DIRECT_RE.test(before)) return true;
  const list = NEGATED_LIST_RE.exec(before);
  if (!list) return false;
  // "without errors or merge it" is an instruction; only a gerund continues a "without" list.
  return !/^without/i.test(list[0]) || /^\S*(?:ing|ion)\b/i.test(mention);
}

/** Whether `text` mentions `pattern` at least once outside a negation. */
function mentions(text, pattern) {
  if (!text) return false;
  const re =
    typeof pattern === 'string'
      ? new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
      : new RegExp(pattern.source, `${pattern.flags.replace(/[gy]/g, '')}g`);
  return [...text.matchAll(re)].some((m) => !isNegated(text, m.index, m[0]));
}

function matchesCustomStop(stop, action, actionText, consecutiveFailures) {
  if (!stop) return false;
  if (typeof stop === 'function') {
    return Boolean(stop(action));
  }
  if (stop instanceof RegExp) {
    return Boolean(actionText && stop.test(actionText));
  }
  if (typeof stop === 'string') {
    const trimmed = stop.trim();
    if (!trimmed) return false;
    if (matchesFailureThreshold(trimmed, consecutiveFailures)) {
      return true;
    }
    return mentions(actionText, trimmed);
  }
  if (typeof stop === 'object') {
    if (Array.isArray(stop.patterns)) {
      return stop.patterns.some((p) => p instanceof RegExp && p.test(actionText));
    }
    if (stop.pattern instanceof RegExp) {
      return Boolean(actionText && stop.pattern.test(actionText));
    }
    if (typeof stop.pattern === 'string' && stop.pattern.trim()) {
      return Boolean(
        actionText && actionText.toLowerCase().includes(stop.pattern.trim().toLowerCase()),
      );
    }
    const label = typeof stop.label === 'string' ? stop.label.trim() : '';
    if (label && actionText.toLowerCase().includes(label.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function customStopToEffect(stop) {
  if (typeof stop === 'string') return normalizeEffectName(stop);
  if (stop && typeof stop === 'object') {
    return normalizeEffectName(stop.effect ?? stop.id ?? stop.label ?? '');
  }
  return null;
}

/** Outcome name a custom stop maps to, or `null` when it is an effect name or unmappable. */
function customStopToOutcome(stop) {
  const str =
    typeof stop === 'string'
      ? stop
      : stop && typeof stop === 'object'
        ? String(stop.outcome ?? stop.label ?? stop.id ?? '')
        : '';
  if (!str.trim()) return null;
  if (normalizeEffectName(str)) return null;
  return normalizeOutcomeName(str);
}

/** Key under which a matched failure-count stop is reported. It can never be approved away. */
export const FAILURE_STOP_KEY = 'consecutive_failures';

const DEFAULT_STOP_KEYS = Object.freeze({
  merge: 'merge',
  prod_release: 'promote',
  coursework_submit_post: 'coursework_submit',
  delete: 'delete',
  goal_close: 'goal_close',
  consecutive_failures_2: FAILURE_STOP_KEY,
});

/**
 * Stable key for a hard stop, used to record which stop paused the loop and which the human
 * approved on resume: the effect name when the stop maps to one (`commit`, `git push` -> `push`),
 * otherwise its label in snake_case (`production write` -> `production_write`).
 */
export function hardStopKey(stop) {
  if (stop && typeof stop === 'object' && typeof stop.id === 'string' && DEFAULT_STOP_KEYS[stop.id]) {
    return DEFAULT_STOP_KEYS[stop.id];
  }
  const eff = customStopToEffect(stop);
  if (eff) return eff;
  const raw =
    typeof stop === 'string'
      ? stop
      : stop instanceof RegExp
        ? stop.source
        : stop && typeof stop === 'object'
          ? String(stop.id ?? stop.label ?? '')
          : '';
  if (typeof stop === 'string' && CONSECUTIVE_FAILURE_EXPR_RE.test(stop.trim())) return FAILURE_STOP_KEY;
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return key || null;
}

/** Normalizes a list of approved stop keys (as saved in `loop.state.approvedStops`). */
export function normalizeStopKeys(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const key = hardStopKey(typeof item === 'string' ? item : null);
    if (key && key !== FAILURE_STOP_KEY && !out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * Returns the keys of every hard stop `action` matches (see `hardStopKey`), minus those in
 * `approved`. The failure-count stop is never skipped by an approval.
 * When `action.effects` (or `action.stepEffects`) or `action.outcomes` is declared, custom string
 * stops match only those declared signals — never the step's prose — and text-phrase scanning is
 * used only as a fallback when neither is declared.
 * @param {string | Record<string, unknown> | null | undefined} action
 * @param {Array<string | RegExp | Record<string, unknown> | ((action: unknown) => boolean)>} [customStops]
 * @param {{ approved?: string[] | null }} [opts]
 * @returns {string[]}
 */
export function matchedHardStops(action, customStops = [], { approved = null } = {}) {
  if (action == null || action === '') {
    return [];
  }
  const approvedSet = new Set(normalizeStopKeys(approved ?? []));
  const hits = [];
  const add = (key) => {
    const k = key || 'custom';
    if (k !== FAILURE_STOP_KEY && approvedSet.has(k)) return;
    if (!hits.includes(k)) hits.push(k);
  };
  const { text, consecutiveFailures } = extractActionDetails(action);
  const declaredEffectsRaw =
    action && typeof action === 'object' ? action.effects ?? action.stepEffects : undefined;
  const declaredEffects = declaredEffectsRaw !== undefined ? normalizeEffectsList(declaredEffectsRaw) : null;
  const declaredOutcomes =
    action && typeof action === 'object' && action.outcomes !== undefined
      ? normalizeOutcomesList(action.outcomes)
      : null;

  if (
    !text &&
    consecutiveFailures === null &&
    declaredEffects === null &&
    declaredOutcomes === null &&
    typeof action !== 'object'
  ) {
    return [];
  }

  if (consecutiveFailures !== null && consecutiveFailures >= 2) {
    add(FAILURE_STOP_KEY);
  }

  // When effects or outcomes are declared, custom string stops match only those declared
  // signals — never the step's prose. Text scanning is the fallback for when neither is declared.
  if (declaredEffects !== null || declaredOutcomes !== null) {
    const effectSet = new Set(declaredEffects ?? []);
    const outcomeSet = new Set(declaredOutcomes ?? []);
    for (const eff of effectSet) {
      if (DEFAULT_STOP_EFFECTS.has(eff)) add(eff);
    }
    for (const out of outcomeSet) {
      if (DEFAULT_STOP_OUTCOMES.has(out)) add(out);
    }
    if (Array.isArray(customStops)) {
      for (const custom of customStops) {
        if (typeof custom === 'function') {
          if (custom(action)) add('custom');
          continue;
        }
        if (typeof custom === 'string' && matchesFailureThreshold(custom.trim(), consecutiveFailures)) {
          add(FAILURE_STOP_KEY);
          continue;
        }
        const stopEff = customStopToEffect(custom);
        if (stopEff && effectSet.has(stopEff)) add(stopEff);
        const stopOutcome = customStopToOutcome(custom);
        if (stopOutcome && outcomeSet.has(stopOutcome)) add(stopOutcome);
      }
    }
    return hits;
  }

  for (const stop of DEFAULT_HARD_STOPS) {
    if (text && stop.patterns.some((re) => mentions(text, re))) {
      add(hardStopKey(stop));
    }
  }

  if (Array.isArray(customStops)) {
    for (const custom of customStops) {
      if (matchesCustomStop(custom, action, text, consecutiveFailures)) {
        add(typeof custom === 'function' ? 'custom' : hardStopKey(custom));
      }
    }
  }

  return hits;
}

/**
 * Returns `true` if `action` matches any default hard stop or any entry in `customStops`
 * that is not listed in `opts.approved`.
 * @param {string | Record<string, unknown> | null | undefined} action
 * @param {Array<string | RegExp | Record<string, unknown> | ((action: unknown) => boolean)>} [customStops]
 * @param {{ approved?: string[] | null }} [opts]
 * @returns {boolean}
 */
export function matchesHardStop(action, customStops = [], opts = {}) {
  return matchedHardStops(action, customStops, opts).length > 0;
}

const FINISHED_LEDGER_STATUSES = new Set([
  'done',
  'completed',
  'skipped',
  'cancelled',
  'canceled',
]);

function normalizeLedgerStatus(raw) {
  if (typeof raw !== 'string') return 'pending';
  const norm = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return norm || 'pending';
}

function normalizeLedgerItems(ledger) {
  if (!Array.isArray(ledger)) return [];
  const items = [];
  for (const raw of ledger) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    if (raw.retired) continue;
    const key = typeof raw.key === 'string' ? raw.key.trim() : '';
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (!key && !title) continue;
    const status = normalizeLedgerStatus(raw.status);
    const attempts =
      typeof raw.attempts === 'number' && Number.isFinite(raw.attempts) && raw.attempts >= 0
        ? raw.attempts
        : 0;
    const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
    const rawRefs = raw.refs && typeof raw.refs === 'object' ? raw.refs : {};
    const batches = Array.isArray(rawRefs.batches)
      ? rawRefs.batches.filter((b) => b != null && String(b).trim() !== '')
      : [];
    const sessions = Array.isArray(rawRefs.sessions)
      ? rawRefs.sessions.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean)
      : [];
    const prUrl = typeof rawRefs.prUrl === 'string' ? rawRefs.prUrl.trim() : '';
    const notes = (Array.isArray(raw.notes) ? raw.notes : [])
      .filter((n) => typeof n === 'string' && n.trim())
      .map((n) => n.trim());
    const subtasks = (Array.isArray(raw.subtasks) ? raw.subtasks : [])
      .filter((t) => t && typeof t.title === 'string' && t.title.trim())
      .map((t) => ({ title: t.title.trim(), status: normalizeLedgerStatus(t.status) }));
    items.push({
      key,
      title,
      status,
      attempts,
      summary,
      refs: { sessions, batches, prUrl },
      notes,
      subtasks,
    });
  }
  return items;
}

function formatLedgerItem(item, isNext) {
  const marker = isNext ? '-> ' : '-  ';
  const statusTag = isNext ? `[${item.status}, next]` : `[${item.status}]`;
  let label;
  if (item.key && item.title && item.title !== item.key) {
    label = `${item.key}: ${item.title}`;
  } else {
    label = item.key || item.title;
  }

  const meta = [`attempts: ${item.attempts}`];
  if (item.refs.batches.length > 0) {
    const formattedBatches = item.refs.batches.map((b) => {
      const s = String(b).trim();
      return s.startsWith('#') ? s : `#${s}`;
    });
    meta.push(`batch ${formattedBatches.join(', ')}`);
  }
  if (item.refs.prUrl) {
    meta.push(`PR ${item.refs.prUrl}`);
  }
  if (item.refs.sessions.length > 0) {
    meta.push(`sessions ${item.refs.sessions.join(', ')}`);
  }

  const base = `${marker}${statusTag} ${label} (${meta.join(', ')})`;
  const lines = [item.summary ? `${base} — ${item.summary}` : base];
  // Only the most recent notes: the ledger keeps more, the prompt stays short.
  for (const note of item.notes.slice(-5)) lines.push(`     note: ${note}`);
  for (const sub of item.subtasks) lines.push(`     [${sub.status === 'done' ? 'x' : ' '}] ${sub.title}${sub.status !== 'done' && sub.status !== 'pending' ? ` (${sub.status})` : ''}`);
  return lines.join('\n');
}

function formatProgressLedgerSection(items) {
  const nextIdx = items.findIndex((item) => !FINISHED_LEDGER_STATUSES.has(item.status));
  const lines = ['## Progress Ledger'];
  items.forEach((item, idx) => {
    lines.push(formatLedgerItem(item, idx === nextIdx));
  });
  return lines.join('\n');
}

function formatStep(step, index, currentStep) {
  const marker = index === currentStep ? '-> ' : '   ';
  if (typeof step === 'string') {
    return `${marker}${index}. ${step}`;
  }
  if (step && typeof step === 'object') {
    const label = step.id ?? step.name ?? step.title ?? `step-${index}`;
    const detail = step.prompt ?? step.description ?? '';
    return detail ? `${marker}${index}. ${label}: ${detail}` : `${marker}${index}. ${label}`;
  }
  return `${marker}${index}. ${String(step)}`;
}

function formatMemory(item) {
  if (typeof item === 'string') return `- ${item}`;
  if (!item || typeof item !== 'object') return null;
  const kind = item.kind ? `[${item.kind}] ` : '';
  const key = item.key ?? item.title ?? 'memory';
  const content = item.content ?? item.summary ?? '';
  return content ? `- ${kind}${key}: ${content}` : `- ${kind}${key}`;
}

/**
 * Resolves the step key for the current loop step from ledger, loop state, or template steps.
 * @param {{
 *   loop?: Record<string, unknown> | null,
 *   template?: Record<string, unknown> | null,
 *   ledger?: Array<Record<string, unknown>> | null,
 * }} [input]
 * @returns {string | null}
 */
export function resolveLoopStepKey({ loop = null, template = null, ledger = null } = {}) {
  const activeLedger = Array.isArray(ledger) ? ledger : [];
  if (activeLedger.length > 0) {
    const nextItem = activeLedger.find((item) => {
      if (!item || typeof item !== 'object' || item.retired) return false;
      const status =
        typeof item.status === 'string'
          ? item.status.trim().toLowerCase().replace(/[\s-]+/g, '_')
          : 'pending';
      return !FINISHED_LEDGER_STATUSES.has(status);
    });
    if (typeof nextItem?.key === 'string' && nextItem.key.trim()) {
      return nextItem.key.trim();
    }
  }

  const pauseStepKey =
    typeof loop?.state?.pause?.stepKey === 'string' ? loop.state.pause.stepKey.trim() : '';
  if (pauseStepKey) return pauseStepKey;

  const stateStepKey =
    typeof loop?.state?.stepKey === 'string' ? loop.state.stepKey.trim() : '';
  if (stateStepKey) return stateStepKey;

  const steps = Array.isArray(template?.steps) ? template.steps : [];
  const currentStep = loop?.currentStep;
  if (typeof currentStep === 'string' && currentStep.trim()) {
    const target = currentStep.trim();
    const normalized = normalizeTemplateSteps(steps);
    const match = normalized.find((s) => s.key === target);
    if (match) return match.key;
    const named = steps.find(
      (s) => s && typeof s === 'object' && String(s.name ?? '').trim() === target,
    );
    return named ? String(named.id ?? named.key ?? named.name).trim() : target;
  }

  const stepIdx = typeof currentStep === 'number' && Number.isFinite(currentStep) ? currentStep : 0;
  if (steps.length > 0) {
    const rawStep = steps[stepIdx];
    if (rawStep && typeof rawStep === 'object' && !Array.isArray(rawStep)) {
      const explicit = rawStep.id ?? rawStep.key ?? rawStep.name;
      if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
    }
    const normalized = normalizeTemplateSteps(steps);
    if (normalized[stepIdx]?.key) return normalized[stepIdx].key;
  }

  return loop ? `step-${stepIdx}` : null;
}

function formatTrigger(trigger) {
  if (trigger == null || trigger === '') return 'manual';
  if (trigger === 'resumed') {
    return 'resumed by human after review/pause — review recent session arrangements and task notes, and continue with the next step rather than repeating the same pause';
  }
  if (typeof trigger === 'string') return trigger;
  if (typeof trigger === 'object') {
    try {
      return JSON.stringify(trigger);
    } catch {
      return String(trigger);
    }
  }
  return String(trigger);
}

function isSupersededPr(item) {
  if (item?.superseded === true) return true;
  const status = String(item?.status ?? item?.prState ?? item?.state ?? '').trim().toLowerCase();
  return status === 'superseded' || status === 'supersede';
}

function formatCanonicalPrs(prs) {
  const entries = Array.isArray(prs) ? prs : [];
  const lines = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (isSupersededPr(entry)) continue;
    const repo = String(entry.repo ?? entry.project ?? '').trim();
    const ticket = String(entry.ticket ?? entry.ticketId ?? entry.ticket_id ?? '').trim();
    const prefix = [repo, ticket].filter(Boolean).join(' ');
    const layers = Array.isArray(entry.layers) && entry.layers.length > 0
      ? entry.layers.filter((l) => l && typeof l === 'object' && !Array.isArray(l) && !isSupersededPr(l))
      : [entry];
    if (layers.length === 0) continue;
    const fmtLayer = (l) => {
      const num = l.number ?? l.prNumber ?? l.num ?? null;
      const branch = String(l.branch ?? l.head ?? '').trim();
      const base = String(l.base ?? '').trim();
      const numPart = num != null && String(num).trim() !== '' ? `#${num}` : '';
      const arrow = branch || base ? `${branch} → ${base}` : '';
      return [numPart, arrow].filter(Boolean).join(' ');
    };
    const lead = prefix ? `${prefix} ` : '';
    if (layers.length === 1) {
      lines.push(`- ${lead}${fmtLayer(layers[0])}`.replace(/\s+/g, ' ').trim());
    } else {
      lines.push(`- ${lead}stack of ${layers.length}:`);
      layers.forEach((l, i) => {
        lines.push(`  - ${i + 1}/${layers.length} ${fmtLayer(l)}`.replace(/\s+/g, ' ').trim());
      });
    }
  }
  if (lines.length === 0) return null;
  return [
    '## Canonical PRs',
    'Rule: before opening a new PR or branch, push to the existing one for that repo and ticket.',
  ]
    .concat(lines)
    .join('\n');
}

function formatFacts(facts) {
  const list = Array.isArray(facts) ? facts : [];
  const lines = [];
  for (const fact of list) {
    if (!fact || typeof fact !== 'object') continue;
    const key = String(fact.key ?? fact.label ?? fact.name ?? '').trim();
    const value = String(fact.value ?? fact.text ?? fact.content ?? '').trim();
    if (!key && !value) continue;
    const meta = [];
    if (fact.source != null && String(fact.source).trim() !== '') meta.push(`source: ${String(fact.source).trim()}`);
    if (fact.age != null && String(fact.age).trim() !== '') meta.push(`age: ${String(fact.age).trim()}`);
    const suffix = meta.length ? ` (${meta.join(', ')})` : '';
    lines.push(`- ${key}${key && value ? ': ' : ''}${value}${suffix}`);
  }
  if (lines.length === 0) return null;
  return ['## Facts'].concat(lines).join('\n');
}

function formatGoalJobs(goalJobs) {
  const list = Array.isArray(goalJobs) ? goalJobs : [];
  const lines = [];
  for (const job of list) {
    if (!job || typeof job !== 'object') continue;
    const name = String(job.name ?? '').trim();
    const id = job.id != null && String(job.id).trim() !== '' ? `#${job.id}` : '';
    const kind = String(job.kind ?? '').trim();
    const prompt = String(job.prompt ?? job.tool ?? '').trim();
    const head = [name, id, kind].filter(Boolean).join(' ');
    lines.push(prompt ? `- ${head}: ${prompt}` : `- ${head}`);
  }
  if (lines.length === 0) return null;
  return ['## Goal Jobs'].concat(lines).join('\n');
}

function formatCycle(cycle) {
  if (cycle == null || cycle === '') return '';
  if (typeof cycle === 'number' && Number.isFinite(cycle)) return `round ${cycle}`;
  if (typeof cycle === 'string') {
    const s = cycle.trim();
    if (!s) return '';
    return /^round\s/i.test(s) ? s : `round ${s}`;
  }
  if (typeof cycle === 'object') {
    const round = cycle.round ?? cycle.n ?? cycle.index;
    const total = cycle.total ?? cycle.of ?? cycle.count;
    if (round == null && total == null) return '';
    const r = round != null ? String(round) : '?';
    const t = total != null ? `/${String(total)}` : '';
    return `round ${r}${t}`;
  }
  return '';
}

/**
 * Builds the coordinator prompt for a goal loop evaluation turn.
 * @param {{
 *   goal?: Record<string, unknown> | null,
 *   loop?: Record<string, unknown> | null,
 *   template?: Record<string, unknown> | null,
 *   trigger?: string | Record<string, unknown> | null,
 *   memories?: Array<string | Record<string, unknown>>,
 *   playbook?: Array<Record<string, unknown>>,
 *   notes?: Array<string | Record<string, unknown>>,
 *   recentSessions?: Array<Record<string, unknown>>,
 *   ledger?: Array<Record<string, unknown>> | null,
 *   followUp?: string | null,
 *   prs?: Array<Record<string, unknown>>,
 *   facts?: Array<Record<string, unknown>>,
 *   goalJobs?: Array<Record<string, unknown>>,
 *   cycle?: string | number | Record<string, unknown> | null,
 * }} [input]
 * @returns {string}
 */
export function buildCoordinatorPrompt({
  goal = null,
  loop = null,
  template = null,
  trigger = null,
  memories = [],
  playbook = [],
  notes = [],
  recentSessions = [],
  ledger = null,
  followUp = null,
  prs = [],
  facts = [],
  goalJobs = [],
  cycle = null,
} = {}) {
  const sections = [];

  sections.push(
    'You are the goal loop coordinator. Evaluate the current state and decide the next step.',
  );

  // Goal section
  const goalLines = ['## Goal'];
  if (goal && typeof goal === 'object') {
    if (goal.id != null) goalLines.push(`- id: ${goal.id}`);
    if (goal.title) goalLines.push(`- title: ${goal.title}`);
    if (goal.status) goalLines.push(`- status: ${goal.status}`);
    if (goal.project) goalLines.push(`- project: ${goal.project}`);
    if (goal.repo) goalLines.push(`- repo: ${goal.repo}`);
    const doneWhen = goal.doneWhen ?? goal.done_when;
    if (doneWhen) goalLines.push(`- doneWhen: ${doneWhen}`);
    const nonGoals = goal.nonGoals ?? goal.non_goals;
    if (nonGoals) goalLines.push(`- nonGoals: ${nonGoals}`);
  } else {
    goalLines.push('- (none)');
  }
  sections.push(goalLines.join('\n'));

  const goalRules = typeof goal?.rules === 'string' ? goal.rules.trim() : '';
  if (goalRules) {
    sections.push(`## Task Rules (MUST ENFORCE)\n${goalRules}`);
  }

  const goalContext = typeof goal?.context === 'string' ? goal.context.trim() : '';
  if (goalContext) {
    sections.push(
      `## Goal References & Release Info (kept by the user; treat as the source of truth)\n${goalContext.slice(0, 4000)}`,
    );
  }

  const noteLines = (Array.isArray(notes) ? notes : [])
    .map((n) => (typeof n === 'string' ? n.trim() : String(n?.data ?? '').trim()))
    .filter(Boolean)
    // Multi-line notes stay readable as one bullet each.
    .map((text) => `- ${text.slice(0, 1000).replace(/\n/g, '\n  ')}`);
  if (noteLines.length > 0) {
    sections.push(`## Task Notes & Context\n${noteLines.join('\n')}`);
  }

  const prsSection = formatCanonicalPrs(prs);
  if (prsSection) sections.push(prsSection);

  const factsSection = formatFacts(facts);
  if (factsSection) sections.push(factsSection);

  const goalJobsSection = formatGoalJobs(goalJobs);
  if (goalJobsSection) sections.push(goalJobsSection);

  const sessionLines = (Array.isArray(recentSessions) ? recentSessions : [])
    .slice(0, 5)
    .map((s) => {
      const title = s.shortTitle || s.title || s.id;
      const last = s.last ? String(s.last).replace(/\s+/g, ' ').trim().slice(0, 300) : '(no output yet)';
      return `- [${s.status || 'idle'}] ${title}: ${last}`;
    });
  if (sessionLines.length > 0) {
    sections.push(`## Recent Goal Sessions\n${sessionLines.join('\n')}`);
  }

  // Loop & template section
  const currentStep =
    loop && typeof loop.currentStep === 'number' && Number.isFinite(loop.currentStep)
      ? loop.currentStep
      : 0;
  const consecutiveFailures =
    loop &&
    typeof loop.consecutiveFailures === 'number' &&
    Number.isFinite(loop.consecutiveFailures)
      ? loop.consecutiveFailures
      : 0;

  const loopLines = ['## Loop'];
  if (template && typeof template === 'object') {
    if (template.name) loopLines.push(`- template: ${template.name}`);
    if (template.description) loopLines.push(`- description: ${template.description}`);
    if (template.doneWhen) loopLines.push(`- doneWhen: ${template.doneWhen}`);
  }
  loopLines.push(`- currentStep: ${currentStep}`);
  loopLines.push(`- consecutiveFailures: ${consecutiveFailures}`);
  const cycleText = formatCycle(cycle);
  if (cycleText) loopLines.push(`- cycle: ${cycleText}`);

  if (loop && loop.state && typeof loop.state === 'object' && Object.keys(loop.state).length > 0) {
    loopLines.push(`- state: ${JSON.stringify(loop.state)}`);
  }

  const activeLedger = normalizeLedgerItems(ledger);
  if (activeLedger.length === 0) {
    const steps = Array.isArray(template?.steps) ? template.steps : [];
    if (steps.length > 0) {
      loopLines.push('- steps:');
      steps.forEach((step, idx) => {
        loopLines.push(formatStep(step, idx, currentStep));
      });
    }
  }
  sections.push(loopLines.join('\n'));

  if (activeLedger.length > 0) {
    sections.push(formatProgressLedgerSection(activeLedger));
  }

  // Trigger section
  sections.push(`## Trigger\n- ${formatTrigger(trigger)}`);

  const resumeInstructions =
    typeof loop?.state?.resumeInstructions === 'string' ? loop.state.resumeInstructions.trim() : '';
  if (resumeInstructions) {
    sections.push(
      [
        '## Instructions From the Human (given on resume)',
        'Follow these when deciding this turn and carry them into "nextPrompt" for the step you launch; they override the template where they conflict (hard stops still apply).',
        resumeInstructions,
      ].join('\n'),
    );
  }

  const approvedStops = normalizeStopKeys(loop?.state?.approvedStops);
  if (approvedStops.length > 0) {
    sections.push(
      [
        '## Hard Stops Approved on Resume',
        `The human approved: ${approvedStops.join(', ')}. Run the step that performs it now (action "continue"), declaring it in "effects" so the step is allowed to do it; do not pause to ask again.`,
        'The approval covers the next step you launch only; later steps with the same effect stop again.',
      ].join('\n'),
    );
  }

  const followUpText = typeof followUp === 'string' ? followUp.trim() : '';
  if (followUpText) {
    sections.push(`## Human follow-up since pause\n${followUpText.slice(0, 1500)}`);
  }

  // Hard stops section
  const customStops = Array.isArray(template?.hardStops) ? template.hardStops : [];
  const stopLines = ['## Hard Stops (pause and request human approval before proceeding)'];
  for (const stop of DEFAULT_HARD_STOPS) {
    stopLines.push(`- ${stop.label}: ${stop.description}`);
  }
  for (const custom of customStops) {
    if (typeof custom === 'string' && custom.trim()) {
      stopLines.push(`- ${custom.trim()}`);
    } else if (custom && typeof custom === 'object' && (custom.label || custom.description)) {
      stopLines.push(`- ${custom.label ?? custom.id ?? 'custom'}: ${custom.description ?? ''}`);
    }
  }
  sections.push(stopLines.join('\n'));

  // Memories section
  const memoryLines = (Array.isArray(memories) ? memories : []).map(formatMemory).filter(Boolean);
  if (memoryLines.length > 0) {
    sections.push(`## Memories\n${memoryLines.join('\n')}`);
  }

  // Playbook section (loop entries + current step + matching goal/project entries)
  const currentStepKey = resolveLoopStepKey({ loop, template, ledger: activeLedger });
  const playbookEntries = selectForPrompt({
    entries: Array.isArray(playbook) ? playbook : [],
    stepKey: currentStepKey,
    loopId: loop?.templateId ?? loop?.loopId ?? template?.id ?? null,
    goalId: goal?.id ?? null,
    project: goal?.project ?? null,
  });
  const playbookBlock = formatPlaybookBlock(playbookEntries, { heading: '## Playbook' });
  if (playbookBlock) {
    sections.push(playbookBlock);
  }

  // Output contract
  sections.push(
    [
      '## Decision Format',
      'Respond with a single `<loop-decision>` block containing valid JSON.',
      `Declare "effects" (required) using only: ${EFFECT_VOCABULARY.join(', ')}.`,
      'Condition stops (e.g. ticket_mismatch, blocking_finding, plan_deviation) are reported by step sessions as `<loop-outcome>` after running, not as step effects.',
      'Optional "stepKey" identifies the ledger step key being run or targeted.',
      'Optional "progress" updates ledger entries: `[{step, status, summary, title?, add?, notes?, subtasks?}]` (set `add: true` with `title` to append a new step).',
      'Optional "waitFor" lists labels this decision waits on before the next step runs.',
      'Optional "jobs" lists job specs to schedule: `[{name, prompt?, everyMin?}]`.',
      'Use "notes" (strings, appended) to record findings or decisions on a step, and "subtasks" (`[{title, status}]`, merged by title) to break a step into a checklist you tick off on later turns.',
      'Read the Progress Ledger to see where the loop is: continue from the step marked next, and keep its subtasks and notes up to date.',
      'Keep the ledger true before deciding: compare it with the recent sessions and notes, and send "progress" for every step whose real state differs — mark finished work "done" with a one-line summary, and for a step that is nearly done say so in its summary and list what remains as open subtasks.',
      'Steps before the one you run next that are still open are marked done automatically, and action "done" closes out every open step; report "failed" or "skipped" explicitly where that is the truth.',
      '<loop-decision>',
      '{',
      '  "action": "continue" | "pause" | "stop" | "done" | "retry" | "escalate",',
      '  "step": 0,',
      '  "stepKey": "optional ledger step key",',
      '  "effects": ["read"],',
      '  "nextPrompt": "instruction for the next step (optional)",',
      '  "reason": "brief explanation",',
      '  "requiresApproval": false,',
      '  "waitFor": ["optional label to wait on before the next step"],',
      '  "jobs": [{ "name": "optional job", "prompt": "optional prompt", "everyMin": 60 }],',
      '  "progress": [{ "step": "key", "status": "done", "summary": "brief outcome", "title": "optional title", "add": false, "notes": ["optional note"], "subtasks": [{ "title": "optional subtask", "status": "pending" }] }]',
      '}',
      '</loop-decision>',
      'When action is "pause" or "escalate" and human input is needed, also emit a `<loop-questions>` block:',
      '<loop-questions>{"summary":"brief context","questions":[{"id":"q1","text":"Question for the human?","options":["Option A","Option B"],"recommended":"Option A","allowOther":true}]}</loop-questions>',
    ].join('\n'),
  );

  return sections.join('\n\n');
}

function stripCodeFences(raw) {
  const trimmed = raw.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

function normalizeProgressEntries(raw) {
  if (!Array.isArray(raw)) return [];
  const entries = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const stepRaw = item.step ?? item.stepKey ?? item.key;
    const step = typeof stepRaw === 'string' && stepRaw.trim() ? stepRaw.trim() : '';
    if (!step) continue;

    const statusRaw =
      typeof item.status === 'string' && item.status.trim()
        ? item.status.trim().toLowerCase().replace(/[\s-]+/g, '_')
        : item.add === true
          ? 'pending'
          : null;
    if (!statusRaw) continue;

    const summary = typeof item.summary === 'string' ? item.summary.trim() : '';
    const entry = {
      step,
      status: statusRaw,
      summary,
    };
    if (typeof item.title === 'string' && item.title.trim()) {
      entry.title = item.title.trim();
    }
    if (typeof item.add === 'boolean') {
      entry.add = item.add;
    }
    entries.push(entry);
  }
  return entries;
}

function failSafeDecision(reason, { error = reason, raw = null } = {}) {
  return {
    ok: false,
    action: 'pause',
    step: null,
    stepKey: null,
    nextPrompt: null,
    reason,
    requiresApproval: true,
    progress: [],
    waitFor: [],
    jobs: null,
    error,
    raw,
    data: null,
  };
}

/**
 * Fail-safe parser for `<loop-decision>...</loop-decision>` blocks.
 * Never throws; returns a safe `pause` decision with `ok: false` on any parse or validation failure.
 * @param {string | null | undefined} text
 * @returns {{
 *   ok: boolean,
 *   action: 'continue' | 'pause' | 'stop' | 'done' | 'retry' | 'escalate',
 *   step: number | null,
 *   stepKey: string | null,
 *   effects?: string[] | null,
 *   nextPrompt: string | null,
 *   reason: string,
 *   requiresApproval: boolean,
 *   progress: Array<{ step: string, status: string, summary: string, title?: string, add?: boolean }>,
 *   waitFor: string[],
 *   jobs: unknown[] | null,
 *   error: string | null,
 *   raw: string | null,
 *   data: Record<string, unknown> | null,
 * }}
 */
export function parseLoopDecision(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return failSafeDecision('Empty or missing coordinator output');
  }

  const matches = [...text.matchAll(DECISION_BLOCK_RE)];
  if (matches.length === 0) {
    return failSafeDecision('Missing <loop-decision> block');
  }

  const rawInner = matches[matches.length - 1][1];
  const cleaned = stripCodeFences(rawInner);
  if (!cleaned) {
    return failSafeDecision('Empty <loop-decision> block', { raw: rawInner });
  }

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    return failSafeDecision('Invalid JSON in <loop-decision> block', {
      error: err instanceof Error ? err.message : String(err),
      raw: rawInner,
    });
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failSafeDecision('Loop decision must be a JSON object', { raw: rawInner });
  }

  const actionRaw = typeof parsed.action === 'string' ? parsed.action.trim().toLowerCase() : '';
  if (!VALID_ACTION_SET.has(actionRaw)) {
    return failSafeDecision(
      actionRaw
        ? `Invalid loop decision action: ${actionRaw}`
        : 'Missing loop decision action',
      { raw: rawInner },
    );
  }

  const stepRaw = parsed.step ?? parsed.nextStep ?? parsed.currentStep;
  const step = typeof stepRaw === 'number' && Number.isFinite(stepRaw) ? stepRaw : null;

  const stepKeyRaw = parsed.stepKey ?? parsed.step_key;
  const stepKey =
    typeof stepKeyRaw === 'string' && stepKeyRaw.trim() ? stepKeyRaw.trim() : null;

  const promptRaw = parsed.nextPrompt ?? parsed.prompt;
  const nextPrompt = typeof promptRaw === 'string' && promptRaw.trim() ? promptRaw.trim() : null;

  const reason =
    typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : '';

  const requiresApproval =
    parsed.requiresApproval === true ||
    actionRaw === 'pause' ||
    actionRaw === 'stop' ||
    actionRaw === 'escalate';

  const effects = parsed.effects !== undefined ? normalizeEffectsList(parsed.effects) : null;
  const progress = normalizeProgressEntries(parsed.progress);
  const waitFor = Array.isArray(parsed.waitFor)
    ? parsed.waitFor.map((v) => (typeof v === 'string' ? v.trim() : '')).filter((v) => v !== '')
    : [];
  const jobs = Array.isArray(parsed.jobs) ? parsed.jobs : null;

  return {
    ok: true,
    action: actionRaw,
    step,
    stepKey,
    effects,
    nextPrompt,
    reason,
    requiresApproval,
    progress,
    waitFor,
    jobs,
    error: null,
    raw: rawInner,
    data: parsed,
  };
}
