/**
 * Batch & Gate modals modeled after Aether's batch manifest / approval gate UI
 * (`code.html` lines 857-1014 and 1381-1415).
 */
import { h } from '../lib/h.mjs';
import { openModal } from './modal.mjs';

const FINAL_BATCH_STATUSES = new Set(['merged', 'cancelled', 'pr_open']);
const FAILED_STATUSES = new Set(['failed', 'error', 'blocked', 'conflict']);
const DONE_TASK_STATUSES = new Set(['done', 'completed', 'merged', 'pr_open']);
const RUNNING_STATUSES = new Set(['running', 'working']);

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

/** Builds the bullet items shown inside the Aether Batch Work Manifest block. */
export function buildBatchManifest(target, { isPlan = false } = {}) {
  if (Array.isArray(target?.manifest) && target.manifest.length > 0) {
    return target.manifest.map((item) => String(item ?? '').trim()).filter(Boolean);
  }
  const expected = String(target?.expectedResult ?? target?.expected_result ?? '').trim();
  if (expected) {
    const lines = expected
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^([-*•]|\d+[.)])\s+/, '').trim())
      .filter(Boolean);
    if (lines.length > 0) return lines;
  }
  const tasks = Array.isArray(target?.tasks) ? target.tasks : [];
  if (tasks.length > 0) {
    return tasks.map((t, idx) => {
      const wave = Math.max(1, Number(t?.wave) || 1);
      const outcome = String(t?.expectedOutcome ?? t?.expected_outcome ?? '').trim();
      const head = taskTitle(t, idx);
      return outcome ? `[W${wave}] ${head} — ${outcome}` : `[W${wave}] ${head}`;
    });
  }
  return isPlan ? ['Review tasks and approve to launch sessions'] : [];
}

/** Builds the `POST /api/batches` payload from a batch plan / draft. */
export function buildLaunchPayload(plan) {
  const allTasks = Array.isArray(plan?.tasks) ? plan.tasks : [];
  const activeTasks = allTasks.filter((t) => !isTaskSkipped(t));
  const proposalIdsToConsume = activeTasks.map((t) => t?.proposalId).filter((id) => id != null);
  const expectedResult = String(plan?.expectedResult ?? plan?.expected_result ?? '').trim();
  const goalId = plan?.goalId ?? plan?.goal_id ?? plan?.goal?.id ?? null;
  const sourceSessionId = plan?.sourceSessionId ?? plan?.source_session_id ?? plan?.sessionId ?? null;

  return {
    goalId,
    sourceSessionId,
    title: plan?.title ?? '',
    maxConcurrency: Math.max(1, Number(plan?.concurrency ?? plan?.maxConcurrency ?? plan?.max_concurrency) || 3),
    autonomy: plan?.autonomy === 'auto' ? 'auto' : 'manual',
    ...(plan?.finish === 'pr' ? { finish: 'pr' } : {}),
    ...(plan?.project ? { project: plan.project } : {}),
    ...(expectedResult ? { expectedResult } : {}),
    ...(proposalIdsToConsume.length > 0 ? { proposalIdsToConsume } : {}),
    tasks: activeTasks.map((t, idx) => {
      const title = taskTitle(t, idx);
      const outcome = String(t?.expectedOutcome ?? t?.expected_outcome ?? '').trim();
      const verification = String(t?.verification ?? '').trim();
      const ownedFiles = taskFiles(t);
      return {
        ...(t?.proposalId != null ? { proposalId: t.proposalId } : {}),
        title,
        prompt: String(t?.prompt ?? title),
        wave: Math.max(1, Number(t?.wave) || 1),
        ...(t?.engine ? { engine: t.engine } : {}),
        ...(t?.model ? { model: t.model } : {}),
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

function formatBatchSubtitle(target, isPlan) {
  const parts = [];
  if (!isPlan && target?.id != null) parts.push(`Batch #${target.id}`);
  const goalId = target?.goalId ?? target?.goal_id ?? target?.goal?.id ?? null;
  if (goalId != null) parts.push(`Goal #${goalId}`);
  const integ = String(target?.integrationBranch ?? target?.integration_branch ?? '').trim();
  const base = String(target?.baseBranch ?? target?.base_branch ?? '').trim();
  if (integ || base) parts.push(`${integ || 'worktree'} → ${base || 'main'}`);
  const conc = Number(target?.concurrency ?? target?.maxConcurrency ?? target?.max_concurrency);
  if (conc > 0) parts.push(`${conc} concurrent`);
  if (target?.autonomy) parts.push(target.autonomy === 'auto' ? 'auto' : 'manual');
  if (target?.finish === 'pr') parts.push('PR finish');
  return parts.join(' • ');
}

function canPerformBatchAction(batch, action) {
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
  if (action === 'cancel') {
    return !isFinal && status !== 'completed' && status !== 'done';
  }
  return false;
}

function renderTaskCard(task, idx, { isPlan, onOpenSession }) {
  const badge = taskBadgeInfo(task, { isPlan });
  const title = taskTitle(task, idx);
  const idPrefix = task?.id != null && !String(task.id).startsWith('plan-task-') ? `#${task.id} ` : '';
  const files = taskFiles(task);
  const outcome = String(task?.expectedOutcome ?? task?.expected_outcome ?? '').trim();
  const verification = String(task?.verification ?? '').trim();
  const error = String(task?.error ?? task?.errorMessage ?? task?.lastError ?? '').trim();
  const sessionId = task?.sessionId ?? task?.session_id ?? null;

  return h(
    'div',
    { class: 'batch-task', dataset: { taskId: task?.id ?? idx, status: task?.status ?? '' } },
    h(
      'div',
      { class: 'batch-task-head' },
      h('span', { class: 'batch-task-title' }, `${idPrefix}${title}`),
      h(
        'div',
        { class: 'batch-task-badges' },
        task?.engine ? h('span', { class: 'batch-badge batch-badge--pending' }, task.model ? `${task.engine}:${task.model}` : task.engine) : null,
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
                h('span', { class: 'batch-task-value' }, outcome),
              )
            : null,
          verification
            ? h(
                'div',
                { class: 'batch-task-row' },
                h('span', { class: 'batch-task-label' }, 'Verify'),
                h('span', { class: 'batch-task-value' }, verification),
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
    error ? h('div', { class: 'batch-task-error' }, error) : null,
  );
}

/**
 * Opens a modal for viewing/acting on a running/completed batch or approving & launching a batch plan.
 *
 * @param {object} opts
 * @param {object} [opts.batch]
 * @param {object} [opts.plan]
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
    let state = {
      target: initialTarget,
      isPlan: detectPlan(initialTarget),
      approved: Boolean(initialTarget?.approved),
      busy: false,
      error: null,
      statusMessage: '',
    };

    const metaEl = h('div', { class: 'batch-modal-meta' });
    const manifestSlot = h('div', { class: 'batch-manifest-slot' });
    const summarySlot = h('div', { class: 'batch-summary-slot' });
    const statusEl = h('div', { class: 'batch-status-note' });
    const wavesEl = h('div', { class: 'batch-waves' });
    const errorEl = h('div', { class: 'modal-error' });
    const bodyNode = h('div', { class: 'batch-modal-root' }, metaEl, manifestSlot, summarySlot, statusEl, wavesEl, errorEl);

    const initialBadge = batchBadgeInfo(state.target, { isPlan: state.isPlan, approved: state.approved });
    const modal = openModalImpl({
      category: initialBadge.category,
      title: state.target.title || (state.isPlan ? 'Batch Plan' : `Batch #${state.target.id ?? ''}`),
      subtitle: formatBatchSubtitle(state.target, state.isPlan),
      body: bodyNode,
      actions: [],
      onClose,
      container,
      doc,
    });

    const renderView = () => {
      if (modal.isClosed()) return;
      withDoc(doc, () => {
        const t = state.target;
        const isPlan = state.isPlan;
        const badge = batchBadgeInfo(t, { isPlan, approved: state.approved });
        const tasks = Array.isArray(t?.tasks) ? t.tasks : [];
        const doneCount = tasks.filter((x) => DONE_TASK_STATUSES.has(String(x?.status ?? '').toLowerCase())).length;

        modal.setCategory?.(badge.category);
        modal.setTitle?.(t?.title || (isPlan ? 'Batch Plan' : `Batch #${t?.id ?? ''}`));
        modal.setSubtitle?.(formatBatchSubtitle(t, isPlan));

        metaEl.replaceChildren(
          ...[
            h('span', { class: ['batch-badge', `batch-badge--${badge.tone}`] }, badge.label),
            tasks.length > 0
              ? h('span', { class: 'batch-badge batch-badge--pending' }, `${doneCount}/${tasks.length} tasks`)
              : null,
            t?.riskTier ? h('span', { class: 'batch-badge batch-badge--approval' }, `Risk: ${t.riskTier}`) : null,
            t?.project ? h('span', { class: 'batch-badge batch-badge--side' }, `@${t.project}`) : null,
          ].filter(Boolean),
        );

        const manifestItems = buildBatchManifest(t, { isPlan });
        const showApprovalRow = (isPlan || Boolean(t?.requiresApproval)) && !state.approved;
        if (manifestItems.length > 0 || showApprovalRow) {
          manifestSlot.replaceChildren(
            h(
              'div',
              { class: 'batch-manifest' },
              h('span', { class: 'batch-manifest-label' }, 'Batch Work Manifest'),
              manifestItems.length > 0
                ? h(
                    'ul',
                    { class: 'batch-manifest-list' },
                    ...manifestItems.map((item) => h('li', null, item)),
                  )
                : null,
              showApprovalRow
                ? h(
                    'div',
                    { class: 'batch-approval-row' },
                    h('span', { class: 'batch-approval-note' }, 'Human approval required to launch attached sessions'),
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'batch-approval-btn',
                        disabled: state.busy,
                        onClick: () => void launch(),
                      },
                      h('span', { class: 'batch-approval-icon', 'aria-hidden': 'true' }, '✓'),
                      'Approve & Launch Sessions',
                    ),
                  )
                : null,
            ),
          );
        } else {
          manifestSlot.replaceChildren();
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
        if (latestReview) {
          const verdict = latestReview.verdict ?? latestReview.status ?? 'pending';
          summaryRows.push(
            h(
              'div',
              { class: 'batch-summary-line' },
              h('strong', null, `Review (${latestReview.profile ?? 'review'}):`),
              h('span', { class: 'batch-badge batch-badge--pending' }, String(verdict)),
              latestReview.summary ? h('span', null, String(latestReview.summary)) : null,
            ),
          );
        }
        if (summaryRows.length > 0) {
          summarySlot.replaceChildren(h('div', { class: 'batch-summary-card' }, ...summaryRows));
        } else {
          summarySlot.replaceChildren();
        }

        statusEl.replaceChildren(...(state.statusMessage ? [doc.createTextNode(state.statusMessage)] : []));
        errorEl.replaceChildren(...(state.error ? [doc.createTextNode(state.error)] : []));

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
                  ...waveTasks.map((task, idx) => renderTaskCard(task, idx, { isPlan, onOpenSession })),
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
              label: state.busy ? 'Launching…' : 'Launch Plan',
              variant: 'primary',
              disabled: state.busy || tasks.filter((x) => !isTaskSkipped(x)).length === 0,
              onClick: () => void launch(),
            },
          ]);
        } else {
          const canMerge = canPerformBatchAction(t, 'merge');
          const canPr = canPerformBatchAction(t, 'pr');
          const canResolve = canPerformBatchAction(t, 'resolve');
          const canCancel = canPerformBatchAction(t, 'cancel');
          modal.setActions?.([
            closeBtn,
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
      if (state.busy || modal.isClosed()) return null;
      const payload = buildLaunchPayload(state.target);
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
          state = {
            ...state,
            busy: false,
            approved: true,
            isPlan: newId == null ? state.isPlan : false,
            target: {
              ...state.target,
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

    const runAction = async (action) => {
      if (state.busy || modal.isClosed() || state.target?.id == null) return null;
      const id = encodeURIComponent(state.target.id);
      const endpointByAction = {
        merge: `/api/batches/${id}/merge`,
        pr: `/api/batches/${id}/pr`,
        cancel: `/api/batches/${id}/cancel`,
        resolve: `/api/batches/${id}/resolve`,
      };
      const path = endpointByAction[action];
      if (!path) throw new Error(`Unknown batch action: ${action}`);

      state = { ...state, busy: true, error: null };
      renderView();
      try {
        const res = await req.post(path, {});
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
          }
        } else if (action === 'pr' && res.batch.prUrl) {
          msg = `Opened PR: ${res.batch.prUrl}`;
        } else {
          msg = `Batch ${action} completed`;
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
    const ready = shouldAutoFetch ? refresh().catch((err) => {
      state = { ...state, error: err?.message ?? String(err) };
      renderView();
    }) : Promise.resolve(state.target);

    return {
      ...modal,
      ready,
      refresh,
      launch,
      runAction,
      getState: () => state,
      elements: {
        root: bodyNode,
        meta: metaEl,
        manifest: manifestSlot,
        summary: summarySlot,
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
