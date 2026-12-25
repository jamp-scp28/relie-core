/**
 * Batch & Gate modals modeled after Aether's batch manifest / approval gate UI
 * (`code.html` lines 857-1014 and 1381-1415).
 */
import { rich, notice, approval, reviewScope } from './batch-review.mjs';
import { h } from '../lib/h.mjs';
import { openModal } from './modal.mjs';

const FINAL_BATCH_STATUSES = new Set(['merged', 'cancelled', 'pr_open']);
const FAILED_STATUSES = new Set(['failed', 'error', 'blocked', 'conflict']);
const DONE_TASK_STATUSES = new Set(['done', 'completed', 'merged', 'pr_open']);
const RUNNING_STATUSES = new Set(['running', 'working']);

const DEFAULT_ENGINES = Object.freeze(['claude', 'agy', 'codex', 'deepseek']);
const DEFAULT_MODELS = Object.freeze({
  claude: Object.freeze([
    Object.freeze({ id: 'sonnet', label: 'Sonnet' }),
    Object.freeze({ id: 'opus', label: 'Opus' }),
    Object.freeze({ id: 'haiku', label: 'Haiku' }),
  ]),
  agy: Object.freeze([]),
  codex: Object.freeze([]),
  deepseek: Object.freeze([
    Object.freeze({ id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash' }),
    Object.freeze({ id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' }),
  ]),
});

function cleanStr(val) {
  return typeof val === 'string' ? val.trim() : '';
}

function normalizeFinish(value) {
  const v = cleanStr(value).toLowerCase();
  if (v === 'pr') return 'pr';
  if (v === 'stack' || v === 'stacked') return 'stack';
  return 'merge';
}

function layerStateTone(prState) {
  const s = cleanStr(prState).toLowerCase();
  if (!s) return 'pending';
  if (s === 'merged') return 'approved';
  if (s === 'open' || s === 'active') return 'running';
  if (s === 'closed' || s === 'abandoned' || s === 'failed' || s === 'conflict') return 'failed';
  return 'pending';
}

function taskKeyFor(task, origIdx = 0) {
  if (task?.id != null && String(task.id).trim() !== '') return String(task.id).trim();
  if (task?.proposalId != null && String(task.proposalId).trim() !== '') return `proposal:${task.proposalId}`;
  return `idx:${origIdx}`;
}

function normalizeModelEntries(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const id = typeof item === 'string' ? item.trim() : cleanStr(item?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item === 'object' && item && cleanStr(item.label) ? cleanStr(item.label) : id;
    out.push({ id, label });
  }
  return out;
}

/**
 * Normalizes a `/api/models` response into `{ engines: string[], models: Record<string, Array<{id, label}>> }`.
 * Ignores non-array metadata keys (e.g. `agyRefreshedAt`) and preserves any engine/model already on `target`.
 */
export function normalizeModelsCatalog(raw = null, target = null) {
  const rawEngines =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? Object.keys(raw).filter((k) => cleanStr(k) && Array.isArray(raw[k]))
      : [];

  const engines = [];
  const models = {};
  const addEngine = (eng, entries = null) => {
    const id = cleanStr(eng);
    if (!id) return;
    if (!Object.prototype.hasOwnProperty.call(models, id)) {
      engines.push(id);
      models[id] = [];
    }
    if (entries) {
      const seen = new Set(models[id].map((m) => m.id));
      for (const m of normalizeModelEntries(entries)) {
        if (!seen.has(m.id)) {
          seen.add(m.id);
          models[id].push(m);
        }
      }
    }
  };

  if (rawEngines.length > 0) {
    for (const eng of rawEngines) addEngine(eng, raw[eng]);
  } else {
    for (const eng of DEFAULT_ENGINES) addEngine(eng, DEFAULT_MODELS[eng] ?? []);
  }

  if (target && typeof target === 'object') {
    const planEng = cleanStr(target.engine);
    const planMod = cleanStr(target.model);
    if (planEng) addEngine(planEng, planMod ? [{ id: planMod, label: planMod }] : null);
    for (const t of Array.isArray(target.tasks) ? target.tasks : []) {
      const te = cleanStr(t?.engine);
      const tm = cleanStr(t?.model);
      if (te) addEngine(te, tm ? [{ id: tm, label: tm }] : null);
    }
  }

  return { engines, models };
}

function modelLabelFor(catalog, engine, modelId) {
  const id = cleanStr(modelId);
  if (!id) return 'Default (CLI)';
  const list = catalog?.models?.[cleanStr(engine)] ?? [];
  return list.find((m) => m.id === id)?.label ?? id;
}

function lookupTaskOverride(taskOverrides, task, origIdx = 0) {
  if (!taskOverrides) return null;
  const get = (k) => {
    if (k == null || k === '') return undefined;
    if (taskOverrides instanceof Map) return taskOverrides.get(k);
    if (typeof taskOverrides === 'object' && Object.prototype.hasOwnProperty.call(taskOverrides, k)) {
      return taskOverrides[k];
    }
    return undefined;
  };
  const candidates = [
    taskKeyFor(task, origIdx),
    task?.id != null ? String(task.id).trim() : null,
    task?.proposalId != null ? String(task.proposalId).trim() : null,
    task?.proposalId != null ? `proposal:${task.proposalId}` : null,
    `idx:${origIdx}`,
    String(origIdx),
  ];
  for (const key of candidates) {
    const found = get(key);
    if (found && typeof found === 'object') return found;
  }
  return null;
}

/**
 * Resolves a task's effective `{ engine, model, hasOverride }` given batch defaults and per-task overrides.
 * Precedence: per-task override > batch default > task's planned value.
 * Changing a task's engine drops any stale planned model from the previous engine.
 */
export function resolveTaskEngineModel(task, overrides = null, origIdx = 0) {
  const baseEngine = cleanStr(task?.engine);
  const baseModel = cleanStr(task?.model);
  const batchEngine = cleanStr(overrides?.engine);
  const batchModel = cleanStr(overrides?.model);

  const taskOvr = lookupTaskOverride(overrides?.taskOverrides, task, origIdx);
  const hasTaskEngine = taskOvr != null && cleanStr(taskOvr.engine) !== '';
  const taskEngineCleared = taskOvr != null && taskOvr.engine === '';
  const hasTaskModel = taskOvr != null && Object.prototype.hasOwnProperty.call(taskOvr, 'model') && taskOvr.model !== undefined;
  const taskModelVal = hasTaskModel ? cleanStr(taskOvr.model) : '';

  let engine = '';
  if (hasTaskEngine) {
    engine = cleanStr(taskOvr.engine);
  } else if (batchEngine) {
    engine = batchEngine;
  } else if (!taskEngineCleared && baseEngine) {
    engine = baseEngine;
  }

  let model = '';
  if (hasTaskModel && taskModelVal !== '') {
    model = taskModelVal;
  } else if (hasTaskModel && taskModelVal === '') {
    if (!hasTaskEngine && batchModel && (!batchEngine || engine === batchEngine)) {
      model = batchModel;
    } else {
      model = '';
    }
  } else if (batchModel && (!hasTaskEngine || (batchEngine && engine === batchEngine))) {
    model = batchModel;
  } else if (baseModel && (!engine || !baseEngine || engine === baseEngine)) {
    model = baseModel;
  }

  const hasOverride = Boolean(
    hasTaskEngine ||
      (hasTaskModel && taskModelVal !== '') ||
      (hasTaskModel && taskModelVal === '' && baseModel && !batchModel),
  );

  return { engine, model, hasOverride };
}

function formatEngineModelText(engine, model, { fallback = '' } = {}) {
  const eng = cleanStr(engine);
  const mod = cleanStr(model);
  if (eng && mod) return `${eng}:${mod}`;
  if (eng) return eng;
  if (mod) return mod;
  return fallback;
}

function renderSelect(props, options, currentValue) {
  const val = String(currentValue ?? '');
  const el = h(
    'select',
    props,
    ...options.map((opt) =>
      h(
        'option',
        {
          value: opt.value,
          ...(opt.value === val ? { selected: true } : {}),
        },
        opt.label,
      ),
    ),
  );
  el.value = val;
  return el;
}

function withDoc(doc, fn) {
  if (!doc || globalThis.document === doc) return fn();
  const prev = globalThis.document;
  globalThis.document = doc;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
}

async function defaultFetchJson(path, options = {}) {
  if (typeof globalThis.fetch !== 'function') {
    throw new Error('fetch implementation is not available');
  }
  const headers = {
    ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(options.headers ?? {}),
  };
  const res = await globalThis.fetch(path, { ...options, headers });
  const text = typeof res.text === 'function' ? await res.text() : '';
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!res.ok) {
    throw new Error(String(json?.error ?? json?.message ?? (text || res.statusText || `HTTP ${res.status}`)));
  }
  return json;
}

function createRequester({ fetchJson = null, call = null } = {}) {
  const getter = typeof fetchJson === 'function'
    ? fetchJson
    : typeof call === 'function'
      ? (path) => call(path, undefined, 'GET')
      : defaultFetchJson;

  const mutator = typeof call === 'function'
    ? (path, body, method = 'POST') => call(path, body, method)
    : typeof fetchJson === 'function'
      ? (path, body, method = 'POST') => fetchJson(path, { method, body: JSON.stringify(body ?? {}) })
      : (path, body, method = 'POST') => defaultFetchJson(path, { method, body: JSON.stringify(body ?? {}) });

  return {
    get: (path) => getter(path),
    post: (path, body = {}) => mutator(path, body, 'POST'),
  };
}

function isMergeTask(task) {
  const title = String(task?.title ?? '').toLowerCase();
  return title.startsWith('[merge') || title.startsWith('[resolve');
}

function isTaskSkipped(task) {
  return Boolean(task?.skip ?? task?.skipped) || String(task?.status ?? '').toLowerCase() === 'skipped';
}

function taskTitle(task, idx = 0) {
  return String(
    task?.title ??
      task?.task ??
      task?.shortTitle ??
      task?.instruction ??
      task?.prompt ??
      (task?.id != null ? `Task #${task.id}` : `Task ${idx + 1}`),
  ).trim();
}

function taskFiles(task) {
  const files = task?.ownedFiles ?? task?.owned_files;
  return Array.isArray(files) ? files.map((f) => String(f ?? '').trim()).filter(Boolean) : [];
}

/** Returns true when a gate proposal represents a push gate (handled via approveProposal). */
export function isPushGate(gate) {
  if (!gate) return false;
  if (typeof gate === 'object' && (gate.gateKind === 'push' || gate.kind === 'push')) return true;
  const raw = typeof gate === 'string' ? gate : (gate.text ?? gate.title ?? gate.summary ?? '');
  const clean = String(raw).replace(/^(\[Gate\])+\s*/i, '').trim();
  return /^push\b/i.test(clean);
}

/** Returns Aether-aligned badge metadata (`{ kind, tone, label, category }`) for a batch or plan. */
export function batchBadgeInfo(target, { isPlan = false, approved = false } = {}) {
  const status = String(target?.status ?? (isPlan ? 'draft' : 'pending')).toLowerCase();
  const tasks = Array.isArray(target?.tasks) ? target.tasks : [];
  const doneCount = tasks.filter((t) => DONE_TASK_STATUSES.has(String(t?.status ?? '').toLowerCase())).length;
  const pct = tasks.length > 0 ? Math.round((doneCount / tasks.length) * 100) : null;

  if (approved || (target?.requiresApproval && target?.approved)) {
    return {
      kind: 'batch_approved',
      tone: 'approved',
      label: target?.badge || 'Approved ✓',
      category: target?.category || 'Approved Work Batch',
    };
  }
  if (isPlan || status === 'draft' || status === 'plan' || (target?.requiresApproval && !target?.approved)) {
    return {
      kind: 'batch_approval',
      tone: 'approval',
      label: target?.badge || 'Approve Batch',
      category: target?.category || 'Human Approval Gate',
    };
  }
  if (status === 'merged' || status === 'completed' || status === 'done' || status === 'pr_open' || status === 'approved') {
    const defaultLabel =
      status === 'merged'
        ? 'Merged ✓'
        : status === 'pr_open'
          ? 'PR Open ✓'
          : status === 'approved'
            ? 'Approved ✓'
            : pct === 100
              ? '100% ✓'
              : 'Completed ✓';
    return {
      kind: 'batch_approved',
      tone: 'approved',
      label: target?.badge || defaultLabel,
      category: target?.category || 'Approved Work Batch',
    };
  }
  if (RUNNING_STATUSES.has(status)) {
    return {
      kind: 'session_running',
      tone: 'running',
      label: target?.badge || (pct != null ? `Running • ${pct}%` : 'Running'),
      category: target?.category || 'Running Work Batch',
    };
  }
  if (status === 'blocked' || status === 'waiting' || status === 'paused') {
    const label = status === 'blocked' ? 'Blocked' : status === 'paused' ? 'Paused' : 'Waiting';
    return {
      kind: 'batch_approval',
      tone: 'approval',
      label: target?.badge || label,
      category: target?.category || 'Human Approval Gate',
    };
  }
  if (FAILED_STATUSES.has(status)) {
    return {
      kind: 'batch_failed',
      tone: 'failed',
      label: target?.badge || (status === 'conflict' ? 'Conflict' : 'Failed'),
      category: target?.category || 'Work Batch Attention',
    };
  }
  return {
    kind: 'session_pending',
    tone: 'pending',
    label: target?.badge || (status === 'cancelled' ? 'Cancelled' : 'Pending'),
    category: target?.category || 'Work Batch',
  };
}

/** Returns Aether-aligned badge metadata (`{ kind, tone, label }`) for a batch task. */
export function taskBadgeInfo(task, { isPlan = false } = {}) {
  const status = String(task?.status ?? (isTaskSkipped(task) ? 'skipped' : isPlan ? 'planned' : 'pending')).toLowerCase();
  if (DONE_TASK_STATUSES.has(status)) {
    return { kind: 'session_done', tone: 'done', label: status === 'done' || status === 'completed' ? '100% ✓' : `${status} ✓` };
  }
  if (RUNNING_STATUSES.has(status)) {
    return { kind: 'session_running', tone: 'running', label: status === 'working' ? 'Working' : 'Running' };
  }
  if (FAILED_STATUSES.has(status)) {
    return { kind: 'task_failed', tone: 'failed', label: status };
  }
  if (status === 'skipped' || isTaskSkipped(task)) {
    return { kind: 'session_pending', tone: 'pending', label: 'Skipped' };
  }
  if (status === 'planned' || status === 'queued' || status === 'pending') {
    return { kind: 'session_pending', tone: 'pending', label: status === 'planned' ? 'Planned' : status === 'queued' ? 'Queued' : 'Pending' };
  }
  return { kind: 'session_pending', tone: 'pending', label: status };
}

/** Groups `tasks` into `{ wave, tasks }` buckets sorted by ascending wave number. */
export function groupTasksByWave(tasks) {
  const byWave = new Map();
  for (const task of tasks ?? []) {
    const wave = Math.max(1, Number(task?.wave) || 1);
    if (!byWave.has(wave)) byWave.set(wave, []);
    byWave.get(wave).push(task);
  }
  return [...byWave.entries()]
    .sort(([a], [b]) => a - b)
    .map(([wave, list]) => ({ wave, tasks: list }));
}

/**
 * Builds the "Expected Results" bullets shown at the top of the batch modal.
 * Only uses the batch-level manifest / expected result — task titles are already
 * listed in the wave cards below, so repeating them here would duplicate the list.
 */
export function buildBatchManifest(target) {
  if (Array.isArray(target?.manifest) && target.manifest.length > 0) {
    return target.manifest.map((item) => String(item ?? '').trim()).filter(Boolean);
  }
  const expected = String(target?.expectedResult ?? target?.expected_result ?? '').trim();
  if (!expected) return [];
  return expected
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^([-*•]|\d+[.)])\s+/, '').trim())
    .filter(Boolean);
}

/** Aggregates task progress / scope for the batch overview stat strip. */
export function summarizeBatch(target, { overrides = null } = {}) {
  const tasks = Array.isArray(target?.tasks) ? target.tasks : [];
  const active = tasks.filter((t) => !isTaskSkipped(t));
  const statusOf = (t) => String(t?.status ?? '').toLowerCase();
  const files = new Set();
  const routes = new Set();
  active.forEach((t) => {
    for (const f of taskFiles(t)) files.add(f);
    const origIdx = tasks.indexOf(t);
    const { engine, model } = overrides
      ? resolveTaskEngineModel(t, overrides, origIdx)
      : { engine: cleanStr(t?.engine), model: cleanStr(t?.model) };
    const route = formatEngineModelText(engine, model);
    if (route) routes.add(route);
  });
  return {
    total: active.length,
    done: active.filter((t) => DONE_TASK_STATUSES.has(statusOf(t))).length,
    running: active.filter((t) => RUNNING_STATUSES.has(statusOf(t))).length,
    failed: active.filter((t) => FAILED_STATUSES.has(statusOf(t))).length,
    waves: new Set(active.map((t) => Math.max(1, Number(t?.wave) || 1))).size,
    files: [...files],
    routes: [...routes],
  };
}

/** Builds the `POST /api/batches` payload from a batch plan / draft and optional launch overrides. */
export function buildLaunchPayload(plan, overrides = null) {
  const allTasks = Array.isArray(plan?.tasks) ? plan.tasks : [];
  const activeEntries = allTasks
    .map((task, origIdx) => ({ task, origIdx }))
    .filter(({ task }) => !isTaskSkipped(task));
  const proposalIdsToConsume = activeEntries.map(({ task }) => task?.proposalId).filter((id) => id != null);
  const expectedResult = String(plan?.expectedResult ?? plan?.expected_result ?? '').trim();
  const goalId = plan?.goalId ?? plan?.goal_id ?? plan?.goal?.id ?? null;
  const sourceSessionId = plan?.sourceSessionId ?? plan?.source_session_id ?? plan?.sessionId ?? null;

  const effectiveAutonomy = (overrides?.autonomy ?? plan?.autonomy) === 'auto' ? 'auto' : 'manual';
  const effectiveFinish = normalizeFinish(cleanStr(overrides?.finish) || cleanStr(plan?.finish) || plan?.landing);
  const routeOverrides = {
    engine: overrides && overrides.engine !== undefined ? overrides.engine : plan?.engine,
    model: overrides && overrides.model !== undefined ? overrides.model : plan?.model,
    taskOverrides: overrides?.taskOverrides ?? null,
  };

  const repoRoot = cleanStr(overrides?.repoRoot ?? plan?.repoRoot);
  const repo = cleanStr(plan?.repo);

  return {
    goalId,
    sourceSessionId,
    title: plan?.title ?? '',
    ...(repoRoot ? { repoRoot } : {}),
    ...(repo ? { repo } : {}),
    maxConcurrency: Math.max(1, Number(overrides?.concurrency ?? overrides?.maxConcurrency ?? plan?.concurrency ?? plan?.maxConcurrency ?? plan?.max_concurrency) || 3),
    autonomy: effectiveAutonomy,
    ...(effectiveFinish !== 'merge' ? { finish: effectiveFinish } : {}),
    ...(plan?.project ? { project: plan.project } : {}),
    ...(expectedResult ? { expectedResult } : {}),
    ...(proposalIdsToConsume.length > 0 ? { proposalIdsToConsume } : {}),
    tasks: activeEntries.map(({ task: t, origIdx }, idx) => {
      const title = taskTitle(t, idx);
      const outcome = String(t?.expectedOutcome ?? t?.expected_outcome ?? '').trim();
      const verification = String(t?.verification ?? '').trim();
      const ownedFiles = taskFiles(t);
      const { engine, model } = resolveTaskEngineModel(t, routeOverrides, origIdx);
      return {
        ...(t?.proposalId != null ? { proposalId: t.proposalId } : {}),
        title,
        prompt: String(t?.prompt ?? title),
        wave: Math.max(1, Number(t?.wave) || 1),
        ...(engine ? { engine } : {}),
        ...(model ? { model } : {}),
        ...(ownedFiles.length > 0 ? { ownedFiles } : {}),
        ...(outcome ? { expectedOutcome: outcome } : {}),
        ...(verification ? { verification } : {}),
      };
    }),
  };
}

/** Classifies a unified diff line for styling in the gate diff viewer. */
export function formatDiffLineClass(line) {
  const s = String(line ?? '');
  if (s.startsWith('+++') || s.startsWith('---') || s.startsWith('diff ') || s.startsWith('index ')) {
    return 'gate-diff-line gate-diff-line--meta';
  }
  if (s.startsWith('@@')) return 'gate-diff-line gate-diff-line--hunk';
  if (s.startsWith('+')) return 'gate-diff-line gate-diff-line--add';
  if (s.startsWith('-')) return 'gate-diff-line gate-diff-line--del';
  return 'gate-diff-line';
}

function repoNameOf(root) {
  const clean = cleanStr(root).replace(/[\/]+$/, '');
  return clean ? clean.split(/[\/]/).pop() : '';
}

const REPO_SOURCE_INFO = Object.freeze({
  selected: { label: 'you picked', tone: 'running' },
  plan: { label: 'from plan', tone: 'done' },
  title: { label: 'guessed from title', tone: 'approval' },
  default: { label: 'default folder', tone: 'approval' },
  none: { label: 'no git repo', tone: 'failed' },
  error: { label: 'not found', tone: 'failed' },
});

/**
 * What the Target Repository row shows: `{ name, root, branch, source, tone, warning, blocking }`.
 * `blocking` means launching must wait (preview error, or a guess among several repos the user
 * hasn't confirmed). Pure, so tests can check the rules without a DOM.
 */
export function describeRepoTarget({ preview = null, selectedRoot = '', loading = false, failed = false } = {}) {
  if (loading) return { name: '', root: '', branch: '', source: 'loading', tone: 'pending', warning: '', blocking: true };
  if (failed || !preview) {
    return {
      name: '',
      root: '',
      branch: '',
      source: 'unknown',
      tone: 'approval',
      warning: 'Could not preview the target repo; it will be detected at launch.',
      blocking: false,
    };
  }
  const candidates = Array.isArray(preview.candidates) ? preview.candidates : [];
  const sel = cleanStr(selectedRoot);
  const picked = sel ? candidates.find((c) => cleanStr(c.repoRoot).toLowerCase() === sel.toLowerCase()) : null;
  if (picked) {
    return { name: picked.name, root: picked.repoRoot, branch: picked.baseBranch, source: 'selected', tone: 'running', warning: '', blocking: false };
  }
  if (preview.error) {
    return { name: '', root: '', branch: '', source: 'error', tone: 'failed', warning: preview.error, blocking: true };
  }
  const info = REPO_SOURCE_INFO[preview.source] ?? REPO_SOURCE_INFO.default;
  const ambiguous = Boolean(preview.ambiguous);
  return {
    name: preview.name || repoNameOf(preview.repoRoot),
    root: preview.repoRoot ?? '',
    branch: preview.baseBranch ?? '',
    source: preview.source ?? 'default',
    tone: ambiguous ? 'failed' : info.tone,
    warning: ambiguous
      ? `Guessed among ${candidates.length} repos (${candidates.map((c) => c.name).join(', ')}) — pick the right one to launch.`
      : preview.source === 'title' || preview.source === 'default'
        ? 'The plan does not name a repo; check this is the right one.'
        : '',
    blocking: ambiguous,
  };
}

function formatBatchSubtitle(target, isPlan, overrides = null) {
  const parts = [];
  const repoName = !isPlan ? repoNameOf(target?.repoRoot ?? target?.repo_root) : '';
  if (repoName) parts.push(repoName);
  if (!isPlan && target?.id != null) parts.push(`Batch #${target.id}`);
  const goalId = target?.goalId ?? target?.goal_id ?? target?.goal?.id ?? null;
  if (goalId != null) parts.push(`Goal #${goalId}`);
  const integ = String(target?.integrationBranch ?? target?.integration_branch ?? '').trim();
  const base = String(target?.baseBranch ?? target?.base_branch ?? '').trim();
  if (integ || base) parts.push(`${integ || 'worktree'} → ${base || 'main'}`);
  const conc = Number(target?.concurrency ?? target?.maxConcurrency ?? target?.max_concurrency);
  if (conc > 0) parts.push(`${conc} concurrent`);
  const autonomy = isPlan && overrides ? overrides.autonomy : target?.autonomy;
  const finish = normalizeFinish(
    isPlan && overrides ? overrides.finish : (cleanStr(target?.finish) || target?.landing),
  );
  if (autonomy) parts.push(autonomy === 'auto' ? 'auto' : 'manual');
  if (finish === 'pr') parts.push('PR finish');
  else if (finish === 'stack') parts.push('Stacked PRs');
  return parts.join(' • ');
}

/** Failed or blocked work tasks (not resolver/merge placeholders): the ones `retry` relaunches. */
export function retryableTasks(batch) {
  const tasks = Array.isArray(batch?.tasks) ? batch.tasks : [];
  return tasks.filter((t) => {
    const st = String(t?.status ?? '').toLowerCase();
    return (st === 'failed' || st === 'blocked') && !isMergeTask(t);
  });
}

export function canPerformBatchAction(batch, action) {
  const status = String(batch?.status ?? 'pending').toLowerCase();
  const tasks = Array.isArray(batch?.tasks) ? batch.tasks : [];
  const isFinal = FINAL_BATCH_STATUSES.has(status);
  const hasRunning = tasks.some((t) => RUNNING_STATUSES.has(String(t?.status ?? '').toLowerCase()));
  const hasQueued = tasks.some((t) => String(t?.status ?? '').toLowerCase() === 'queued');
  const hasFailed = tasks.some((t) => FAILED_STATUSES.has(String(t?.status ?? '').toLowerCase()));
  const hasOpenFailure = tasks.some(
    (t) => FAILED_STATUSES.has(String(t?.status ?? '').toLowerCase()) && !isMergeTask(t),
  );

  if (action === 'merge' || action === 'pr') {
    return !isFinal && !RUNNING_STATUSES.has(status) && !hasRunning && !hasQueued && !hasOpenFailure;
  }
  if (action === 'resolve') {
    return !isFinal && !hasRunning && (hasFailed || FAILED_STATUSES.has(status));
  }
  if (action === 'retry') {
    return !isFinal && !hasRunning && retryableTasks(batch).length > 0;
  }
  if (action === 'cancel') {
    return !isFinal && status !== 'completed' && status !== 'done';
  }
  if (action === 'restack') {
    const hasStack =
      (Array.isArray(batch?.layers) && batch.layers.length > 0) || normalizeFinish(batch?.finish) === 'stack';
    return hasStack && !hasRunning && (status === 'pr_open' || status === 'blocked');
  }
  return false;
}

/**
 * "Relaunch" controls for a started batch with failures: pick an engine/model, then relaunch the
 * failed tasks on it (`retry`) or launch the resolver on it (`resolve`). Used after a provider
 * error (out of credit, rate limit) where rerunning on the same engine would fail again.
 */
export function renderRelaunchControls({
  catalog,
  route = {},
  busy = false,
  failedCount = 0,
  canRetry = false,
  canResolve = false,
  onEngineChange = () => {},
  onModelChange = () => {},
  onRetry = () => {},
  onResolve = () => {},
}) {
  const engines = catalog?.engines ?? [];
  const engine = cleanStr(route.engine);
  const model = cleanStr(route.model);
  const engineOptions = [
    { value: '', label: 'Same engine as before' },
    ...engines.map((eng) => ({ value: eng, label: eng })),
  ];
  if (engine && !engines.includes(engine)) engineOptions.push({ value: engine, label: engine });
  const rawModels = engine ? (catalog?.models?.[engine] ?? []) : [];
  const modelOptions = [
    { value: '', label: engine ? 'Default (CLI)' : 'Pick an engine first' },
    ...rawModels.map((m) => ({ value: m.id, label: m.label })),
  ];
  if (model && !rawModels.some((m) => m.id === model)) modelOptions.push({ value: model, label: model });

  let engineEl = null;
  engineEl = renderSelect(
    {
      class: 'batch-select batch-relaunch-engine-select',
      name: 'relaunch-engine',
      'aria-label': 'Relaunch Engine',
      disabled: busy,
      onChange: (ev) => onEngineChange(cleanStr(ev?.target?.value ?? engineEl?.value ?? '')),
    },
    engineOptions,
    engine,
  );
  let modelEl = null;
  modelEl = renderSelect(
    {
      class: 'batch-select batch-relaunch-model-select',
      name: 'relaunch-model',
      'aria-label': 'Relaunch Model',
      disabled: busy || !engine,
      onChange: (ev) => onModelChange(cleanStr(ev?.target?.value ?? modelEl?.value ?? '')),
    },
    modelOptions,
    model,
  );
  const on = engine ? ` on ${engine}` : '';
  return h(
    'div',
    { class: 'batch-plan-controls batch-relaunch-controls' },
    h(
      'div',
      { class: 'batch-controls-head' },
      h('span', { class: 'batch-manifest-label' }, 'Relaunch'),
      h(
        'span',
        { class: 'batch-controls-hint' },
        'Failed on credit or rate limits? Pick another engine and relaunch the failed tasks, or run the resolver on it.',
      ),
    ),
    h(
      'div',
      { class: 'batch-controls-grid' },
      h('label', { class: 'batch-control-field' }, h('span', { class: 'batch-control-label' }, 'Engine'), engineEl),
      h('label', { class: 'batch-control-field' }, h('span', { class: 'batch-control-label' }, 'Model'), modelEl),
      h(
        'div',
        { class: 'batch-control-field' },
        h('span', { class: 'batch-control-label' }, 'Action'),
        h(
          'div',
          { class: 'batch-toggle-group', role: 'group', 'aria-label': 'Relaunch actions' },
          h(
            'button',
            {
              type: 'button',
              class: 'batch-toggle-btn',
              dataset: { control: 'relaunch', value: 'retry' },
              disabled: busy || !canRetry,
              onClick: () => onRetry(),
            },
            `Retry ${failedCount} failed${on}`,
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'batch-toggle-btn',
              dataset: { control: 'relaunch', value: 'resolve' },
              disabled: busy || !canResolve,
              onClick: () => onResolve(),
            },
            `Resolve${on}`,
          ),
        ),
      ),
    ),
  );
}

function renderPlanControls({
  tasks,
  catalog,
  overrides,
  busy,
  modelsLoading,
  onBatchEngineChange,
  onBatchModelChange,
  onAutonomyChange,
  onFinishChange,
}) {
  const engines = catalog.engines;
  const batchEngine = cleanStr(overrides.engine);
  const batchModel = cleanStr(overrides.model);
  const distinctTaskEngines = [...new Set((tasks ?? []).map((t) => cleanStr(t?.engine)).filter(Boolean))];
  const modelListEngine =
    batchEngine ||
    (distinctTaskEngines.length === 1 ? distinctTaskEngines[0] : distinctTaskEngines.length === 0 ? (engines[0] ?? '') : '');

  const engineOptions = [
    { value: '', label: distinctTaskEngines.length > 1 ? 'Default (per task)' : 'Default (CLI / plan)' },
    ...engines.map((eng) => ({ value: eng, label: eng })),
  ];
  if (batchEngine && !engines.includes(batchEngine)) {
    engineOptions.push({ value: batchEngine, label: batchEngine });
  }

  const rawModels = modelListEngine ? (catalog.models[modelListEngine] ?? []) : [];
  const modelOptions = [
    { value: '', label: modelListEngine ? 'Default (CLI)' : 'Pick an engine first' },
    ...rawModels.map((m) => ({ value: m.id, label: m.label })),
  ];
  if (batchModel && !rawModels.some((m) => m.id === batchModel)) {
    modelOptions.push({ value: batchModel, label: batchModel });
  }

  let engineSelectEl = null;
  engineSelectEl = renderSelect(
    {
      class: 'batch-select batch-default-engine-select',
      name: 'batch-engine',
      'aria-label': 'Default Engine',
      disabled: busy,
      onChange: (ev) => onBatchEngineChange(cleanStr(ev?.target?.value ?? engineSelectEl?.value ?? '')),
    },
    engineOptions,
    batchEngine,
  );

  let modelSelectEl = null;
  modelSelectEl = renderSelect(
    {
      class: 'batch-select batch-default-model-select',
      name: 'batch-model',
      'aria-label': 'Default Model',
      disabled: busy || !modelListEngine,
      title: modelListEngine ? `Default model for ${modelListEngine}` : 'Select a default engine to set a batch default model',
      onChange: (ev) =>
        onBatchModelChange(
          cleanStr(ev?.target?.value ?? modelSelectEl?.value ?? ''),
          !batchEngine && distinctTaskEngines.length === 0 ? modelListEngine : '',
        ),
    },
    modelOptions,
    batchModel,
  );

  const landDesc =
    overrides.finish === 'stack'
      ? 'push & open stacked PRs per wave'
      : overrides.finish === 'pr'
        ? 'push & open PR'
        : 'merge locally';
  const modeHint = modelsLoading
    ? 'Loading models…'
    : overrides.autonomy === 'auto'
      ? `Auto: resolve conflicts and ${landDesc} without stopping`
      : `Manual: stop for review before ${landDesc}`;

  return h(
    'div',
    { class: 'batch-plan-controls' },
    h(
      'div',
      { class: 'batch-controls-head' },
      h('span', { class: 'batch-manifest-label' }, 'Launch Configuration'),
      h('span', { class: 'batch-controls-hint' }, modeHint),
    ),
    h(
      'div',
      { class: 'batch-controls-grid' },
      h(
        'label',
        { class: 'batch-control-field' },
        h('span', { class: 'batch-control-label' }, 'Default Engine'),
        engineSelectEl,
      ),
      h(
        'label',
        { class: 'batch-control-field' },
        h('span', { class: 'batch-control-label' }, 'Default Model'),
        modelSelectEl,
      ),
      h(
        'div',
        { class: 'batch-control-field' },
        h('span', { class: 'batch-control-label' }, 'Autonomy'),
        h(
          'div',
          { class: 'batch-toggle-group', role: 'group', 'aria-label': 'Autonomy', dataset: { control: 'autonomy' } },
          h(
            'button',
            {
              type: 'button',
              class: ['batch-toggle-btn', overrides.autonomy === 'manual' ? 'is-active' : ''],
              'aria-pressed': overrides.autonomy === 'manual' ? 'true' : 'false',
              dataset: { control: 'autonomy', value: 'manual' },
              disabled: busy,
              onClick: () => onAutonomyChange('manual'),
            },
            'Manual',
          ),
          h(
            'button',
            {
              type: 'button',
              class: ['batch-toggle-btn', overrides.autonomy === 'auto' ? 'is-active' : ''],
              'aria-pressed': overrides.autonomy === 'auto' ? 'true' : 'false',
              dataset: { control: 'autonomy', value: 'auto' },
              disabled: busy,
              onClick: () => onAutonomyChange('auto'),
            },
            'Auto',
          ),
        ),
      ),
      h(
        'div',
        { class: 'batch-control-field' },
        h('span', { class: 'batch-control-label' }, 'Landing'),
        h(
          'div',
          { class: 'batch-toggle-group', role: 'group', 'aria-label': 'Landing', dataset: { control: 'finish' } },
          h(
            'button',
            {
              type: 'button',
              class: ['batch-toggle-btn', overrides.finish === 'merge' ? 'is-active' : ''],
              'aria-pressed': overrides.finish === 'merge' ? 'true' : 'false',
              dataset: { control: 'finish', value: 'merge' },
              disabled: busy,
              onClick: () => onFinishChange('merge'),
            },
            'Merge',
          ),
          h(
            'button',
            {
              type: 'button',
              class: ['batch-toggle-btn', overrides.finish === 'pr' ? 'is-active' : ''],
              'aria-pressed': overrides.finish === 'pr' ? 'true' : 'false',
              dataset: { control: 'finish', value: 'pr' },
              disabled: busy,
              onClick: () => onFinishChange('pr'),
            },
            'One PR',
          ),
          h(
            'button',
            {
              type: 'button',
              class: ['batch-toggle-btn', overrides.finish === 'stack' ? 'is-active' : ''],
              'aria-pressed': overrides.finish === 'stack' ? 'true' : 'false',
              dataset: { control: 'finish', value: 'stack' },
              disabled: busy,
              onClick: () => onFinishChange('stack'),
            },
            'Stacked',
          ),
        ),
      ),
    ),
  );
}

function renderRepoRow({ target, editable, info, preview, selectedRoot, busy, onSelect }) {
  if (!editable) {
    const root = cleanStr(target?.repoRoot ?? target?.repo_root);
    if (!root) return null;
    const integ = cleanStr(target?.integrationBranch ?? target?.integration_branch);
    const base = cleanStr(target?.baseBranch ?? target?.base_branch);
    return h(
      'div',
      { class: 'batch-repo-row', title: root },
      h('span', { class: 'batch-stat-label' }, 'Target Repository'),
      h('span', { class: 'batch-repo-name' }, repoNameOf(root)),
      base || integ ? h('span', { class: 'batch-repo-branch' }, `${integ || 'worktree'} → ${base || 'main'}`) : null,
      h('code', { class: 'batch-repo-path' }, root),
    );
  }

  const candidates = Array.isArray(preview?.candidates) ? preview.candidates : [];
  const sourceLabel =
    info.source === 'loading'
      ? 'checking…'
      : info.source === 'unknown'
        ? 'auto at launch'
        : (REPO_SOURCE_INFO[info.source]?.label ?? info.source);

  let control;
  if (candidates.length > 0) {
    const resolvedRoot = cleanStr(preview?.repoRoot);
    const options = [
      ...(info.blocking && !cleanStr(selectedRoot) ? [{ value: '', label: 'Pick a repository…' }] : []),
      ...candidates.map((c) => ({
        value: c.repoRoot,
        label: `${c.name} · ${c.baseBranch || 'HEAD'}`,
      })),
    ];
    const current = cleanStr(selectedRoot) || (info.blocking ? '' : resolvedRoot);
    let sel = null;
    sel = renderSelect(
      {
        class: 'batch-select batch-repo-select',
        name: 'batch-repo',
        'aria-label': 'Target repository',
        title: info.root || 'Target repository',
        disabled: busy,
        onChange: (ev) => onSelect(ev?.target?.value ?? sel?.value ?? ''),
      },
      options,
      current,
    );
    control = sel;
  } else {
    control = h('span', { class: 'batch-repo-name' }, info.name || (info.source === 'loading' ? '…' : 'auto-detect'));
  }

  return h(
    'div',
    { class: ['batch-repo-row', 'is-editable', info.blocking ? 'is-blocking' : ''], dataset: { source: info.source } },
    h('span', { class: 'batch-stat-label' }, 'Target Repository'),
    control,
    h('span', { class: ['batch-badge', `batch-badge--${info.tone}`, 'batch-repo-source'] }, sourceLabel),
    info.root ? h('code', { class: 'batch-repo-path' }, info.root) : null,
    info.warning ? h('div', { class: 'batch-repo-warning' }, info.warning) : null,
  );
}

function renderTaskCard(
  task,
  idx,
  {
    origIdx = idx,
    isPlan,
    editable = false,
    catalog = null,
    overrides = null,
    busy = false,
    onOpenSession,
    onTaskEngineChange,
    onTaskModelChange,
  },
) {
  const badge = taskBadgeInfo(task, { isPlan });
  const title = taskTitle(task, idx);
  const idPrefix = task?.id != null && !String(task.id).startsWith('plan-task-') ? `#${task.id} ` : '';
  const files = taskFiles(task);
  const outcome = String(task?.expectedOutcome ?? task?.expected_outcome ?? '').trim();
  const verification = String(task?.verification ?? '').trim();
  const error = String(task?.error ?? task?.errorMessage ?? task?.lastError ?? '').trim();
  const sessionId = task?.sessionId ?? task?.session_id ?? null;

  const resolved = editable && overrides
    ? resolveTaskEngineModel(task, overrides, origIdx)
    : { engine: cleanStr(task?.engine), model: cleanStr(task?.model), hasOverride: false };
  const routeLabel = formatEngineModelText(resolved.engine, resolved.model, { fallback: isPlan ? 'default' : '' });
  const skipped = isTaskSkipped(task);

  let controlsRow = null;
  if (editable && catalog && overrides) {
    const key = taskKeyFor(task, origIdx);
    const taskOvr = lookupTaskOverride(overrides.taskOverrides, task, origIdx);
    const batchEngine = cleanStr(overrides.engine);
    const batchModel = cleanStr(overrides.model);
    const baseEngine = cleanStr(task?.engine);
    const hasTaskEngine = taskOvr != null && cleanStr(taskOvr.engine) !== '';
    const hasTaskModel = taskOvr != null && Object.prototype.hasOwnProperty.call(taskOvr, 'model') && taskOvr.model !== undefined;

    const selectedEngineVal = hasTaskEngine
      ? cleanStr(taskOvr.engine)
      : batchEngine
        ? ''
        : taskOvr?.engine === ''
          ? ''
          : baseEngine;

    const engineDefaultLabel = batchEngine ? `${batchEngine} (batch)` : 'default engine';
    const engineOptions = [
      { value: '', label: engineDefaultLabel },
      ...catalog.engines.map((eng) => ({ value: eng, label: eng })),
    ];
    if (selectedEngineVal && !catalog.engines.includes(selectedEngineVal)) {
      engineOptions.push({ value: selectedEngineVal, label: selectedEngineVal });
    }

    const modelListEngine = resolved.engine || catalog.engines[0] || '';
    const rawModels = modelListEngine ? (catalog.models[modelListEngine] ?? []) : [];
    const inheritsBatchModel = Boolean(batchModel && (!hasTaskEngine || (batchEngine && resolved.engine === batchEngine)));
    const modelDefaultLabel = inheritsBatchModel
      ? `${modelLabelFor(catalog, modelListEngine, batchModel)} (batch)`
      : 'default model';

    const selectedModelVal = hasTaskModel
      ? cleanStr(taskOvr.model)
      : inheritsBatchModel
        ? ''
        : resolved.model;

    const modelOptions = [
      { value: '', label: modelDefaultLabel },
      ...rawModels.map((m) => ({ value: m.id, label: m.label })),
    ];
    if (selectedModelVal && !rawModels.some((m) => m.id === selectedModelVal)) {
      modelOptions.push({ value: selectedModelVal, label: selectedModelVal });
    }

    let taskEngineSelect = null;
    taskEngineSelect = renderSelect(
      {
        class: 'batch-select batch-select--compact batch-task-engine-select',
        name: `task-engine-${key}`,
        'aria-label': `Engine for ${title}`,
        dataset: { taskKey: key, field: 'engine' },
        disabled: busy || skipped,
        onChange: (ev) => onTaskEngineChange?.(key, cleanStr(ev?.target?.value ?? taskEngineSelect?.value ?? '')),
      },
      engineOptions,
      selectedEngineVal,
    );

    let taskModelSelect = null;
    taskModelSelect = renderSelect(
      {
        class: 'batch-select batch-select--compact batch-task-model-select',
        name: `task-model-${key}`,
        'aria-label': `Model for ${title}`,
        dataset: { taskKey: key, field: 'model' },
        disabled: busy || skipped || !modelListEngine,
        onChange: (ev) =>
          onTaskModelChange?.(
            key,
            cleanStr(ev?.target?.value ?? taskModelSelect?.value ?? ''),
            resolved.engine ? '' : modelListEngine,
          ),
      },
      modelOptions,
      selectedModelVal,
    );

    // One joined "engine │ model" picker that sits in the task header instead of a
    // separate labelled row; it replaces the read-only route badge while editing.
    controlsRow = h(
      'div',
      {
        class: ['batch-task-controls', 'batch-route-picker', resolved.hasOverride ? 'is-overridden' : ''],
        role: 'group',
        'aria-label': `Engine and model for ${title}`,
        title: routeLabel ? `Runs on ${routeLabel}` : 'Runs on the default engine',
        dataset: { taskKey: key, engine: resolved.engine, model: resolved.model },
      },
      taskEngineSelect,
      h('span', { class: 'batch-route-sep', 'aria-hidden': 'true' }),
      taskModelSelect,
    );
  }

  return h(
    'div',
    { class: 'batch-task', dataset: { taskId: task?.id ?? idx, taskKey: taskKeyFor(task, origIdx), status: task?.status ?? '' } },
    h(
      'div',
      { class: 'batch-task-head' },
      rich(idPrefix + title, 'batch-task-title', true),
      h(
        'div',
        { class: 'batch-task-badges' },
        controlsRow,
        routeLabel && !controlsRow
          ? h(
              'span',
              {
                class: [
                  'batch-badge',
                  resolved.hasOverride ? 'batch-badge--side' : 'batch-badge--pending',
                  'batch-task-route',
                ],
                dataset: { engine: resolved.engine, model: resolved.model },
              },
              routeLabel,
            )
          : null,
        sessionId && typeof onOpenSession === 'function'
          ? h(
              'button',
              {
                type: 'button',
                class: 'btn btn-small',
                onClick: () => onOpenSession(sessionId, task),
              },
              'Session',
            )
          : null,
        h('span', { class: ['batch-badge', `batch-badge--${badge.tone}`] }, badge.label),
      ),
    ),
    outcome || verification || files.length > 0
      ? h(
          'div',
          { class: 'batch-task-details' },
          outcome
            ? h(
                'div',
                { class: 'batch-task-row' },
                h('span', { class: 'batch-task-label' }, 'Outcome'),
                rich(outcome, 'batch-task-value'),
              )
            : null,
          verification
            ? h(
                'div',
                { class: 'batch-task-row' },
                h('span', { class: 'batch-task-label' }, 'Verify'),
                rich(verification, 'batch-task-value'),
              )
            : null,
          files.length > 0
            ? h(
                'div',
                { class: 'batch-task-row' },
                h('span', { class: 'batch-task-label' }, 'Files'),
                h(
                  'div',
                  { class: 'batch-task-files' },
                  ...files.map((f) => h('code', { class: 'batch-file-chip' }, f)),
                ),
              )
            : null,
        )
      : null,
    error ? notice('Task failed', error) : null,
  );
}

/**
 * Opens a modal for viewing/acting on a running/completed batch or approving & launching a batch plan.
 *
 * @param {object} opts
 * @param {object} [opts.batch]
 * @param {object} [opts.plan]
 * @param {Record<string, Array<{id: string, label?: string} | string>> | null} [opts.models]
 * @param {(path: string, init?: object) => Promise<any>} [opts.fetchJson]
 * @param {(path: string, body?: any, method?: string) => Promise<any>} [opts.call]
 * @param {(action: string, res: any, target: object) => any} [opts.onAction]
 * @param {(sessionId: string, task: object) => any} [opts.onOpenSession]
 * @param {() => void} [opts.onClose]
 * @param {Node} [opts.container]
 * @param {Document} [opts.doc]
 * @param {Function} [opts.openModal]
 */
export function openBatchModal({
  batch = null,
  plan = null,
  models = null,
  fetchJson = null,
  call = null,
  onAction = null,
  onOpenSession = null,
  onClose = null,
  container = null,
  doc = globalThis.document,
  openModal: openModalImpl = openModal,
} = {}) {
  const initialTarget = plan ?? batch;
  if (!initialTarget) throw new Error('openBatchModal requires batch or plan');
  if (!doc) throw new Error('openBatchModal requires a document');

  const req = createRequester({ fetchJson, call });
  const detectPlan = (t) =>
    Boolean(plan && t === plan) ||
    String(t?.status ?? '').toLowerCase() === 'draft' ||
    String(t?.status ?? '').toLowerCase() === 'plan' ||
    String(t?.id ?? '').startsWith('plan:');

  return withDoc(doc, () => {
    const initialIsPlan = detectPlan(initialTarget);
    const shouldFetchModels =
      initialIsPlan &&
      !initialTarget?.approved &&
      !models &&
      typeof fetchJson === 'function';
    const shouldPreviewRepo =
      initialIsPlan && !initialTarget?.approved && (typeof fetchJson === 'function' || typeof call === 'function');

    let state = {
      target: initialTarget,
      isPlan: initialIsPlan,
      approved: Boolean(initialTarget?.approved),
      busy: false,
      error: null,
      statusMessage: '',
      models: models ?? null,
      modelsLoading: shouldFetchModels,
      repoPreview: null,
      repoLoading: shouldPreviewRepo,
      repoFailed: false,
      overrides: {
        repoRoot: '',
        engine: cleanStr(initialTarget?.engine),
        model: cleanStr(initialTarget?.model),
        autonomy: initialTarget?.autonomy === 'auto' ? 'auto' : 'manual',
        finish: normalizeFinish(cleanStr(initialTarget?.finish) || initialTarget?.landing),
        taskOverrides: {},
      },
      relaunch: { engine: '', model: '' },
    };

    const expanded = new Set(initialIsPlan ? ['risks'] : []);
    const confirmation = h('div', { class: 'batch-confirm-slot' });
    const metaEl = h('div', { class: 'batch-modal-meta' });
    const manifestSlot = h('div', { class: 'batch-manifest-slot' });
    const controlsSlot = h('div', { class: 'batch-controls-slot' });
    const summarySlot = h('div', { class: 'batch-summary-slot' });
    const stackSlot = h('div', { class: 'batch-stack-slot' });
    const statusEl = h('div', { class: 'batch-status-note' });
    const wavesEl = h('div', { class: 'batch-waves' });
    const errorEl = h('div', { class: 'batch-error-slot' });
    const bodyNode = h('div', { class: 'batch-modal-root' }, errorEl, statusEl, metaEl, manifestSlot, controlsSlot, confirmation, summarySlot, stackSlot, wavesEl);

    const initialBadge = batchBadgeInfo(state.target, { isPlan: state.isPlan, approved: state.approved });
    const modal = openModalImpl({
      category: initialBadge.category,
      title: state.target.title || (state.isPlan ? 'Batch Plan' : `Batch #${state.target.id ?? ''}`),
      subtitle: formatBatchSubtitle(state.target, state.isPlan, state.overrides),
      body: bodyNode,
      actions: [],
      onClose,
      container,
      doc,
    });

    const updateOverrides = (patch) => {
      const active = doc.activeElement;
      const name = active?.tagName === 'SELECT' ? active.name : null;
      state = {
        ...state,
        confirming: false,
        overrides: {
          ...state.overrides,
          ...patch,
        },
      };
      renderView();
      if (name) Array.from(bodyNode.querySelectorAll('select')).find(el=>el.name===name)?.focus({preventScroll:true});
    };

    const setBatchEngine = (nextEngine) => {
      const prevEngine = cleanStr(state.overrides.engine);
      const clean = cleanStr(nextEngine);
      updateOverrides({
        engine: clean,
        ...(clean !== prevEngine ? { model: '' } : {}),
      });
    };

    const setBatchModel = (nextModel, inferredEngine = '') => {
      const clean = cleanStr(nextModel);
      const inferred = cleanStr(inferredEngine);
      updateOverrides({
        model: clean,
        ...(clean && !state.overrides.engine && inferred ? { engine: inferred } : {}),
      });
    };

    const setAutonomy = (nextAutonomy) => {
      updateOverrides({ autonomy: nextAutonomy === 'auto' ? 'auto' : 'manual' });
    };

    const setFinish = (nextFinish) => {
      updateOverrides({ finish: normalizeFinish(nextFinish) });
    };

    const setTaskEngine = (key, nextEngine) => {
      const nextMap = { ...state.overrides.taskOverrides };
      const clean = cleanStr(nextEngine);
      if (!clean) {
        // Resetting back to batch default / CLI default drops any stale model override too.
        if (state.overrides.engine) {
          delete nextMap[key];
        } else {
          nextMap[key] = { engine: '', model: '' };
        }
      } else {
        const prev = nextMap[key];
        const changed = cleanStr(prev?.engine) !== clean;
        nextMap[key] = {
          ...(prev ?? {}),
          engine: clean,
          ...(changed ? { model: '' } : {}),
        };
      }
      updateOverrides({ taskOverrides: nextMap });
    };

    const setTaskModel = (key, nextModel, inferredEngine = '') => {
      const nextMap = { ...state.overrides.taskOverrides };
      const clean = cleanStr(nextModel);
      const inferred = cleanStr(inferredEngine);
      const prev = nextMap[key] ?? {};
      if (!clean && !cleanStr(prev.engine) && state.overrides.model) {
        delete nextMap[key];
      } else {
        nextMap[key] = {
          ...prev,
          ...(clean && !cleanStr(prev.engine) && inferred ? { engine: inferred } : {}),
          model: clean,
        };
      }
      updateOverrides({ taskOverrides: nextMap });
    };

    const renderView = () => {
      if (modal.isClosed()) return;
      withDoc(doc, () => {
        const t = state.target;
        const isPlan = state.isPlan;
        const editablePlan = isPlan && !state.approved;
        const badge = batchBadgeInfo(t, { isPlan, approved: state.approved });
        const tasks = Array.isArray(t?.tasks) ? t.tasks : [];
        const catalog = editablePlan ? normalizeModelsCatalog(state.models, t) : null;

        modal.setCategory?.(!isPlan && t.preflight?.acceptance ? 'Batch #' + t.id : badge.category);
        modal.setTitle?.(t?.title || (isPlan ? 'Batch Plan' : `Batch #${t?.id ?? ''}`));
        modal.setSubtitle?.(formatBatchSubtitle(t, isPlan, editablePlan ? state.overrides : null));

        metaEl.replaceChildren();

        const repoInfo = editablePlan
          ? describeRepoTarget({
              preview: state.repoPreview,
              selectedRoot: state.overrides.repoRoot,
              loading: state.repoLoading,
              failed: state.repoFailed,
            })
          : null;
        const repoRow = renderRepoRow({
          target: t,
          editable: editablePlan,
          info: repoInfo,
          preview: state.repoPreview,
          selectedRoot: state.overrides.repoRoot,
          busy: state.busy,
          onSelect: (root) => updateOverrides({ repoRoot: cleanStr(root) }),
        });
        const scope = isPlan ? state.repoPreview?.review : t.preflight?.acceptance;
        const repoBlocks = Boolean(repoInfo?.blocking || state.repoLoading || state.repoFailed || scope?.error);
        const review = !isPlan && t.reviews?.filter(x => x.profile === 'acceptance').sort((a,b)=>a.id-b.id).at(-1);
        const blocked = Boolean(!isPlan && scope && (review?.verdict !== 'pass' || review?.status !== 'completed'));
        if (review) metaEl.appendChild(h('section', {class:['batch-verdict',review.verdict === 'needs_fix' ? 'is-failed' : review.verdict === 'pass' ? 'is-pass' : '']},
          h('strong', null, 'Acceptance #' + review.id + ' · ' + (review.verdict || review.status).replaceAll('_',' ')),
          review.summary ? h('details', {open: expanded.has('verdict'), onToggle:e=>e.target.open ? expanded.add('verdict') : expanded.delete('verdict')}, h('summary',null,'Review findings'), rich(review.summary)) : null));
        if (blocked && t.status === 'completed') {
          metaEl.appendChild(h('div', {class:'batch-recovery'},
            h('strong', null, 'Passing acceptance required to land'),
            review?.verdict === 'needs_fix' ? h('button', {class:'btn', disabled:state.busy, onClick:()=>void runAction('fix',{reviewId:review.id})}, 'Fix findings') : null,
            h('button', {class:'btn', disabled:state.busy || review?.status === 'running', onClick:()=>void runAction('reviews',{profile:'acceptance'})}, 'Run acceptance')));
        }
        const legacy = !isPlan && scope && !scope.requirements?.length;
        const recovered = legacy && scope.plan?.match(/<bullets[^>]*title="[^"]*Expected Result[^"]*"[^>]*>([\s\S]*?)<\/bullets>/i)?.[1];
        const manifestItems = buildBatchManifest(legacy ? { expectedResult: recovered || '' } : t);
        const showApprovalRow = (isPlan || Boolean(t?.requiresApproval)) && !state.approved;
        const summary = summarizeBatch(t, { overrides: editablePlan ? state.overrides : null });
        if (manifestItems.length > 0 || showApprovalRow || summary.total > 0) {
          const pct = summary.total > 0 ? Math.round((summary.done / summary.total) * 100) : 0;
          const stat = (label, value, extra = null) =>
            h(
              'div',
              { class: 'batch-stat', ...(extra?.title ? { title: extra.title } : {}) },
              h('span', { class: 'batch-stat-label' }, label),
              h('span', { class: ['batch-stat-value', extra?.tone ? `batch-stat-value--${extra.tone}` : ''] }, value),
            );
          const progressText = isPlan
            ? `${summary.total} planned`
            : `${summary.done}/${summary.total} done` +
              (summary.running > 0 ? ` · ${summary.running} running` : '') +
              (summary.failed > 0 ? ` · ${summary.failed} failed` : '');
          const routesText =
            summary.routes.length === 0
              ? 'default'
              : summary.routes.length === 1
                ? summary.routes[0]
                : `${summary.routes.length} routes`;
          manifestSlot.replaceChildren(
            h(
              'div',
              { class: 'batch-manifest batch-overview' },
              h(
                'div',
                { class: 'batch-overview-head' },
                h('span', { class: 'batch-manifest-label' }, 'Expected Results'),
                h(
                  'div',
                  { class: 'batch-overview-badges' },
                  ...[
                    h('span', { class: ['batch-badge', `batch-badge--${badge.tone}`] }, badge.label),
                    t?.riskTier ? h('span', { class: 'batch-badge batch-badge--approval' }, `Risk: ${t.riskTier}`) : null,
                    t?.project ? h('span', { class: 'batch-badge batch-badge--side' }, `@${t.project}`) : null,
                  ].filter(Boolean),
                ),
              ),
              repoRow,
              editablePlan && state.repoFailed ? h('section', {class:'batch-notice',role:'alert'},
                h('strong', null, 'Could not verify the launch target.'),
                h('button', {type:'button',class:'btn',onClick:()=>{state.repoLoading=true;renderView();void loadRepoPreview();}}, 'Retry preview')) : null,
              legacy ? h('p', {class:'batch-legacy'}, recovered ? 'From the original plan. This batch tracked no numbered requirements.' : 'No numbered requirements were tracked. Inspect the original plan below.') : null,
              reviewScope(scope, manifestItems, expanded),
              !manifestItems.length ? h('p', { class: 'batch-overview-empty' }, 'No expected results recorded. Check the task outcomes before continuing.') : null,
              summary.total > 0
                ? h(
                    'div',
                    { class: 'batch-stats' },
                    stat('Progress', progressText, {
                      tone: summary.failed > 0 ? 'failed' : !isPlan && pct === 100 ? 'done' : summary.running > 0 ? 'running' : '',
                    }),
                    stat('Waves', String(summary.waves)),
                    stat('Files', summary.files.length > 0 ? String(summary.files.length) : '—', {
                      title: summary.files.join('\n'),
                    }),
                    stat('Engine', routesText, { title: summary.routes.join('\n') }),
                  )
                : null,
              summary.total > 0 && !isPlan
                ? h(
                    'div',
                    { class: 'batch-progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct) },
                    h('span', {
                      class: ['batch-progress-fill', summary.failed > 0 ? 'is-failed' : ''],
                      style: `width: ${pct}%`,
                    }),
                  )
                : null,
            ),
          );
        } else {
          manifestSlot.replaceChildren();
        }

        if (editablePlan && catalog) {
          controlsSlot.replaceChildren(
            renderPlanControls({
              tasks,
              catalog,
              overrides: state.overrides,
              busy: state.busy,
              modelsLoading: state.modelsLoading,
              onBatchEngineChange: setBatchEngine,
              onBatchModelChange: setBatchModel,
              onAutonomyChange: setAutonomy,
              onFinishChange: setFinish,
            }),
            h('div', {class:'batch-routing-note'},
              h('span',null, state.modelsFailed ? 'Model catalog unavailable. Only saved choices and defaults are shown.' :
                'Defaults apply across waves. Individual task selections take priority.'),
              state.modelsFailed ? h('button',{type:'button',class:'btn btn-small',onClick:()=>void loadModels()},'Retry models') : null,
              Object.keys(state.overrides.taskOverrides).length ? h('button',{type:'button',class:'btn btn-small',disabled:state.busy,
                onClick:()=>updateOverrides({taskOverrides:{}})},'Clear task overrides') : null),
          );
        } else if (!isPlan && (canPerformBatchAction(t, 'retry') || canPerformBatchAction(t, 'resolve'))) {
          if (!state.models && !state.modelsLoading && typeof fetchJson === 'function') {
            state = { ...state, modelsLoading: true };
            void loadModels();
          }
          const route = state.relaunch ?? { engine: '', model: '' };
          const relaunchBody = () => ({
            ...(route.engine ? { engine: route.engine } : {}),
            ...(route.model ? { model: route.model } : {}),
          });
          controlsSlot.replaceChildren(
            renderRelaunchControls({
              catalog: normalizeModelsCatalog(state.models, t),
              route,
              busy: state.busy,
              failedCount: retryableTasks(t).length,
              canRetry: canPerformBatchAction(t, 'retry'),
              canResolve: canPerformBatchAction(t, 'resolve'),
              onEngineChange: (engine) => {
                state = { ...state, relaunch: { engine, model: engine !== route.engine ? '' : route.model } };
                renderView();
              },
              onModelChange: (model) => {
                state = { ...state, relaunch: { ...route, model } };
                renderView();
              },
              onRetry: () => void runAction('retry', relaunchBody()),
              onResolve: () => void runAction('resolve', relaunchBody()),
            }),
          );
        } else {
          controlsSlot.replaceChildren();
        }

        const summaryRows = [];
        if (t?.prUrl) {
          summaryRows.push(
            h(
              'div',
              { class: 'batch-summary-line' },
              h('strong', null, 'Pull Request:'),
              h('a', { class: 'batch-pr-link', href: t.prUrl, target: '_blank', rel: 'noreferrer' }, t.prUrl),
            ),
          );
        }
        const pf = t?.preflight;
        if (pf && typeof pf === 'object') {
          const files = Array.isArray(pf.changedFiles ?? pf.changed_files) ? (pf.changedFiles ?? pf.changed_files).length : null;
          const parts = [];
          if (files != null) parts.push(`${files} file(s)`);
          if (pf.insertions != null || pf.deletions != null) parts.push(`+${pf.insertions ?? 0} -${pf.deletions ?? 0}`);
          if (pf.verifyPassed === true) parts.push('verify ✓');
          else if (pf.verifyPassed === false) parts.push('verify ✗');
          if (parts.length > 0) {
            summaryRows.push(h('div', { class: 'batch-summary-line' }, h('strong', null, 'Preflight:'), parts.join(' · ')));
          }
        }
        const latestReview = Array.isArray(t?.reviews) && t.reviews.length > 0 ? t.reviews[t.reviews.length - 1] : null;
        if (latestReview && latestReview !== review) {
          const verdict = latestReview.verdict ?? latestReview.status ?? 'pending';
          summaryRows.push(
            h(
              'div',
              { class: 'batch-summary-line' },
              h('strong', null, `Review (${latestReview.profile ?? 'review'}):`),
              h('span', { class: 'batch-badge batch-badge--pending' }, String(verdict)),
              latestReview.summary ? rich(latestReview.summary) : null,
            ),
          );
        }
        if (summaryRows.length > 0) {
          summarySlot.replaceChildren(h('div', { class: 'batch-summary-card' }, ...summaryRows));
        } else {
          summarySlot.replaceChildren();
        }

        const rawLayers = Array.isArray(t?.layers) ? t.layers : [];
        const sortedLayers = [...rawLayers].sort((a, b) => (Number(a?.wave) || 0) - (Number(b?.wave) || 0));
        if (sortedLayers.length > 0 || (!isPlan && normalizeFinish(t?.finish) === 'stack')) {
          stackSlot.replaceChildren(
            h(
              'section',
              { class: 'batch-stack', 'aria-label': 'Stack' },
              h(
                'div',
                { class: 'batch-stack-head' },
                h('span', { class: 'batch-manifest-label' }, 'Stack'),
                sortedLayers.length > 0
                  ? h(
                      'span',
                      { class: 'batch-badge batch-badge--pending' },
                      `${sortedLayers.length} layer${sortedLayers.length === 1 ? '' : 's'}`,
                    )
                  : null,
              ),
              sortedLayers.length > 0
                ? h(
                    'div',
                    { class: 'batch-stack-list' },
                    ...sortedLayers.map((layer) => {
                      const wave = Math.max(1, Number(layer?.wave) || 1);
                      const branch = cleanStr(layer?.branch) || '—';
                      const prUrl = cleanStr(layer?.prUrl);
                      const prState = cleanStr(layer?.prState);
                      return h(
                        'div',
                        { class: 'batch-stack-layer', dataset: { wave: String(wave), branch } },
                        h('span', { class: 'batch-stack-wave' }, `Wave ${wave}`),
                        h('span', { class: 'batch-stack-arrow', 'aria-hidden': 'true' }, '→'),
                        h('code', { class: 'batch-stack-branch' }, branch),
                        h('span', { class: 'batch-stack-arrow', 'aria-hidden': 'true' }, '→'),
                        prUrl
                          ? h(
                              'a',
                              { class: 'batch-pr-link batch-stack-pr', href: prUrl, target: '_blank', rel: 'noreferrer' },
                              prUrl,
                            )
                          : h('span', { class: 'batch-stack-no-pr' }, 'No PR'),
                        prState
                          ? h(
                              'span',
                              { class: ['batch-badge', `batch-badge--${layerStateTone(prState)}`, 'batch-stack-state'] },
                              prState,
                            )
                          : null,
                      );
                    }),
                  )
                : h('p', { class: 'batch-overview-empty' }, 'Stacked PR layers will appear here once pushed.'),
            ),
          );
        } else {
          stackSlot.replaceChildren();
        }

        statusEl.replaceChildren(...(state.statusMessage ? [doc.createTextNode(state.statusMessage)] : []));
        errorEl.replaceChildren(...(state.error ? [notice(isPlan ? 'Launch blocked' : 'Action failed', state.error)] : []));
        if (state.error) errorEl.scrollIntoView?.({block:'nearest'});
        const confirming = editablePlan && state.confirming && !repoBlocks;
        confirmation.replaceChildren(...(confirming ? [approval(buildLaunchPayload(t, state.overrides), repoInfo, () => void launch(), state.busy)] : []));

        const origIndexByTask = new Map(tasks.map((task, i) => [task, i]));
        const waves = groupTasksByWave(tasks);
        if (waves.length > 0) {
          wavesEl.replaceChildren(
            ...waves.map(({ wave, tasks: waveTasks }) => {
              const waveDone = waveTasks.filter((x) => DONE_TASK_STATUSES.has(String(x?.status ?? '').toLowerCase())).length;
              return h(
                'section',
                { class: 'batch-wave', dataset: { wave } },
                h(
                  'div',
                  { class: 'batch-wave-head' },
                  h('span', { class: 'batch-wave-title' }, `Wave ${wave}`),
                  h(
                    'span',
                    { class: 'batch-badge batch-badge--pending' },
                    isPlan ? `${waveTasks.length} task${waveTasks.length === 1 ? '' : 's'}` : `${waveDone}/${waveTasks.length} done`,
                  ),
                ),
                h(
                  'div',
                  { class: 'batch-wave-tasks' },
                  ...waveTasks.map((task, idx) =>
                    renderTaskCard({ ...task, verification: task.verification || scope?.checks?.[origIndexByTask.get(task)]?.verification }, idx, {
                      origIdx: origIndexByTask.get(task) ?? idx,
                      isPlan,
                      editable: editablePlan,
                      catalog,
                      overrides: state.overrides,
                      busy: state.busy,
                      onOpenSession,
                      onTaskEngineChange: setTaskEngine,
                      onTaskModelChange: setTaskModel,
                    }),
                  ),
                ),
              );
            }),
          );
        } else {
          wavesEl.replaceChildren(h('div', { class: 'empty' }, 'No tasks recorded for this batch.'));
        }

        const closeBtn = { label: 'Close', onClick: () => modal.close() };
        if (isPlan && !state.approved) {
          modal.setActions?.([
            closeBtn,
            {
              label: state.busy ? 'Launching…' : confirming ? 'Edit plan settings' : 'Review launch',
              variant: 'primary',
              disabled: state.busy || repoBlocks || tasks.filter((x) => !isTaskSkipped(x)).length === 0,
              onClick: () => {
                state = { ...state, confirming: !confirming };
                renderView();
                const next = confirming ? controlsSlot : confirmation;
                next.scrollIntoView?.({block:'center'});
                next.firstElementChild?.focus?.({preventScroll:true});
              },
            },
          ]);
        } else {
          const canMerge = !blocked && canPerformBatchAction(t, 'merge');
          const canPr = !blocked && canPerformBatchAction(t, 'pr');
          const canResolve = canPerformBatchAction(t, 'resolve');
          const canCancel = canPerformBatchAction(t, 'cancel');
          const canRestack = canPerformBatchAction(t, 'restack');
          modal.setActions?.([
            closeBtn,
            ...(scope ? [{ label:'Refresh', disabled:state.busy, onClick:()=>void refresh().catch(err=>{state.error=err.message;renderView();}) }] : []),
            {
              label: 'Resolve',
              disabled: state.busy || !canResolve,
              onClick: () => void runAction('resolve'),
            },
            {
              label: 'Cancel',
              variant: 'danger',
              disabled: state.busy || !canCancel,
              onClick: () => void runAction('cancel'),
            },
            ...(canRestack
              ? [
                  {
                    label: state.busy ? 'Updating stack…' : 'Update stack',
                    disabled: state.busy,
                    onClick: () => void runAction('restack'),
                  },
                ]
              : []),
            {
              label: 'PR',
              disabled: state.busy || !canPr,
              onClick: () => void runAction('pr'),
            },
            {
              label: 'Merge',
              variant: 'primary',
              disabled: state.busy || !canMerge,
              onClick: () => void runAction('merge'),
            },
          ]);
        }
      });
    };

    const loadModels = async () => {
      if (modal.isClosed()) return state.models;
      try {
        const res = await req.get('/api/models');
        if (modal.isClosed()) return state.models;
        state = {
          ...state,
          modelsFailed: false,
          models: res && typeof res === 'object' ? res : {},
          modelsLoading: false,
        };
      } catch {
        if (modal.isClosed()) return state.models;
        state = {
          ...state,
          modelsFailed: true,
          modelsLoading: false,
        };
      }
      renderView();
      return state.models;
    };

    const loadRepoPreview = async () => {
      if (modal.isClosed()) return state.repoPreview;
      const payload = buildLaunchPayload(state.target, state.overrides);
      try {
        // fetchJson (not `call`) so a missing endpoint on older servers doesn't raise a global error.
        const res = typeof fetchJson === 'function'
          ? await fetchJson('/api/batches/preview-repo', { method: 'POST', body: JSON.stringify(payload) })
          : await req.post('/api/batches/preview-repo', payload);
        if (modal.isClosed()) return state.repoPreview;
        const ok = res && typeof res === 'object' && Array.isArray(res.candidates);
        state = { ...state, repoPreview: ok ? res : null, repoFailed: !ok, repoLoading: false };
      } catch {
        if (modal.isClosed()) return state.repoPreview;
        state = { ...state, repoPreview: null, repoFailed: true, repoLoading: false };
      }
      renderView();
      return state.repoPreview;
    };

    const refresh = async () => {
      if (state.isPlan || state.target?.id == null || modal.isClosed()) return state.target;
      const res = await req.get(`/api/batches/${encodeURIComponent(state.target.id)}`);
      const next = res?.batch ?? res;
      if (next && typeof next === 'object') {
        state = { ...state, target: next, isPlan: detectPlan(next) };
        renderView();
      }
      return state.target;
    };

    const launch = async () => {
      if (state.repoLoading || state.repoFailed || !state.confirming || state.approved || state.repoPreview?.review?.error) return null;
      if (state.busy || modal.isClosed()) return null;
      const payload = buildLaunchPayload(state.target, state.overrides);
      const review = state.repoPreview?.review;
      if (review?.planTurnId != null) payload.planTurnId = review.planTurnId;
      if (!payload.repoRoot && state.repoPreview?.repoRoot) payload.repoRoot = state.repoPreview.repoRoot;
      state = { ...state, busy: true, error: null };
      renderView();
      try {
        const res = await req.post('/api/batches', payload);
        const createdBatch = res?.batch ?? (res?.tasks ? res : null);
        if (createdBatch) {
          state = {
            ...state,
            busy: false,
            target: createdBatch,
            isPlan: false,
            approved: true,
            statusMessage: `Launched Batch #${createdBatch.id ?? ''}`.trim(),
          };
        } else {
          const newId = res?.id ?? res?.batchId ?? null;
          const mergedTasks = (Array.isArray(state.target?.tasks) ? state.target.tasks : []).map((task, idx) => {
            const { engine, model } = resolveTaskEngineModel(task, state.overrides, idx);
            return {
              ...task,
              ...(engine ? { engine } : {}),
              ...(model ? { model } : {}),
            };
          });
          state = {
            ...state,
            busy: false,
            approved: true,
            isPlan: newId == null ? state.isPlan : false,
            target: {
              ...state.target,
              autonomy: payload.autonomy,
              finish: payload.finish ?? 'merge',
              tasks: mergedTasks,
              ...(newId != null ? { id: newId, status: 'running' } : { approved: true }),
            },
            statusMessage: newId != null ? `Launched Batch #${newId}` : 'Batch launched',
          };
        }
        renderView();
        await onAction?.('launch', res, state.target);
        return res;
      } catch (err) {
        state = { ...state, busy: false, error: err?.message ?? String(err) };
        renderView();
        return null;
      }
    };

    const runAction = async (action, body = {}) => {
      if (state.busy || modal.isClosed() || state.target?.id == null) return null;
      const id = encodeURIComponent(state.target.id);
      const endpointByAction = {
        reviews: '/api/batches/' + id + '/reviews',
        fix: '/api/batches/' + id + '/fix',
        merge: `/api/batches/${id}/merge`,
        pr: `/api/batches/${id}/pr`,
        cancel: `/api/batches/${id}/cancel`,
        resolve: `/api/batches/${id}/resolve`,
        retry: `/api/batches/${id}/retry`,
        restack: `/api/batches/${id}/restack`,
      };
      const path = endpointByAction[action];
      if (!path) throw new Error(`Unknown batch action: ${action}`);

      state = { ...state, busy: true, error: null };
      renderView();
      try {
        const res = await req.post(path, body && typeof body === 'object' ? body : {});
        let nextTarget = res?.batch ?? state.target;
        let msg = '';
        if (!res?.batch) {
          if (action === 'merge') {
            nextTarget = { ...nextTarget, status: 'merged' };
            msg = 'Batch merged into base branch';
          } else if (action === 'pr') {
            nextTarget = { ...nextTarget, status: 'pr_open', ...(res?.url ? { prUrl: res.url } : {}) };
            msg = res?.url ? `Opened PR: ${res.url}` : 'Pull request opened';
          } else if (action === 'cancel') {
            nextTarget = { ...nextTarget, status: 'cancelled' };
            msg = 'Batch cancelled';
          } else if (action === 'resolve') {
            msg = 'Resolver agent queued';
          } else if (action === 'restack') {
            if (Array.isArray(res?.layers)) {
              nextTarget = { ...nextTarget, layers: res.layers };
            }
            msg = 'Stack updated';
          }
        } else if (action === 'pr' && res.batch.prUrl) {
          msg = `Opened PR: ${res.batch.prUrl}`;
        } else if (action === 'restack') {
          msg = 'Stack updated';
        } else {
          msg = action === 'reviews' ? 'Acceptance review requested' : action === 'fix' ? 'Corrections queued' : `Batch ${action} completed`;
        }
        const on = body?.engine ? ` on ${body.engine}` : '';
        if (action === 'retry') {
          const n = Array.isArray(res?.retried) ? res.retried.length : 0;
          msg = `Relaunched ${n} failed task(s)${on}`;
        } else if (action === 'resolve') {
          msg = `Resolver agent queued${on}`;
        }
        state = {
          ...state,
          busy: false,
          target: nextTarget,
          isPlan: detectPlan(nextTarget),
          statusMessage: msg,
        };
        renderView();
        await onAction?.(action, res, state.target);
        return res;
      } catch (err) {
        state = { ...state, busy: false, error: err?.message ?? String(err) };
        renderView();
        return null;
      }
    };

    renderView();

    const shouldAutoFetch =
      !state.isPlan &&
      state.target?.id != null &&
      !Array.isArray(state.target?.tasks) &&
      typeof fetchJson === 'function';

    const initPromises = [];
    if (shouldAutoFetch) {
      initPromises.push(
        refresh().catch((err) => {
          state = { ...state, error: err?.message ?? String(err) };
          renderView();
        }),
      );
    }
    if (shouldFetchModels) {
      initPromises.push(loadModels());
    }
    if (shouldPreviewRepo) {
      initPromises.push(loadRepoPreview());
    }
    const ready = initPromises.length > 0 ? Promise.all(initPromises).then(() => state.target) : Promise.resolve(state.target);

    return {
      ...modal,
      ready,
      refresh,
      loadModels,
      loadRepoPreview,
      launch,
      runAction,
      getState: () => state,
      elements: {
        root: bodyNode,
        meta: metaEl,
        manifest: manifestSlot,
        controls: controlsSlot,
        summary: summarySlot,
        stack: stackSlot,
        status: statusEl,
        waves: wavesEl,
        error: errorEl,
      },
    };
  });
}

/**
 * Opens a gate approval modal that loads `/api/gates/:id/diff` and supports Commit and Approve.
 * Accepts either `openGateModal(gate, opts)` or `openGateModal({ gate, ...opts })`.
 *
 * @param {object} gateOrOpts
 * @param {object} [maybeOpts]
 */
export function openGateModal(gateOrOpts, maybeOpts = {}) {
  const isWrapped =
    gateOrOpts && typeof gateOrOpts === 'object' && 'gate' in gateOrOpts && gateOrOpts.gate != null;
  const gate = isWrapped ? gateOrOpts.gate : gateOrOpts;
  const opts = isWrapped ? { ...gateOrOpts, ...maybeOpts } : (maybeOpts ?? {});

  if (!gate || gate.id == null) throw new Error('openGateModal requires a gate with an id');

  const {
    fetchJson = null,
    call = null,
    onAction = null,
    onClose = null,
    container = null,
    doc = globalThis.document,
    openModal: openModalImpl = openModal,
  } = opts;

  if (!doc) throw new Error('openGateModal requires a document');

  const req = createRequester({ fetchJson, call });
  const pushGate = isPushGate(gate);
  const cleanText = String(gate.text ?? gate.title ?? gate.summary ?? `Gate #${gate.id}`)
    .replace(/^(\[Gate\])+\s*/i, '')
    .trim();

  return withDoc(doc, () => {
    let state = {
      loading: true,
      busy: false,
      diff: '',
      files: [],
      error: null,
    };

    const metaEl = h('div', { class: 'gate-meta' });
    const filesEl = h('div', { class: 'gate-diff-files' });
    const diffEl = h('div', { class: 'gate-diff-view' });
    const errorEl = h('div', { class: 'modal-error' });
    const commitInput = pushGate
      ? null
      : h('input', {
          type: 'text',
          class: 'gate-commit-input',
          name: 'message',
          placeholder: 'Commit message (optional)',
        });
    const commitRow = commitInput
      ? h(
          'label',
          { class: 'gate-commit-row' },
          h('span', { class: 'gate-commit-label' }, 'Commit Message'),
          commitInput,
        )
      : null;

    const bodyNode = h('div', { class: 'gate-modal-root' }, metaEl, filesEl, diffEl, commitRow, errorEl);

    const subtitleParts = [`Gate #${gate.id}`];
    if (gate.session ?? gate.sessionId) subtitleParts.push(String(gate.session ?? gate.sessionId));
    if (gate.createdAt) subtitleParts.push(String(gate.createdAt).slice(0, 16).replace('T', ' '));

    const modal = openModalImpl({
      category: pushGate ? 'Push Approval Gate' : 'Commit Approval Gate',
      title: cleanText || `Gate #${gate.id}`,
      subtitle: subtitleParts.join(' • '),
      body: bodyNode,
      actions: [],
      onClose,
      container,
      doc,
    });

    const renderView = () => {
      if (modal.isClosed()) return;
      withDoc(doc, () => {
        metaEl.replaceChildren(
          h('span', { class: 'batch-badge batch-badge--approval' }, 'Human Approval Gate'),
          h('span', { class: 'batch-badge batch-badge--pending' }, pushGate ? 'Push Gate' : 'Commit Gate'),
        );

        filesEl.replaceChildren(
          ...(state.files ?? []).map((f) => {
            const label = typeof f === 'string' ? f : (f?.path ?? f?.file ?? f?.name ?? String(f));
            return h('code', { class: 'batch-file-chip' }, label);
          }),
        );

        if (state.loading) {
          diffEl.replaceChildren(h('div', { class: 'empty' }, 'Loading diff…'));
        } else if (state.diff) {
          const lines = String(state.diff).split(/\r?\n/);
          diffEl.replaceChildren(
            h(
              'pre',
              { class: 'gate-diff-pre' },
              ...lines.map((line) => h('span', { class: formatDiffLineClass(line) }, `${line}\n`)),
            ),
          );
        } else {
          diffEl.replaceChildren(
            h(
              'div',
              { class: 'empty' },
              pushGate ? 'Push gate ready for approval.' : 'No uncommitted diff returned for this gate.',
            ),
          );
        }

        errorEl.replaceChildren(...(state.error ? [doc.createTextNode(state.error)] : []));

        const actions = [{ label: 'Close', onClick: () => modal.close() }];
        if (pushGate) {
          actions.push({
            label: state.busy ? 'Approving…' : 'Approve',
            variant: 'primary',
            disabled: state.busy,
            onClick: () => void approve(),
          });
        } else {
          actions.push(
            {
              label: state.busy ? 'Approving…' : 'Approve',
              disabled: state.busy,
              onClick: () => void approve(),
            },
            {
              label: state.busy ? 'Committing…' : 'Commit',
              variant: 'primary',
              disabled: state.busy,
              onClick: () => void commit(),
            },
          );
        }
        modal.setActions?.(actions);
      });
    };

    const loadDiff = async () => {
      try {
        const res = await req.get(`/api/gates/${encodeURIComponent(gate.id)}/diff`);
        state = {
          ...state,
          loading: false,
          diff: String(res?.diff ?? ''),
          files: Array.isArray(res?.files) ? res.files : [],
        };
      } catch (err) {
        state = {
          ...state,
          loading: false,
          error: err?.message ?? String(err),
        };
      }
      renderView();
      return state;
    };

    const commit = async (messageOverride = null) => {
      if (state.busy || modal.isClosed()) return null;
      const rawMsg = messageOverride ?? commitInput?.value ?? '';
      const message = String(rawMsg).trim();
      state = { ...state, busy: true, error: null };
      renderView();
      try {
        const res = await req.post(`/api/gates/${encodeURIComponent(gate.id)}/commit`, message ? { message } : {});
        await onAction?.('commit', res, gate);
        modal.close();
        return res;
      } catch (err) {
        state = { ...state, busy: false, error: err?.message ?? String(err) };
        renderView();
        return null;
      }
    };

    const approve = async () => {
      if (state.busy || modal.isClosed()) return null;
      state = { ...state, busy: true, error: null };
      renderView();
      try {
        const res = await req.post(`/api/proposals/${encodeURIComponent(gate.id)}/approve`, {});
        await onAction?.('approve', res, gate);
        modal.close();
        return res;
      } catch (err) {
        state = { ...state, busy: false, error: err?.message ?? String(err) };
        renderView();
        return null;
      }
    };

    renderView();
    const ready = loadDiff();

    return {
      ...modal,
      ready,
      commit,
      approve,
      getState: () => state,
      elements: {
        root: bodyNode,
        meta: metaEl,
        files: filesEl,
        diff: diffEl,
        commitInput,
        error: errorEl,
      },
    };
  });
}
