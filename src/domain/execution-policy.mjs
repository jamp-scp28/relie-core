/**
 * Pure domain normalization and validation for per-task execution policy:
 * role, difficulty/complexity, reasoning effort, engine/model pins,
 * fallback permission, limits, and budgets.
 */

export const DIFFICULTY_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh']);

export const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

export const ENGINE_EFFORT_LEVELS = Object.freeze({
  claude: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
  codex: Object.freeze(['low', 'medium', 'high', 'xhigh']),
  agy: Object.freeze(['low', 'medium', 'high', 'xhigh']),
  deepseek: Object.freeze(['low', 'medium', 'high']),
});

const INTEGER_LIMIT_KEYS = Object.freeze([
  'maxRetries',
  'maxTurns',
  'maxDurationMs',
  'maxTokens',
  'maxConcurrency',
  'maxDepth',
]);

const INTEGER_BUDGET_KEYS = Object.freeze([
  'files',
  'lines',
  'maxFiles',
  'maxLines',
  'maxTokens',
  'maxDurationMs',
  'maxRetries',
  'maxTurns',
]);

const FLOAT_BUDGET_KEYS = Object.freeze(['maxCostUsd']);

const ALL_LIMIT_KEYS = new Set(INTEGER_LIMIT_KEYS);
const ALL_BUDGET_KEYS = new Set([...INTEGER_BUDGET_KEYS, ...FLOAT_BUDGET_KEYS, 'generated']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeStringToken(value) {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toLowerCase();
  return clean.length > 0 ? clean : null;
}

/**
 * Parses a boolean-like cell/value strictly (`true`/`false`/`yes`/`no`/`1`/`0`).
 * Returns `undefined` when absent/empty, or `null` when unrecognized.
 * @param {unknown} value
 * @returns {boolean | undefined | null}
 */
export function parseBooleanFlag(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value === 'string') {
    const clean = value.trim().toLowerCase();
    if (!clean) return undefined;
    if (['true', 'yes', 'y', '1', 'allow', 'allowed', 'on'].includes(clean)) return true;
    if (['false', 'no', 'n', '0', 'deny', 'denied', 'off', 'none', 'disabled'].includes(clean)) return false;
    return null;
  }
  return null;
}

/**
 * Normalizes a task's pin flags from flat (`enginePin`, `modelPin`) or nested (`pins: { engine, model }`).
 * Returns `{ enginePin, modelPin }` with booleans only when explicitly specified.
 * @param {Record<string, any>} raw
 * @returns {{ enginePin?: boolean, modelPin?: boolean }}
 */
export function extractPins(raw) {
  if (!isPlainObject(raw)) return {};
  const pinsObj = isPlainObject(raw.pins) ? raw.pins : null;
  const rawEnginePin = raw.enginePin !== undefined ? raw.enginePin : pinsObj?.engine;
  const rawModelPin = raw.modelPin !== undefined ? raw.modelPin : pinsObj?.model;
  const out = {};
  if (typeof rawEnginePin === 'boolean') out.enginePin = rawEnginePin;
  else {
    const parsed = parseBooleanFlag(rawEnginePin);
    if (typeof parsed === 'boolean') out.enginePin = parsed;
  }
  if (typeof rawModelPin === 'boolean') out.modelPin = rawModelPin;
  else {
    const parsed = parseBooleanFlag(rawModelPin);
    if (typeof parsed === 'boolean') out.modelPin = parsed;
  }
  return out;
}

/**
 * Returns whether a task's engine is explicitly pinned.
 * @param {Record<string, any> | null | undefined} task
 * @returns {boolean}
 */
export function isEnginePinned(task) {
  if (!isPlainObject(task)) return false;
  if (typeof task.enginePin === 'boolean') return task.enginePin;
  if (isPlainObject(task.pins) && typeof task.pins.engine === 'boolean') return task.pins.engine;
  return false;
}

/**
 * Returns whether a task's model is explicitly pinned.
 * @param {Record<string, any> | null | undefined} task
 * @returns {boolean}
 */
export function isModelPinned(task) {
  if (!isPlainObject(task)) return false;
  if (typeof task.modelPin === 'boolean') return task.modelPin;
  if (isPlainObject(task.pins) && typeof task.pins.model === 'boolean') return task.pins.model;
  return false;
}

/**
 * Normalizes execution policy fields present on a raw task/plan item without inventing
 * defaults for unspecified fields (so legacy rows keep their exact shape).
 * @param {Record<string, any>} raw
 * @returns {Record<string, any>}
 */
export function pickExecutionPolicy(raw) {
  if (!isPlainObject(raw)) return {};
  const out = {};

  const role = normalizeStringToken(raw.role);
  if (role) out.role = role;

  const rawDiff = raw.difficulty !== undefined ? raw.difficulty : raw.complexity;
  if (rawDiff !== undefined && rawDiff !== null && String(rawDiff).trim() !== '') {
    out.difficulty = normalizeStringToken(rawDiff) ?? rawDiff;
  }

  const rawEffort = raw.effort !== undefined ? raw.effort : raw.reasoningEffort;
  if (rawEffort !== undefined && rawEffort !== null && String(rawEffort).trim() !== '') {
    out.effort = normalizeStringToken(rawEffort) ?? rawEffort;
  }

  const pins = extractPins(raw);
  if (pins.enginePin !== undefined) out.enginePin = pins.enginePin;
  if (pins.modelPin !== undefined) out.modelPin = pins.modelPin;

  const rawFallback = raw.allowFallback !== undefined ? raw.allowFallback : raw.fallback;
  if (rawFallback !== undefined && rawFallback !== null && rawFallback !== '') {
    const parsed = parseBooleanFlag(rawFallback);
    out.allowFallback = parsed === null ? rawFallback : parsed;
  }

  if (isPlainObject(raw.limits)) {
    const limits = {};
    for (const [k, v] of Object.entries(raw.limits)) {
      if (v !== undefined && v !== null && v !== '') limits[k] = v;
    }
    if (Object.keys(limits).length > 0) out.limits = limits;
  }

  if (isPlainObject(raw.budget)) {
    const budget = {};
    for (const [k, v] of Object.entries(raw.budget)) {
      if (v !== undefined && v !== null && v !== '') {
        budget[k] = k === 'generated' && Array.isArray(v) ? [...v] : v;
      }
    }
    if (Object.keys(budget).length > 0) out.budget = budget;
  }

  return out;
}

/**
 * Returns the allowed reasoning efforts for a given engine ID.
 * Unknown engines fall back to `EFFORT_LEVELS`.
 * @param {string | null | undefined} engine
 * @returns {readonly string[]}
 */
export function allowedEffortsForEngine(engine) {
  const key = normalizeStringToken(engine);
  if (key && Object.prototype.hasOwnProperty.call(ENGINE_EFFORT_LEVELS, key)) {
    return ENGINE_EFFORT_LEVELS[key];
  }
  return EFFORT_LEVELS;
}

/**
 * Validates execution policy fields on a task or plan row.
 * All fields are optional so legacy tasks/plans remain valid.
 * @param {Record<string, any>} task
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateExecutionPolicy(task) {
  const errors = [];
  if (!isPlainObject(task)) return { ok: true, errors };

  const label = typeof task.title === 'string' && task.title.trim()
    ? `Task "${task.title.trim()}"`
    : (typeof task.task === 'string' && task.task.trim() ? `Task "${task.task.trim()}"` : 'Task');

  if (task.role !== undefined && task.role !== null && task.role !== '') {
    if (typeof task.role !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(task.role.trim())) {
      errors.push(`${label} has invalid role "${String(task.role)}"`);
    }
  }

  const rawDiff = task.difficulty !== undefined ? task.difficulty : task.complexity;
  if (rawDiff !== undefined && rawDiff !== null && String(rawDiff).trim() !== '') {
    const diff = normalizeStringToken(rawDiff);
    if (!diff || !DIFFICULTY_LEVELS.includes(diff)) {
      errors.push(
        `${label} has invalid difficulty "${String(rawDiff)}" (expected one of: ${DIFFICULTY_LEVELS.join(', ')})`,
      );
    }
  }

  const rawEffort = task.effort !== undefined ? task.effort : task.reasoningEffort;
  if (rawEffort !== undefined && rawEffort !== null && String(rawEffort).trim() !== '') {
    const effort = normalizeStringToken(rawEffort);
    const allowed = allowedEffortsForEngine(task.engine);
    if (!effort || !allowed.includes(effort)) {
      const scope = task.engine ? ` for engine "${task.engine}"` : '';
      errors.push(
        `${label} has invalid effort "${String(rawEffort)}"${scope} (expected one of: ${allowed.join(', ')})`,
      );
    }
  }

  const pinsObj = isPlainObject(task.pins) ? task.pins : null;
  if (task.enginePin !== undefined && typeof task.enginePin !== 'boolean') {
    errors.push(`${label} enginePin must be a boolean`);
  }
  if (pinsObj?.engine !== undefined && typeof pinsObj.engine !== 'boolean') {
    errors.push(`${label} pins.engine must be a boolean`);
  }
  if (task.modelPin !== undefined && typeof task.modelPin !== 'boolean') {
    errors.push(`${label} modelPin must be a boolean`);
  }
  if (pinsObj?.model !== undefined && typeof pinsObj.model !== 'boolean') {
    errors.push(`${label} pins.model must be a boolean`);
  }

  if (isEnginePinned(task) && !(typeof task.engine === 'string' && task.engine.trim().length > 0)) {
    errors.push(`${label} sets enginePin=true without specifying an engine`);
  }
  if (isModelPinned(task) && !(typeof task.model === 'string' && task.model.trim().length > 0)) {
    errors.push(`${label} sets modelPin=true without specifying a model`);
  }

  const rawFallback = task.allowFallback !== undefined ? task.allowFallback : task.fallback;
  if (rawFallback !== undefined && rawFallback !== null && rawFallback !== '') {
    if (typeof rawFallback !== 'boolean') {
      errors.push(`${label} allowFallback must be a boolean`);
    }
  }

  if (task.limits !== undefined && task.limits !== null) {
    if (!isPlainObject(task.limits)) {
      errors.push(`${label} limits must be an object`);
    } else {
      for (const [key, value] of Object.entries(task.limits)) {
        if (value === undefined || value === null) continue;
        if (!ALL_LIMIT_KEYS.has(key)) {
          errors.push(`${label} has unknown limit "${key}"`);
          continue;
        }
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
          errors.push(`${label} limit "${key}" must be a non-negative integer`);
        }
      }
    }
  }

  if (task.budget !== undefined && task.budget !== null) {
    if (!isPlainObject(task.budget)) {
      errors.push(`${label} budget must be an object`);
    } else {
      for (const [key, value] of Object.entries(task.budget)) {
        if (value === undefined || value === null) continue;
        if (!ALL_BUDGET_KEYS.has(key)) {
          errors.push(`${label} has unknown budget field "${key}"`);
          continue;
        }
        if (key === 'generated') {
          if (!Array.isArray(value) || value.some((g) => typeof g !== 'string')) {
            errors.push(`${label} budget "generated" must be an array of strings`);
          }
          continue;
        }
        if (INTEGER_BUDGET_KEYS.includes(key)) {
          if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
            errors.push(`${label} budget "${key}" must be a non-negative integer`);
          }
          continue;
        }
        if (FLOAT_BUDGET_KEYS.includes(key)) {
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
            errors.push(`${label} budget "${key}" must be a non-negative number`);
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Validates execution policy across a list of tasks, aggregating all errors.
 * @param {Array<Record<string, any>>} tasks
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateTaskPolicies(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const errors = [];
  for (const task of list) {
    const res = validateExecutionPolicy(task);
    if (!res.ok) errors.push(...res.errors);
  }
  return { ok: errors.length === 0, errors };
}

/**
 * True when a task specifies any non-default execution policy field that requires
 * persistence in `batch_tasks` execution policy columns.
 * @param {Record<string, any>} policy
 * @returns {boolean}
 */
export function hasNonDefaultExecutionPolicy(policy) {
  if (!isPlainObject(policy)) return false;
  if (policy.role) return true;
  if (policy.difficulty) return true;
  if (policy.effort) return true;
  if (policy.enginePin === true) return true;
  if (policy.modelPin === true) return true;
  if (policy.allowFallback === false) return true;
  if (isPlainObject(policy.limits) && Object.keys(policy.limits).length > 0) return true;
  if (isPlainObject(policy.budget) && Object.keys(policy.budget).length > 0) return true;
  return false;
}
