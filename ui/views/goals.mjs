import React, { createElement as h, useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { GOAL_STATUSES, canReopen, isClosed } from '../../src/domain/goals.mjs';
import { goalNotes, listGoalGates } from '../../src/infra/db/goals.mjs';
import { listGoalSessions } from '../../src/infra/db/sessions.mjs';
import { listTasks } from '../../src/infra/db/tasks.mjs';
import { listBatches } from '../../src/infra/db/batches.mjs';
import { listBatchPlans } from '../../src/app/batch-draft.mjs';
import { BatchView } from './batch.mjs';
import { SessionChatPane, groupSessionsByProject } from './sessions.mjs';

const STATUS_COLORS = {
  working: 'green',
  running: 'green',
  open: 'cyan',
  idle: 'cyan',
  paused: 'yellow',
  waiting: 'yellow',
  blocked: 'red',
  reopened: 'magenta',
  done: 'gray',
  closed: 'gray',
  dropped: 'red',
  failed: 'red',
};

export const STATUS_FILTERS = Object.freeze(['all', 'active', ...GOAL_STATUSES]);
export const DRILLDOWN_SECTIONS = Object.freeze(['overview', 'batches', 'notes', 'gates', 'sessions', 'tasks']);

function statusColor(status) {
  return STATUS_COLORS[status] ?? 'white';
}

function truncateText(str, max) {
  if (!str) return '';
  const single = String(str).replace(/\s+/g, ' ').trim();
  if (max <= 0) return '';
  if (single.length <= max) return single;
  return max > 1 ? `${single.slice(0, max - 1)}…` : single.slice(0, max);
}

function formatTime(iso) {
  if (!iso) return '';
  return String(iso).slice(0, 16).replace('T', ' ');
}

export function filterGoals(goals, { project = 'all', status = 'all' } = {}) {
  const list = Array.isArray(goals) ? goals : [];
  return list.filter((g) => {
    if (!g) return false;
    if (project !== 'all') {
      if (project === '(none)') {
        if (g.project) return false;
      } else if (g.project !== project) {
        return false;
      }
    }
    if (status === 'active') {
      return !isClosed(g.status);
    }
    if (status !== 'all') {
      return g.status === status;
    }
    return true;
  });
}

export function groupGoalsByProject(goals) {
  const list = Array.isArray(goals) ? goals : [];
  const byProject = new Map();
  for (const goal of list) {
    const project = goal?.project ? String(goal.project) : '(no project)';
    let arr = byProject.get(project);
    if (!arr) {
      arr = [];
      byProject.set(project, arr);
    }
    arr.push(goal);
  }

  const projectNames = Array.from(byProject.keys()).sort((a, b) => {
    if (a === '(no project)' && b !== '(no project)') return 1;
    if (b === '(no project)' && a !== '(no project)') return -1;
    return a.localeCompare(b);
  });

  const rows = [];
  const navGoals = [];
  for (const project of projectNames) {
    const items = byProject.get(project) ?? [];
    rows.push({ type: 'header', project, count: items.length });
    for (const goal of items) {
      rows.push({ type: 'goal', goal, index: navGoals.length });
      navGoals.push(goal);
    }
  }

  return { rows, navGoals };
}

function loadGoalDetails(db, goalId) {
  if (!db || goalId == null) {
    return { notes: [], totalNotes: 0, gates: [], sessions: [], tasks: [], batchesCount: 0 };
  }
  let notes = [];
  let totalNotes = 0;
  let gates = [];
  let sessions = [];
  let tasks = [];
  let batchesCount = 0;

  try {
    const res = goalNotes(db, goalId, 15);
    notes = Array.isArray(res?.notes) ? res.notes : [];
    totalNotes = Number(res?.total ?? notes.length);
  } catch {
    notes = [];
    totalNotes = 0;
  }

  try {
    gates = listGoalGates(db, goalId) ?? [];
  } catch {
    gates = [];
  }

  try {
    sessions = listGoalSessions(db, goalId, { includeClosed: true }) ?? [];
    sessions.sort((a, b) => {
      const aClosed = a?.status === 'closed' ? 1 : 0;
      const bClosed = b?.status === 'closed' ? 1 : 0;
      return aClosed - bClosed;
    });
  } catch {
    sessions = [];
  }

  try {
    const allTasks = listTasks(db, { includeArchived: false, includeDone: true }) ?? [];
    tasks = allTasks.filter((t) => t.goal === goalId);
  } catch {
    tasks = [];
  }

  try {
    batchesCount = (listBatches(db, goalId) ?? []).length + listBatchPlans(db, { goalId }).length;
  } catch {
    batchesCount = 0;
  }

  return { notes, totalNotes, gates, sessions, tasks, batchesCount };
}

function FilterBar({
  project,
  status,
  groupByProject,
  listMode,
  collapsed,
  filteredCount,
  totalCount,
  section,
  activeSession,
}) {
  return h(
    Box,
    {
      borderStyle: 'single',
      borderColor: 'gray',
      paddingX: 1,
      justifyContent: 'space-between',
    },
    h(
      Box,
      { gap: 1 },
      h(
        Text,
        null,
        h(Text, { dimColor: true }, 'm:'),
        h(
          Text,
          { bold: true, color: 'black', backgroundColor: listMode === 'sessions' ? 'yellow' : 'cyan' },
          listMode,
        ),
      ),
      h(
        Text,
        null,
        h(Text, { dimColor: true }, 'z:'),
        h(Text, { bold: true, color: collapsed ? 'yellow' : 'gray' }, collapsed ? 'hidden' : 'panel'),
      ),
      listMode === 'goals'
        ? h(
            Box,
            { gap: 1 },
            h(
              Text,
              null,
              h(Text, { dimColor: true }, 'Project(p):'),
              h(Text, { bold: true, color: project === 'all' ? 'white' : 'magenta' }, project),
            ),
            h(
              Text,
              null,
              h(Text, { dimColor: true }, 'Status(s):'),
              h(Text, { bold: true, color: status === 'all' ? 'white' : statusColor(status) }, status),
            ),
            project === 'all'
              ? h(
                  Text,
                  null,
                  h(Text, { dimColor: true }, 'g:'),
                  h(Text, { bold: true, color: groupByProject ? 'cyan' : 'gray' }, groupByProject ? 'project' : 'flat'),
                )
              : null,
          )
        : null,
      h(Text, { dimColor: true }, `${filteredCount}/${totalCount}`),
    ),
    h(
      Text,
      null,
      h(Text, { dimColor: true }, activeSession ? 'Right:' : 'v:'),
      h(Text, { bold: true, color: 'cyan' }, activeSession ? 'chat' : section),
    ),
  );
}

function GoalListPane({ goals, rows, grouped, selectedIndex, isFocused, width, height }) {
  const visibleCount = Math.max(3, height - 2);
  const labelMax = Math.max(12, width - 6);

  if (!grouped) {
    const start = Math.max(0, Math.min(selectedIndex - Math.floor(visibleCount / 2), goals.length - visibleCount));
    const slice = goals.slice(start, start + visibleCount);
    return h(
      Box,
      {
        flexDirection: 'column',
        width,
        height,
        borderStyle: 'single',
        borderColor: isFocused ? 'cyan' : 'gray',
        paddingX: 1,
      },
      goals.length === 0
        ? h(Text, { dimColor: true }, 'No goals match the current filter.')
        : slice.map((goal, idx) => {
            const actualIdx = start + idx;
            const isSelected = actualIdx === selectedIndex;
            const live = goal.liveSessions > 0 ? `*${goal.liveSessions} ` : '';
            const proj = goal.project ? `@${goal.project} ` : '';
            const title = goal.shortTitle || goal.title || '(untitled)';
            const rowText = `#${goal.id} [${goal.status}] ${live}${proj}${title}`;
            return h(
              Text,
              {
                key: goal.id ?? actualIdx,
                bold: isSelected,
                color: isSelected ? 'black' : undefined,
                backgroundColor: isSelected ? 'cyan' : undefined,
                wrap: 'truncate-end',
              },
              `${isSelected ? '› ' : '  '}${truncateText(rowText, labelMax)}`,
            );
          }),
    );
  }

  const selectedRowPos = rows.findIndex((r) => r.type === 'goal' && r.index === selectedIndex);
  const start =
    selectedRowPos >= 0
      ? Math.max(0, Math.min(selectedRowPos - Math.floor(visibleCount / 2), rows.length - visibleCount))
      : 0;
  const slice = rows.slice(start, start + visibleCount);

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      borderStyle: 'single',
      borderColor: isFocused ? 'cyan' : 'gray',
      paddingX: 1,
    },
    rows.length === 0
      ? h(Text, { dimColor: true }, 'No goals match the current filter.')
      : slice.map((row, idx) => {
          if (row.type === 'header') {
            const headerLabel = row.project === '(no project)' ? `(no project) (${row.count})` : `@${row.project} (${row.count})`;
            return h(
              Text,
              { key: `hdr-${row.project}-${start + idx}`, bold: true, color: 'magenta', wrap: 'truncate-end' },
              truncateText(headerLabel, width - 4),
            );
          }
          const goal = row.goal;
          const isSelected = row.index === selectedIndex;
          const live = goal.liveSessions > 0 ? `*${goal.liveSessions} ` : '';
          const title = goal.shortTitle || goal.title || '(untitled)';
          const rowText = `#${goal.id} [${goal.status}] ${live}${title}`;
          return h(
            Text,
            {
              key: goal.id ?? row.index,
              bold: isSelected,
              color: isSelected ? 'black' : undefined,
              backgroundColor: isSelected ? 'cyan' : undefined,
              wrap: 'truncate-end',
            },
            `${isSelected ? '› ' : '  '}${truncateText(rowText, labelMax)}`,
          );
        }),
  );
}

function SessionListPane({ groupedRows, selectedIndex, isFocused, width, height }) {
  const visibleCount = Math.max(3, height - 2);
  const selectedRowPos = groupedRows.findIndex((r) => r.type === 'session' && r.index === selectedIndex);
  const start =
    selectedRowPos >= 0
      ? Math.max(0, Math.min(selectedRowPos - Math.floor(visibleCount / 2), groupedRows.length - visibleCount))
      : 0;
  const slice = groupedRows.slice(start, start + visibleCount);

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      borderStyle: 'single',
      borderColor: isFocused ? 'cyan' : 'gray',
      paddingX: 1,
    },
    groupedRows.length === 0
      ? h(Text, { dimColor: true }, 'No sessions. Press m for goals.')
      : slice.map((row, idx) => {
          if (row.type === 'header') {
            const label = row.project === 'General' ? `General (${row.count})` : `@${row.project} (${row.count})`;
            return h(
              Text,
              { key: `shdr-${row.project}-${start + idx}`, bold: true, color: 'magenta', wrap: 'truncate-end' },
              truncateText(label, width - 4),
            );
          }
          const s = row.session;
          const isSelected = row.index === selectedIndex;
          const label = `[${s.status}] ${s.shortTitle || s.title || s.id}`;
          return h(
            Text,
            {
              key: s.id ?? `sess-${row.index}`,
              bold: isSelected,
              color: isSelected ? 'black' : undefined,
              backgroundColor: isSelected ? 'cyan' : undefined,
              wrap: 'truncate-end',
            },
            `${isSelected ? '› ' : '  '}${truncateText(label, width - 6)}`,
          );
        }),
  );
}

function SectionTabs({ section, counts }) {
  return h(
    Box,
    { gap: 1, flexWrap: 'wrap' },
    DRILLDOWN_SECTIONS.map((name, idx) => {
      const active = name === section;
      const suffix =
        name === 'batches'
          ? `(${counts.batches ?? 0})`
          : name === 'notes'
            ? `(${counts.notes})`
            : name === 'gates'
              ? `(${counts.gates})`
              : name === 'sessions'
                ? `(${counts.sessions})`
                : name === 'tasks'
                  ? `(${counts.tasks})`
                  : '';
      return h(
        Box,
        { key: name, flexShrink: 0 },
        h(
          Text,
          {
            bold: active,
            color: active ? 'black' : 'gray',
            backgroundColor: active ? 'cyan' : undefined,
          },
          `${idx + 1}:${name}${suffix}`,
        ),
      );
    }),
  );
}

function renderOverview(goal, details, maxLineWidth) {
  const { notes, totalNotes, gates, sessions, tasks } = details;
  const openTasks = tasks.filter((t) => !t.doneAt);
  const activeSessions = sessions.filter((s) => s.status !== 'closed');

  return h(
    Box,
    { flexDirection: 'column', gap: 1 },
    goal.doneWhen
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, dimColor: true }, 'Done When:'),
          h(Text, { wrap: 'wrap' }, truncateText(goal.doneWhen, maxLineWidth * 2)),
        )
      : null,
    h(
      Text,
      { dimColor: true },
      `Sessions: ${sessions.length} (${activeSessions.length} open) · Gates: ${gates.length} · Tasks: ${openTasks.length}/${tasks.length} open · Notes: ${totalNotes}`,
    ),
    gates.length > 0
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, color: 'yellow' }, `Open Gates (${gates.length}):`),
          gates.slice(0, 3).map((gate) =>
            h(
              Text,
              { key: gate.id, wrap: 'truncate-end' },
              `• #${gate.id} ${truncateText(gate.text, maxLineWidth - 8)}`,
            ),
          ),
        )
      : null,
    sessions.length > 0
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, dimColor: true }, 'Sessions:'),
          sessions.slice(0, 3).map((s) =>
            h(
              Text,
              { key: s.id, wrap: 'truncate-end' },
              '• ',
              h(Text, { color: statusColor(s.status) }, `[${s.status}] `),
              truncateText(s.shortTitle || s.title || s.id, maxLineWidth - 16),
            ),
          ),
        )
      : null,
    tasks.length > 0
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, dimColor: true }, 'Tasks:'),
          tasks.slice(0, 3).map((t) =>
            h(
              Text,
              { key: t.id, dimColor: Boolean(t.doneAt), wrap: 'truncate-end' },
              `${t.doneAt ? '[x]' : '[ ]'} #${t.id} ${truncateText(t.title, maxLineWidth - 10)}`,
            ),
          ),
        )
      : null,
    notes.length > 0
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, dimColor: true }, `Recent Notes (${totalNotes}):`),
          notes.slice(0, 3).map((n) =>
            h(
              Text,
              { key: n.id, dimColor: true, wrap: 'truncate-end' },
              `• ${formatTime(n.at)} ${truncateText(n.text, maxLineWidth - 20)}`,
            ),
          ),
        )
      : null,
  );
}

function renderNotesSection(details, maxRows, maxLineWidth) {
  const { notes, totalNotes } = details;
  if (notes.length === 0) return h(Text, { dimColor: true }, 'No notes recorded for this goal.');
  return h(
    Box,
    { flexDirection: 'column' },
    h(Text, { bold: true, dimColor: true }, `Notes (${notes.length} of ${totalNotes}):`),
    notes.slice(0, maxRows).map((n) =>
      h(
        Text,
        { key: n.id, wrap: 'truncate-end' },
        h(Text, { dimColor: true }, `${formatTime(n.at)} `),
        truncateText(n.text, maxLineWidth - 18),
      ),
    ),
  );
}

function renderGatesSection(details, maxRows, maxLineWidth) {
  const { gates } = details;
  if (gates.length === 0) return h(Text, { dimColor: true }, 'No open gates for this goal.');
  return h(
    Box,
    { flexDirection: 'column' },
    h(Text, { bold: true, color: 'yellow' }, `Open Gates (${gates.length}):`),
    gates.slice(0, maxRows).map((gate) =>
      h(
        Text,
        { key: gate.id, wrap: 'truncate-end' },
        h(Text, { color: 'yellow', bold: true }, `#${gate.id} `),
        truncateText(gate.text, maxLineWidth - 8),
      ),
    ),
  );
}

function renderSessionsSection(details, selectedSessionIdx, isFocused, maxRows, maxLineWidth) {
  const { sessions } = details;
  if (sessions.length === 0) return h(Text, { dimColor: true }, 'No sessions linked to this goal.');
  return h(
    Box,
    { flexDirection: 'column' },
    h(Text, { bold: true, dimColor: true }, `Sessions (${sessions.length}):`),
    sessions.slice(0, maxRows).map((s, idx) => {
      const isSelected = isFocused && idx === selectedSessionIdx;
      return h(
        Text,
        {
          key: s.id,
          bold: isSelected,
          color: isSelected ? 'black' : undefined,
          backgroundColor: isSelected ? 'cyan' : undefined,
          wrap: 'truncate-end',
        },
        isSelected ? '› ' : '  ',
        h(Text, { color: isSelected ? 'black' : statusColor(s.status), bold: true }, `[${s.status}] `),
        h(Text, { dimColor: !isSelected }, `${s.engine || 'cli'} `),
        truncateText(s.shortTitle || s.title || s.id, maxLineWidth - 22),
      );
    }),
  );
}

function renderTasksSection(details, maxRows, maxLineWidth) {
  const { tasks } = details;
  if (tasks.length === 0) return h(Text, { dimColor: true }, 'No tasks linked to this goal.');
  return h(
    Box,
    { flexDirection: 'column' },
    h(Text, { bold: true, dimColor: true }, `Tasks (${tasks.length}):`),
    tasks.slice(0, maxRows).map((t) =>
      h(
        Text,
        { key: t.id, dimColor: Boolean(t.doneAt), wrap: 'truncate-end' },
        `${t.doneAt ? '[x]' : '[ ]'} #${t.id} P${t.priority ?? 0} `,
        t.due ? h(Text, { color: 'yellow' }, `(${t.due}) `) : null,
        truncateText(t.title, maxLineWidth - 22),
      ),
    ),
  );
}

function GoalDrillDown({
  db,
  goal,
  section,
  isFocused,
  selectedSessionIdx,
  onLaunchBatch,
  onOpenBatchPlan = null,
  onCloseSection,
  width,
  height,
}) {
  const details = useMemo(() => loadGoalDetails(db, goal?.id ?? null), [db, goal?.id]);
  const maxLineWidth = Math.max(24, width - 4);
  const maxRows = Math.max(3, height - 10);

  if (!goal) {
    return h(
      Box,
      {
        flexDirection: 'column',
        width,
        height,
        borderStyle: 'single',
        borderColor: isFocused ? 'cyan' : 'gray',
        paddingX: 1,
      },
      h(Text, { dimColor: true }, 'Select a goal to inspect.'),
    );
  }

  const closed = isClosed(goal.status);
  const focusHint = isFocused ? '1-6:tab · h/Esc:back · ' : 'l:focus · ';
  const actionHints = closed
    ? `${focusHint}Enter:open · r:reopen · a:autopilot · v:chat`
    : `${focusHint}Enter:open · d:done · x:drop · a:autopilot · S:session · v:chat`;

  let body;
  if (section === 'batches') {
    body = h(BatchView, {
      db,
      goalId: goal.id,
      onLaunchBatch,
      onOpenPlan: onOpenBatchPlan,
      onClose: onCloseSection,
      isActive: isFocused,
      embedded: true,
      width: Math.max(40, width - 4),
      height: Math.max(10, height - 9),
    });
  } else if (section === 'notes') body = renderNotesSection(details, maxRows, maxLineWidth);
  else if (section === 'gates') body = renderGatesSection(details, maxRows, maxLineWidth);
  else if (section === 'sessions') {
    body = renderSessionsSection(details, selectedSessionIdx, isFocused, maxRows, maxLineWidth);
  } else if (section === 'tasks') body = renderTasksSection(details, maxRows, maxLineWidth);
  else body = renderOverview(goal, details, maxLineWidth);

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      borderStyle: 'single',
      borderColor: isFocused ? 'cyan' : 'gray',
      paddingX: 1,
      justifyContent: 'space-between',
    },
    h(
      Box,
      { flexDirection: 'column', gap: 1 },
      h(
        Box,
        { gap: 1 },
        h(Text, { bold: true, color: 'cyan' }, `#${goal.id}`),
        h(Text, { bold: true, color: statusColor(goal.status) }, `[${goal.status}]`),
        goal.kind === 'group' ? h(Text, { dimColor: true }, '[group]') : null,
        goal.project ? h(Text, { color: 'magenta' }, `@${goal.project}`) : null,
        h(Text, { dimColor: true }, `autopilot:${goal.autopilot ? 'on' : 'off'}`),
      ),
      h(Text, { bold: true, wrap: 'wrap' }, truncateText(goal.title, maxLineWidth * 2)),
      h(SectionTabs, {
        section,
        counts: {
          batches: details.batchesCount,
          notes: details.totalNotes,
          gates: details.gates.length,
          sessions: details.sessions.length,
          tasks: details.tasks.length,
        },
      }),
      body,
    ),
    h(Text, { dimColor: true, wrap: 'truncate-end' }, actionHints),
  );
}

/**
 * Interactive Goals view with project/status filtering, project grouping,
 * inline sessions toggle & collapsible sidebar, right-panel focus, and
 * DB-backed drill-down / live session chat.
 */
export function GoalsView({
  db,
  workspace = null,
  api = null,
  goals = [],
  sessions = [],
  selectedIndex = 0,
  selectedSessionIndex = 0,
  activeSessionId = null,
  onSelect,
  onSelectSession,
  onSendSession,
  onAction,
  onLaunchBatch,
  onOpenBatchPlan = null,
  onInputCapture,
  onRightFocusChange,
  onClearActiveSession,
  width = 100,
  height = 24,
}) {
  const [projectFilter, setProjectFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('active');
  const [groupByProject, setGroupByProject] = useState(true);
  const [listMode, setListMode] = useState('goals');
  const [collapsed, setCollapsed] = useState(false);
  const [focusPane, setFocusPane] = useState('left');
  const [section, setSection] = useState('overview');
  const [drillSessionIdx, setDrillSessionIdx] = useState(0);
  const [chatCapturing, setChatCapturing] = useState(false);

  const safeSessions = Array.isArray(sessions) ? sessions : [];

  const projectOptions = useMemo(() => {
    const names = new Set();
    let hasNone = false;
    for (const g of goals ?? []) {
      if (g?.project) names.add(g.project);
      else hasNone = true;
    }
    const sorted = Array.from(names).sort((a, b) => a.localeCompare(b));
    return ['all', ...sorted, ...(hasNone ? ['(none)'] : [])];
  }, [goals]);

  const activeProject = projectOptions.includes(projectFilter) ? projectFilter : 'all';

  const filtered = useMemo(
    () => filterGoals(goals, { project: activeProject, status: statusFilter }),
    [goals, activeProject, statusFilter],
  );

  const isGrouped = activeProject === 'all' && groupByProject;
  const { rows: groupedRows, navGoals } = useMemo(
    () => (isGrouped ? groupGoalsByProject(filtered) : { rows: [], navGoals: filtered }),
    [filtered, isGrouped],
  );

  const displayGoals = isGrouped ? navGoals : filtered;
  const clampedIdx = displayGoals.length === 0 ? 0 : Math.max(0, Math.min(selectedIndex, displayGoals.length - 1));
  const currentGoal = displayGoals[clampedIdx] ?? null;

  const { rows: sessionRows, navOrder: sessionNavOrder } = useMemo(
    () => groupSessionsByProject(safeSessions),
    [safeSessions],
  );
  const clampedSessIdx =
    safeSessions.length > 0 ? Math.max(0, Math.min(selectedSessionIndex, safeSessions.length - 1)) : -1;
  const selectedSidebarSession = clampedSessIdx >= 0 ? safeSessions[clampedSessIdx] : null;

  const activeGoalDetails = useMemo(
    () => (currentGoal ? loadGoalDetails(db, currentGoal.id) : { sessions: [] }),
    [db, currentGoal?.id],
  );

  const explicitActiveSession = useMemo(
    () => (activeSessionId ? safeSessions.find((s) => s.id === activeSessionId) ?? null : null),
    [activeSessionId, safeSessions],
  );

  useEffect(() => {
    if (activeSessionId) {
      setFocusPane('right');
    }
  }, [activeSessionId]);

  useEffect(() => {
    setDrillSessionIdx(0);
  }, [currentGoal?.id]);

  const rightSession =
    listMode === 'sessions' ? selectedSidebarSession : explicitActiveSession;

  const isGoalDrillFocused = focusPane === 'right' && !rightSession;
  useEffect(() => {
    onRightFocusChange?.(isGoalDrillFocused);
    return () => onRightFocusChange?.(false);
  }, [isGoalDrillFocused, onRightFocusChange]);

  const handleChatCapture = useMemo(
    () => (capturing) => {
      setChatCapturing(capturing);
      onInputCapture?.(capturing);
    },
    [onInputCapture],
  );

  const moveSessionSelection = (delta) => {
    if (sessionNavOrder.length === 0) return;
    const currentNavPos = sessionNavOrder.findIndex((item) => item.index === clampedSessIdx);
    const basePos = currentNavPos >= 0 ? currentNavPos : 0;
    const nextPos = Math.max(0, Math.min(sessionNavOrder.length - 1, basePos + delta));
    const nextItem = sessionNavOrder[nextPos];
    if (nextItem && typeof onSelectSession === 'function') {
      onSelectSession(nextItem.index, nextItem.session);
    }
  };

  useInput(
    (input, key) => {
      if (input === 'm') {
        setListMode((prev) => (prev === 'goals' ? 'sessions' : 'goals'));
        onClearActiveSession?.();
        return;
      }
      if (input === 'z') {
        setCollapsed((prev) => {
          const next = !prev;
          if (next) setFocusPane('right');
          return next;
        });
        return;
      }

      if (focusPane === 'right') {
        if (!rightSession) {
          if (/^[1-6]$/.test(input)) {
            const idx = Number(input) - 1;
            if (DRILLDOWN_SECTIONS[idx]) setSection(DRILLDOWN_SECTIONS[idx]);
            return;
          }
          if (section === 'batches') {
            return;
          }
          if (input === 'h' || key.leftArrow || key.escape) {
            setFocusPane('left');
            if (collapsed) setCollapsed(false);
            return;
          }
          const goalSessions = activeGoalDetails.sessions ?? [];
          if (input === 'v') {
            const target =
              goalSessions[drillSessionIdx] ??
              goalSessions.find((s) => s.status !== 'closed') ??
              goalSessions[0];
            if (target) {
              onAction?.('open-session', target);
            }
            return;
          }
          if (section === 'sessions') {
            if (key.downArrow || input === 'j') {
              setDrillSessionIdx((prev) => Math.min(Math.max(0, goalSessions.length - 1), prev + 1));
              return;
            }
            if (key.upArrow || input === 'k') {
              setDrillSessionIdx((prev) => Math.max(0, prev - 1));
              return;
            }
            if (key.return && goalSessions[drillSessionIdx]) {
              onAction?.('open-session', goalSessions[drillSessionIdx]);
              return;
            }
          }
          if (key.return && currentGoal) {
            onAction?.('open', currentGoal);
          } else if (input === 'd' && currentGoal && !isClosed(currentGoal.status)) {
            onAction?.('done', currentGoal);
          } else if (input === 'x' && currentGoal && !isClosed(currentGoal.status)) {
            onAction?.('drop', currentGoal);
          } else if (input === 'r' && currentGoal && isClosed(currentGoal.status) && canReopen(currentGoal)) {
            onAction?.('reopen', currentGoal);
          } else if (input === 'a' && currentGoal) {
            onAction?.('toggle-autopilot', currentGoal);
          } else if (input === 'n' && currentGoal) {
            onAction?.('add-note', currentGoal);
          } else if (input === 'S' && currentGoal) {
            onAction?.('new-session', currentGoal);
          }
        }
        return;
      }

      if (input === 'l' || key.rightArrow) {
        setFocusPane('right');
        return;
      }

      if (listMode === 'sessions') {
        if (key.downArrow || input === 'j') {
          moveSessionSelection(1);
        } else if (key.upArrow || input === 'k') {
          moveSessionSelection(-1);
        } else if (key.return && selectedSidebarSession) {
          setFocusPane('right');
        }
        return;
      }

      if (key.downArrow || input === 'j') {
        if (displayGoals.length > 0) {
          const next = Math.min(displayGoals.length - 1, clampedIdx + 1);
          onClearActiveSession?.();
          onSelect?.(next, displayGoals[next] ?? null);
        }
      } else if (key.upArrow || input === 'k') {
        if (displayGoals.length > 0) {
          const prev = Math.max(0, clampedIdx - 1);
          onClearActiveSession?.();
          onSelect?.(prev, displayGoals[prev] ?? null);
        }
      } else if (input === 'p') {
        const nextIdx = (projectOptions.indexOf(activeProject) + 1) % projectOptions.length;
        const nextProject = projectOptions[nextIdx];
        setProjectFilter(nextProject);
        const nextFiltered = filterGoals(goals, { project: nextProject, status: statusFilter });
        const nextList = nextProject === 'all' && groupByProject ? groupGoalsByProject(nextFiltered).navGoals : nextFiltered;
        onSelect?.(0, nextList[0] ?? null);
      } else if (input === 's') {
        const nextIdx = (STATUS_FILTERS.indexOf(statusFilter) + 1) % STATUS_FILTERS.length;
        const nextStatus = STATUS_FILTERS[nextIdx];
        setStatusFilter(nextStatus);
        const nextFiltered = filterGoals(goals, { project: activeProject, status: nextStatus });
        const nextList = isGrouped ? groupGoalsByProject(nextFiltered).navGoals : nextFiltered;
        onSelect?.(0, nextList[0] ?? null);
      } else if (input === 'g' && activeProject === 'all') {
        setGroupByProject((prev) => !prev);
      } else if (input === 'c') {
        setProjectFilter('all');
        setStatusFilter('active');
        const nextFiltered = filterGoals(goals, { project: 'all', status: 'active' });
        const nextList = groupByProject ? groupGoalsByProject(nextFiltered).navGoals : nextFiltered;
        onSelect?.(0, nextList[0] ?? null);
      } else if (input === 'v') {
        setSection((prev) => DRILLDOWN_SECTIONS[(DRILLDOWN_SECTIONS.indexOf(prev) + 1) % DRILLDOWN_SECTIONS.length]);
      } else if (key.return && currentGoal) {
        onAction?.('open', currentGoal);
      } else if (input === 'd' && currentGoal && !isClosed(currentGoal.status)) {
        onAction?.('done', currentGoal);
      } else if (input === 'x' && currentGoal && !isClosed(currentGoal.status)) {
        onAction?.('drop', currentGoal);
      } else if (input === 'r' && currentGoal && isClosed(currentGoal.status) && canReopen(currentGoal)) {
        onAction?.('reopen', currentGoal);
      } else if (input === 'a' && currentGoal) {
        onAction?.('toggle-autopilot', currentGoal);
      } else if (input === 'n' && currentGoal) {
        onAction?.('add-note', currentGoal);
      } else if (input === 'S' && currentGoal) {
        onAction?.('new-session', currentGoal);
      }
    },
    { isActive: !chatCapturing },
  );

  const bodyHeight = Math.max(8, height - 3);
  const leftWidth = collapsed ? 0 : Math.max(28, Math.floor(width * 0.44));
  const rightWidth = collapsed ? width : Math.max(28, width - leftWidth);

  return h(
    Box,
    { flexDirection: 'column', width, height },
    h(FilterBar, {
      project: activeProject,
      status: statusFilter,
      groupByProject,
      listMode,
      collapsed,
      filteredCount: listMode === 'sessions' ? safeSessions.length : displayGoals.length,
      totalCount: listMode === 'sessions' ? safeSessions.length : (goals ?? []).length,
      section,
      activeSession: rightSession,
    }),
    h(
      Box,
      { flexDirection: 'row', height: bodyHeight },
      !collapsed
        ? listMode === 'sessions'
          ? h(SessionListPane, {
              groupedRows: sessionRows,
              selectedIndex: clampedSessIdx,
              isFocused: focusPane === 'left',
              width: leftWidth,
              height: bodyHeight,
            })
          : h(GoalListPane, {
              goals: displayGoals,
              rows: groupedRows,
              grouped: isGrouped,
              selectedIndex: clampedIdx,
              isFocused: focusPane === 'left',
              width: leftWidth,
              height: bodyHeight,
            })
        : null,
      rightSession
        ? h(SessionChatPane, {
            db,
            workspace,
            api,
            session: rightSession,
            onSend: onSendSession,
            onOpenBatchPlan,
            onInputCapture: handleChatCapture,
            isFocused: focusPane === 'right',
            isInputActive: focusPane === 'right',
            onExitFocus: () => {
              if (listMode === 'goals' && explicitActiveSession) {
                onClearActiveSession?.();
                setFocusPane('right');
              } else {
                onClearActiveSession?.();
                setFocusPane('left');
                if (collapsed) setCollapsed(false);
              }
            },
            width: rightWidth,
            height: bodyHeight,
          })
        : h(GoalDrillDown, {
            db,
            goal: currentGoal,
            section,
            isFocused: focusPane === 'right',
            selectedSessionIdx: drillSessionIdx,
            onLaunchBatch,
            onOpenBatchPlan,
            onCloseSection: () => {
              setFocusPane('left');
              if (collapsed) setCollapsed(false);
            },
            width: rightWidth,
            height: bodyHeight,
          }),
    ),
  );
}
