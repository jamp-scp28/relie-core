import React, { createElement as h, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { GOAL_STATUSES, canReopen, isClosed } from '../../src/domain/goals.mjs';
import { goalNotes, listGoalGates } from '../../src/infra/db/goals.mjs';
import { listGoalSessions } from '../../src/infra/db/sessions.mjs';
import { listTasks } from '../../src/infra/db/tasks.mjs';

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
export const DRILLDOWN_SECTIONS = Object.freeze(['overview', 'notes', 'gates', 'sessions', 'tasks']);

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

function loadGoalDetails(db, goalId) {
  if (!db || goalId == null) {
    return { notes: [], totalNotes: 0, gates: [], sessions: [], tasks: [] };
  }
  let notes = [];
  let totalNotes = 0;
  let gates = [];
  let sessions = [];
  let tasks = [];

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
  } catch {
    sessions = [];
  }

  try {
    const allTasks = listTasks(db, { includeArchived: false, includeDone: true }) ?? [];
    tasks = allTasks.filter((t) => t.goal === goalId);
  } catch {
    tasks = [];
  }

  return { notes, totalNotes, gates, sessions, tasks };
}

function FilterBar({ project, status, filteredCount, totalCount, section }) {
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
      { gap: 2 },
      h(
        Text,
        null,
        h(Text, { dimColor: true }, 'Project(p): '),
        h(Text, { bold: true, color: project === 'all' ? 'white' : 'magenta' }, project),
      ),
      h(
        Text,
        null,
        h(Text, { dimColor: true }, 'Status(s): '),
        h(Text, { bold: true, color: status === 'all' ? 'white' : statusColor(status) }, status),
      ),
      h(Text, { dimColor: true }, `${filteredCount}/${totalCount}`),
    ),
    h(
      Text,
      null,
      h(Text, { dimColor: true }, 'View(v): '),
      h(Text, { bold: true, color: 'cyan' }, section),
    ),
  );
}

function GoalListPane({ goals, selectedIndex, width, height }) {
  const visibleCount = Math.max(3, height - 2);
  const start = Math.max(0, Math.min(selectedIndex - Math.floor(visibleCount / 2), goals.length - visibleCount));
  const slice = goals.slice(start, start + visibleCount);
  const labelMax = Math.max(12, width - 6);

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      borderStyle: 'single',
      borderColor: 'gray',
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

function SectionTabs({ section, counts }) {
  return h(
    Box,
    { gap: 1 },
    DRILLDOWN_SECTIONS.map((name) => {
      const active = name === section;
      const suffix =
        name === 'notes'
          ? `(${counts.notes})`
          : name === 'gates'
            ? `(${counts.gates})`
            : name === 'sessions'
              ? `(${counts.sessions})`
              : name === 'tasks'
                ? `(${counts.tasks})`
                : '';
      return h(
        Text,
        {
          key: name,
          bold: active,
          color: active ? 'black' : 'gray',
          backgroundColor: active ? 'cyan' : undefined,
        },
        ` ${name}${suffix} `,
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

function renderSessionsSection(details, maxRows, maxLineWidth) {
  const { sessions } = details;
  if (sessions.length === 0) return h(Text, { dimColor: true }, 'No sessions linked to this goal.');
  return h(
    Box,
    { flexDirection: 'column' },
    h(Text, { bold: true, dimColor: true }, `Sessions (${sessions.length}):`),
    sessions.slice(0, maxRows).map((s) =>
      h(
        Text,
        { key: s.id, wrap: 'truncate-end' },
        h(Text, { color: statusColor(s.status), bold: true }, `[${s.status}] `),
        h(Text, { dimColor: true }, `${s.engine || 'cli'} `),
        truncateText(s.shortTitle || s.title || s.id, maxLineWidth - 20),
      ),
    ),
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

function GoalDrillDown({ db, goal, section, width, height }) {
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
        borderColor: 'gray',
        paddingX: 1,
      },
      h(Text, { dimColor: true }, 'Select a goal to inspect.'),
    );
  }

  const closed = isClosed(goal.status);
  const actionHints = closed
    ? 'Enter:open · r:reopen · a:autopilot · v:view'
    : 'Enter:open · d:done · x:drop · a:autopilot · n:note · S:session · v:view';

  let body;
  if (section === 'notes') body = renderNotesSection(details, maxRows, maxLineWidth);
  else if (section === 'gates') body = renderGatesSection(details, maxRows, maxLineWidth);
  else if (section === 'sessions') body = renderSessionsSection(details, maxRows, maxLineWidth);
  else if (section === 'tasks') body = renderTasksSection(details, maxRows, maxLineWidth);
  else body = renderOverview(goal, details, maxLineWidth);

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      borderStyle: 'single',
      borderColor: 'gray',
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
 * Interactive Goals view with project/status filtering, DB-backed drill-down
 * (notes, gates, sessions, tasks), and selection/action callbacks.
 */
export function GoalsView({
  db,
  goals = [],
  selectedIndex = 0,
  onSelect,
  onAction,
  width = 100,
  height = 24,
}) {
  const [projectFilter, setProjectFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [section, setSection] = useState('overview');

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

  const clampedIdx = filtered.length === 0 ? 0 : Math.max(0, Math.min(selectedIndex, filtered.length - 1));
  const currentGoal = filtered[clampedIdx] ?? null;

  useInput((input, key) => {
    if (key.downArrow || input === 'j') {
      if (filtered.length > 0) {
        const next = Math.min(filtered.length - 1, clampedIdx + 1);
        onSelect?.(next, filtered[next] ?? null);
      }
    } else if (key.upArrow || input === 'k') {
      if (filtered.length > 0) {
        const prev = Math.max(0, clampedIdx - 1);
        onSelect?.(prev, filtered[prev] ?? null);
      }
    } else if (input === 'p') {
      const nextIdx = (projectOptions.indexOf(activeProject) + 1) % projectOptions.length;
      const nextProject = projectOptions[nextIdx];
      setProjectFilter(nextProject);
      const nextFiltered = filterGoals(goals, { project: nextProject, status: statusFilter });
      onSelect?.(0, nextFiltered[0] ?? null);
    } else if (input === 's') {
      const nextIdx = (STATUS_FILTERS.indexOf(statusFilter) + 1) % STATUS_FILTERS.length;
      const nextStatus = STATUS_FILTERS[nextIdx];
      setStatusFilter(nextStatus);
      const nextFiltered = filterGoals(goals, { project: activeProject, status: nextStatus });
      onSelect?.(0, nextFiltered[0] ?? null);
    } else if (input === 'c') {
      setProjectFilter('all');
      setStatusFilter('all');
      const nextFiltered = filterGoals(goals, { project: 'all', status: 'all' });
      onSelect?.(0, nextFiltered[0] ?? null);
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
  });

  const bodyHeight = Math.max(8, height - 3);
  const leftWidth = Math.max(28, Math.floor(width * 0.44));
  const rightWidth = Math.max(28, width - leftWidth);

  return h(
    Box,
    { flexDirection: 'column', width, height },
    h(FilterBar, {
      project: activeProject,
      status: statusFilter,
      filteredCount: filtered.length,
      totalCount: (goals ?? []).length,
      section,
    }),
    h(
      Box,
      { flexDirection: 'row', height: bodyHeight },
      h(GoalListPane, {
        goals: filtered,
        selectedIndex: clampedIdx,
        width: leftWidth,
        height: bodyHeight,
      }),
      h(GoalDrillDown, {
        db,
        goal: currentGoal,
        section,
        width: rightWidth,
        height: bodyHeight,
      }),
    ),
  );
}
