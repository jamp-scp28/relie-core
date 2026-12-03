import React, { createElement as h, useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { GOAL_STATUSES, canReopen, isClosed } from '../../src/domain/goals.mjs';
import { goalEvents, goalNotes, listGoalGates } from '../../src/infra/db/goals.mjs';
import { listGoalSessions } from '../../src/infra/db/sessions.mjs';
import { listTasks } from '../../src/infra/db/tasks.mjs';
import { listBatches } from '../../src/infra/db/batches.mjs';
import { SPACING, STATUS_GLYPHS, THEME, statusColor } from '../theme.mjs';
import { BatchView } from './batch.mjs';
import { SessionChatPane, groupSessionsByProject } from './sessions.mjs';

export const STATUS_FILTERS = Object.freeze(['all', 'active', ...GOAL_STATUSES]);
export const DRILLDOWN_SECTIONS = Object.freeze(['overview', 'batches', 'notes', 'gates', 'sessions', 'tasks']);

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
    return { notes: [], totalNotes: 0, events: [], gates: [], sessions: [], tasks: [], batchesCount: 0 };
  }
  let notes = [];
  let totalNotes = 0;
  let events = [];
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
    events = goalEvents(db, goalId, { limit: 15 }) ?? [];
  } catch {
    events = [];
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
    batchesCount = (listBatches(db, goalId) ?? []).length;
  } catch {
    batchesCount = 0;
  }

  return { notes, totalNotes, events, gates, sessions, tasks, batchesCount };
}

function statusGlyph(status) {
  return STATUS_GLYPHS[String(status ?? '').trim().toLowerCase()] ?? '·';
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
      borderStyle: 'round',
      borderColor: THEME.border,
      paddingX: SPACING.panelPaddingX,
      height: 3,
      justifyContent: 'space-between',
    },
    h(
      Box,
      { gap: SPACING.gap },
      h(
        Text,
        null,
        h(Text, { color: THEME.textDim }, 'm:'),
        h(
          Text,
          { bold: true, color: THEME.base, backgroundColor: listMode === 'sessions' ? THEME.warning : THEME.accent },
          listMode,
        ),
      ),
      h(
        Text,
        null,
        h(Text, { color: THEME.textDim }, 'z:'),
        h(Text, { bold: true, color: collapsed ? THEME.warning : THEME.textDim }, collapsed ? 'hidden' : 'panel'),
      ),
      listMode === 'goals'
        ? h(
            Box,
            { gap: SPACING.gap },
            h(
              Text,
              null,
              h(Text, { color: THEME.textDim }, 'Project(p):'),
              h(Text, { bold: true, color: project === 'all' ? THEME.text : THEME.accent }, project),
            ),
            h(
              Text,
              null,
              h(Text, { color: THEME.textDim }, 'Status(s):'),
              h(Text, { bold: true, color: status === 'all' ? THEME.text : statusColor(status) }, status),
            ),
            project === 'all'
              ? h(
                  Text,
                  null,
                  h(Text, { color: THEME.textDim }, 'g:'),
                  h(Text, { bold: true, color: groupByProject ? THEME.accent : THEME.textDim }, groupByProject ? 'project' : 'flat'),
                )
              : null,
          )
        : null,
      h(Text, { color: THEME.textDim }, `${filteredCount}/${totalCount}`),
    ),
    h(
      Text,
      null,
      h(Text, { color: THEME.textDim }, activeSession ? 'Right:' : 'v:'),
      h(Text, { bold: true, color: THEME.accent }, activeSession ? 'chat' : section),
    ),
  );
}

function renderSelectableRow({ key, isSelected, status, text, maxWidth }) {
  return h(
    Text,
    {
      key,
      bold: isSelected,
      color: isSelected ? THEME.activeText : THEME.text,
      backgroundColor: isSelected ? THEME.activeFill : undefined,
      wrap: 'truncate-end',
    },
    h(Text, { color: isSelected ? THEME.accent : THEME.textDim, bold: isSelected }, isSelected ? '▎ ' : '  '),
    h(Text, { color: statusColor(status), bold: isSelected }, `${statusGlyph(status)} `),
    truncateText(text, maxWidth),
  );
}

function GoalListPane({ goals, rows, grouped, selectedIndex, isFocused, width, height }) {
  const visibleCount = Math.max(3, height - 2);
  const labelMax = Math.max(12, width - 8);

  if (!grouped) {
    const start = Math.max(0, Math.min(selectedIndex - Math.floor(visibleCount / 2), goals.length - visibleCount));
    const slice = goals.slice(start, start + visibleCount);
    return h(
      Box,
      {
        flexDirection: 'column',
        width,
        height,
        borderStyle: 'round',
        borderColor: isFocused ? THEME.accent : THEME.border,
        paddingX: SPACING.panelPaddingX,
      },
      goals.length === 0
        ? h(Text, { color: THEME.textDim }, 'No goals match the current filter.')
        : slice.map((goal, idx) => {
            const actualIdx = start + idx;
            const live = goal.liveSessions > 0 ? `*${goal.liveSessions} ` : '';
            const proj = goal.project ? `@${goal.project} ` : '';
            const title = goal.shortTitle || goal.title || '(untitled)';
            return renderSelectableRow({
              key: goal.id ?? actualIdx,
              isSelected: actualIdx === selectedIndex,
              status: goal.status,
              text: `#${goal.id} [${goal.status}] ${live}${proj}${title}`,
              maxWidth: labelMax,
            });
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
      borderStyle: 'round',
      borderColor: isFocused ? THEME.accent : THEME.border,
      paddingX: SPACING.panelPaddingX,
    },
    rows.length === 0
      ? h(Text, { color: THEME.textDim }, 'No goals match the current filter.')
      : slice.map((row, idx) => {
          if (row.type === 'header') {
            const headerLabel = row.project === '(no project)' ? `(no project) (${row.count})` : `@${row.project} (${row.count})`;
            return h(
              Text,
              { key: `hdr-${row.project}-${start + idx}`, bold: true, color: THEME.accent, wrap: 'truncate-end' },
              truncateText(headerLabel, width - 4),
            );
          }
          const goal = row.goal;
          const live = goal.liveSessions > 0 ? `*${goal.liveSessions} ` : '';
          const title = goal.shortTitle || goal.title || '(untitled)';
          return renderSelectableRow({
            key: goal.id ?? row.index,
            isSelected: row.index === selectedIndex,
            status: goal.status,
            text: `#${goal.id} [${goal.status}] ${live}${title}`,
            maxWidth: labelMax,
          });
        }),
  );
}

function SessionListPane({ groupedRows, selectedIndex, isFocused, width, height }) {
  const visibleCount = Math.max(3, height - 2);
  const labelMax = Math.max(12, width - 8);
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
      borderStyle: 'round',
      borderColor: isFocused ? THEME.accent : THEME.border,
      paddingX: SPACING.panelPaddingX,
    },
    groupedRows.length === 0
      ? h(Text, { color: THEME.textDim }, 'No sessions. Press m for goals.')
      : slice.map((row, idx) => {
          if (row.type === 'header') {
            const label = row.project === 'General' ? `General (${row.count})` : `@${row.project} (${row.count})`;
            return h(
              Text,
              { key: `shdr-${row.project}-${start + idx}`, bold: true, color: THEME.accent, wrap: 'truncate-end' },
              truncateText(label, width - 4),
            );
          }
          const s = row.session;
          return renderSelectableRow({
            key: s.id ?? `sess-${row.index}`,
            isSelected: row.index === selectedIndex,
            status: s.status,
            text: `[${s.status}] ${s.shortTitle || s.title || s.id}`,
            maxWidth: labelMax,
          });
        }),
  );
}

function SectionTabs({ section, counts }) {
  return h(
    Box,
    { gap: SPACING.gap, flexWrap: 'wrap' },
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
            color: active ? THEME.base : THEME.textDim,
            backgroundColor: active ? THEME.accent : undefined,
          },
          `${idx + 1}:${name}${suffix}`,
        ),
      );
    }),
  );
}

function GoalMetricsBar({ details }) {
  const { totalNotes, gates, sessions, tasks, batchesCount } = details;
  const openTasks = tasks.filter((t) => !t.doneAt);
  const activeSessions = sessions.filter((s) => s.status !== 'closed');

  return h(
    Box,
    {
      borderStyle: 'round',
      borderColor: THEME.border,
      paddingX: SPACING.panelPaddingX,
      gap: SPACING.sectionGap,
      flexWrap: 'wrap',
    },
    h(
      Text,
      null,
      h(Text, { color: THEME.textDim }, 'Sessions '),
      h(Text, { bold: true, color: activeSessions.length > 0 ? THEME.success : THEME.text }, `${activeSessions.length}/${sessions.length}`),
    ),
    h(
      Text,
      null,
      h(Text, { color: THEME.textDim }, 'Gates '),
      h(Text, { bold: true, color: gates.length > 0 ? THEME.warning : THEME.textDim }, String(gates.length)),
    ),
    h(
      Text,
      null,
      h(Text, { color: THEME.textDim }, 'Tasks '),
      h(Text, { bold: true, color: openTasks.length > 0 ? THEME.accent : THEME.text }, `${openTasks.length}/${tasks.length}`),
    ),
    h(
      Text,
      null,
      h(Text, { color: THEME.textDim }, 'Batches '),
      h(Text, { bold: true, color: batchesCount > 0 ? THEME.accent : THEME.textDim }, String(batchesCount ?? 0)),
    ),
    h(
      Text,
      null,
      h(Text, { color: THEME.textDim }, 'Notes '),
      h(Text, { bold: true, color: THEME.textSecondary }, String(totalNotes)),
    ),
  );
}

function renderOverview(goal, details, maxLineWidth) {
  const { notes, totalNotes, gates, sessions, tasks } = details;

  return h(
    Box,
    { flexDirection: 'column', gap: SPACING.gap },
    h(GoalMetricsBar, { details }),
    goal.doneWhen
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, color: THEME.textSecondary }, 'Done When:'),
          h(Text, { color: THEME.text, wrap: 'wrap' }, truncateText(goal.doneWhen, maxLineWidth * 2)),
        )
      : null,
    gates.length > 0
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, color: THEME.warning }, `Open Gates (${gates.length}):`),
          gates.slice(0, 3).map((gate) =>
            h(
              Text,
              { key: gate.id, color: THEME.text, wrap: 'truncate-end' },
              `• #${gate.id} ${truncateText(gate.text, maxLineWidth - 8)}`,
            ),
          ),
        )
      : null,
    sessions.length > 0
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, color: THEME.textSecondary }, 'Sessions:'),
          sessions.slice(0, 3).map((s) =>
            h(
              Text,
              { key: s.id, color: THEME.text, wrap: 'truncate-end' },
              '• ',
              h(Text, { color: statusColor(s.status) }, `${statusGlyph(s.status)} [${s.status}] `),
              truncateText(s.shortTitle || s.title || s.id, maxLineWidth - 18),
            ),
          ),
        )
      : null,
    tasks.length > 0
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, color: THEME.textSecondary }, 'Tasks:'),
          tasks.slice(0, 3).map((t) =>
            h(
              Text,
              { key: t.id, color: t.doneAt ? THEME.textDim : THEME.text, wrap: 'truncate-end' },
              `${t.doneAt ? '[x]' : '[ ]'} #${t.id} ${truncateText(t.title, maxLineWidth - 10)}`,
            ),
          ),
        )
      : null,
    notes.length > 0
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, color: THEME.textSecondary }, `Recent Notes (${totalNotes}):`),
          notes.slice(0, 3).map((n) =>
            h(
              Text,
              { key: n.id, color: THEME.textDim, wrap: 'truncate-end' },
              `• ${formatTime(n.at)} ${truncateText(n.text, maxLineWidth - 20)}`,
            ),
          ),
        )
      : null,
  );
}

function renderNotesSection(details, maxRows, maxLineWidth) {
  const { notes, totalNotes } = details;
  if (notes.length === 0) return h(Text, { color: THEME.textDim }, 'No notes recorded for this goal.');
  return h(
    Box,
    { flexDirection: 'column' },
    h(Text, { bold: true, color: THEME.textSecondary }, `Notes (${notes.length} of ${totalNotes}):`),
    notes.slice(0, maxRows).map((n) =>
      h(
        Text,
        { key: n.id, color: THEME.text, wrap: 'truncate-end' },
        h(Text, { color: THEME.textDim }, `${formatTime(n.at)} `),
        truncateText(n.text, maxLineWidth - 18),
      ),
    ),
  );
}

function renderGatesSection(details, maxRows, maxLineWidth) {
  const { gates } = details;
  if (gates.length === 0) return h(Text, { color: THEME.textDim }, 'No open gates for this goal.');
  return h(
    Box,
    { flexDirection: 'column' },
    h(Text, { bold: true, color: THEME.warning }, `Open Gates (${gates.length}):`),
    gates.slice(0, maxRows).map((gate) =>
      h(
        Text,
        { key: gate.id, color: THEME.text, wrap: 'truncate-end' },
        h(Text, { color: THEME.warning, bold: true }, `#${gate.id} `),
        truncateText(gate.text, maxLineWidth - 8),
      ),
    ),
  );
}

function renderSessionsSection(details, selectedSessionIdx, isFocused, maxRows, maxLineWidth) {
  const { sessions } = details;
  if (sessions.length === 0) return h(Text, { color: THEME.textDim }, 'No sessions linked to this goal.');
  return h(
    Box,
    { flexDirection: 'column' },
    h(Text, { bold: true, color: THEME.textSecondary }, `Sessions (${sessions.length}):`),
    sessions.slice(0, maxRows).map((s, idx) => {
      const isSelected = isFocused && idx === selectedSessionIdx;
      return h(
        Text,
        {
          key: s.id,
          bold: isSelected,
          color: isSelected ? THEME.activeText : THEME.text,
          backgroundColor: isSelected ? THEME.activeFill : undefined,
          wrap: 'truncate-end',
        },
        h(Text, { color: isSelected ? THEME.accent : THEME.textDim, bold: isSelected }, isSelected ? '▎ ' : '  '),
        h(Text, { color: statusColor(s.status), bold: true }, `${statusGlyph(s.status)} [${s.status}] `),
        h(Text, { color: isSelected ? THEME.textSecondary : THEME.textDim }, `${s.engine || 'cli'} `),
        truncateText(s.shortTitle || s.title || s.id, maxLineWidth - 24),
      );
    }),
  );
}

function renderTasksSection(details, maxRows, maxLineWidth) {
  const { tasks } = details;
  if (tasks.length === 0) return h(Text, { color: THEME.textDim }, 'No tasks linked to this goal.');
  return h(
    Box,
    { flexDirection: 'column' },
    h(Text, { bold: true, color: THEME.textSecondary }, `Tasks (${tasks.length}):`),
    tasks.slice(0, maxRows).map((t) =>
      h(
        Text,
        { key: t.id, color: t.doneAt ? THEME.textDim : THEME.text, wrap: 'truncate-end' },
        `${t.doneAt ? '[x]' : '[ ]'} #${t.id} P${t.priority ?? 0} `,
        t.due ? h(Text, { color: THEME.warning }, `(${t.due}) `) : null,
        truncateText(t.title, maxLineWidth - 22),
      ),
    ),
  );
}

function GoalDrillDown({
  db,
  goal,
  details: passedDetails,
  section,
  isFocused,
  selectedSessionIdx,
  onLaunchBatch,
  onCloseSection,
  width,
  height,
}) {
  const details = useMemo(
    () => passedDetails ?? loadGoalDetails(db, goal?.id ?? null),
    [passedDetails, db, goal?.id],
  );
  const maxLineWidth = Math.max(24, width - 4);
  const maxRows = Math.max(3, height - 10);

  if (!goal) {
    return h(
      Box,
      {
        flexDirection: 'column',
        width,
        height,
        borderStyle: 'round',
        borderColor: isFocused ? THEME.accent : THEME.border,
        paddingX: SPACING.panelPaddingX,
      },
      h(Text, { color: THEME.textDim }, 'Select a goal to inspect.'),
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
      onClose: onCloseSection,
      isActive: isFocused,
      embedded: true,
      width: Math.max(40, width - 4),
      height: Math.max(9, height - 5),
    });
  } else if (section === 'notes') body = renderNotesSection(details, maxRows, maxLineWidth);
  else if (section === 'gates') body = renderGatesSection(details, maxRows, maxLineWidth);
  else if (section === 'sessions') {
    body = renderSessionsSection(details, selectedSessionIdx, isFocused, maxRows, maxLineWidth);
  } else if (section === 'tasks') body = renderTasksSection(details, maxRows, maxLineWidth);
  else body = renderOverview(goal, details, maxLineWidth);

  const isBatches = section === 'batches';

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      borderStyle: 'round',
      borderColor: isFocused ? THEME.accent : THEME.border,
      paddingX: SPACING.panelPaddingX,
      justifyContent: 'space-between',
    },
    h(
      Box,
      { flexDirection: 'column' },
      isBatches
        ? h(
            Text,
            { wrap: 'truncate-end' },
            h(Text, { bold: true, color: THEME.accent }, `#${goal.id} `),
            h(Text, { bold: true, color: statusColor(goal.status) }, `${statusGlyph(goal.status)} [${goal.status}] `),
            h(Text, { bold: true, color: THEME.text }, truncateText(goal.title, maxLineWidth - 20)),
          )
        : h(
            Box,
            { flexDirection: 'column' },
            h(
              Box,
              { gap: SPACING.gap },
              h(Text, { bold: true, color: THEME.accent }, `#${goal.id}`),
              h(Text, { bold: true, color: statusColor(goal.status) }, `${statusGlyph(goal.status)} [${goal.status}]`),
              goal.kind === 'group' ? h(Text, { color: THEME.textDim }, '[group]') : null,
              goal.project ? h(Text, { color: THEME.accent }, `@${goal.project}`) : null,
              h(Text, { color: goal.autopilot ? THEME.success : THEME.textDim }, `autopilot:${goal.autopilot ? 'on' : 'off'}`),
            ),
            h(Text, { bold: true, color: THEME.text, wrap: 'wrap' }, truncateText(goal.title, maxLineWidth * 2)),
          ),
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
    isBatches ? null : h(Text, { color: THEME.textDim, wrap: 'truncate-end' }, actionHints),
  );
}

function eventKindColor(kind) {
  const k = String(kind ?? '').toLowerCase();
  if (k === 'gate' || k === 'status' || k === 'reopen') return THEME.warning;
  if (k === 'done' || k === 'lesson' || k === 'decision') return THEME.success;
  if (k === 'error' || k === 'blocked' || k === 'drop') return THEME.error;
  return THEME.accent;
}

function TimelineFeed({ goal, activeSession, events = [], width, height }) {
  const maxRows = Math.max(1, height - 5);
  const maxLineWidth = Math.max(20, width - 26);
  const visibleEvents = events.slice(0, maxRows);

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      borderStyle: 'round',
      borderColor: THEME.border,
      paddingX: 2,
      paddingY: 1,
    },
    h(
      Box,
      { justifyContent: 'space-between' },
      h(
        Text,
        null,
        h(Text, { bold: true, color: THEME.accent }, 'Timeline / Activity'),
        goal ? h(Text, { color: THEME.textSecondary }, ` · #${goal.id}`) : null,
        !goal && activeSession
          ? h(Text, { color: THEME.textSecondary }, ` · ${activeSession.shortTitle || activeSession.title || activeSession.id}`)
          : null,
      ),
      h(Text, { color: THEME.textDim }, `${events.length} events`),
    ),
    visibleEvents.length === 0
      ? h(
          Text,
          { color: THEME.textDim },
          goal ? 'No recent activity recorded for this goal.' : 'Select a goal to view activity.',
        )
      : visibleEvents.map((ev, idx) =>
          h(
            Text,
            { key: ev.id ?? `ev-${idx}`, color: THEME.text, wrap: 'truncate-end' },
            h(Text, { color: THEME.textDim }, `${formatTime(ev.at)} `),
            h(Text, { bold: true, color: eventKindColor(ev.kind) }, `[${ev.kind}] `),
            truncateText(ev.data, maxLineWidth),
          ),
        ),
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
    () =>
      currentGoal
        ? loadGoalDetails(db, currentGoal.id)
        : { notes: [], totalNotes: 0, events: [], gates: [], sessions: [], tasks: [], batchesCount: 0 },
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

  const remainingHeight = Math.max(12, height - 3);
  const timelineHeight = Math.max(6, Math.min(8, Math.floor(remainingHeight * 0.3)));
  const upperHeight = Math.max(8, remainingHeight - timelineHeight);
  const leftWidth = collapsed ? 0 : Math.max(26, Math.floor(width * 0.4));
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
      { flexDirection: 'row', height: upperHeight },
      !collapsed
        ? listMode === 'sessions'
          ? h(SessionListPane, {
              groupedRows: sessionRows,
              selectedIndex: clampedSessIdx,
              isFocused: focusPane === 'left',
              width: leftWidth,
              height: upperHeight,
            })
          : h(GoalListPane, {
              goals: displayGoals,
              rows: groupedRows,
              grouped: isGrouped,
              selectedIndex: clampedIdx,
              isFocused: focusPane === 'left',
              width: leftWidth,
              height: upperHeight,
            })
        : null,
      rightSession
        ? h(SessionChatPane, {
            db,
            workspace,
            session: rightSession,
            onSend: onSendSession,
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
            height: upperHeight,
          })
        : h(GoalDrillDown, {
            db,
            goal: currentGoal,
            details: activeGoalDetails,
            section,
            isFocused: focusPane === 'right',
            selectedSessionIdx: drillSessionIdx,
            onLaunchBatch,
            onCloseSection: () => {
              setFocusPane('left');
              if (collapsed) setCollapsed(false);
            },
            width: rightWidth,
            height: upperHeight,
          }),
    ),
    h(TimelineFeed, {
      goal: currentGoal,
      activeSession: rightSession,
      events: activeGoalDetails.events ?? [],
      width,
      height: timelineHeight,
    }),
  );
}
