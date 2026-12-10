/**
 * Pure domain rules for loop/goal/project/repo playbooks:
 * kinds, scope & text caps, entry normalization, prompt selection, and formatting.
 * No database or I/O dependencies.
 */

export const PLAYBOOK_KINDS = Object.freeze([
  'rule',
  'pitfall',
  'decision',
  'reference',
]);

export const PLAYBOOK_LIMITS = Object.freeze({
  text: 280,
  loop: 12,
  project: 12,
  step: 4,
  goal: 8,
  repo: 8,
});

const VALID_SCOPES = new Set(['loop', 'step', 'goal', 'project', 'repo']);

const KIND_ALIASES = new Map([
  ['rule', 'rule'],
  ['rules', 'rule'],
  ['pitfall', 'pitfall'],
  ['pitfalls', 'pitfall'],
  ['gotcha', 'pitfall'],
  ['gotchas', 'pitfall'],
  ['decision', 'decision'],
  ['decisions', 'decision'],
  ['standing_decision', 'decision'],
  ['standing_decisions', 'decision'],
  ['reference', 'reference'],
  ['references', 'reference'],
  ['ref', 'reference'],
  ['refs', 'reference'],
]);

const KIND_HEADINGS = Object.freeze({
  rule: 'Rules (must follow)',
  pitfall: 'Pitfalls',
  decision: 'Standing decisions (decide without asking)',
  reference: 'References',
});

const KIND_PRIORITY = new Map(PLAYBOOK_KINDS.map((k, idx) => [k, idx]));

const SCOPE_PRIORITY = new Map([
  ['step', 0],
  ['goal', 1],
  ['loop', 2],
  ['repo', 3],
  ['project', 4],
]);

function cleanString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\r\n?/g, '\n').trim();
  return trimmed || null;
}

function cleanScopeId(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return cleanString(value);
}

function normalizeKind(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!key) return null;
  return KIND_ALIASES.get(key) ?? null;
}

function resolveScopeName(raw) {
  const explicitRaw = raw.scope ?? raw.scopeType ?? raw.scope_type;
  if (explicitRaw !== undefined && explicitRaw !== null && explicitRaw !== '') {
    if (typeof explicitRaw !== 'string') return { valid: false, scope: null };
    const norm = explicitRaw.trim().toLowerCase();
    if (!norm) return { valid: true, scope: null };
    if (!VALID_SCOPES.has(norm)) return { valid: false, scope: null };
    return { valid: true, scope: norm };
  }
  return { valid: true, scope: null };
}

function extractRawText(raw) {
  const direct = cleanString(raw.text);
  if (direct) return direct;

  const title = cleanString(raw.title);
  const candidates = [raw.content, raw.body, raw.value];
  let body = null;
  for (const c of candidates) {
    if (typeof c === 'string') {
      const cleaned = cleanString(c);
      if (cleaned) {
        body = cleaned;
        break;
      }
    }
  }
  if (title && body) {
    return title === body ? title : `${title}: ${body}`;
  }
  return body || title || null;
}

function scopeBucketKey(entry) {
  if (!entry.scope) return null;
  if (entry.scope === 'step') {
    const stepPart = entry.stepKey ?? 'default';
    return entry.loopId != null ? `${entry.loopId}:${stepPart}` : stepPart;
  }
  return entry.scopeId != null ? String(entry.scopeId) : 'default';
}

function isInactive(raw) {
  const status = typeof raw?.status === 'string' ? raw.status.trim().toLowerCase() : '';
  return (
    raw?.active === false ||
    raw?.enabled === false ||
    raw?.archived === true ||
    status === 'retired' ||
    status === 'archived'
  );
}

/**
 * Normalizes a raw playbook entry object into canonical shape, or returns `null` if invalid.
 * Trims text and caps it at `PLAYBOOK_LIMITS.text` (280 characters).
 * @param {unknown} raw
 * @returns {{
 *   kind: 'rule' | 'pitfall' | 'decision' | 'reference',
 *   text: string,
 *   scope: 'loop' | 'step' | 'goal' | 'project' | 'repo' | null,
 *   scopeId: string | number | null,
 *   stepKey: string | null,
 *   id?: string | number,
 *   loopId?: string | number,
 *   goalId?: string | number,
 *   project?: string,
 *   repo?: string,
 *   active?: boolean,
 *   createdAt?: string,
 *   updatedAt?: string,
 * } | null}
 */
export function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const kind = normalizeKind(raw.kind ?? raw.type);
  if (!kind) return null;

  const rawText = extractRawText(raw);
  if (!rawText) return null;

  const text = rawText.slice(0, PLAYBOOK_LIMITS.text).trimEnd();
  if (!text) return null;

  const scopeCheck = resolveScopeName(raw);
  if (!scopeCheck.valid) return null;

  const fallbackScopeId = cleanScopeId(raw.scopeId ?? raw.scope_id ?? raw.target);

  const stepKey =
    cleanString(raw.stepKey ?? raw.step_key ?? raw.step) ??
    (scopeCheck.scope === 'step' && typeof fallbackScopeId === 'string' ? fallbackScopeId : null);

  const loopId =
    cleanScopeId(raw.loopId ?? raw.loop_id ?? raw.loop) ??
    (scopeCheck.scope === 'loop' ? fallbackScopeId : null);

  const goalId =
    cleanScopeId(raw.goalId ?? raw.goal_id ?? raw.goal) ??
    (scopeCheck.scope === 'goal' ? fallbackScopeId : null);

  const project =
    cleanString(raw.project) ??
    (scopeCheck.scope === 'project' && typeof fallbackScopeId === 'string' ? fallbackScopeId : null);

  const repo =
    cleanString(raw.repo) ??
    (scopeCheck.scope === 'repo' && typeof fallbackScopeId === 'string' ? fallbackScopeId : null);

  let scope = scopeCheck.scope;
  if (!scope) {
    if (stepKey != null) scope = 'step';
    else if (goalId != null) scope = 'goal';
    else if (loopId != null) scope = 'loop';
    else if (repo != null) scope = 'repo';
    else if (project != null) scope = 'project';
  }

  let scopeId = null;
  if (scope === 'step') scopeId = stepKey ?? (typeof fallbackScopeId === 'string' ? fallbackScopeId : null);
  else if (scope === 'loop') scopeId = loopId ?? fallbackScopeId;
  else if (scope === 'goal') scopeId = goalId ?? fallbackScopeId;
  else if (scope === 'project') scopeId = project ?? (typeof fallbackScopeId === 'string' ? fallbackScopeId : null);
  else if (scope === 'repo') scopeId = repo ?? (typeof fallbackScopeId === 'string' ? fallbackScopeId : null);

  const entry = {
    kind,
    text,
    scope,
    scopeId,
    stepKey,
  };

  if (raw.id != null && raw.id !== '') entry.id = raw.id;
  if (loopId != null) entry.loopId = loopId;
  if (goalId != null) entry.goalId = goalId;
  if (project != null) entry.project = project;
  if (repo != null) entry.repo = repo;
  const status = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : '';
  if (typeof raw.active === 'boolean') entry.active = raw.active;
  else if (
    raw.enabled === false ||
    raw.archived === true ||
    status === 'retired' ||
    status === 'archived'
  ) {
    entry.active = false;
  }
  const createdAt = cleanString(raw.createdAt ?? raw.created_at);
  if (createdAt) entry.createdAt = createdAt;
  const updatedAt = cleanString(raw.updatedAt ?? raw.updated_at);
  if (updatedAt) entry.updatedAt = updatedAt;

  return entry;
}

/**
 * Checks whether a list of playbook entries respects `PLAYBOOK_LIMITS`
 * (text length <= 280 and per-scope entry counts: loop/project 12, step 4, goal/repo 8).
 * @param {unknown} entries
 * @returns {{
 *   ok: boolean,
 *   violations: Array<{
 *     type: 'scope' | 'text',
 *     scope: string | null,
 *     scopeId: string | number | null,
 *     key: string,
 *     limit: number,
 *     count: number,
 *     index?: number,
 *     message: string,
 *   }>,
 *   counts: Record<string, number>,
 * }}
 */
export function checkCaps(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { ok: true, violations: [], counts: {} };
  }

  const violations = [];
  const counts = {};
  const bucketMeta = new Map();

  entries.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    if (isInactive(raw)) return;

    const rawText = extractRawText(raw);
    const entry = normalizeEntry(raw);

    if (rawText && rawText.length > PLAYBOOK_LIMITS.text) {
      violations.push({
        type: 'text',
        scope: entry?.scope ?? null,
        scopeId: entry?.scopeId ?? null,
        key: `text:${index}`,
        limit: PLAYBOOK_LIMITS.text,
        count: rawText.length,
        index,
        message: `Entry ${index} text length ${rawText.length} exceeds limit of ${PLAYBOOK_LIMITS.text}`,
      });
    }

    if (!entry || !entry.scope) return;

    const bucket = scopeBucketKey(entry);
    const compositeKey = `${entry.scope}:${bucket}`;
    counts[compositeKey] = (counts[compositeKey] ?? 0) + 1;
    if (!bucketMeta.has(compositeKey)) {
      bucketMeta.set(compositeKey, { scope: entry.scope, scopeId: entry.scopeId });
    }
  });

  for (const [key, count] of Object.entries(counts)) {
    const meta = bucketMeta.get(key);
    const limit = PLAYBOOK_LIMITS[meta.scope];
    if (typeof limit === 'number' && count > limit) {
      violations.push({
        type: 'scope',
        scope: meta.scope,
        scopeId: meta.scopeId,
        key,
        limit,
        count,
        message: `Scope "${key}" has ${count} entries, exceeding limit of ${limit}`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    counts,
  };
}

function matchesOptionalScopeFilter(entryValue, filterValue, { caseInsensitive = false } = {}) {
  if (filterValue === undefined || filterValue === null || filterValue === '') {
    return true;
  }
  if (entryValue === undefined || entryValue === null) {
    return true;
  }
  const a = String(entryValue).trim();
  const b = String(filterValue).trim();
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Selects active, matching playbook entries for prompt injection.
 * Step-scoped entries are included only when `stepKey` is provided and matches `entry.stepKey`.
 * Entries are deduplicated by `(kind, text)`, ordered by kind and scope specificity, and bounded by `PLAYBOOK_LIMITS`.
 * @param {{
 *   entries?: unknown,
 *   stepKey?: string | null,
 *   loopId?: string | number | null,
 *   goalId?: string | number | null,
 *   project?: string | null,
 *   repo?: string | null,
 * }} [input]
 */
export function selectForPrompt(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const list = Array.isArray(opts.entries) ? opts.entries : [];
  if (list.length === 0) return [];

  const targetStepKey = cleanString(opts.stepKey);

  const candidates = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    if (isInactive(raw)) continue;

    const entry = normalizeEntry(raw);
    if (!entry) continue;

    if (entry.scope === 'step' || entry.stepKey != null) {
      if (!targetStepKey || entry.stepKey !== targetStepKey) {
        continue;
      }
    }

    if (!matchesOptionalScopeFilter(entry.loopId, opts.loopId)) continue;
    if (!matchesOptionalScopeFilter(entry.goalId, opts.goalId)) continue;
    if (!matchesOptionalScopeFilter(entry.project, opts.project, { caseInsensitive: true })) continue;
    if (!matchesOptionalScopeFilter(entry.repo, opts.repo)) continue;

    candidates.push(entry);
  }

  candidates.sort((a, b) => {
    const kindDiff = (KIND_PRIORITY.get(a.kind) ?? 99) - (KIND_PRIORITY.get(b.kind) ?? 99);
    if (kindDiff !== 0) return kindDiff;
    const scopeA = a.scope ? (SCOPE_PRIORITY.get(a.scope) ?? 99) : 99;
    const scopeB = b.scope ? (SCOPE_PRIORITY.get(b.scope) ?? 99) : 99;
    return scopeA - scopeB;
  });

  const seenText = new Set();
  const scopeCounts = new Map();
  const selected = [];

  for (const entry of candidates) {
    const dedupKey = `${entry.kind}\0${entry.text}`;
    if (seenText.has(dedupKey)) continue;

    if (entry.scope) {
      const compositeKey = `${entry.scope}:${scopeBucketKey(entry)}`;
      const current = scopeCounts.get(compositeKey) ?? 0;
      const limit = PLAYBOOK_LIMITS[entry.scope];
      if (typeof limit === 'number' && current >= limit) {
        continue;
      }
      scopeCounts.set(compositeKey, current + 1);
    }

    seenText.add(dedupKey);
    selected.push(entry);
  }

  return selected;
}

function formatScopeTag(entry) {
  if (!entry.scope) return 'global';
  return entry.scopeId != null ? `${entry.scope}:${entry.scopeId}` : entry.scope;
}

/**
 * Formats playbook entries grouped by kind into a Markdown prompt block.
 * Group headings:
 * - "Rules (must follow)"
 * - "Pitfalls"
 * - "Standing decisions (decide without asking)"
 * - "References"
 * Returns `''` when no valid active entries exist.
 * @param {unknown} entries
 * @param {{ heading?: string | null, includeScope?: boolean } | string} [options]
 * @returns {string}
 */
export function formatPlaybookBlock(entries, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return '';
  }

  const opts =
    typeof options === 'string'
      ? { heading: options }
      : options && typeof options === 'object'
        ? options
        : {};

  const groups = new Map(PLAYBOOK_KINDS.map((kind) => [kind, []]));
  let total = 0;

  for (const raw of entries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    if (isInactive(raw)) continue;
    const entry = normalizeEntry(raw);
    if (!entry) continue;
    groups.get(entry.kind).push(entry);
    total += 1;
  }

  if (total === 0) return '';

  const rawHeading = opts.heading === undefined ? '## Playbook' : opts.heading;
  const heading = typeof rawHeading === 'string' ? rawHeading.trim() : '';

  const parts = [];
  if (heading) {
    parts.push(heading);
  }

  for (const kind of PLAYBOOK_KINDS) {
    const group = groups.get(kind);
    if (!group || group.length === 0) continue;

    const lines = [`### ${KIND_HEADINGS[kind]}`];
    for (const entry of group) {
      const body = entry.text.replace(/\n/g, '\n  ');
      lines.push(opts.includeScope ? `- [${formatScopeTag(entry)}] ${body}` : `- ${body}`);
    }
    parts.push(lines.join('\n'));
  }

  return parts.join('\n\n');
}
