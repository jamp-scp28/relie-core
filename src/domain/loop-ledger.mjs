/**
 * Pure domain rules for goal loop progress ledgers: normalizing template steps,
 * merging persisted ledger rows with template definitions, selecting the next
 * actionable item, and normalizing progress updates from coordinator/step outputs.
 */

export const LEDGER_STATUSES = Object.freeze([
  'pending',
  'in_progress',
  'interrupted',
  'done',
  'failed',
  'blocked',
  'skipped',
]);

const STEP_KEY_PREFIX_RE = /^[\w-]{1,40}$/;

const PROGRESS_BLOCK_RE =
  /<(?:loop-progress|progress|loop-ledger|ledger-updates)\b[^>]*>([\s\S]*?)<\/(?:loop-progress|progress|loop-ledger|ledger-updates)>/gi;

const STATUS_ALIASES = new Map([
  ['pending', 'pending'],
  ['todo', 'pending'],
  ['queued', 'pending'],
  ['open', 'pending'],
  ['in_progress', 'in_progress'],
  ['inprogress', 'in_progress'],
  ['running', 'in_progress'],
  ['active', 'in_progress'],
  ['started', 'in_progress'],
  ['interrupted', 'interrupted'],
  ['working', 'in_progress'],
  ['done', 'done'],
  ['completed', 'done'],
  ['complete', 'done'],
  ['passed', 'done'],
  ['success', 'done'],
  ['ok', 'done'],
  ['finished', 'done'],
  ['failed', 'failed'],
  ['fail', 'failed'],
  ['error', 'failed'],
  ['errored', 'failed'],
  ['blocked', 'blocked'],
  ['paused', 'blocked'],
  ['waiting', 'blocked'],
  ['skipped', 'skipped'],
  ['skip', 'skipped'],
]);

const LINE_STATUS_SET = new Set([
  'pending',
  'in_progress',
  'running',
  'interrupted',
  'done',
  'completed',
  'failed',
  'blocked',
  'skipped',
]);

const SINGLE_UPDATE_KEYS = new Set([
  'key',
  'stepKey',
  'step_key',
  'step',
  'id',
  'status',
  'state',
  'outcome',
  'summary',
  'note',
  'message',
  'reason',
  'detail',
  'result',
  'refs',
  'refs_json',
  'refsJson',
  'references',
  'ref',
  'attempts',
  'attempt_count',
  'attemptCount',
]);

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

function stripCodeFences(raw) {
  const trimmed = raw.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

/**
 * Normalizes a raw ledger status string (or alias) to one of `LEDGER_STATUSES`, or `null`.
 * @param {unknown} raw
 * @returns {'pending' | 'in_progress' | 'done' | 'failed' | 'blocked' | 'skipped' | null}
 */
export function normalizeLedgerStatus(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (!cleaned) return null;
  return STATUS_ALIASES.get(cleaned) ?? null;
}

function normalizeAttempts(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.trunc(raw));
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    return Number.parseInt(raw.trim(), 10);
  }
  return 0;
}

function normalizeRefs(raw) {
  let items;
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        items = Array.isArray(parsed) ? parsed : [trimmed];
      } catch {
        items = [trimmed];
      }
    } else {
      items = [trimmed];
    }
  } else {
    return [];
  }

  const out = [];
  const seenStrings = new Set();
  for (const entry of items) {
    if (entry == null) continue;
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (trimmed && !seenStrings.has(trimmed)) {
        seenStrings.add(trimmed);
        out.push(trimmed);
      }
    } else if (typeof entry === 'number' && Number.isFinite(entry)) {
      const str = String(entry);
      if (!seenStrings.has(str)) {
        seenStrings.add(str);
        out.push(str);
      }
    } else if (typeof entry === 'object') {
      out.push({ ...entry });
    }
  }
  return out;
}

function uniqueStepKey(baseKey, index, seenKeys) {
  if (!seenKeys.has(baseKey)) {
    seenKeys.add(baseKey);
    return baseKey;
  }
  let suffix = index;
  let candidate = `${baseKey}-${suffix}`;
  while (seenKeys.has(candidate)) {
    suffix += 1;
    candidate = `${baseKey}-${suffix}`;
  }
  seenKeys.add(candidate);
  return candidate;
}

/**
 * Normalizes raw loop template steps into `[{ key, title, prompt, index }]`.
 * Key priority: object `id`/`key`, else `key:` prefix on a string step matching
 * `/^[\w-]{1,40}$/`, else `step-<index>`.
 * @param {unknown} steps
 * @returns {Array<{ key: string, title: string, prompt: string, index: number }>}
 */
export function normalizeTemplateSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return [];

  const out = [];
  const seenKeys = new Set();

  for (const step of steps) {
    const index = out.length;

    if (typeof step === 'string') {
      const trimmed = step.trim();
      if (!trimmed) continue;

      const colonIdx = trimmed.indexOf(':');
      const prefix = colonIdx > 0 ? trimmed.slice(0, colonIdx) : '';
      const restRaw = colonIdx > 0 ? trimmed.slice(colonIdx + 1) : '';
      const hasKeyPrefix =
        colonIdx > 0 && STEP_KEY_PREFIX_RE.test(prefix) && !restRaw.startsWith('//');

      const baseKey = hasKeyPrefix ? prefix : `step-${index}`;
      const key = uniqueStepKey(baseKey, index, seenKeys);
      const prompt = hasKeyPrefix ? restRaw.trim() : trimmed;
      const title = hasKeyPrefix ? prefix : trimmed;

      out.push({ key, title, prompt, index });
      continue;
    }

    if (step && typeof step === 'object' && !Array.isArray(step)) {
      const explicitKey = firstNonEmptyString(step.id, step.key);
      const baseKey = explicitKey || `step-${index}`;
      const key = uniqueStepKey(baseKey, index, seenKeys);
      const prompt = firstNonEmptyString(step.prompt, step.description, step.text) ?? '';
      const title =
        firstNonEmptyString(step.title, step.name, step.label) ||
        explicitKey ||
        prompt ||
        key;

      const normalized = { key, title, prompt, index };
      if (Array.isArray(step.effects)) normalized.effects = step.effects;
      if (Array.isArray(step.jobs)) normalized.jobs = step.jobs;
      out.push(normalized);
    }
  }

  return out;
}

function extractRowKey(row) {
  if (!row || typeof row !== 'object') return null;
  return firstNonEmptyString(
    row.key,
    row.stepKey,
    row.step_key,
    typeof row.id === 'string' ? row.id : null,
  );
}

/**
 * Merges normalized `templateSteps` with persisted ledger `rows`.
 * Missing rows default to `'pending'`; rows whose keys are not in the template
 * are preserved with `retired: true`.
 * @param {unknown} templateSteps
 * @param {unknown} rows
 * @returns {Array<{
 *   key: string,
 *   title: string,
 *   prompt: string,
 *   status: 'pending' | 'in_progress' | 'done' | 'failed' | 'blocked' | 'skipped',
 *   attempts: number,
 *   summary: string,
 *   refs: unknown[],
 *   source: string,
 *   retired: boolean,
 * }>}
 */
export function mergeLedger(templateSteps, rows = []) {
  const normalizedSteps = normalizeTemplateSteps(templateSteps);
  const rowList = Array.isArray(rows) ? rows : [];

  const rowByKey = new Map();
  const orderedRowKeys = [];
  for (const row of rowList) {
    const key = extractRowKey(row);
    if (!key) continue;
    if (!rowByKey.has(key)) orderedRowKeys.push(key);
    rowByKey.set(key, row);
  }

  const templateKeys = new Set();
  const merged = [];

  for (const step of normalizedSteps) {
    templateKeys.add(step.key);
    const row = rowByKey.get(step.key);
    if (!row) {
      merged.push({
        key: step.key,
        title: step.title,
        prompt: step.prompt,
        status: 'pending',
        attempts: 0,
        summary: '',
        refs: [],
        source: 'template',
        retired: false,
      });
      continue;
    }

    merged.push({
      key: step.key,
      title: step.title || firstNonEmptyString(row.title) || step.key,
      prompt: step.prompt || firstNonEmptyString(row.prompt) || '',
      status: normalizeLedgerStatus(row.status) ?? 'pending',
      attempts: normalizeAttempts(row.attempts ?? row.attempt_count ?? row.attemptCount),
      summary: firstNonEmptyString(row.summary, row.note, row.result) ?? '',
      refs: normalizeRefs(row.refs ?? row.refs_json ?? row.refsJson),
      source: firstNonEmptyString(row.source) ?? 'template',
      retired: false,
    });
  }

  for (const key of orderedRowKeys) {
    if (templateKeys.has(key)) continue;
    const row = rowByKey.get(key);
    merged.push({
      key,
      title: firstNonEmptyString(row.title) ?? key,
      prompt: firstNonEmptyString(row.prompt) ?? '',
      status: normalizeLedgerStatus(row.status) ?? 'pending',
      attempts: normalizeAttempts(row.attempts ?? row.attempt_count ?? row.attemptCount),
      summary: firstNonEmptyString(row.summary, row.note, row.result) ?? '',
      refs: normalizeRefs(row.refs ?? row.refs_json ?? row.refsJson),
      source: firstNonEmptyString(row.source) ?? 'ledger',
      retired: true,
    });
  }

  return merged;
}

/**
 * Selects the next actionable non-retired item from a merged ledger:
 * prefers the first `'in_progress'` item, then the first `'pending'` or `'failed'` item.
 * Returns `null` if nothing actionable remains.
 * @param {unknown} items
 */
export function nextLedgerItem(items) {
  if (!Array.isArray(items) || items.length === 0) return null;

  const active = items.filter((item) => item && typeof item === 'object' && !item.retired);
  const inProgress = active.find((item) => normalizeLedgerStatus(item.status) === 'in_progress');
  if (inProgress) return inProgress;
  // A step cut off mid-run (its session died, e.g. before a resume) is picked up again before new work.
  const interrupted = active.find((item) => normalizeLedgerStatus(item.status) === 'interrupted');
  if (interrupted) return interrupted;

  const actionable = active.find((item) => {
    const status = normalizeLedgerStatus(item.status) ?? 'pending';
    return status === 'pending' || status === 'failed';
  });
  return actionable ?? null;
}

function extractUpdateKey(entry) {
  const direct = firstNonEmptyString(entry.key, entry.stepKey, entry.step_key);
  if (direct) return direct;
  if (typeof entry.step === 'number' && Number.isInteger(entry.step) && entry.step >= 0) {
    return `step-${entry.step}`;
  }
  if (typeof entry.step === 'string' && entry.step.trim()) {
    return entry.step.trim();
  }
  return firstNonEmptyString(entry.id);
}

function normalizeSingleUpdate(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const key = extractUpdateKey(entry);
  if (!key) return null;

  const status = normalizeLedgerStatus(entry.status ?? entry.state ?? entry.outcome);
  const summary =
    firstNonEmptyString(
      entry.summary,
      entry.note,
      entry.message,
      entry.reason,
      entry.detail,
      entry.result,
    ) ?? '';
  const refs = normalizeRefs(
    entry.refs ?? entry.refs_json ?? entry.refsJson ?? entry.references ?? entry.ref,
  );
  const hasAttempts =
    entry.attempts !== undefined ||
    entry.attempt_count !== undefined ||
    entry.attemptCount !== undefined;
  const attempts = hasAttempts
    ? normalizeAttempts(entry.attempts ?? entry.attempt_count ?? entry.attemptCount)
    : undefined;
  const title = firstNonEmptyString(entry.title) ?? undefined;
  const prompt = firstNonEmptyString(entry.prompt) ?? undefined;
  const source = firstNonEmptyString(entry.source) ?? undefined;
  const retired = typeof entry.retired === 'boolean' ? entry.retired : undefined;

  if (
    status === null &&
    !summary &&
    refs.length === 0 &&
    attempts === undefined &&
    title === undefined &&
    prompt === undefined &&
    source === undefined &&
    retired === undefined
  ) {
    return null;
  }

  return {
    key,
    status,
    summary,
    refs,
    ...(title !== undefined ? { title } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(attempts !== undefined ? { attempts } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(retired !== undefined ? { retired } : {}),
  };
}

function parseLineUpdates(text) {
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const colonMatch =
      /^(?:[-*•]\s*)?([\w-]{1,40})\s*:\s*([a-z][a-z_-]*(?:\s+progress)?)\b(?:\s*[-—:]\s*(.+)|\s+\((.+)\))?\s*$/i.exec(
        line,
      );
    if (colonMatch) {
      const statusToken = colonMatch[2].trim().toLowerCase().replace(/[\s-]+/g, '_');
      if (LINE_STATUS_SET.has(statusToken)) {
        const status = normalizeLedgerStatus(statusToken);
        const summary = (colonMatch[3] ?? colonMatch[4] ?? '').trim();
        out.push({ key: colonMatch[1], status, summary, refs: [] });
        continue;
      }
    }

    const bracketMatch =
      /^(?:[-*•]\s*)?\[([a-z][a-z_\s-]*)\]\s*([\w-]{1,40})(?:\s*[-—:]\s*(.+))?$/i.exec(line);
    if (bracketMatch) {
      const statusToken = bracketMatch[1].trim().toLowerCase().replace(/[\s-]+/g, '_');
      if (LINE_STATUS_SET.has(statusToken)) {
        const status = normalizeLedgerStatus(statusToken);
        const summary = (bracketMatch[3] ?? '').trim();
        out.push({ key: bracketMatch[2], status, summary, refs: [] });
      }
    }
  }
  return out;
}

function collectRawUpdates(raw) {
  if (raw == null) return [];

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];

    const blocks = [...trimmed.matchAll(PROGRESS_BLOCK_RE)].map((m) => m[1]);
    if (blocks.length > 0) {
      return blocks.flatMap((block) => collectRawUpdates(block));
    }

    const unfenced = stripCodeFences(trimmed);
    if (unfenced.startsWith('[') || unfenced.startsWith('{')) {
      try {
        return collectRawUpdates(JSON.parse(unfenced));
      } catch {
        // Fall through to line-based parsing.
      }
    }
    return parseLineUpdates(unfenced);
  }

  if (Array.isArray(raw)) {
    return raw.flatMap((item) => {
      if (typeof item === 'string') return collectRawUpdates(item);
      const normalized = normalizeSingleUpdate(item);
      return normalized ? [normalized] : [];
    });
  }

  if (typeof raw === 'object') {
    const nested = raw.updates ?? raw.progress ?? raw.items ?? raw.steps;
    if (Array.isArray(nested)) {
      return collectRawUpdates(nested);
    }

    const keys = Object.keys(raw);
    if (keys.some((k) => SINGLE_UPDATE_KEYS.has(k))) {
      const single = normalizeSingleUpdate(raw);
      return single ? [single] : [];
    }

    const out = [];
    for (const [key, value] of Object.entries(raw)) {
      const cleanKey = key.trim();
      if (!cleanKey) continue;
      if (typeof value === 'string') {
        const status = normalizeLedgerStatus(value);
        if (status) out.push({ key: cleanKey, status, summary: '', refs: [] });
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        const single = normalizeSingleUpdate({ ...value, key: cleanKey });
        if (single) out.push(single);
      }
    }
    return out;
  }

  return [];
}

/**
 * Normalizes raw progress updates (arrays, single objects, key-status maps, JSON strings,
 * `<loop-progress>` blocks, or structured status lines) into a deduplicated array of
 * `{ key, status, summary, refs, ... }` updates.
 * @param {unknown} raw
 */
export function normalizeProgressUpdates(raw) {
  const collected = collectRawUpdates(raw);
  if (collected.length === 0) return [];

  const byKey = new Map();
  for (const update of collected) {
    const prev = byKey.get(update.key);
    if (!prev) {
      byKey.set(update.key, update);
      continue;
    }
    byKey.set(update.key, {
      ...prev,
      ...update,
      status: update.status ?? prev.status,
      summary: update.summary || prev.summary,
      refs: normalizeRefs([...prev.refs, ...update.refs]),
    });
  }
  return [...byKey.values()];
}
