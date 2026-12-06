import React, { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { getBatch, listBatches } from '../../src/infra/db/batches.mjs';
import { summarizeBatch } from '../../src/domain/batches.mjs';
import { listBatchPlans, openBatchDraft, readSourcePlan, withPlan } from '../../src/app/batch-draft.mjs';
import {
  batchDraftKey,
  batchLaunchRequest,
  capLines,
  preflightLine,
  renderBatchDraft,
  taskDetailBlock,
  wrapText,
} from '../../src/app/views/batch.mjs';
import { getDataVersion } from '../../src/infra/db/mod.mjs';
import { THEME, statusColor } from '../theme.mjs';

function truncateText(str, max) {
  if (!str) return '';
  const single = String(str).replace(/\s+/g, ' ').trim();
  if (max <= 0) return '';
  if (single.length <= max) return single;
  return max > 1 ? `${single.slice(0, max - 1)}…` : single.slice(0, max);
}

function summarizeTasks(tasks = []) {
  let done = 0;
  let running = 0;
  let failed = 0;
  let pending = 0;
  for (const t of tasks) {
    const s = String(t?.status ?? '').toLowerCase();
    if (s === 'done' || s === 'completed' || s === 'merged') done += 1;
    else if (s === 'running' || s === 'working') running += 1;
    else if (s === 'failed' || s === 'error') failed += 1;
    else pending += 1;
  }
  return { total: tasks.length, done, running, failed, pending };
}

function safeListPlans(db, goalId) {
  try {
    return listBatchPlans(db, { goalId });
  } catch {
    return [];
  }
}

const isPlan = (batch) => String(batch?.id ?? '').startsWith('plan:');

const BATCH_ACTIONS = {
  r: { label: 'review', run: (api, id) => api.startReview(id), done: 'Review started' },
  F: { label: 'fix findings', run: (api, id) => api.fixWave(id), done: 'Fix wave started' },
  R: { label: 'resolve failed tasks', run: (api, id) => api.resolveBatch(id), done: 'Resolver started' },
  M: { label: 'merge', run: (api, id) => api.mergeBatch(id), done: 'Merged', confirm: true },
  x: { label: 'cancel', run: (api, id) => api.cancelBatch(id), done: 'Cancelled', confirm: true },
};

/** Keys of the actions that apply to a launched batch right now. */
export function batchActionKeys(batch) {
  const status = String(batch?.status ?? '').toLowerCase();
  if (!batch || isPlan(batch) || status === 'merged' || status === 'cancelled') return [];
  const { canCancel, canResolve } = summarizeBatch(batch);
  if (canCancel) return ['x'];
  const reviews = batch.reviews ?? [];
  if (status === 'reviewing' || reviews.some((r) => r.status === 'running')) return [];
  if (canResolve) return ['R'];
  return reviews.some((r) => r.status === 'completed') ? ['r', 'F', 'M'] : ['r', 'M'];
}

/** Plans waiting to be launched, then the batches already started. */
function safeListBatches(db, goalId) {
  if (!db) return [];
  const plans = safeListPlans(db, goalId);
  try {
    return [...plans, ...(listBatches(db, goalId ?? null) ?? [])];
  } catch {
    return plans;
  }
}

/** An Ink keypress as the key name `batchDraftKey` expects. */
function draftKeyName(input, key) {
  if (key.escape) return 'escape';
  if (key.return) return 'return';
  if (key.upArrow) return 'up';
  if (key.downArrow) return 'down';
  if (key.pageUp) return 'pageup';
  if (key.pageDown) return 'pagedown';
  if (key.ctrl || key.meta) return '';
  return input === ' ' ? 'space' : input;
}

/** A listed batch or plan with its current tasks, plus what its /batch-plan promised (most batches don't store that). */
function loadBatch(db, listed) {
  if (!db || !listed) return listed ?? null;
  try {
    const batch = (isPlan(listed) ? null : getBatch(db, listed.id)) ?? listed;
    return withPlan(batch, readSourcePlan(db, batch.sourceSessionId ?? batch.sessionId));
  } catch {
    return listed;
  }
}

const heading = (text, color = THEME.accent) => ({ text, color, bold: true });

/** Rows of text that each take exactly one line, so a pane can budget its height. */
function renderLines(lines) {
  return lines.map((line, i) => {
    const { text, color = THEME.text, bold = false } = typeof line === 'string' ? { text: line } : line;
    return h(Text, { key: `line-${i}`, color, bold, wrap: 'truncate-end' }, text || ' ');
  });
}

function expectedLines(batch, width) {
  const body = wrapText(batch?.expectedResult, width);
  return body.length > 0 ? [heading('Expected result'), ...body] : [];
}

function reviewSummaryLines(review, width) {
  if (!review) return [];
  const verdict = review.verdict || review.status || 'pending';
  const profile = review.profile ? ` (${review.profile})` : '';
  const head = { text: `Review r${review.round} [${verdict}]${profile}:`, color: statusColor(verdict), bold: true };
  const body = wrapText(review.summary, width, '  ');
  return body.length > 0 ? [head, ...body] : [head];
}

function preflightLines(pf, width) {
  if (!pf || typeof pf !== 'object') return [];
  const lines = [];
  const summary = preflightLine(pf);
  if (summary) lines.push(summary);
  const cmd = String(pf.verifyCommand ?? pf.verify_command ?? '').trim();
  if (cmd) lines.push(...wrapText(`Verify command: ${cmd}`, width, '  '));
  const files = Array.isArray(pf.changedFiles ?? pf.changed_files) ? (pf.changedFiles ?? pf.changed_files).filter(Boolean) : [];
  if (files.length > 0) {
    lines.push(...wrapText(`Changed files (${files.length}): ${files.join(', ')}`, width, '  '));
  }
  if (pf.notes) lines.push(...wrapText(pf.notes, width, '  '));
  return lines.length > 0 ? ['', heading('Preflight'), ...lines] : [];
}

/** Full-context reader: expected result, preflight, reviews, and every task's files/outcome/verify/error/prompt. */
function planLines(batch, width) {
  const expected = expectedLines(batch, width);
  const lines = expected.length > 0 ? expected : [{ text: 'No expected result was recorded for this batch.', color: THEME.textDim }];
  lines.push(...preflightLines(batch?.preflight, width));
  const reviews = Array.isArray(batch?.reviews) ? batch.reviews : [];
  if (reviews.length > 0) {
    lines.push('', heading(`Reviews (${reviews.length})`));
    for (const r of reviews) {
      const verdict = r.verdict || r.status || 'pending';
      const profile = r.profile ? ` · ${r.profile}` : '';
      lines.push({ text: `Round ${r.round} [${verdict}]${profile}`, color: statusColor(verdict), bold: true });
      const body = wrapText(r.summary, width, '  ');
      if (body.length > 0) lines.push(...body);
      else lines.push({ text: '  (no summary)', color: THEME.textDim });
    }
  }
  for (const task of batch?.tasks ?? []) {
    const engine = task.engine ? ` (${task.model ? `${task.engine}/${task.model}` : task.engine})` : '';
    lines.push(
      '',
      heading(`w${task.wave}.${task.ord} [${task.status}] ${truncateText(task.title, width - 16)}${engine}`, statusColor(task.status)),
    );
    const err = String(task.error ?? task.errorMessage ?? task.lastError ?? '').trim();
    if (err) {
      lines.push({ text: '  Error:', color: THEME.error, bold: true });
      lines.push(...wrapText(err, width, '    ').map((text) => ({ text, color: THEME.error })));
    }
    lines.push(...taskDetailBlock(task, width, { withPrompt: true }));
  }
  return lines;
}

function BatchListPane({ batches, selectedIndex, focused, width, height }) {
  const visibleCount = Math.max(3, height - 3);
  const start = Math.max(
    0,
    Math.min(selectedIndex - Math.floor(visibleCount / 2), Math.max(0, batches.length - visibleCount)),
  );
  const slice = batches.slice(start, start + visibleCount);

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      borderStyle: 'round',
      borderColor: focused ? THEME.accent : THEME.border,
      paddingX: 1,
    },
    h(
      Box,
      { justifyContent: 'space-between' },
      h(Text, { bold: true, color: focused ? THEME.accent : THEME.text }, `Batches (${batches.length})`),
      h(Text, { color: THEME.textDim }, focused ? '[active]' : ''),
    ),
    batches.length === 0
      ? h(Text, { color: THEME.textDim }, 'No batches found. Run /batch-plan in a session to draft one.')
      : slice.map((batch, idx) => {
          const actualIdx = start + idx;
          const isSelected = actualIdx === selectedIndex;
          const counts = summarizeTasks(batch.tasks);
          const label = isPlan(batch)
            ? `[plan] ${batch.title} (${counts.total} tasks)`
            : `#${batch.id} [${batch.status}] ${batch.title || 'Untitled'} (${counts.done}/${counts.total})`;
          return h(
            Text,
            {
              key: batch.id ?? actualIdx,
              bold: isSelected,
              color: isSelected ? THEME.activeText : THEME.text,
              backgroundColor: isSelected ? THEME.activeFill : undefined,
              wrap: 'truncate-end',
            },
            h(Text, { color: isSelected ? THEME.accent : THEME.textDim }, isSelected ? '▎ ' : '  '),
            truncateText(label, Math.max(10, width - 6)),
          );
        }),
  );
}

/** The selected task under the list: what it should deliver, and with `expanded` how it ran. */
function taskLines(task, width, expanded) {
  const planned = taskDetailBlock(task, width, { withPrompt: expanded });
  if (!expanded) return planned.length > 0 ? [heading('Selected task'), ...planned] : [];
  const engine = task.engine ? ` · ${task.model ? `${task.engine}/${task.model}` : task.engine}` : '';
  const error = wrapText(task.error, width).map((text) => ({ text, color: THEME.error }));
  return [
    heading(`Task #${task.id} [${task.status}]${engine}`, THEME.warning),
    ...(error.length > 0 ? [heading('  Error:', THEME.error), ...error] : []),
    ...(task.branchName ? [{ text: `  Branch: ${task.branchName}`, color: THEME.textSecondary }] : []),
    ...(task.sessionId ? [{ text: `  Session: ${task.sessionId}`, color: THEME.textSecondary }] : []),
    ...planned,
  ];
}

function BatchDetailPane({ batch, taskIndex, focused, expandedTask, width, height }) {
  if (!batch) {
    return h(
      Box,
      {
        flexDirection: 'column',
        width,
        height,
        borderStyle: 'round',
        borderColor: THEME.border,
        paddingX: 1,
      },
      h(Text, { color: THEME.textDim }, 'Select a batch to inspect its tasks and status.'),
    );
  }

  const tasks = Array.isArray(batch.tasks) ? batch.tasks : [];
  const counts = summarizeTasks(tasks);
  const reviews = Array.isArray(batch.reviews) ? batch.reviews : [];
  const latestReview = reviews.length > 0 ? reviews[reviews.length - 1] : null;
  const selectedTask = tasks[taskIndex] ?? null;

  const actionKeys = batchActionKeys(batch);
  const pfLine = preflightLine(batch.preflight);
  const riskTier = batch.riskTier ?? batch.preflight?.riskTier ?? batch.preflight?.risk ?? null;
  const rawReview = latestReview ? reviewSummaryLines(latestReview, width - 4) : [];

  // Rows that don't fit overlap the ones above, so every block gets a share of the height: a few tasks
  // first, then the review summary, selected task while browsing tasks, then the expected result.
  const spacer = height < 16 ? 0 : 1;
  const fixed = 7 + spacer + (pfLine ? 1 : 0) + (actionKeys.length > 0 ? 1 : 0);
  const baseRoom = Math.max(1, height - fixed);
  let spare = baseRoom - Math.max(1, Math.min(3, tasks.length));
  const fit = (lines, max, hint) => {
    const shown = max < 2 ? [] : capLines(lines, max, hint);
    spare -= shown.length;
    return shown;
  };
  const reviewShown =
    rawReview.length > 0
      ? spare >= 2
        ? fit(rawReview, Math.min(spare, 4), ' · i: read all')
        : rawReview.slice(0, 1)
      : [];
  const detail =
    focused && selectedTask
      ? fit(taskLines(selectedTask, width - 4, expandedTask), expandedTask ? spare : Math.min(spare, 6), expandedTask ? '' : ' · e expands')
      : [];
  const expected = fit(expectedLines(batch, width - 4), spare, ' · i: read all');
  const visibleTasks = Math.max(1, baseRoom - reviewShown.length - detail.length - expected.length);
  const start = Math.max(
    0,
    Math.min(taskIndex - Math.floor(visibleTasks / 2), Math.max(0, tasks.length - visibleTasks)),
  );
  const taskSlice = tasks.slice(start, start + visibleTasks);
  const maxLine = Math.max(16, width - 6);

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      borderStyle: 'round',
      borderColor: focused ? THEME.accent : THEME.border,
      paddingX: 1,
    },
    h(
      Text,
      { wrap: 'truncate-end' },
      h(Text, { bold: true, color: THEME.accent }, isPlan(batch) ? 'Batch plan' : `Batch #${batch.id}`),
      h(Text, { color: statusColor(batch.status), bold: true }, ` [${batch.status}]`),
      batch.goalId != null ? h(Text, { color: THEME.textSecondary }, ` Goal #${batch.goalId}`) : null,
      batch.project ? h(Text, { color: THEME.accent }, ` @${batch.project}`) : null,
      riskTier ? h(Text, { color: THEME.warning }, ` risk:${riskTier}`) : null,
    ),
    h(Text, { bold: true, color: THEME.text, wrap: 'truncate-end' }, truncateText(batch.title || 'Untitled batch', maxLine)),
    h(
      Text,
      { color: THEME.textSecondary, wrap: 'truncate-end' },
      truncateText(
        isPlan(batch)
          ? 'Not launched yet · Enter: review, configure & launch'
          : `${batch.baseBranch || '?'} → ${batch.integrationBranch || '?'} · maxConcurrency:${batch.maxConcurrency ?? 1}`,
        maxLine,
      ),
    ),
    h(
      Text,
      { color: THEME.textDim, wrap: 'truncate-end' },
      `Tasks: ${counts.done}/${counts.total} done · ${counts.running} running · ${counts.pending} pending · ${counts.failed} failed`,
    ),
    pfLine ? h(Text, { wrap: 'truncate-end' }, pfLine) : null,
    renderLines(reviewShown),
    actionKeys.length > 0
      ? h(
          Text,
          { bold: true, color: THEME.warning, wrap: 'truncate-end' },
          actionKeys.map((k) => `${k}: ${BATCH_ACTIONS[k].label}`).join(' · '),
        )
      : null,
    renderLines(expected),
    h(Box, { marginTop: spacer }, h(Text, { bold: true, color: focused ? THEME.accent : THEME.text }, `Items (${tasks.length}):`)),
    tasks.length === 0
      ? h(Text, { color: THEME.textDim }, 'No tasks in this batch.')
      : taskSlice.map((task, idx) => {
          const actualIdx = start + idx;
          const isSelected = actualIdx === taskIndex;
          const engineTag = task.engine ? ` (${task.engine})` : '';
          const rowText = `w${task.wave}.${task.ord} [${task.status}] ${task.title || `Task #${task.id}`}${engineTag}`;
          return h(
            Text,
            {
              key: task.id ?? actualIdx,
              bold: isSelected && focused,
              color: isSelected && focused ? THEME.activeText : statusColor(task.status),
              backgroundColor: isSelected && focused ? THEME.activeFill : undefined,
              wrap: 'truncate-end',
            },
            h(Text, { color: isSelected && focused ? THEME.accent : THEME.textDim }, isSelected ? '▎ ' : '  '),
            truncateText(rowText, maxLine),
          );
        }),
    renderLines(detail),
  );
}

/** The whole context of one batch, over the full width. */
function BatchPlanPane({ batch, lines, scroll, width, height }) {
  const viewHeight = Math.max(1, height - 3);
  const total = lines.length;
  const visible = lines.slice(scroll, scroll + viewHeight);
  const startLine = total === 0 ? 0 : scroll + 1;
  const endLine = total === 0 ? 0 : Math.min(total, scroll + visible.length);
  return h(
    Box,
    { flexDirection: 'column', width, height, overflow: 'hidden', borderStyle: 'round', borderColor: THEME.accent, paddingX: 1 },
    h(
      Box,
      { justifyContent: 'space-between' },
      h(Text, { bold: true, color: THEME.text, wrap: 'truncate-end' }, truncateText(batch.title || 'Untitled batch', Math.max(12, width - 22))),
      h(Text, { color: THEME.textDim }, `lines ${startLine}-${endLine}/${total}`),
    ),
    renderLines(visible),
  );
}

function BatchDraftPane({ draft, cursor, expanded, scroll = 0, statusMessage, width, height }) {
  const frameHeight = Math.max(6, height - 4);
  const allLines = renderBatchDraft({
    draft,
    cursor,
    expanded,
    statusMessage,
    width: width - 4,
    height: expanded ? null : frameHeight,
    chrome: false,
  }).split('\n');
  const maxScroll = expanded ? Math.max(0, allLines.length - frameHeight) : 0;
  const clampedScroll = expanded ? Math.max(0, Math.min(scroll, maxScroll)) : 0;
  const visible = expanded ? allLines.slice(clampedScroll, clampedScroll + frameHeight) : allLines.slice(0, frameHeight);
  const startLine = allLines.length === 0 ? 0 : clampedScroll + 1;
  const endLine = allLines.length === 0 ? 0 : Math.min(allLines.length, clampedScroll + visible.length);
  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      overflow: 'hidden',
      borderStyle: 'round',
      borderColor: THEME.accent,
      paddingX: 1,
      justifyContent: 'space-between',
    },
    h(
      Box,
      { flexDirection: 'column', height: frameHeight, overflow: 'hidden' },
      visible.map((line, i) => h(Text, { key: i, color: THEME.text, wrap: 'truncate-end' }, line || ' ')),
    ),
    h(
      Text,
      { color: THEME.textDim, wrap: 'wrap' },
      expanded
        ? `j/k PgUp/PgDn: scroll · i/Esc: back · lines ${startLine}-${endLine}/${allLines.length}`
        : 'Enter: launch · Esc: back · e: agent · m/M: model · [ ]: parallel tasks · Space: skip task · +/-: wave · i: details',
    ),
  );
}

/**
 * Batches and the plans waiting to become one. Opening a plan shows its draft to configure and launch;
 * `onOpenPlan(sessionId)` hands that to the caller instead, and `planSessionId` starts on that plan's draft.
 */
export function BatchView({
  db,
  goalId = null,
  models = null,
  planSessionId = null,
  onOpenPlan = null,
  api = null,
  onLaunchBatch,
  onClose,
  isActive = true,
  embedded = false,
  width = 100,
  height = 24,
}) {
  const safeWidth = Math.max(40, Number(width) || 100);
  const safeHeight = Math.max(10, Number(height) || 24);

  const [batches, setBatches] = useState(() => safeListBatches(db, goalId));
  const [batchIdx, setBatchIdx] = useState(0);
  const [selectedBatch, setSelectedBatch] = useState(() => {
    const initial = safeListBatches(db, goalId);
    return loadBatch(db, initial[0]);
  });
  const [focus, setFocus] = useState('batches');
  const [taskIdx, setTaskIdx] = useState(0);
  const [expandedTask, setExpandedTask] = useState(false);
  const [planScroll, setPlanScroll] = useState(null); // null while the full plan is closed
  const [statusMessage, setStatusMessage] = useState('');
  const [planDraft, setPlanDraft] = useState(() => {
    const plan = planSessionId ? batches.find((b) => b.id === `plan:${planSessionId}`) : null;
    return plan ? { draft: openBatchDraft(db, plan.goal, plan.steps), cursor: 0 } : null;
  });
  const launching = useRef(false);
  const acting = useRef(false);
  const [confirming, setConfirming] = useState('');

  const clampedBatchIdx = Math.min(batchIdx, Math.max(0, batches.length - 1));
  const activeSummaryBatch = batches[clampedBatchIdx] ?? null;

  const refreshFromDb = useCallback(
    (targetBatchId = null) => {
      const nextBatches = safeListBatches(db, goalId);
      setBatches(nextBatches);
      const idToLoad = targetBatchId ?? nextBatches[Math.min(batchIdx, Math.max(0, nextBatches.length - 1))]?.id;
      setSelectedBatch(loadBatch(db, nextBatches.find((b) => b.id === idToLoad)));
    },
    [db, goalId, batchIdx],
  );

  useEffect(() => {
    refreshFromDb(activeSummaryBatch?.id ?? null);
  }, [db, goalId]);

  useEffect(() => {
    setSelectedBatch(loadBatch(db, activeSummaryBatch));
    setTaskIdx(0);
    setExpandedTask(false);
    setPlanScroll(null);
  }, [activeSummaryBatch?.id]);

  useEffect(() => {
    if (!db) return undefined;
    const timer = setInterval(() => {
      // SQLite's data version misses this process's own writes, which is every change in standalone mode.
      if (JSON.stringify(safeListBatches(db, goalId)) !== JSON.stringify(batches)) {
        refreshFromDb(activeSummaryBatch?.id ?? null);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [db, goalId, batches, activeSummaryBatch?.id, refreshFromDb]);

  const tasks = useMemo(() => (Array.isArray(selectedBatch?.tasks) ? selectedBatch.tasks : []), [selectedBatch]);
  const clampedTaskIdx = Math.min(taskIdx, Math.max(0, tasks.length - 1));

  const bodyHeight = Math.max(6, safeHeight - (embedded ? 2 : 4));
  const planOpen = planScroll !== null && selectedBatch !== null;
  const fullPlan = useMemo(() => (planOpen ? planLines(selectedBatch, safeWidth - 4) : []), [planOpen, selectedBatch, safeWidth]);
  const maxPlanScroll = Math.max(0, fullPlan.length - (bodyHeight - 3));

  const triggerLaunch = useCallback(
    (mode) => {
      if (typeof onLaunchBatch !== 'function') {
        setStatusMessage('No batch launch handler configured.');
        return;
      }
      const targetGoalId = selectedBatch?.goalId ?? goalId ?? null;
      const payload = {
        mode,
        goalId: targetGoalId,
        batch: mode === 'launch' ? selectedBatch ?? null : null,
      };
      onLaunchBatch(payload);
      setStatusMessage(
        mode === 'draft'
          ? 'No plan to launch. Run /batch-plan in a session first.'
          : `Triggered batch launch${selectedBatch ? ` for #${selectedBatch.id}` : ''}.`,
      );
    },
    [onLaunchBatch, selectedBatch, goalId],
  );

  const openPlan = (plan) => {
    if (onOpenPlan) {
      onOpenPlan(plan.sessionId);
      return;
    }
    setStatusMessage('');
    setPlanDraft({ draft: openBatchDraft(db, plan.goal, plan.steps), cursor: 0 });
  };

  const launchPlan = async (draft) => {
    if (launching.current) return;
    const request = batchLaunchRequest(draft);
    if (request.tasks.length === 0) {
      setStatusMessage('Every task is skipped: nothing to launch.');
      return;
    }
    if (typeof onLaunchBatch !== 'function') {
      setStatusMessage('No batch launch handler configured.');
      return;
    }
    launching.current = true;
    setStatusMessage('Launching batch…');
    let error = null;
    try {
      await onLaunchBatch({ mode: 'launch-plan', goalId: request.goalId, batch: null, request });
    } catch (err) {
      error = err?.message || 'Launch failed';
    }
    launching.current = false;
    // A timed-out launch may still have gone through, which uses up the plan: don't offer it again.
    const planId = `plan:${draft.sourceSessionId}`;
    if (error && safeListPlans(db, null).some((p) => p.id === planId)) {
      setStatusMessage(error);
      return;
    }
    setStatusMessage(error ?? 'Batch launched.');
    setPlanDraft(null);
    setBatchIdx(0);
    refreshFromDb(safeListBatches(db, goalId)[0]?.id ?? null);
  };

  const runBatchAction = async (actionKey, batch) => {
    const action = BATCH_ACTIONS[actionKey];
    if (acting.current) return;
    if (!api) {
      setStatusMessage('Relie is not connected.');
      return;
    }
    const confirmId = `${actionKey}:${batch.id}`;
    if (action.confirm && confirming !== confirmId) {
      setConfirming(confirmId);
      const target = actionKey === 'M' ? ` into ${batch.baseBranch || 'the base branch'}` : '';
      setStatusMessage(`Press ${actionKey} again to ${action.label} batch #${batch.id}${target}.`);
      return;
    }
    setConfirming('');
    acting.current = true;
    setStatusMessage(`Batch #${batch.id}: ${action.label}…`);
    try {
      await action.run(api, batch.id);
      setStatusMessage(`${action.done} (batch #${batch.id}).`);
    } catch (err) {
      setStatusMessage(err?.message || `Could not ${action.label}.`);
    }
    acting.current = false;
    // A failed merge can still change the batch (it records the conflict to resolve).
    refreshFromDb(batch.id);
  };

  useInput(
    (input, key) => {
      if (key.ctrl || (key.meta && !key.escape) || input === '\x0b') return;
      if (planDraft) {
        const draftWithModels = { ...planDraft.draft, models: models ?? {} };
        const draftFrameHeight = Math.max(6, safeHeight - 4);
        const maxScroll = planDraft.expanded
          ? Math.max(
              0,
              renderBatchDraft({
                draft: draftWithModels,
                cursor: planDraft.cursor,
                expanded: true,
                statusMessage,
                width: safeWidth - 4,
                height: null,
                chrome: false,
              }).split('\n').length - draftFrameHeight,
            )
          : 0;
        const current = {
          ...planDraft,
          draft: draftWithModels,
          pageSize: Math.max(1, draftFrameHeight - 2),
          maxScroll,
        };
        const { state, intent } = batchDraftKey(current, draftKeyName(input, key));
        if (intent?.type === 'launchBatch') {
          void launchPlan(intent.draft);
        } else if (intent?.type === 'cancel') {
          if (launching.current) return;
          setStatusMessage('');
          setPlanDraft(null);
          if (planSessionId) onClose?.();
        } else {
          setPlanDraft(state);
        }
        return;
      }
      if (planOpen) {
        const page = Math.max(1, bodyHeight - 4);
        const step =
          key.downArrow || input === 'j' ? 1 : key.upArrow || input === 'k' ? -1 : key.pageDown ? page : key.pageUp ? -page : 0;
        if (step !== 0) setPlanScroll((prev) => Math.max(0, Math.min(maxPlanScroll, prev + step)));
        else if (key.escape || key.leftArrow || ['i', 'h', 'q'].includes(input)) setPlanScroll(null);
        return;
      }
      if (input === 'i' && selectedBatch) {
        setPlanScroll(0);
        return;
      }
      if (!embedded && input === 'q') {
        onClose?.();
        return;
      }
      if (key.escape) {
        if (expandedTask) {
          setExpandedTask(false);
        } else if (focus === 'tasks') {
          setFocus('batches');
        } else {
          onClose?.();
        }
        return;
      }
      if (key.tab) {
        if (focus === 'batches' && tasks.length > 0) setFocus('tasks');
        else setFocus('batches');
        return;
      }
      if (batchActionKeys(selectedBatch).includes(input)) {
        void runBatchAction(input, selectedBatch);
        return;
      }
      if (confirming) {
        setConfirming('');
        setStatusMessage('');
      }
      const opensPlan =
        input === 'L' || input === 's' || (focus === 'batches' && (key.return || key.rightArrow || input === 'l'));
      if (opensPlan && isPlan(activeSummaryBatch)) {
        openPlan(activeSummaryBatch);
        return;
      }
      if (input === 'n' || input === 'd') {
        const plan = isPlan(activeSummaryBatch) ? activeSummaryBatch : batches.find(isPlan);
        if (plan) openPlan(plan);
        else triggerLaunch('draft');
        return;
      }
      if (input === 'L' || input === 's') {
        triggerLaunch(selectedBatch ? 'launch' : 'draft');
        return;
      }

      if (focus === 'batches') {
        if (key.downArrow || input === 'j') {
          setBatchIdx((prev) => Math.min(Math.max(0, batches.length - 1), prev + 1));
        } else if (key.upArrow || input === 'k') {
          setBatchIdx((prev) => Math.max(0, prev - 1));
        } else if ((key.rightArrow || input === 'l' || key.return) && tasks.length > 0) {
          setFocus('tasks');
        } else if (embedded && (key.leftArrow || input === 'h')) {
          onClose?.();
        }
      } else {
        if (key.downArrow || input === 'j') {
          setTaskIdx((prev) => Math.min(Math.max(0, tasks.length - 1), prev + 1));
        } else if (key.upArrow || input === 'k') {
          setTaskIdx((prev) => Math.max(0, prev - 1));
        } else if (key.leftArrow || input === 'h') {
          setFocus('batches');
        } else if (key.return || input === 'e') {
          setExpandedTask((prev) => !prev);
        }
      }
    },
    { isActive },
  );

  const leftWidth = Math.max(20, Math.floor(safeWidth * (embedded ? 0.38 : 0.4)));
  const rightWidth = Math.max(20, safeWidth - leftWidth);

  if (planDraft) {
    return h(BatchDraftPane, {
      ...planDraft,
      draft: { ...planDraft.draft, models: models ?? {} },
      statusMessage,
      width: safeWidth,
      height: safeHeight,
    });
  }

  return h(
    Box,
    { flexDirection: 'column', width: safeWidth, height: safeHeight },
    embedded
      ? null
      : h(
          Box,
          { justifyContent: 'space-between', paddingX: 1 },
          h(
            Text,
            { bold: true, color: THEME.accent },
            goalId != null ? `Batch View · Goal #${goalId}` : 'Batch View · All Goals',
          ),
          statusMessage ? h(Text, { color: THEME.warning }, truncateText(statusMessage, Math.floor(safeWidth * 0.5))) : null,
        ),
    planOpen
      ? h(BatchPlanPane, {
          batch: selectedBatch,
          lines: fullPlan,
          scroll: Math.min(planScroll, maxPlanScroll),
          width: safeWidth,
          height: bodyHeight,
        })
      : h(
          Box,
          { flexDirection: 'row', height: bodyHeight },
          h(BatchListPane, {
            batches,
            selectedIndex: clampedBatchIdx,
            focused: focus === 'batches',
            width: leftWidth,
            height: bodyHeight,
          }),
          h(BatchDetailPane, {
            batch: selectedBatch,
            taskIndex: clampedTaskIdx,
            focused: focus === 'tasks',
            expandedTask,
            width: rightWidth,
            height: bodyHeight,
          }),
        ),
    h(
      Box,
      { paddingX: 1, justifyContent: 'space-between' },
      h(
        Text,
        embedded && statusMessage ? { color: THEME.warning, wrap: 'truncate-end' } : { color: THEME.textDim, wrap: 'truncate-end' },
        planOpen
          ? 'j/k PgUp/PgDn: scroll · i/Esc: back'
          : embedded
            ? statusMessage || 'j/k: move · Enter/l: tasks · i: expected result · e: detail · n: launch plan · h/Esc: back'
            : '↑/↓ j/k: move · Tab/Enter: inspect items · i: expected result · e: task detail · n: launch plan · q/Esc: close',
      ),
    ),
  );
}

export default BatchView;
