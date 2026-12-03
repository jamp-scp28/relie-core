import React, { createElement as h, useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { GOAL_STATUSES, canReopen, isClosed } from '../../src/domain/goals.mjs';
<<<<<<< HEAD
import { goalNotes, listGoalGates } from '../../src/infra/db/goals.mjs';
import { getSession, listGoalSessions } from '../../src/infra/db/sessions.mjs';
import { listTasks } from '../../src/infra/db/tasks.mjs';
import { listBatches } from '../../src/infra/db/batches.mjs';
import {
  extractLocalImagePath,
  handleClipboardPaste,
  handlePastedText,
  isPasteShortcut,
  shouldOffloadPaste,
} from '../../src/app/paste.mjs';
import { listBatchPlans } from '../../src/app/batch-draft.mjs';
import { SuggestionList, useCompletion, useCompletionSources } from '../completion.mjs';
import { useTextField } from '../text-field.mjs';
=======
import { goalEvents, goalNotes, listGoalGates } from '../../src/infra/db/goals.mjs';
import { listGoalSessions } from '../../src/infra/db/sessions.mjs';
import { listTasks } from '../../src/infra/db/tasks.mjs';
import { listBatches } from '../../src/infra/db/batches.mjs';
import { SPACING, STATUS_GLYPHS, THEME, statusColor } from '../theme.mjs';
>>>>>>> relie/goal-130-b56
import { BatchView } from './batch.mjs';
import { SessionChatPane, groupSessionsByProject, wrapComposerText } from './sessions.mjs';

<<<<<<< HEAD
const STATUS_COLORS = {
  working: 'green',
  running: 'green',
  open: 'cyan',
  idle: 'blueBright',
  paused: 'yellow',
  waiting: 'yellow',
  blocked: 'red',
  reopened: 'magenta',
  done: 'gray',
  closed: 'gray',
  dropped: 'red',
  failed: 'red',
  error: 'red',
};

const STATUS_INDICATORS = {
  working: { symbol: '●', color: 'green' },
  running: { symbol: '●', color: 'green' },
  open: { symbol: '○', color: 'cyan' },
  idle: { symbol: '◦', color: 'blueBright' },
  paused: { symbol: '◐', color: 'yellow' },
  waiting: { symbol: '◐', color: 'yellow' },
  blocked: { symbol: '✕', color: 'red' },
  reopened: { symbol: '↺', color: 'magenta' },
  done: { symbol: '✓', color: 'gray' },
  closed: { symbol: '✓', color: 'gray' },
  dropped: { symbol: '✕', color: 'red' },
  failed: { symbol: '✕', color: 'red' },
  error: { symbol: '✕', color: 'red' },
};

const UNSEEN_INDICATOR = { symbol: '●', color: 'magentaBright' };

=======
>>>>>>> relie/goal-130-b56
export const STATUS_FILTERS = Object.freeze(['all', 'active', ...GOAL_STATUSES]);
export const DRILLDOWN_SECTIONS = Object.freeze(['overview', 'batches', 'notes', 'gates', 'tasks']);

<<<<<<< HEAD
function statusColor(status) {
  return STATUS_COLORS[status] ?? 'white';
}

export function StatusIndicator({ status, unseen = false, isSelected = false, isFocused = true }) {
  const showUnseen =
    Boolean(unseen) && status !== 'error' && status !== 'failed' && status !== 'running' && status !== 'working' && status !== 'closed';
  const spec = showUnseen ? UNSEEN_INDICATOR : (STATUS_INDICATORS[status] ?? { symbol: '•', color: 'white' });
  const color = isSelected ? (isFocused ? 'black' : 'white') : spec.color;
  return h(Text, { color, bold: true }, `${spec.symbol} `);
}

function StatusLegend() {
  return h(
    Box,
    { gap: 1, height: 1, overflow: 'hidden' },
    h(Text, { color: 'green', bold: true, wrap: 'truncate-end' }, '●', h(Text, { dimColor: true, bold: false, color: 'white' }, 'work')),
    h(Text, { color: 'cyan', bold: true, wrap: 'truncate-end' }, '○', h(Text, { dimColor: true, bold: false, color: 'white' }, 'open')),
    h(Text, { color: 'yellow', bold: true, wrap: 'truncate-end' }, '◐', h(Text, { dimColor: true, bold: false, color: 'white' }, 'wait')),
    h(Text, { color: 'blueBright', bold: true, wrap: 'truncate-end' }, '◦', h(Text, { dimColor: true, bold: false, color: 'white' }, 'idle')),
    h(Text, { color: UNSEEN_INDICATOR.color, bold: true, wrap: 'truncate-end' }, UNSEEN_INDICATOR.symbol, h(Text, { dimColor: true, bold: false, color: 'white' }, 'fin')),
  );
}

=======
>>>>>>> relie/goal-130-b56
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

function sessionRecencyKey(s) {
  return String(s?.updatedAt || s?.createdAt || '');
}

function sortSessionsNewestFirst(sessions) {
  return [...(sessions ?? [])].sort((a, b) => {
    const aClosed = a?.status === 'closed' ? 1 : 0;
    const bClosed = b?.status === 'closed' ? 1 : 0;
    if (aClosed !== bClosed) return aClosed - bClosed;
    const aLive = a?.status === 'running' || a?.status === 'working' ? 0 : 1;
    const bLive = b?.status === 'running' || b?.status === 'working' ? 0 : 1;
    if (aLive !== bLive) return aLive - bLive;
    return sessionRecencyKey(b).localeCompare(sessionRecencyKey(a));
  });
}

function goalActivityKey(g) {
  return String(g?.lastActiveAt || g?.lastEventAt || g?.closedAt || g?.createdAt || '');
}

export function sortGoalsByLastActive(goals) {
  const list = Array.isArray(goals) ? [...goals] : [];
  return list.sort((a, b) => {
    const aClosed = isClosed(a?.status) ? 1 : 0;
    const bClosed = isClosed(b?.status) ? 1 : 0;
    if (aClosed !== bClosed) return aClosed - bClosed;
    const ta = goalActivityKey(a);
    const tb = goalActivityKey(b);
    if (tb !== ta) return tb.localeCompare(ta);
    return Number(b?.id ?? 0) - Number(a?.id ?? 0);
  });
}

export function filterGoals(goals, { project = 'all', status = 'all' } = {}) {
  const list = Array.isArray(goals) ? goals : [];
  const matched = list.filter((g) => {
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
  return sortGoalsByLastActive(matched);
}

export function groupGoalsByProject(goals) {
  const sorted = sortGoalsByLastActive(goals);
  const byProject = new Map();
  for (const goal of sorted) {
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
    const topA = goalActivityKey(byProject.get(a)?.[0]);
    const topB = goalActivityKey(byProject.get(b)?.[0]);
    if (topB !== topA) return topB.localeCompare(topA);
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
    sessions = sortSessionsNewestFirst(listGoalSessions(db, goalId, { includeClosed: true }) ?? []);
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
<<<<<<< HEAD
      borderStyle: 'single',
      borderColor: 'gray',
      paddingX: 1,
      height: 3,
      overflow: 'hidden',
=======
      borderStyle: 'round',
      borderColor: THEME.border,
      paddingX: SPACING.panelPaddingX,
      height: 3,
>>>>>>> relie/goal-130-b56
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
<<<<<<< HEAD
          { bold: true, color: 'black', backgroundColor: listMode === 'sessions' ? 'yellow' : 'white' },
=======
          { bold: true, color: THEME.base, backgroundColor: listMode === 'sessions' ? THEME.warning : THEME.accent },
>>>>>>> relie/goal-130-b56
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

<<<<<<< HEAD
function sliceByLineBudget(items, selectedPos, lineHeightOf, maxLines) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const budget = Math.max(2, maxLines);
  const safeSel = Math.max(0, Math.min(selectedPos >= 0 ? selectedPos : 0, items.length - 1));
  let start = safeSel;
  let end = safeSel + 1;
  let used = lineHeightOf(items[safeSel]);

  // Expand around selected item, biased slightly upward so context above is visible
  while (start > 0 || end < items.length) {
    let added = false;
    if (start > 0) {
      const hPrev = lineHeightOf(items[start - 1]);
      if (used + hPrev <= budget) {
        start -= 1;
        used += hPrev;
        added = true;
      }
    }
    if (end < items.length) {
      const hNext = lineHeightOf(items[end]);
      if (used + hNext <= budget) {
        end += 1;
        used += hNext;
        added = true;
      }
    }
    if (!added) break;
  }
  return items.slice(start, end);
}

function renderGoalRow(goal, { isSelected, isFocused, showProject, width, key }) {
  const selectedBg = isFocused ? 'white' : 'gray';
  const selectedFg = isFocused ? 'black' : 'white';
  const metaMax = Math.max(10, width - 6);
  const titleMax = Math.max(10, width - 8);
  const live = goal.liveSessions > 0 ? `●${goal.liveSessions}` : '';
  const gateBadge = goal.gates > 0 ? `⚑${goal.gates}` : '';
  const title = goal.shortTitle || goal.title || '(untitled)';

  return h(
    Box,
    { key, flexDirection: 'column', height: 2, overflow: 'hidden' },
    h(
      Text,
      {
        bold: isSelected,
        color: isSelected ? selectedFg : undefined,
        backgroundColor: isSelected ? selectedBg : undefined,
        wrap: 'truncate-end',
      },
      isSelected ? '› ' : '  ',
      h(StatusIndicator, { status: goal.status, isSelected, isFocused }),
      h(Text, { bold: true, color: isSelected ? selectedFg : 'cyan' }, `#${goal.id}`),
      live ? h(Text, { bold: true, color: isSelected ? selectedFg : 'green' }, ` ${live}`) : null,
      gateBadge ? h(Text, { bold: true, color: isSelected ? selectedFg : 'yellow' }, ` ${gateBadge}`) : null,
      showProject && goal.project
        ? h(Text, { color: isSelected ? selectedFg : 'magenta' }, ` ${truncateText(`@${goal.project}`, Math.max(6, metaMax - 12))}`)
        : null,
    ),
    h(
      Text,
      {
        bold: isSelected,
        color: isSelected ? selectedFg : 'white',
        backgroundColor: isSelected ? selectedBg : undefined,
        dimColor: !isSelected && isClosed(goal.status),
        wrap: 'truncate-end',
      },
      `    ${truncateText(title, titleMax)}`,
    ),
=======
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
>>>>>>> relie/goal-130-b56
  );
}

function GoalListPane({ goals, rows, grouped, selectedIndex, isFocused, width, height }) {
<<<<<<< HEAD
  const showLegend = height >= 8;
  const innerLines = Math.max(2, height - (showLegend ? 3 : 2));
=======
  const visibleCount = Math.max(3, height - 2);
  const labelMax = Math.max(12, width - 8);
>>>>>>> relie/goal-130-b56

  if (!grouped) {
    const slice = sliceByLineBudget(goals, selectedIndex, () => 2, innerLines);
    const startIdx = slice.length > 0 ? goals.indexOf(slice[0]) : 0;
    return h(
      Box,
      {
        flexDirection: 'column',
        width,
        height,
<<<<<<< HEAD
        overflow: 'hidden',
        borderStyle: 'single',
        borderColor: isFocused ? 'cyan' : 'gray',
        paddingX: 1,
        justifyContent: 'space-between',
      },
      h(
        Box,
        { flexDirection: 'column', overflow: 'hidden' },
        goals.length === 0
          ? h(Text, { dimColor: true }, 'No goals match the current filter. Press n for new.')
          : slice.map((goal, idx) => {
              const actualIdx = startIdx + idx;
              return renderGoalRow(goal, {
                isSelected: actualIdx === selectedIndex,
                isFocused,
                showProject: true,
                width,
                key: goal.id ?? actualIdx,
              });
            }),
      ),
      showLegend ? h(StatusLegend) : null,
=======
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
>>>>>>> relie/goal-130-b56
    );
  }

  const selectedRowPos = rows.findIndex((r) => r.type === 'goal' && r.index === selectedIndex);
  const slice = sliceByLineBudget(rows, selectedRowPos, (r) => (r.type === 'header' ? 1 : 2), innerLines);

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
<<<<<<< HEAD
      overflow: 'hidden',
      borderStyle: 'single',
      borderColor: isFocused ? 'cyan' : 'gray',
      paddingX: 1,
      justifyContent: 'space-between',
    },
    h(
      Box,
      { flexDirection: 'column', overflow: 'hidden' },
      rows.length === 0
        ? h(Text, { dimColor: true }, 'No goals match the current filter. Press n for new.')
        : slice.map((row, idx) => {
            if (row.type === 'header') {
              const headerLabel = row.project === '(no project)' ? `▾ (no project) (${row.count})` : `▾ @${row.project} (${row.count})`;
              return h(
                Text,
                { key: `hdr-${row.project}-${idx}`, bold: true, color: 'magenta', wrap: 'truncate-end' },
                truncateText(headerLabel, width - 4),
              );
            }
            const goal = row.goal;
            return renderGoalRow(goal, {
              isSelected: row.index === selectedIndex,
              isFocused,
              showProject: false,
              width,
              key: goal.id ?? row.index,
            });
          }),
    ),
    showLegend ? h(StatusLegend) : null,
  );
}

function SessionListPane({ groupedRows, selectedIndex, isFocused, isUnseen = null, width, height }) {
  const showLegend = height >= 8;
  const visibleCount = Math.max(3, height - (showLegend ? 3 : 2));
  const selectedBg = isFocused ? 'white' : 'gray';
  const selectedFg = isFocused ? 'black' : 'white';
=======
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
>>>>>>> relie/goal-130-b56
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
<<<<<<< HEAD
      overflow: 'hidden',
      borderStyle: 'single',
      borderColor: isFocused ? 'cyan' : 'gray',
      paddingX: 1,
      justifyContent: 'space-between',
    },
    h(
      Box,
      { flexDirection: 'column' },
      groupedRows.length === 0
        ? h(Text, { dimColor: true }, 'No sessions. Press n for new or m for goals.')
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
            const label = s.shortTitle || s.title || s.id;
            return h(
              Text,
              {
                key: s.id ?? `sess-${row.index}`,
                bold: isSelected,
                color: isSelected ? selectedFg : undefined,
                backgroundColor: isSelected ? selectedBg : undefined,
                wrap: 'truncate-end',
              },
              isSelected ? '› ' : '  ',
              h(StatusIndicator, { status: s.status, unseen: Boolean(isUnseen?.(s)), isSelected, isFocused }),
              truncateText(label, Math.max(10, width - 8)),
            );
          }),
    ),
    showLegend ? h(StatusLegend) : null,
=======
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
>>>>>>> relie/goal-130-b56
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
          ` ${idx + 1}:${name}${suffix} `,
        ),
      );
    }),
  );
}

<<<<<<< HEAD
function buildOverviewItems(details) {
  const items = [];
  for (const gate of (details?.gates ?? []).slice(0, 3)) {
    items.push({ type: 'gate', gate });
  }
  for (const session of details?.sessions ?? []) {
    items.push({ type: 'session', session });
  }
  return items;
}

function renderOverview(goal, details, overviewIdx, isFocused, maxLineWidth, maxRows = 12, isUnseen = null) {
  const { notes, totalNotes, gates, sessions, tasks } = details;
=======
function GoalMetricsBar({ details }) {
  const { totalNotes, gates, sessions, tasks, batchesCount } = details;
>>>>>>> relie/goal-130-b56
  const openTasks = tasks.filter((t) => !t.doneAt);
  const activeSessions = sessions.filter((s) => s.status !== 'closed');
  const unseenCount = isUnseen ? sessions.filter((s) => isUnseen(s)).length : 0;
  const shownGates = gates.slice(0, 3);
  const sessionBudget = Math.max(3, maxRows - (shownGates.length > 0 ? shownGates.length + 2 : 0) - 2);
  const selectedSessPos = overviewIdx - shownGates.length;
  const sessStart =
    sessions.length > sessionBudget && selectedSessPos >= 0
      ? Math.max(0, Math.min(selectedSessPos - Math.floor(sessionBudget / 2), sessions.length - sessionBudget))
      : 0;
  const shownSessions = sessions.slice(sessStart, sessStart + sessionBudget);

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
<<<<<<< HEAD
          h(Text, { bold: true, color: 'cyan' }, 'DONE WHEN'),
          h(Text, { wrap: 'wrap' }, truncateText(goal.doneWhen, maxLineWidth * 2)),
        )
      : null,
    h(
      Box,
      { gap: 1 },
      h(Text, { color: 'cyan' }, `Sessions:${sessions.length}(${activeSessions.length} open)`),
      h(Text, { dimColor: true }, '·'),
      h(Text, { color: gates.length > 0 ? 'yellow' : 'gray' }, `Gates:${gates.length}`),
      h(Text, { dimColor: true }, '·'),
      h(Text, { dimColor: true }, `Tasks:${openTasks.length}/${tasks.length}`),
      h(Text, { dimColor: true }, '·'),
      h(Text, { dimColor: true }, `Notes:${totalNotes}`),
    ),
    shownGates.length > 0
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, color: 'yellow' }, `⚑ OPEN GATES (${gates.length})`),
          shownGates.map((gate, idx) => {
            const isSelected = isFocused && idx === overviewIdx;
            return h(
              Text,
              {
                key: gate.id,
                bold: isSelected,
                color: isSelected ? 'black' : undefined,
                backgroundColor: isSelected ? 'white' : undefined,
                wrap: 'truncate-end',
              },
              `${isSelected ? '› ' : '  '}#${gate.id} ${truncateText(gate.text, maxLineWidth - 8)}`,
            );
          }),
=======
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
>>>>>>> relie/goal-130-b56
        )
      : null,
    h(
      Box,
      { flexDirection: 'column' },
      h(
        Box,
        { justifyContent: 'space-between' },
        h(
          Box,
<<<<<<< HEAD
          { gap: 1 },
          h(Text, { bold: true, color: 'cyan' }, `SESSIONS (${sessions.length})`),
          unseenCount > 0 ? h(Text, { bold: true, color: UNSEEN_INDICATOR.color }, `${UNSEEN_INDICATOR.symbol} ${unseenCount} new`) : null,
        ),
        h(Text, { dimColor: true }, 'n/S:Launch · x:Dismiss · Enter/v:Chat'),
      ),
      shownSessions.length === 0
        ? h(Text, { dimColor: true }, '  No sessions yet. Press n or S to launch.')
        : shownSessions.map((s, idx) => {
            const itemIdx = shownGates.length + sessStart + idx;
            const isSelected = isFocused && itemIdx === overviewIdx;
            const unseen = Boolean(isUnseen?.(s));
            return h(
              Text,
              {
                key: s.id,
                bold: isSelected || unseen,
                color: isSelected ? 'black' : undefined,
                backgroundColor: isSelected ? 'white' : undefined,
                wrap: 'truncate-end',
              },
              isSelected ? '› ' : '  ',
              h(StatusIndicator, { status: s.status, unseen, isSelected, isFocused: true }),
              h(Text, { color: isSelected ? 'black' : 'gray' }, `${s.engine || 'cli'} `),
              truncateText(s.shortTitle || s.title || s.id, maxLineWidth - 14),
            );
          }),
    ),
=======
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
>>>>>>> relie/goal-130-b56
    tasks.length > 0
      ? h(
          Box,
          { flexDirection: 'column' },
<<<<<<< HEAD
          h(Text, { bold: true, dimColor: true }, 'TASKS'),
=======
          h(Text, { bold: true, color: THEME.textSecondary }, 'Tasks:'),
>>>>>>> relie/goal-130-b56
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
<<<<<<< HEAD
          h(Text, { bold: true, dimColor: true }, `RECENT NOTES (${totalNotes})`),
          notes.slice(0, 2).map((n) =>
=======
          h(Text, { bold: true, color: THEME.textSecondary }, `Recent Notes (${totalNotes}):`),
          notes.slice(0, 3).map((n) =>
>>>>>>> relie/goal-130-b56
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
<<<<<<< HEAD
  const selectedSession = sessions[selectedSessionIdx] ?? null;
  const actionBar = h(
    Box,
    { gap: 1, marginBottom: 1 },
    h(Text, { bold: true, color: 'black', backgroundColor: 'green' }, ' n/S:Launch '),
    selectedSession
      ? h(Text, { bold: true, color: 'black', backgroundColor: 'yellow' }, ' x:Dismiss ')
      : h(Text, { dimColor: true }, ' x:Dismiss '),
    selectedSession
      ? h(Text, { bold: true, color: 'black', backgroundColor: 'white' }, ' Enter/v:Chat ')
      : null,
  );

  if (sessions.length === 0) {
    return h(
      Box,
      { flexDirection: 'column' },
      actionBar,
      h(Text, { dimColor: true }, 'No sessions linked to this goal. Press n or S to launch one.'),
    );
  }
  return h(
    Box,
    { flexDirection: 'column' },
    actionBar,
    h(Text, { bold: true, dimColor: true }, `Sessions (${sessions.length}):`),
    sessions.slice(0, Math.max(2, maxRows - 2)).map((s, idx) => {
=======
  if (sessions.length === 0) return h(Text, { color: THEME.textDim }, 'No sessions linked to this goal.');
  return h(
    Box,
    { flexDirection: 'column' },
    h(Text, { bold: true, color: THEME.textSecondary }, `Sessions (${sessions.length}):`),
    sessions.slice(0, maxRows).map((s, idx) => {
>>>>>>> relie/goal-130-b56
      const isSelected = isFocused && idx === selectedSessionIdx;
      return h(
        Text,
        {
          key: s.id,
          bold: isSelected,
<<<<<<< HEAD
          color: isSelected ? 'black' : undefined,
          backgroundColor: isSelected ? 'white' : undefined,
          wrap: 'truncate-end',
        },
        isSelected ? '› ' : '  ',
        h(StatusIndicator, { status: s.status, isSelected, isFocused: true }),
        h(Text, { color: isSelected ? 'black' : undefined, dimColor: !isSelected }, `${s.engine || 'cli'} `),
        truncateText(s.shortTitle || s.title || s.id, maxLineWidth - 14),
=======
          color: isSelected ? THEME.activeText : THEME.text,
          backgroundColor: isSelected ? THEME.activeFill : undefined,
          wrap: 'truncate-end',
        },
        h(Text, { color: isSelected ? THEME.accent : THEME.textDim, bold: isSelected }, isSelected ? '▎ ' : '  '),
        h(Text, { color: statusColor(s.status), bold: true }, `${statusGlyph(s.status)} [${s.status}] `),
        h(Text, { color: isSelected ? THEME.textSecondary : THEME.textDim }, `${s.engine || 'cli'} `),
        truncateText(s.shortTitle || s.title || s.id, maxLineWidth - 24),
>>>>>>> relie/goal-130-b56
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
  overviewIdx,
  refreshTick = 0,
  isUnseen = null,
  api = null,
  onLaunchBatch,
  onOpenBatchPlan = null,
  onCloseSection,
  width,
  height,
}) {
<<<<<<< HEAD
  const details = useMemo(() => loadGoalDetails(db, goal?.id ?? null), [db, goal?.id, refreshTick]);
  const overviewItems = useMemo(() => buildOverviewItems(details), [details]);
=======
  const details = useMemo(
    () => passedDetails ?? loadGoalDetails(db, goal?.id ?? null),
    [passedDetails, db, goal?.id],
  );
>>>>>>> relie/goal-130-b56
  const maxLineWidth = Math.max(24, width - 4);
  const maxRows = Math.max(3, height - 10);

  if (!goal) {
    return h(
      Box,
      {
        flexDirection: 'column',
        width,
        height,
<<<<<<< HEAD
        overflow: 'hidden',
        borderStyle: 'single',
        borderColor: isFocused ? 'cyan' : 'gray',
        paddingX: 1,
      },
      h(Text, { dimColor: true }, 'Select a goal to inspect. Press n to create a new goal or chat.'),
=======
        borderStyle: 'round',
        borderColor: isFocused ? THEME.accent : THEME.border,
        paddingX: SPACING.panelPaddingX,
      },
      h(Text, { color: THEME.textDim }, 'Select a goal to inspect.'),
>>>>>>> relie/goal-130-b56
    );
  }

  const closed = isClosed(goal.status);
  const clampedOverviewIdx =
    overviewItems.length === 0 ? 0 : Math.max(0, Math.min(overviewIdx, overviewItems.length - 1));
  const selectedOverview = overviewItems[clampedOverviewIdx] ?? null;
  let actionHints;
  if (!isFocused) {
    actionHints = closed
      ? 'l:focus · Enter:open · r:reopen · a:autopilot · v:chat'
      : 'l:focus · Enter:open · d:done · x:drop · a:autopilot · S:session · v:chat';
  } else if (section === 'batches') {
    actionHints = '1-5:tab · h/Esc:back';
  } else if (section === 'overview' && selectedOverview?.type === 'gate') {
    actionHints = '1-5:tab · j/k:hop · Enter:gates · a:approve · x:dismiss · h/Esc:back';
  } else if (section === 'overview' && selectedOverview?.type === 'session') {
    actionHints = '1-5:tab · j/k:hop · Enter/v:chat · n/S:launch · x:dismiss · h/Esc:back';
  } else {
    actionHints = closed
      ? '1-5:tab · h/Esc:back · Enter:open · r:reopen · a:autopilot · v:chat'
      : '1-5:tab · h/Esc:back · Enter:open · d:done · x:drop · a:autopilot · S:session · v:chat';
  }

  let body;
  if (section === 'batches') {
    body = h(BatchView, {
      db,
      goalId: goal.id,
      api,
      onLaunchBatch,
      onOpenPlan: onOpenBatchPlan,
      onClose: onCloseSection,
      isActive: isFocused,
      embedded: true,
      width: Math.max(40, width - 4),
<<<<<<< HEAD
      height: Math.max(4, height - 9),
=======
      height: Math.max(9, height - 5),
>>>>>>> relie/goal-130-b56
    });
  } else if (section === 'notes') body = renderNotesSection(details, maxRows, maxLineWidth);
  else if (section === 'gates') body = renderGatesSection(details, maxRows, maxLineWidth);
  else if (section === 'tasks') body = renderTasksSection(details, maxRows, maxLineWidth);
  else body = renderOverview(goal, details, clampedOverviewIdx, isFocused, maxLineWidth, maxRows, isUnseen);

  const divider = '─'.repeat(Math.max(12, maxLineWidth));

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      overflow: 'hidden',
      borderStyle: 'single',
      borderColor: isFocused ? 'cyan' : 'gray',
      paddingX: 1,
      justifyContent: 'space-between',
    },
    h(
      Box,
      { flexDirection: 'column', gap: 1, overflow: 'hidden' },
      h(
        Box,
        { flexDirection: 'column' },
        h(
          Box,
          { gap: 1 },
          h(Text, { bold: true, color: 'cyan' }, `#${goal.id}`),
          h(Text, { bold: true, color: statusColor(goal.status) }, `[${goal.status}]`),
          goal.kind === 'group' ? h(Text, { dimColor: true }, '[group]') : null,
          goal.project ? h(Text, { color: 'magenta' }, `@${goal.project}`) : null,
          h(Text, { color: goal.autopilot ? 'green' : 'gray' }, `autopilot:${goal.autopilot ? 'on' : 'off'}`),
        ),
        h(Text, { bold: true, wrap: 'wrap' }, truncateText(goal.title, maxLineWidth * 2)),
      ),
      h(
        Box,
        { flexDirection: 'column' },
        h(SectionTabs, {
          section,
          counts: {
            batches: details.batchesCount,
            notes: details.totalNotes,
            gates: details.gates.length,
            tasks: details.tasks.length,
          },
        }),
        h(Text, { dimColor: true, wrap: 'truncate-end' }, divider),
      ),
      body,
    ),
    h(Text, { dimColor: true, wrap: 'truncate-end' }, actionHints),
  );
}

const ENGINE_OPTIONS = ['claude', 'agy'];

function NewChatGoalPane({
  db = null,
  defaultType = 'goal',
  targetGoal = null,
  projects = [],
  models = null,
  defaultProject = null,
  api = null,
  workspace = null,
  onStatus = null,
  onSubmit,
  onCancel,
  width,
  height,
}) {
  const isGoalSession = Boolean(targetGoal?.id);
  const [type, setType] = useState(defaultType === 'chat' ? 'chat' : 'goal');
  const projectChoices = useMemo(() => {
    const clean = projects.filter((p) => p && p !== 'all' && p !== '(none)');
    return ['(none)', ...clean];
  }, [projects]);
  const [project, setProject] = useState(
    defaultProject && projectChoices.includes(defaultProject) ? defaultProject : '(none)',
  );
  const [engine, setEngine] = useState('claude');
  const modelChoices = useMemo(() => {
    const list = Array.isArray(models?.[engine]) ? models[engine] : [];
    const ids = list.map((m) => m?.id ?? m).filter(Boolean);
    return ['(default)', ...ids];
  }, [models, engine]);
  const [model, setModel] = useState('(default)');
  const titleField = useTextField(width - 30, { singleLine: true });
  const messageField = useTextField(width - 8);
  const goalTitle = titleField.text;
  const message = messageField.text;
  const fields = isGoalSession
    ? ['engine', 'model', 'message']
    : type === 'goal'
      ? ['type', 'project', 'engine', 'model', 'title', 'message']
      : ['type', 'project', 'engine', 'model', 'message'];
  const [fieldIdx, setFieldIdx] = useState(0);
  const [editingField, setEditingField] = useState(null);

  const completion = useCompletion({
    text: messageField.before,
    setText: messageField.setBefore,
    sources: useCompletionSources(api, db),
    active: editingField === 'message' && messageField.atWordEnd,
  });

  const clampedFieldIdx = Math.max(0, Math.min(fieldIdx, fields.length - 1));
  const activeField = fields[clampedFieldIdx];

  const cycleOption = (list, current, delta) => {
    if (list.length === 0) return current;
    const idx = list.indexOf(current);
    const nextIdx = ((idx >= 0 ? idx : 0) + delta + list.length) % list.length;
    return list[nextIdx];
  };

  const focusField = (name, enterEdit = false) => {
    const idx = fields.indexOf(name);
    if (idx >= 0) setFieldIdx(idx);
    setEditingField(enterEdit ? name : null);
  };

  const submitForm = () => {
    const trimmedMsg = message.trim();
    if (isGoalSession) {
      onSubmit?.({
        prompt: trimmedMsg,
        engine,
        model: model === '(default)' ? null : model,
        goalId: targetGoal.id,
        isGoal: false,
      });
      return;
    }
    if (!trimmedMsg) return;
    const trimmedTitle = goalTitle.trim();
    const prompt =
      type === 'goal'
        ? trimmedTitle
          ? `goal: ${trimmedTitle}\n${trimmedMsg}`
          : `goal: ${trimmedMsg}`
        : trimmedMsg;
    onSubmit?.({
      prompt,
      engine,
      project: project === '(none)' ? null : project,
      model: model === '(default)' ? null : model,
      isGoal: type === 'goal',
    });
  };

  const applyPasteToField = (fieldName, input, key) => {
    const { before: currentVal, setBefore: setVal } = fieldName === 'title' ? titleField : messageField;
    if (
      isPasteShortcut(input, key) ||
      (key.ctrl && input === 'v') ||
      (key.meta && (input === 'v' || input === 'V'))
    ) {
      onStatus?.('Pasting from clipboard…');
      void handleClipboardPaste({ currentText: currentVal, api, workspace })
        .then((res) => {
          if (res?.nextText !== undefined) setVal(res.nextText);
          if (res?.status) onStatus?.(res.status);
        })
        .catch((err) => {
          onStatus?.(err?.message || 'Clipboard paste failed');
        });
      return true;
    }
    if (
      input &&
      !key.ctrl &&
      !key.meta &&
      input.length > 1 &&
      (extractLocalImagePath(input) || shouldOffloadPaste(currentVal.length, input))
    ) {
      void handlePastedText({ text: input, currentText: currentVal, api, workspace })
        .then((res) => {
          if (res?.nextText !== undefined) setVal(res.nextText);
          if (res?.status) onStatus?.(res.status);
        })
        .catch((err) => {
          onStatus?.(err?.message || 'Paste failed');
        });
      return true;
    }
    return false;
  };

  useInput((input, key) => {
    if (editingField === 'title' || editingField === 'message') {
      if (completion.handleKey(input, key)) return;
      if (key.escape) {
        setEditingField(null);
        return;
      }
      const field = editingField === 'title' ? titleField : messageField;
      // Up/Down move between lines first, then between fields.
      if (field.handleKey(input, key)) return;
      if (key.upArrow || (key.tab && key.shift)) {
        const nextIdx = Math.max(0, clampedFieldIdx - 1);
        const nextField = fields[nextIdx];
        setFieldIdx(nextIdx);
        setEditingField(nextField === 'title' || nextField === 'message' ? nextField : null);
        return;
      }
      if (key.downArrow || key.tab) {
        const nextIdx = Math.min(fields.length - 1, clampedFieldIdx + 1);
        const nextField = fields[nextIdx];
        setFieldIdx(nextIdx);
        setEditingField(nextField === 'title' || nextField === 'message' ? nextField : null);
        return;
      }
      if (applyPasteToField(editingField, input, key)) {
        return;
      }
      if (editingField === 'message' && ((key.return && (key.shift || key.meta)) || (key.ctrl && input === 'j'))) {
        messageField.insert('\n');
        return;
      }
      if (key.return) {
        if (editingField === 'title') {
          if (message.trim()) submitForm();
          else focusField('message', true);
        } else {
          submitForm();
        }
        return;
      }
      if (input && !key.ctrl && !key.meta) field.insert(input);
      return;
    }

    if (key.escape) {
      onCancel?.();
      return;
    }
    if (key.upArrow || (key.tab && key.shift)) {
      const nextIdx = Math.max(0, clampedFieldIdx - 1);
      setFieldIdx(nextIdx);
      return;
    }
    if (key.downArrow || key.tab) {
      const nextIdx = Math.min(fields.length - 1, clampedFieldIdx + 1);
      setFieldIdx(nextIdx);
      return;
    }

    if (input === 't' && !isGoalSession) {
      focusField('type', false);
      setType((prev) => (prev === 'goal' ? 'chat' : 'goal'));
      return;
    }
    if (input === 'p' && !isGoalSession) {
      focusField('project', false);
      setProject((prev) => cycleOption(projectChoices, prev, 1));
      return;
    }
    if (input === 'e') {
      focusField('engine', false);
      const nextEng = cycleOption(ENGINE_OPTIONS, engine, 1);
      setEngine(nextEng);
      setModel('(default)');
      return;
    }
    if (input === 'm') {
      focusField('model', false);
      setModel((prev) => cycleOption(modelChoices, prev, 1));
      return;
    }
    if (input === 'd' && !isGoalSession) {
      if (type !== 'goal') setType('goal');
      const goalFields = ['type', 'project', 'engine', 'model', 'title', 'message'];
      setFieldIdx(goalFields.indexOf('title'));
      setEditingField('title');
      return;
    }
    if (input === 'i') {
      focusField('message', true);
      return;
    }

    if (activeField === 'type' && !isGoalSession) {
      if (key.leftArrow || key.rightArrow || input === ' ') {
        setType((prev) => (prev === 'goal' ? 'chat' : 'goal'));
        return;
      }
    } else if (activeField === 'project' && !isGoalSession) {
      if (key.leftArrow || key.rightArrow || input === ' ') {
        setProject((prev) => cycleOption(projectChoices, prev, key.leftArrow ? -1 : 1));
        return;
      }
    } else if (activeField === 'engine') {
      if (key.leftArrow || key.rightArrow || input === ' ') {
        const nextEng = cycleOption(ENGINE_OPTIONS, engine, key.leftArrow ? -1 : 1);
        setEngine(nextEng);
        setModel('(default)');
        return;
      }
    } else if (activeField === 'model') {
      if (key.leftArrow || key.rightArrow || input === ' ') {
        setModel((prev) => cycleOption(modelChoices, prev, key.leftArrow ? -1 : 1));
        return;
      }
    } else if (activeField === 'title' && !isGoalSession) {
      if (key.return || input === ' ') {
        setEditingField('title');
        return;
      }
    } else if (activeField === 'message') {
      if (input === ' ') {
        setEditingField('message');
        return;
      }
    }

    if (key.return) {
      if (isGoalSession || message.trim()) {
        submitForm();
      } else {
        focusField('message', true);
      }
    }
  });

  const maxLine = Math.max(20, width - 8);
  const composerInnerWidth = Math.max(12, width - 8);
  const msgHintLines =
    editingField === 'message' || message
      ? null
      : wrapComposerText(
          isGoalSession
            ? 'Press i to type optional prompt (or Enter to launch)…'
            : 'Press i to type prompt · Ctrl+V/Alt+V paste…',
          composerInnerWidth,
        );
  const msgBoxHeight = Math.min(8, Math.max(3, (msgHintLines?.length ?? messageField.rowCount) + 2));
  const visibleMsgLines = msgHintLines ?? messageField.lines(editingField === 'message', msgBoxHeight - 2);

  const renderOptionRow = (fieldKey, hotkey, label, value) => {
    const active = activeField === fieldKey && editingField === null;
    return h(
      Text,
      {
        bold: active,
        color: active ? 'black' : undefined,
        backgroundColor: active ? 'white' : undefined,
        wrap: 'truncate-end',
      },
      `${active ? '› ' : '  '}[${hotkey}] ${label}: ◀ ${value} ▶`,
    );
  };

  const isBatches = section === 'batches';

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
<<<<<<< HEAD
      borderStyle: 'single',
      borderColor: 'cyan',
      paddingX: 1,
=======
      borderStyle: 'round',
      borderColor: isFocused ? THEME.accent : THEME.border,
      paddingX: SPACING.panelPaddingX,
>>>>>>> relie/goal-130-b56
      justifyContent: 'space-between',
    },
    h(
      Box,
<<<<<<< HEAD
      { flexDirection: 'column', gap: 1 },
      h(
        Box,
        { gap: 1 },
        h(
          Text,
          { bold: true, color: 'cyan' },
          isGoalSession
            ? `New Session for Goal #${targetGoal.id}`
            : type === 'goal'
              ? 'New Goal + Chat'
              : 'New Chat',
        ),
        h(
          Text,
          { dimColor: true, wrap: 'truncate-end' },
          isGoalSession ? truncateText(targetGoal.title || '', maxLine - 28) : '(configure & send)',
        ),
      ),
      h(
        Box,
        { flexDirection: 'column' },
        !isGoalSession ? renderOptionRow('type', 't', 'Type', type === 'goal' ? 'Goal + Chat' : 'Chat only') : null,
        !isGoalSession ? renderOptionRow('project', 'p', 'Project', project) : null,
        renderOptionRow('engine', 'e', 'Engine', engine),
        renderOptionRow('model', 'm', 'Model', model),
      ),
      !isGoalSession && type === 'goal'
        ? h(
            Box,
            {
              borderStyle: 'single',
              borderColor: editingField === 'title' ? 'cyan' : activeField === 'title' ? 'white' : 'gray',
              paddingX: 1,
            },
            h(
              Text,
              { wrap: 'truncate-end', color: editingField === 'title' || activeField === 'title' ? 'white' : 'gray' },
              `[d] Title (optional): ${editingField === 'title' ? titleField.lines(true, 1)[0].slice(2) : truncateText(goalTitle, maxLine - 22)}`,
            ),
          )
        : null,
      h(
        Box,
        {
          flexDirection: 'column',
          borderStyle: 'single',
          borderColor: editingField === 'message' ? 'cyan' : activeField === 'message' ? 'white' : 'gray',
          paddingX: 1,
          height: msgBoxHeight,
          overflow: 'hidden',
=======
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
>>>>>>> relie/goal-130-b56
        },
        visibleMsgLines.map((lineText, idx) =>
          h(
            Text,
            {
              key: `new-msg-${idx}`,
              wrap: 'truncate-end',
              color: editingField === 'message' || activeField === 'message' ? 'white' : 'gray',
            },
            lineText,
          ),
        ),
      ),
      h(SuggestionList, {
        lines: completion.lines(width - 4, height - msgBoxHeight - (isGoalSession ? 9 : type === 'goal' ? 15 : 11)),
      }),
    ),
<<<<<<< HEAD
    h(
      Text,
      { dimColor: true, wrap: 'truncate-end' },
      editingField
        ? 'Typing · Ctrl+V/Alt+V:paste · Shift+Enter/Ctrl+J:newline · Enter:send · Esc:hotkeys'
        : isGoalSession
          ? 'e:engine · m:model · i:prompt · Left/Right:option · Enter:launch · Esc:cancel'
          : 't:type · p:project · e:engine · m:model · d:title · i:prompt · Enter:send · Esc:cancel',
    ),
=======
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
>>>>>>> relie/goal-130-b56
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
  models = null,
  refreshTick = 0,
  selectedIndex = 0,
  selectedSessionIndex = 0,
  activeSessionId = null,
  isUnseen = null,
  onMarkSessionSeen = null,
  onSelect,
  onSelectSession,
  onSendSession,
  onCreateNew,
  onStatus = null,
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
  const [overviewIdx, setOverviewIdx] = useState(0);
  const [chatCapturing, setChatCapturing] = useState(false);
  const [newComposeMode, setNewComposeMode] = useState(null);
  const [newComposeGoal, setNewComposeGoal] = useState(null);

  const safeSessions = useMemo(
    () => sortSessionsNewestFirst(Array.isArray(sessions) ? sessions : []),
    [sessions],
  );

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
<<<<<<< HEAD
    () => (currentGoal ? loadGoalDetails(db, currentGoal.id) : { sessions: [] }),
    [db, currentGoal?.id, refreshTick],
=======
    () =>
      currentGoal
        ? loadGoalDetails(db, currentGoal.id)
        : { notes: [], totalNotes: 0, events: [], gates: [], sessions: [], tasks: [], batchesCount: 0 },
    [db, currentGoal?.id],
>>>>>>> relie/goal-130-b56
  );

  const explicitActiveSession = useMemo(() => {
    if (!activeSessionId) return null;
    const fromOpen = safeSessions.find((s) => s.id === activeSessionId);
    if (fromOpen) return fromOpen;
    const fromGoal = (activeGoalDetails.sessions ?? []).find((s) => s.id === activeSessionId);
    if (fromGoal) return fromGoal;
    if (db) {
      try {
        return getSession(db, activeSessionId) ?? null;
      } catch {
        return null;
      }
    }
    return null;
  }, [activeSessionId, safeSessions, activeGoalDetails.sessions, db, refreshTick]);

  useEffect(() => {
    if (activeSessionId) {
      setFocusPane('right');
    }
  }, [activeSessionId]);

  useEffect(() => {
    setOverviewIdx(0);
  }, [currentGoal?.id]);

  useEffect(() => {
    onInputCapture?.(Boolean(newComposeMode) || chatCapturing);
  }, [newComposeMode, chatCapturing, onInputCapture]);

  const rightSession =
    explicitActiveSession ?? (listMode === 'sessions' ? selectedSidebarSession : null);

  useEffect(() => {
    if (focusPane === 'right' && rightSession && isUnseen?.(rightSession)) {
      onMarkSessionSeen?.(rightSession);
    }
  }, [focusPane, rightSession, isUnseen, onMarkSessionSeen]);

  const isGoalDrillFocused = focusPane === 'right' && !rightSession && !newComposeMode;
  useEffect(() => {
    onRightFocusChange?.(isGoalDrillFocused);
    return () => onRightFocusChange?.(false);
  }, [isGoalDrillFocused, onRightFocusChange]);

  const handleChatCapture = useMemo(
    () => (capturing) => {
      setChatCapturing(capturing);
    },
    [],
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
          if (/^[1-5]$/.test(input)) {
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
          const overviewItems = buildOverviewItems(activeGoalDetails);
          const clampedOverviewIdx =
            overviewItems.length === 0 ? 0 : Math.max(0, Math.min(overviewIdx, overviewItems.length - 1));
          const selectedOverview = overviewItems[clampedOverviewIdx] ?? null;

          if (section === 'overview') {
            if (key.downArrow || input === 'j') {
              setOverviewIdx((prev) =>
                Math.min(Math.max(0, overviewItems.length - 1), Math.max(0, Math.min(prev, overviewItems.length - 1)) + 1),
              );
              return;
            }
            if (key.upArrow || input === 'k') {
              setOverviewIdx((prev) =>
                Math.max(0, Math.min(prev, Math.max(0, overviewItems.length - 1)) - 1),
              );
              return;
            }
            if (selectedOverview?.type === 'session') {
              if (key.return || input === 'v') {
                onAction?.('open-session', selectedOverview.session);
                return;
              }
              if (input === 'x') {
                onAction?.('dismiss-session', selectedOverview.session);
                return;
              }
            }
            if (selectedOverview?.type === 'gate') {
              if (key.return) {
                setSection('gates');
                return;
              }
              if (input === 'a') {
                onAction?.('approve-gate', selectedOverview.gate);
                return;
              }
              if (input === 'x') {
                onAction?.('dismiss-gate', selectedOverview.gate);
                return;
              }
            }
            if (input === 'n' && currentGoal) {
              onClearActiveSession?.();
              setNewComposeGoal(currentGoal);
              setNewComposeMode('goal-session');
              setFocusPane('right');
              return;
            }
          }

          if (input === 'v') {
            const target =
              (selectedOverview?.type === 'session' ? selectedOverview.session : null) ??
              goalSessions.find((s) => s.status !== 'closed') ??
              goalSessions[0];
            if (target) {
              onAction?.('open-session', target);
            }
            return;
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
            onClearActiveSession?.();
            setNewComposeGoal(currentGoal);
            setNewComposeMode('goal-session');
            setFocusPane('right');
          }
        }
        return;
      }

      if (input === 'l' || key.rightArrow) {
        setFocusPane('right');
        return;
      }

      if (listMode === 'sessions') {
        if (input === 'n') {
          onClearActiveSession?.();
          setNewComposeGoal(null);
          setNewComposeMode('chat');
          setFocusPane('right');
          return;
        }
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
      } else if (input === 'n') {
        onClearActiveSession?.();
        setNewComposeGoal(null);
        setNewComposeMode('goal');
        setFocusPane('right');
      } else if (input === 'S' && currentGoal) {
        onClearActiveSession?.();
        setNewComposeGoal(currentGoal);
        setNewComposeMode('goal-session');
        setFocusPane('right');
      }
    },
    { isActive: !chatCapturing && !newComposeMode },
  );

<<<<<<< HEAD
  const bodyHeight = Math.max(1, height - 3);
  const leftWidth = collapsed ? 0 : Math.max(24, Math.min(42, Math.floor(width * 0.34)));
=======
  const remainingHeight = Math.max(12, height - 3);
  const timelineHeight = Math.max(6, Math.min(8, Math.floor(remainingHeight * 0.3)));
  const upperHeight = Math.max(8, remainingHeight - timelineHeight);
  const leftWidth = collapsed ? 0 : Math.max(26, Math.floor(width * 0.4));
>>>>>>> relie/goal-130-b56
  const rightWidth = collapsed ? width : Math.max(28, width - leftWidth);

  return h(
    Box,
    { flexDirection: 'column', width, height, overflow: 'hidden' },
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
              isUnseen,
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
      newComposeMode
        ? h(NewChatGoalPane, {
            db,
            defaultType: newComposeMode,
            targetGoal: newComposeMode === 'goal-session' ? newComposeGoal : null,
            projects: projectOptions,
            models,
            defaultProject: activeProject !== 'all' ? activeProject : currentGoal?.project ?? null,
            api,
            workspace,
            onStatus,
            onSubmit: (payload) => {
              setNewComposeMode(null);
              setNewComposeGoal(null);
              setFocusPane('right');
              onCreateNew?.(payload);
            },
            onCancel: () => {
              setNewComposeMode(null);
              setNewComposeGoal(null);
              setFocusPane('left');
            },
            width: rightWidth,
            height: upperHeight,
          })
<<<<<<< HEAD
        : rightSession
          ? h(SessionChatPane, {
              db,
              workspace,
              api,
              session: rightSession,
              refreshTick,
              onSend: onSendSession,
              onOpenBatchPlan,
              onStatus,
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
              overviewIdx,
              refreshTick,
              isUnseen,
              api,
              onLaunchBatch,
              onOpenBatchPlan,
              onCloseSection: () => {
                setFocusPane('left');
                if (collapsed) setCollapsed(false);
              },
              width: rightWidth,
              height: bodyHeight,
            }),
=======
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
>>>>>>> relie/goal-130-b56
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
