import React, { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { getBatch, listBatches } from '../../src/infra/db/batches.mjs';
<<<<<<< HEAD
import { summarizeBatch } from '../../src/domain/batches.mjs';
import { listBatchPlans, openBatchDraft } from '../../src/app/batch-draft.mjs';
import { batchDraftKey, batchLaunchRequest, renderBatchDraft } from '../../src/app/views/batch.mjs';

const STATUS_COLORS = {
  running: 'green',
  working: 'green',
  done: 'cyan',
  completed: 'cyan',
  merged: 'cyan',
  passed: 'green',
  approved: 'green',
  reviewing: 'yellow',
  waiting: 'yellow',
  pending: 'yellow',
  queued: 'yellow',
  draft: 'magenta',
  idle: 'gray',
  cancelled: 'gray',
  aborted: 'gray',
  failed: 'red',
  error: 'red',
  rejected: 'red',
};

function statusColor(status) {
  return STATUS_COLORS[String(status ?? '').toLowerCase()] ?? 'white';
}
=======
import { getDataVersion } from '../../src/infra/db/mod.mjs';
import { THEME, statusColor } from '../theme.mjs';
>>>>>>> relie/goal-130-b56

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
  if (key.ctrl || key.meta) return '';
  return input === ' ' ? 'space' : input;
}

function safeGetBatch(db, batchId) {
  if (!db || typeof batchId !== 'number') return null;
  try {
    return getBatch(db, batchId) ?? null;
  } catch {
    return null;
  }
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
<<<<<<< HEAD
      ? h(Text, { dimColor: true }, 'No batches found. Run /batch-plan in a session to draft one.')
=======
      ? h(Text, { color: THEME.textDim }, 'No batches found. Press n to draft a batch.')
>>>>>>> relie/goal-130-b56
      : slice.map((batch, idx) => {
          const actualIdx = start + idx;
          const isSelected = actualIdx === selectedIndex;
          const counts = summarizeTasks(batch.tasks);
<<<<<<< HEAD
          const label = isPlan(batch)
            ? `[plan] ${batch.title} (${counts.total} tasks)`
            : `#${batch.id} [${batch.status}] ${batch.title || 'Untitled'} (${counts.done}/${counts.total})`;
=======
          const statusTag = `[${batch.status}]`;
          const rest = `#${batch.id} ${statusTag} ${batch.title || 'Untitled'} (${counts.done}/${counts.total})`;
>>>>>>> relie/goal-130-b56
          return h(
            Text,
            {
              key: batch.id ?? actualIdx,
              bold: isSelected,
<<<<<<< HEAD
              color: isSelected ? (focused ? 'black' : 'white') : undefined,
              backgroundColor: isSelected ? (focused ? 'white' : 'gray') : undefined,
=======
              color: isSelected ? THEME.activeText : THEME.text,
              backgroundColor: isSelected ? THEME.activeFill : undefined,
>>>>>>> relie/goal-130-b56
              wrap: 'truncate-end',
            },
            h(Text, { color: isSelected ? THEME.accent : THEME.textDim }, isSelected ? '▎ ' : '  '),
            truncateText(rest, Math.max(10, width - 6)),
          );
        }),
  );
}

function TaskInspector({ task, width }) {
  if (!task) return null;
  const maxLine = Math.max(20, width - 6);
  return h(
    Box,
    {
      flexDirection: 'column',
      borderStyle: 'round',
      borderColor: THEME.warning,
      paddingX: 1,
      marginTop: 1,
    },
    h(
      Box,
      { gap: 1 },
      h(Text, { bold: true, color: THEME.warning }, `Task #${task.id}`),
      h(Text, { color: statusColor(task.status), bold: true }, `[${task.status}]`),
      h(Text, { color: THEME.textDim }, `wave ${task.wave} · ord ${task.ord}`),
      task.engine ? h(Text, { color: THEME.accent }, task.model ? `${task.engine}/${task.model}` : task.engine) : null,
    ),
    h(Text, { bold: true, color: THEME.text, wrap: 'wrap' }, truncateText(task.title, maxLine * 2)),
    task.branchName ? h(Text, { color: THEME.textSecondary }, `Branch: ${truncateText(task.branchName, maxLine - 8)}`) : null,
    task.sessionId ? h(Text, { color: THEME.textSecondary }, `Session: ${truncateText(task.sessionId, maxLine - 9)}`) : null,
    task.ownedFiles?.length > 0
      ? h(Text, { color: THEME.textSecondary }, `Files: ${truncateText(task.ownedFiles.join(', '), maxLine - 7)}`)
      : null,
    task.expectedOutcome
      ? h(Text, { color: THEME.textSecondary }, `Outcome: ${truncateText(task.expectedOutcome, maxLine - 9)}`)
      : null,
    task.error ? h(Text, { color: THEME.error, wrap: 'wrap' }, `Error: ${truncateText(task.error, maxLine * 2)}`) : null,
  );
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

  // Rows that don't fit overlap the ones above, so short panes drop the spacer and show fewer tasks.
  const spacer = height < 16 ? 0 : 1;
  const reservedLines =
    (expandedTask && selectedTask ? 13 : 7) + spacer + (latestReview ? 1 : 0) + (actionKeys.length > 0 ? 1 : 0);
  const visibleTasks = Math.max(1, height - reservedLines);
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
      Box,
      { gap: 1 },
<<<<<<< HEAD
      h(Text, { bold: true, color: 'cyan' }, isPlan(batch) ? 'Batch plan' : `Batch #${batch.id}`),
=======
      h(Text, { bold: true, color: THEME.accent }, `Batch #${batch.id}`),
>>>>>>> relie/goal-130-b56
      h(Text, { color: statusColor(batch.status), bold: true }, `[${batch.status}]`),
      batch.goalId != null ? h(Text, { color: THEME.textSecondary }, `Goal #${batch.goalId}`) : null,
      batch.project ? h(Text, { color: THEME.accent }, `@${batch.project}`) : null,
      batch.riskTier ? h(Text, { color: THEME.warning }, `risk:${batch.riskTier}`) : null,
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
<<<<<<< HEAD
      { dimColor: true, wrap: 'truncate-end' },
=======
      { color: THEME.textDim },
>>>>>>> relie/goal-130-b56
      `Tasks: ${counts.done}/${counts.total} done · ${counts.running} running · ${counts.pending} pending · ${counts.failed} failed`,
    ),
    latestReview
      ? h(
          Text,
          { color: statusColor(latestReview.verdict || latestReview.status), wrap: 'truncate-end' },
          `Review r${latestReview.round} [${latestReview.verdict || latestReview.status}]: ${truncateText(latestReview.summary, maxLine - 24)}`,
        )
      : null,
<<<<<<< HEAD
    actionKeys.length > 0
      ? h(
          Text,
          { bold: true, color: 'yellow', wrap: 'truncate-end' },
          actionKeys.map((k) => `${k}: ${BATCH_ACTIONS[k].label}`).join(' · '),
        )
      : null,
    h(Box, { marginTop: spacer }, h(Text, { bold: true, color: focused ? 'cyan' : 'white' }, `Items (${tasks.length}):`)),
=======
    h(Box, { marginTop: 1 }, h(Text, { bold: true, color: focused ? THEME.accent : THEME.text }, `Items (${tasks.length}):`)),
>>>>>>> relie/goal-130-b56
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
<<<<<<< HEAD
              color: isSelected && focused ? 'black' : statusColor(task.status),
              backgroundColor: isSelected && focused ? 'white' : undefined,
=======
              color: isSelected && focused ? THEME.activeText : statusColor(task.status),
              backgroundColor: isSelected && focused ? THEME.activeFill : undefined,
>>>>>>> relie/goal-130-b56
              wrap: 'truncate-end',
            },
            h(Text, { color: isSelected && focused ? THEME.accent : THEME.textDim }, isSelected ? '▎ ' : '  '),
            truncateText(rowText, maxLine),
          );
        }),
    expandedTask && selectedTask ? h(TaskInspector, { task: selectedTask, width }) : null,
  );
}

function BatchDraftPane({ draft, cursor, expanded, statusMessage, width, height }) {
  const frameHeight = Math.max(6, height - 4);
  const lines = renderBatchDraft({
    draft,
    cursor,
    expanded,
    statusMessage,
    width: width - 4,
    height: frameHeight,
    chrome: false,
  }).split('\n');
  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      overflow: 'hidden',
      borderStyle: 'single',
      borderColor: 'cyan',
      paddingX: 1,
      justifyContent: 'space-between',
    },
    h(
      Box,
      { flexDirection: 'column', height: frameHeight, overflow: 'hidden' },
      lines.slice(0, frameHeight).map((line, i) => h(Text, { key: i, wrap: 'truncate-end' }, line || ' ')),
    ),
    h(
      Text,
      { dimColor: true, wrap: 'wrap' },
      'Enter: launch · Esc: back · e: agent · m/M: model · [ ]: parallel tasks · Space: skip task · +/-: wave · i: details',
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
    return initial[0] ? safeGetBatch(db, initial[0].id) ?? initial[0] : null;
  });
  const [focus, setFocus] = useState('batches');
  const [taskIdx, setTaskIdx] = useState(0);
  const [expandedTask, setExpandedTask] = useState(false);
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
      if (idToLoad != null) {
        const hydrated = safeGetBatch(db, idToLoad);
        setSelectedBatch(hydrated ?? nextBatches.find((b) => b.id === idToLoad) ?? null);
      } else {
        setSelectedBatch(null);
      }
    },
    [db, goalId, batchIdx],
  );

  useEffect(() => {
    refreshFromDb(activeSummaryBatch?.id ?? null);
  }, [db, goalId]);

  useEffect(() => {
    if (activeSummaryBatch?.id != null) {
      const hydrated = safeGetBatch(db, activeSummaryBatch.id);
      setSelectedBatch(hydrated ?? activeSummaryBatch);
      setTaskIdx(0);
      setExpandedTask(false);
    } else {
      setSelectedBatch(null);
      setTaskIdx(0);
      setExpandedTask(false);
    }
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
      if (planDraft) {
        const current = { ...planDraft, draft: { ...planDraft.draft, models: models ?? {} } };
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

  const bodyHeight = Math.max(6, safeHeight - (embedded ? 2 : 4));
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
    h(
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
<<<<<<< HEAD
        embedded && statusMessage ? { color: 'yellow', wrap: 'truncate-end' } : { dimColor: true, wrap: 'truncate-end' },
        embedded
          ? statusMessage || 'j/k: move · Enter/l: tasks · e: detail · n: launch plan · h/Esc: back'
          : '↑/↓ j/k: move · Tab/Enter: inspect items · e: task detail · n: launch plan · q/Esc: close',
=======
        { color: THEME.textDim, wrap: 'truncate-end' },
        embedded
          ? 'j/k move · l/Enter tasks · e detail · n draft · L launch · h/Esc back'
          : 'j/k move · Tab/Enter tasks · e detail · n draft · L launch · r refresh · q/Esc close',
>>>>>>> relie/goal-130-b56
      ),
    ),
  );
}

export default BatchView;
