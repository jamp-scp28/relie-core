/**
 * Pure domain rules for loop "review cycles": normalizing and validating cycle
 * definitions against template steps, parsing per-round outcomes from
 * `<loop-outcome>` blocks, and deciding when a review round should end.
 *
 * A review cycle is a contiguous run of template steps that the loop repeats
 * (e.g. `review -> fix -> verify -> review -> ...`) until its exit condition is
 * met or a cap is reached. Each complete pass back to the first step is a "round".
 */

import { normalizeTemplateSteps } from './loop-ledger.mjs';

export const CYCLE_EXITS = Object.freeze(['no_new_important', 'passed']);
export const MIN_CYCLE_ROUNDS = 1;
export const MAX_CYCLE_ROUNDS = 5;
export const DEFAULT_CYCLE_MAX_ROUNDS = 3;
export const DEFAULT_GOAL_CAP = 6;

const CYCLE_EXIT_SET = new Set(CYCLE_EXITS);

const OUTCOME_BLOCK_RE = /<loop-outcome\b[^>]*>([\s\S]*?)<\/loop-outcome>/gi;

function stripCodeFences(raw) {
  const trimmed = raw.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
  }
  return null;
}

function toNonNegativeInt(raw, fallback = 0) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.trunc(raw));
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    return Math.max(0, Number.parseInt(raw.trim(), 10));
  }
  return fallback;
}

function normalizeStepKeys(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (item == null) continue;
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    } else if (typeof item === 'number' && Number.isFinite(item)) {
      out.push(String(item));
    } else if (typeof item === 'object' && !Array.isArray(item)) {
      const key = firstNonEmptyString(item.id, item.key, item.stepKey);
      if (key) out.push(key);
    }
  }
  return out;
}

function normalizeMaxRounds(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num)) return num;
  }
  return DEFAULT_CYCLE_MAX_ROUNDS;
}

function normalizeExit(raw) {
  if (typeof raw !== 'string') return CYCLE_EXITS[0];
  const cleaned = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return cleaned || CYCLE_EXITS[0];
}

function normalizeCycle(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const id = firstNonEmptyString(raw.id, raw.name, raw.key) ?? `cycle-${index}`;
  const body = normalizeStepKeys(raw.body ?? raw.steps);
  const maxRounds = normalizeMaxRounds(raw.maxRounds ?? raw.max_rounds);
  const exit = normalizeExit(raw.exit);

  return { id, body, maxRounds, exit };
}

/**
 * Normalizes raw cycle definitions into canonical `{ id, body, maxRounds, exit }` shapes.
 * Accepts an array, a JSON string, a single cycle object, or `{ cycles: [...] }`.
 * Lenient: never throws; missing `maxRounds`/`exit` default, and structural problems are
 * left for {@link validateCycles} to reject.
 * @param {unknown} raw
 * @returns {Array<{ id: string, body: string[], maxRounds: number, exit: string }>}
 */
export function normalizeCycles(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      list = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (list == null) return [];
  if (!Array.isArray(list)) {
    if (list && typeof list === 'object' && Array.isArray(list.cycles)) {
      list = list.cycles;
    } else if (list && typeof list === 'object') {
      list = [list];
    } else {
      return [];
    }
  }

  const out = [];
  for (const entry of list) {
    const normalized = normalizeCycle(entry, out.length);
    if (normalized) out.push(normalized);
  }
  return out;
}

/**
 * Validates cycle definitions against `steps` and returns the normalized cycles.
 * Throws on the first invalid cycle:
 * - body must be the ids of steps that appear as a contiguous run of `steps` (in order);
 * - cycle bodies may not nest or overlap each other;
 * - `maxRounds` must be an integer in 1–5;
 * - `exit` must be `no_new_important` or `passed`.
 * @param {unknown} cycles
 * @param {unknown} steps
 * @returns {Array<{ id: string, body: string[], maxRounds: number, exit: string }>}
 */
export function validateCycles(cycles, steps = []) {
  const normalizedSteps = normalizeTemplateSteps(steps);
  const stepIndexByKey = new Map(normalizedSteps.map((step, idx) => [step.key, idx]));
  const normalized = normalizeCycles(cycles);

  const occupied = [];
  for (const cycle of normalized) {
    if (cycle.body.length === 0) {
      throw new Error(`Loop cycle "${cycle.id}" body must list at least one step`);
    }

    const indexes = [];
    for (const key of cycle.body) {
      const index = stepIndexByKey.get(key);
      if (index === undefined) {
        throw new Error(`Loop cycle "${cycle.id}" references unknown step "${key}"`);
      }
      indexes.push(index);
    }

    for (let i = 1; i < indexes.length; i += 1) {
      if (indexes[i] !== indexes[i - 1] + 1) {
        throw new Error(
          `Loop cycle "${cycle.id}" body must be a contiguous run of template steps`,
        );
      }
    }

    if (
      !Number.isInteger(cycle.maxRounds) ||
      cycle.maxRounds < MIN_CYCLE_ROUNDS ||
      cycle.maxRounds > MAX_CYCLE_ROUNDS
    ) {
      throw new Error(
        `Loop cycle "${cycle.id}" maxRounds must be an integer between ${MIN_CYCLE_ROUNDS} and ${MAX_CYCLE_ROUNDS}`,
      );
    }

    if (!CYCLE_EXIT_SET.has(cycle.exit)) {
      throw new Error(
        `Loop cycle "${cycle.id}" exit must be one of ${CYCLE_EXITS.join(', ')}`,
      );
    }

    const start = indexes[0];
    const end = indexes[indexes.length - 1];
    for (const other of occupied) {
      if (start <= other.end && other.start <= end) {
        throw new Error(`Loop cycle "${cycle.id}" overlaps loop cycle "${other.id}"`);
      }
    }
    occupied.push({ id: cycle.id, start, end });
  }

  return normalized;
}

function looksLikeRoundOutcome(parsed) {
  return (
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    (Object.hasOwn(parsed, 'cycle') ||
      Object.hasOwn(parsed, 'findings') ||
      Object.hasOwn(parsed, 'passed') ||
      Object.hasOwn(parsed, 'head'))
  );
}

/**
 * Parses the last `<loop-outcome>` block whose JSON carries a round outcome:
 * `{"cycle": ..., "findings": {"important", "new", "nits"}, "passed": bool, "head": ...}`.
 * Tolerates markdown code fences. Returns `null` when the text is missing or the block
 * does not look like a round outcome (for example a coordinator stop outcome).
 * @param {string | null | undefined} text
 * @returns {{
 *   cycle: string | null,
 *   findings: { important: number, new: number, nits: number },
 *   passed: boolean,
 *   head: string | null,
 * } | null}
 */
export function parseRoundOutcome(text) {
  if (typeof text !== 'string' || !text.trim()) return null;

  const matches = [...text.matchAll(OUTCOME_BLOCK_RE)];
  if (matches.length === 0) return null;

  const rawInner = matches[matches.length - 1][1];
  const cleaned = stripCodeFences(rawInner);
  if (!cleaned) return null;

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }

  if (!looksLikeRoundOutcome(parsed)) return null;

  const cycle =
    typeof parsed.cycle === 'string' && parsed.cycle.trim()
      ? parsed.cycle.trim()
      : typeof parsed.cycle === 'number' && Number.isFinite(parsed.cycle)
        ? String(parsed.cycle)
        : null;

  const findingsRaw =
    parsed.findings && typeof parsed.findings === 'object' && !Array.isArray(parsed.findings)
      ? parsed.findings
      : {};
  const findings = {
    important: toNonNegativeInt(findingsRaw.important),
    new: toNonNegativeInt(findingsRaw.new),
    nits: toNonNegativeInt(findingsRaw.nits),
  };

  const passed = parsed.passed === true;
  const head = firstNonEmptyString(parsed.head);

  return { cycle, findings, passed, head };
}

/**
 * Decides whether a completed review round should keep going or pause.
 * Checks in order: exit, cap, same head, findings not going down, time budget, goal cap.
 * A missing outcome pauses.
 * @param {{
 *   cycle?: { id: string, body: string[], maxRounds: number, exit: string } | null,
 *   round?: number,
 *   outcome?: ReturnType<typeof parseRoundOutcome>,
 *   previous?: ReturnType<typeof parseRoundOutcome> | null,
 *   cap?: number,
 *   goalCap?: number,
 *   goalRounds?: number | null,
 *   timeBudget?: { elapsedMs: number, budgetMs: number } | null,
 * }} [input]
 * @returns {{ action: 'continue' | 'pause', kind: string | null, reason: string }}
 */
export function evaluateRoundEnd({
  cycle = null,
  round = 1,
  outcome = null,
  previous = null,
  cap = DEFAULT_CYCLE_MAX_ROUNDS,
  goalCap = DEFAULT_GOAL_CAP,
  goalRounds = null,
  timeBudget = null,
} = {}) {
  if (!cycle) {
    return { action: 'continue', kind: null, reason: 'not in a review cycle' };
  }

  if (!outcome) {
    return { action: 'pause', kind: 'missing_outcome', reason: 'step reported no round outcome' };
  }

  if (cycle.exit === 'passed' && outcome.passed) {
    return { action: 'continue', kind: 'exit', reason: 'cycle passed' };
  }
  if (cycle.exit === 'no_new_important' && outcome.findings.new === 0) {
    return { action: 'continue', kind: 'exit', reason: 'no new important findings' };
  }

  const maxRounds = Number.isInteger(cycle.maxRounds) ? cycle.maxRounds : cap;
  if (round >= maxRounds) {
    return {
      action: 'pause',
      kind: 'round_cap',
      reason: `cycle reached its max of ${maxRounds} rounds`,
    };
  }

  if (previous && outcome.head && previous.head && outcome.head === previous.head) {
    return { action: 'pause', kind: 'same_head', reason: 'cycle head did not move' };
  }

  if (previous && outcome.findings.important >= previous.findings.important) {
    return { action: 'pause', kind: 'findings_not_going_down', reason: 'important findings are not decreasing' };
  }

  if (
    timeBudget &&
    Number.isFinite(timeBudget.elapsedMs) &&
    Number.isFinite(timeBudget.budgetMs) &&
    timeBudget.elapsedMs > timeBudget.budgetMs
  ) {
    return { action: 'pause', kind: 'time_budget', reason: 'time budget exceeded' };
  }

  if (goalRounds != null && Number.isFinite(goalRounds) && goalRounds >= goalCap) {
    return {
      action: 'pause',
      kind: 'goal_cap',
      reason: `goal reached its round cap of ${goalCap}`,
    };
  }

  return { action: 'continue', kind: 'continue', reason: 'continue reviewing' };
}
