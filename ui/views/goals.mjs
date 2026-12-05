import { listEngineIds } from '../../src/domain/engines.mjs';
import React, { createElement as h, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { GOAL_STATUSES, canReopen, isClosed } from '../../src/domain/goals.mjs';
import { goalNotes, listGoalGates } from '../../src/infra/db/goals.mjs';
import { getSession, listGoalSessions } from '../../src/infra/db/sessions.mjs';
import { listTasks } from '../../src/infra/db/tasks.mjs';
import { listBatches } from '../../src/infra/db/batches.mjs';
import {
  attachGoalLoop,
  detachGoalLoop,
  ensureLoopsSchema,
  getGoalLoop,
  getLoopTemplate,
  listLoopTemplates,
} from '../../src/infra/db/loops.mjs';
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
import { SPACING, STATUS_GLYPHS, THEME, UNSEEN_INDICATOR, statusColor } from '../theme.mjs';
import { BatchView } from './batch.mjs';
import { loopStatus } from '../../src/app/loop-status.mjs';
import { SessionChatPane, groupSessionsByProject, wrapComposerText } from './sessions.mjs';

export const STATUS_FILTERS = Object.freeze(['all', 'active', 'closed', ...GOAL_STATUSES]);
export const DRILLDOWN_SECTIONS = Object.freeze(['overview', 'batches', 'notes', 'gates', 'tasks']);

/**
 * Canonical command ids used by the Ctrl+K palette and other shells. Accepts
 * `goal:action`, `action`, hyphenated, and camel-ish spellings so callers can
 * use either the palette protocol or plain command names.
 */
export function normalizeCommandId(rawId) {
  const text = String(rawId ?? '').trim().toLowerCase();
  if (!text) return '';
  const stripped = text.replace(/^action[:_-]/, '');
  if (/^focus[:_-]?left$/.test(stripped)) return 'focus-left';
  if (/^focus[:_-]?right$/.test(stripped)) return 'focus-right';
  const action = stripped.replace(/^goal[:_-]/, '');
  const aliases = {
    open: 'open',
    'open-goal': 'open',
    chat: 'open-chat',
    'open-chat': 'open-chat',
    'open-session': 'open-chat',
    launch: 'launch-session',
    'launch-session': 'launch-session',
    loop: 'attach-loop',
    'attach-loop': 'attach-loop',
    autopilot: 'toggle-autopilot',
    'toggle-autopilot': 'toggle-autopilot',
    pause: 'pause',
    resume: 'resume',
    done: 'done',
    drop: 'drop',
    dismiss: 'dismiss-session',
    'dismiss-session': 'dismiss-session',
  };
  return aliases[action] ?? action;
}

/**
 * Short, human labels for each status. Goal and session statuses share one
 * vocabulary so a row never shows raw enum text like "working" or "active".
 */
const STATUS_LABELS = Object.freeze({
  running: 'running',
  working: 'running',
  active: 'running',
  done: 'done',
  completed: 'done',
  passed: 'done',
  approved: 'done',
  merged: 'done',
  blocked: 'blocked',
  idle: 'idle',
  open: 'open',
  reopened: 'reopened',
  waiting: 'waiting',
  paused: 'paused',
  reviewing: 'reviewing',
  pending: 'pending',
  queued: 'queued',
  closed: 'closed',
  draft: 'draft',
  failed: 'failed',
  error: 'error',
  rejected: 'rejected',
  dropped: 'dropped',
  cancelled: 'cancelled',
  aborted: 'aborted',
});

const RUNNING_STATUSES = new Set(['running', 'working', 'active']);
// These are steady states: the glyph is the whole story, no elapsed time needed.
const TIMELESS_STATUSES = new Set(['idle', 'open', 'closed']);

export function statusLabel(status) {
  const key = String(status ?? '').trim().toLowerCase();
  return STATUS_LABELS[key] ?? key;
}

/** Muted engine/model label when a session exposes one. */
function engineTag(session) {
  if (!session) return 'cli';
  const engine = session.engine || 'cli';
  return session.model ? `${engine} · ${session.model}` : engine;
}

function parseTimestamp(value) {
  if (value == null) return null;
  const time = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(time) ? time : null;
}

/** Short relative age: `12s`, `2m`, `3h`, `2d`. Add `ago` for completion times. */
export function elapsedLabel(value, { now = Date.now(), ago = false } = {}) {
  const time = parseTimestamp(value);
  if (time == null) return '';
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  let text;
  if (seconds < 60) text = `${seconds}s`;
  else {
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) text = `${minutes}m`;
    else {
      const hours = Math.round(minutes / 60);
      text = hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
    }
  }
  return ago ? `${text} ago` : text;
}

/**
 * Compact `glyph label elapsed` status used at the right edge of rows:
 * `● running 12s`, `◆ done 2m ago`, `◦ idle`, `▲ blocked`.
 */
export function StatusIndicator({
  status,
  unseen = false,
  isSelected = false,
  timestamp = null,
  now = Date.now(),
  label = null,
  showElapsed = true,
}) {
  const key = String(status ?? '').trim().toLowerCase();
  const showUnseen =
    Boolean(unseen) && key !== 'error' && key !== 'failed' && key !== 'running' && key !== 'working' && key !== 'closed';
  const symbol = showUnseen ? UNSEEN_INDICATOR.symbol : statusGlyph(key);
  const color = isSelected ? THEME.activeText : (showUnseen ? UNSEEN_INDICATOR.color : statusColor(key));
  const text = label ?? (showUnseen ? 'done' : statusLabel(key));
  // An unseen finished session reads as "done", so it keeps the completion age
  // even though the underlying status is idle.
  const stampKey = showUnseen ? 'done' : key;
  const showStamp = showElapsed && !TIMELESS_STATUSES.has(stampKey);
  const stamp = showStamp ? elapsedLabel(timestamp, { now, ago: !RUNNING_STATUSES.has(stampKey) }) : '';
  return h(
    Text,
    {
      color,
      bold: true,
      wrap: 'truncate-end',
      backgroundColor: isSelected ? THEME.activeFill : undefined,
    },
    stamp ? `${symbol} ${text} ${stamp}` : `${symbol} ${text}`,
  );
}

function StatusLegend() {
  return h(
    Box,
    { gap: SPACING.gap, height: 1, overflow: 'hidden' },
    h(Text, { color: THEME.success, bold: true, wrap: 'truncate-end' }, '●', h(Text, { color: THEME.textDim, bold: false }, 'work')),
    h(Text, { color: THEME.accent, bold: true, wrap: 'truncate-end' }, '○', h(Text, { color: THEME.textDim, bold: false }, 'open')),
    h(Text, { color: THEME.warning, bold: true, wrap: 'truncate-end' }, '◐', h(Text, { color: THEME.textDim, bold: false }, 'wait')),
    h(Text, { color: THEME.textMuted, bold: true, wrap: 'truncate-end' }, '◦', h(Text, { color: THEME.textDim, bold: false }, 'idle')),
    h(Text, { color: UNSEEN_INDICATOR.color, bold: true, wrap: 'truncate-end' }, UNSEEN_INDICATOR.symbol, h(Text, { color: THEME.textDim, bold: false }, 'fin')),
  );
}

/** Word-safe truncation: prefer a clean word boundary over a mid-word slice. */
function truncateText(str, max) {
  if (str == null) return '';
  const single = String(str).replace(/\s+/g, ' ').trim();
  if (max <= 0) return '';
  const chars = Array.from(single);
  if (chars.length <= max) return single;
  if (max === 1) return '…';
  const hard = chars.slice(0, max - 1).join('');
  const lastSpace = hard.lastIndexOf(' ');
  let cut = hard;
  // Only break on a space when it leaves a useful prefix; otherwise keep the
  // hard cut so short labels are not reduced to a single dangling word.
  if (lastSpace >= Math.min(4, Math.floor((max - 1) / 2))) cut = hard.slice(0, lastSpace);
  return `${cut.trimEnd()}…`;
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
    if (status === 'closed') {
      return isClosed(g.status);
    }
    if (status !== 'all') {
      return g.status === status;
    }
    return true;
  });
  return sortGoalsByLastActive(matched);
}

export function groupGoalsByProject(goals, pinnedIds = []) {
  const sorted = sortGoalsByLastActive(goals);
  const pinOrder = new Map((Array.isArray(pinnedIds) ? pinnedIds : []).map((id, i) => [Number(id), i]));
  const pinned = [];
  const rest = [];
  for (const goal of sorted) {
    if (pinOrder.has(Number(goal?.id))) pinned.push(goal);
    else rest.push(goal);
  }
  pinned.sort((a, b) => pinOrder.get(Number(a.id)) - pinOrder.get(Number(b.id)));

  const byProject = new Map();
  for (const goal of rest) {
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
  if (pinned.length > 0) {
    rows.push({ type: 'header', project: '★ MAIN', isMain: true, count: pinned.length });
    for (const goal of pinned) {
      rows.push({ type: 'goal', goal, index: navGoals.length });
      navGoals.push(goal);
    }
    if (projectNames.length > 0) rows.push({ type: 'divider' });
  }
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

  let goalLoop = null;
  let loopTemplate = null;

  try {
    batchesCount = (listBatches(db, goalId) ?? []).length + listBatchPlans(db, { goalId }).length;
  } catch {
    batchesCount = 0;
  }

  try {
    goalLoop = getGoalLoop(db, goalId);
    loopTemplate = goalLoop ? getLoopTemplate(db, goalLoop.templateId) : null;
  } catch {
    goalLoop = null;
    loopTemplate = null;
  }

  let pending = null;
  let blockedReason = null;
  try {
    pending =
      db
        .prepare("SELECT id, kind, text FROM proposals WHERE goal_id = ?1 AND kind != 'gate' ORDER BY id LIMIT 1")
        .get(goalId) ?? null;
    const goal = db.prepare('SELECT status FROM goals WHERE id = ?1').get(goalId);
    if (goalLoop?.state?.paused) {
      blockedReason = goalLoop.state.pauseReason || 'loop is paused';
    } else if (goal?.status === 'blocked') {
      const event = db
        .prepare("SELECT text FROM goal_events WHERE goal_id = ?1 AND kind = 'status' ORDER BY id DESC LIMIT 1")
        .get(goalId);
      blockedReason = event?.text || 'marked blocked (no reason recorded)';
    }
  } catch {
    // Older DBs may lack these tables; the panel is then simply absent.
  }

  return { notes, totalNotes, gates, sessions, tasks, batchesCount, goalLoop, loopTemplate, pending, blockedReason };
}

function loadAttachedLoopMap(db) {
  const map = new Map();
  if (!db) return map;
  try {
    const rows = db
      .prepare(
        `SELECT gl.goal_id AS goalId, lt.name AS name
         FROM goal_loops gl
         JOIN loop_templates lt ON lt.id = gl.template_id`,
      )
      .all();
    for (const row of rows) {
      map.set(Number(row.goalId), String(row.name));
    }
  } catch {
    // Table may not exist yet on older DBs.
  }
  return map;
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
      overflow: 'hidden',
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

/** What is still outstanding on a goal, most urgent first. */
function pendingSummary(details, isUnseen = null) {
  const { gates = [], tasks = [], sessions = [] } = details ?? {};
  const openTasks = tasks.filter((t) => !t.doneAt);
  const running = sessions.filter((s) => s.status === 'running' || s.status === 'working').length;
  const unseen = isUnseen ? sessions.filter((s) => isUnseen(s)).length : 0;
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const parts = [];
  if (gates.length > 0) parts.push(`⚑ ${plural(gates.length, 'gate')}: ${truncateText(gates[0].text, 50)}`);
  if (openTasks.length > 0) parts.push(`${plural(openTasks.length, 'open task')}: ${truncateText(openTasks[0].title, 40)}`);
  if (unseen > 0) parts.push(`${unseen} finished, unread`);
  if (running > 0) parts.push(`${running} running`);
  return parts.join(' · ');
}

/**
 * Single "Next" strip folding the old metrics bar, blocker and pending summary
 * into one line: what needs attention and what can be done about it.
 */
function goalNextLine(details, isUnseen = null) {
  const { gates = [], tasks = [], sessions = [], batchesCount = 0, totalNotes = 0, blockedReason, pending } = details ?? {};
  const openTasks = tasks.filter((t) => !t.doneAt);
  const activeSessions = sessions.filter((s) => s.status !== 'closed').length;
  const parts = [];
  if (blockedReason) parts.push(`■ BLOCKED ${truncateText(blockedReason, 60)}`);
  const pendingText = pendingSummary(details, isUnseen);
  if (pendingText) parts.push(pendingText);
  parts.push(`Sessions:${sessions.length}(${activeSessions} open)`);
  parts.push(`Gates:${gates.length}`);
  parts.push(`Tasks:${openTasks.length}/${tasks.length}`);
  parts.push(`Batches:${batchesCount ?? 0}`);
  parts.push(`Notes:${totalNotes}`);
  if (blockedReason) {
    const actions = ['u:resume'];
    if (pending && pending.kind !== 'done') actions.push('y:run pending');
    if (pending) actions.push('X:dismiss pending');
    if (gates.length > 0) actions.push('4:review gates');
    parts.push(actions.join(' · '));
  }
  return parts.join(' · ');
}

/** One collapsed context line (DONE WHEN / RULES) with its edit key. */
function contextLine(label, value, maxLineWidth, emptyHint) {
  return h(
    Text,
    { wrap: 'truncate-end' },
    h(Text, { bold: true, color: THEME.accent }, `${label}  `),
    value
      ? truncateText(value, Math.max(8, maxLineWidth - label.length - 2))
      : h(Text, { color: THEME.textDim }, emptyHint || 'not set'),
  );
}

function goalStatusTimestamp(goal) {
  if (!goal) return null;
  if (isClosed(goal.status)) return goal.closedAt || goal.lastActiveAt || goal.createdAt;
  return goal.lastActiveAt || goal.updatedAt || goal.createdAt;
}

function renderGoalRow(goal, { isSelected, isFocused, showProject, isPinned = false, loopName = null, width, key }) {
  const selectedBg = THEME.activeFill;
  const selectedFg = THEME.activeText;
  const metaMax = Math.max(10, width - 6);
  const titleMax = Math.max(10, width - 8);
  const live = goal.liveSessions > 0 ? `●${goal.liveSessions}` : '';
  const gateBadge = goal.gates > 0 ? `⚑${goal.gates}` : '';
  const pinBadge = isPinned ? '★' : '';
  const loopBadge = loopName ? '↻' : '';
  const title = goal.shortTitle || goal.title || '(untitled)';

  return h(
    Box,
    { key, flexDirection: 'column', height: 2, overflow: 'hidden' },
    h(
      Box,
      {
        height: 1,
        overflow: 'hidden',
        justifyContent: 'space-between',
        backgroundColor: isSelected ? selectedBg : undefined,
      },
      h(
        Box,
        { flexShrink: 1, overflow: 'hidden' },
        h(
          Text,
          {
            bold: isSelected,
            color: isSelected ? selectedFg : THEME.text,
            backgroundColor: isSelected ? selectedBg : undefined,
            wrap: 'truncate-end',
          },
          h(Text, { color: isSelected ? THEME.accent : THEME.textDim, bold: isSelected }, isSelected ? '▎ ' : '  '),
          // A quiet leading glyph keeps the list scannable; the full label lives at the right edge.
          h(Text, { color: isSelected ? THEME.activeText : statusColor(goal.status), bold: true }, `${statusGlyph(goal.status)} `),
          pinBadge ? h(Text, { bold: true, color: isSelected ? selectedFg : THEME.warning }, `${pinBadge} `) : null,
          h(Text, { bold: true, color: isSelected ? THEME.accent : THEME.accent }, `#${goal.id}`),
          live ? h(Text, { bold: true, color: isSelected ? selectedFg : THEME.success }, ` ${live}`) : null,
          gateBadge ? h(Text, { bold: true, color: isSelected ? selectedFg : THEME.warning }, ` ${gateBadge}`) : null,
          loopBadge ? h(Text, { bold: true, color: isSelected ? selectedFg : THEME.accent }, ` ${loopBadge}`) : null,
          showProject && goal.project
            ? h(Text, { color: isSelected ? selectedFg : THEME.textSecondary }, ` ${truncateText(`@${goal.project}`, Math.max(6, metaMax - 12))}`)
            : null,
        ),
      ),
      h(StatusIndicator, {
        status: goal.status,
        timestamp: goalStatusTimestamp(goal),
        isSelected,
        label: statusLabel(goal.status),
      }),
    ),
    h(
      Text,
      {
        bold: isSelected,
        color: isSelected ? selectedFg : THEME.text,
        backgroundColor: isSelected ? selectedBg : undefined,
        dimColor: !isSelected && isClosed(goal.status),
        wrap: 'truncate-end',
      },
      `    ${truncateText(title, titleMax)}`,
    ),
  );
}

function GoalListPane({
  goals,
  rows,
  grouped,
  selectedIndex,
  isFocused,
  pinnedSet = null,
  attachedLoops = null,
  width,
  height,
}) {
  const showLegend = height >= 8;
  const innerLines = Math.max(2, height - (showLegend ? 3 : 2));

  if (!grouped) {
    const slice = sliceByLineBudget(goals, selectedIndex, () => 2, innerLines);
    const startIdx = slice.length > 0 ? goals.indexOf(slice[0]) : 0;
    return h(
      Box,
      {
        flexDirection: 'column',
        width,
        height,
        overflow: 'hidden',
        borderStyle: 'round',
        borderColor: isFocused ? THEME.focusBorder : THEME.border,
        paddingX: 2,
        justifyContent: 'space-between',
      },
      h(
        Box,
        { flexDirection: 'column', overflow: 'hidden' },
        goals.length === 0
          ? h(Text, { color: THEME.textDim }, 'No goals match the current filter. Press n for new.')
          : slice.map((goal, idx) => {
              const actualIdx = startIdx + idx;
              return renderGoalRow(goal, {
                isSelected: actualIdx === selectedIndex,
                isFocused,
                showProject: true,
                isPinned: Boolean(pinnedSet?.has(Number(goal.id))),
                loopName: attachedLoops?.get(goal.id) ?? null,
                width,
                key: goal.id ?? actualIdx,
              });
            }),
      ),
      showLegend ? h(StatusLegend) : null,
    );
  }

  const selectedRowPos = rows.findIndex((r) => r.type === 'goal' && r.index === selectedIndex);
  const rowLines = (r) => (r.type === 'goal' ? 2 : 1);
  // MAIN stays put while the other goals scroll under the divider.
  const dividerPos = rows.findIndex((r) => r.type === 'divider');
  const head = dividerPos >= 0 ? rows.slice(0, dividerPos + 1) : [];
  const headLines = head.reduce((n, r) => n + rowLines(r), 0);
  const sticky = head.length > 0 && innerLines - headLines >= 3 ? head : [];
  const body = rows.slice(sticky.length);
  const slice = [
    ...sticky,
    ...sliceByLineBudget(
      body,
      Math.max(-1, selectedRowPos - sticky.length),
      rowLines,
      innerLines - (sticky.length > 0 ? headLines : 0),
    ),
  ];

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      overflow: 'hidden',
      borderStyle: 'round',
      borderColor: isFocused ? THEME.focusBorder : THEME.border,
      paddingX: 2,
      justifyContent: 'space-between',
    },
    h(
      Box,
      { flexDirection: 'column', overflow: 'hidden' },
      rows.length === 0
        ? h(Text, { color: THEME.textDim }, 'No goals match the current filter. Press n for new.')
        : slice.map((row, idx) => {
            if (row.type === 'divider') {
              return h(Text, { key: 'main-divider', color: THEME.warning, wrap: 'truncate-end' }, '─'.repeat(Math.max(1, width - 4)));
            }
            if (row.type === 'header') {
              const headerLabel = row.isMain
                ? `★ MAIN (${row.count})`
                : row.project === '(no project)'
                  ? `▾ (no project) (${row.count})`
                  : `▾ @${row.project} (${row.count})`;
              return h(
                Text,
                {
                  key: `hdr-${row.project}-${idx}`,
                  bold: true,
                  color: row.isMain ? THEME.warning : THEME.accent,
                  wrap: 'truncate-end',
                },
                truncateText(headerLabel, width - 4),
              );
            }
            const goal = row.goal;
            return renderGoalRow(goal, {
              isSelected: row.index === selectedIndex,
              isFocused,
              showProject: Boolean(pinnedSet?.has(Number(goal.id))),
              isPinned: Boolean(pinnedSet?.has(Number(goal.id))),
              loopName: attachedLoops?.get(goal.id) ?? null,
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
  const selectedBg = THEME.activeFill;
  const selectedFg = THEME.activeText;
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
      overflow: 'hidden',
      borderStyle: 'round',
      borderColor: isFocused ? THEME.focusBorder : THEME.border,
      paddingX: 2,
      justifyContent: 'space-between',
    },
    h(
      Box,
      { flexDirection: 'column' },
      groupedRows.length === 0
        ? h(Text, { color: THEME.textDim }, 'No sessions. Press n for new or m for goals.')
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
            const isSelected = row.index === selectedIndex;
            const label = s.shortTitle || s.title || s.id;
            return h(
              Box,
              {
                key: s.id ?? `sess-${row.index}`,
                height: 1,
                overflow: 'hidden',
                justifyContent: 'space-between',
                backgroundColor: isSelected ? selectedBg : undefined,
              },
              h(
                Box,
                { flexShrink: 1, overflow: 'hidden' },
                h(
                  Text,
                  {
                    bold: isSelected,
                    color: isSelected ? selectedFg : THEME.text,
                    backgroundColor: isSelected ? selectedBg : undefined,
                    wrap: 'truncate-end',
                  },
                  h(Text, { color: isSelected ? THEME.accent : THEME.textDim, bold: isSelected }, isSelected ? '▎ ' : '  '),
                  truncateText(label, Math.max(6, width - 18)),
                  h(Text, { color: isSelected ? selectedFg : THEME.modelMuted }, ` ${engineTag(s)}`),
                ),
              ),
              h(StatusIndicator, {
                status: s.status,
                unseen: Boolean(isUnseen?.(s)),
                isSelected,
                timestamp: s.updatedAt || s.createdAt,
              }),
            );
          }),
    ),
    showLegend ? h(StatusLegend) : null,
  );
}

function SectionTabs({ section, counts, compact = false }) {
  return h(
    Box,
    { gap: compact ? 0 : SPACING.gap, flexWrap: 'nowrap' },
    DRILLDOWN_SECTIONS.map((name, idx) => {
      const active = name === section;
      const count =
        name === 'batches'
          ? counts.batches ?? 0
          : name === 'notes'
            ? counts.notes ?? 0
            : name === 'gates'
              ? counts.gates ?? 0
              : name === 'tasks'
                ? counts.tasks ?? 0
                : 0;
      // Counts are useful only when non-zero; zero noise makes the strip hard to scan.
      const suffix = count > 0 ? `(${count})` : '';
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

function renderOverview(goal, details, overviewIdx, isFocused, maxLineWidth, maxRows = 12, isUnseen = null, compact = false) {
  const { notes, totalNotes, gates, sessions, tasks } = details;
  const openTasks = tasks.filter((t) => !t.doneAt);
  const unseenCount = isUnseen ? sessions.filter((s) => isUnseen(s)).length : 0;
  const shownGates = gates.slice(0, 3);
  const closed = isClosed(goal.status);

  // Split the vertical budget into reserved blocks so SESSIONS and TASKS always
  // keep their header plus at least one row. Collapsed context and notes are the
  // first to go, then gates; the Next strip still reports all of their counts.
  const contextRows = 2; // DONE WHEN + RULES, one truncated line each
  const tasksHeader = tasks.length > 0 ? 1 : 0;
  const tasksMin = tasks.length > 0 ? 1 : 0;
  const sessionsHeader = 1;
  const sessionsMin = sessions.length > 0 ? 1 : 0;
  const mustRows = 1 + sessionsHeader + sessionsMin + tasksHeader + tasksMin;
  let remaining = Math.max(0, maxRows - mustRows);

  const showContext = remaining >= contextRows;
  if (showContext) remaining -= contextRows;
  const showNotes = showContext && !compact && notes.length > 0 && remaining >= 1;
  if (showNotes) remaining -= 1;

  const gateHeader = shownGates.length > 0 && remaining >= 2 ? 1 : 0;
  const gateRows = gateHeader ? Math.min(shownGates.length, remaining - 1) : 0;
  remaining -= gateHeader + gateRows;

  const sessionBudget = Math.min(sessions.length, sessionsMin + Math.max(0, remaining));
  remaining -= Math.max(0, sessionBudget - sessionsMin);

  const taskCap = tasks.length > 0 ? Math.min(tasks.length, compact ? 1 : 3) : 0;
  const taskRows = Math.min(taskCap, tasksMin + Math.max(0, remaining));

  const selectedSessPos = overviewIdx - shownGates.length;
  const sessStart =
    sessions.length > sessionBudget && selectedSessPos >= 0
      ? Math.max(0, Math.min(selectedSessPos - Math.floor(sessionBudget / 2), sessions.length - sessionBudget))
      : 0;
  const shownSessions = sessions.slice(sessStart, sessStart + sessionBudget);

  return h(
    Box,
    { flexDirection: 'column', gap: compact ? 0 : SPACING.gap, flexShrink: 0 },
    // Zone 1 — attention: one Next strip (metrics + blocker + pending) then open gates.
    h(
      Text,
      { wrap: 'truncate-end' },
      h(Text, { bold: true, color: details.blockedReason ? THEME.warning : THEME.accent }, 'Next  '),
      goalNextLine(details, isUnseen),
    ),
    gateHeader
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, color: THEME.warning }, `⚑ OPEN GATES (${gates.length})`),
          shownGates.slice(0, gateRows).map((gate, idx) => {
            const isSelected = isFocused && idx === overviewIdx;
            return h(
              Text,
              {
                key: gate.id,
                bold: isSelected,
                color: isSelected ? THEME.activeText : THEME.text,
                backgroundColor: isSelected ? THEME.activeFill : undefined,
                wrap: 'truncate-end',
              },
              h(Text, { color: isSelected ? THEME.accent : THEME.textDim }, isSelected ? '▎ ' : '  '),
              `#${gate.id} ${truncateText(gate.text, maxLineWidth - 8)}`,
            );
          }),
        )
      : null,
    // Zone 2 — live sessions.
    h(
      Box,
      { flexDirection: 'column' },
      h(
        Box,
        { justifyContent: 'space-between', overflow: 'hidden' },
        h(
          Box,
          { gap: SPACING.gap, flexShrink: 0 },
          h(Text, { bold: true, color: THEME.accent, wrap: 'truncate-end' }, `SESSIONS (${sessions.length})`),
          unseenCount > 0 ? h(Text, { bold: true, color: UNSEEN_INDICATOR.color, wrap: 'truncate-end' }, `${UNSEEN_INDICATOR.symbol} ${unseenCount} new`) : null,
        ),
        h(
          Box,
          { flexShrink: 1, overflow: 'hidden' },
          h(Text, { color: THEME.textDim, wrap: 'truncate-end' }, ' n/S:Launch · x:Dismiss · Enter/v:Chat'),
        ),
      ),
      shownSessions.length === 0
        ? h(Text, { color: THEME.textDim }, '  No sessions yet. Press n or S to launch.')
        : shownSessions.map((s, idx) => {
            const itemIdx = shownGates.length + sessStart + idx;
            const isSelected = isFocused && itemIdx === overviewIdx;
            const unseen = Boolean(isUnseen?.(s));
            return h(
              Box,
              {
                key: s.id,
                height: 1,
                overflow: 'hidden',
                justifyContent: 'space-between',
                backgroundColor: isSelected ? THEME.activeFill : undefined,
              },
              h(
                Box,
                { flexShrink: 1, overflow: 'hidden' },
                h(
                  Text,
                  {
                    bold: isSelected || unseen,
                    color: isSelected ? THEME.activeText : THEME.text,
                    backgroundColor: isSelected ? THEME.activeFill : undefined,
                    wrap: 'truncate-end',
                  },
                  h(Text, { color: isSelected ? THEME.accent : THEME.textDim }, isSelected ? '▎ ' : '  '),
                  truncateText(s.shortTitle || s.title || s.id, maxLineWidth - 18),
                  h(Text, { color: isSelected ? THEME.textSecondary : THEME.modelMuted }, ` ${engineTag(s)}`),
                ),
              ),
              h(StatusIndicator, {
                status: s.status,
                unseen,
                isSelected,
                timestamp: s.updatedAt || s.createdAt,
              }),
            );
          }),
    ),
    tasks.length > 0
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, color: THEME.textSecondary }, `TASKS (${openTasks.length}/${tasks.length})`),
          [...openTasks, ...tasks.filter((t) => t.doneAt)].slice(0, taskRows).map((t) =>
            h(
              Text,
              { key: t.id, color: t.doneAt ? THEME.textDim : THEME.text, wrap: 'truncate-end' },
              `${t.doneAt ? '[x]' : '[ ]'} #${t.id} ${truncateText(t.title, maxLineWidth - 10)}`,
            ),
          ),
        )
      : null,
    // Zone 3 — collapsed context: DONE WHEN / RULES single lines (e / R) and one note line.
    showContext ? contextLine('DONE WHEN', goal.doneWhen, maxLineWidth, closed ? 'not set' : 'not set · e') : null,
    showContext ? contextLine('RULES', goal.rules, maxLineWidth, closed ? 'not set' : 'not set · R') : null,
    showNotes
      ? h(
          Text,
          { color: THEME.textDim, wrap: 'truncate-end' },
          h(Text, { bold: true, color: THEME.textSecondary }, `NOTES (${totalNotes})  `),
          `• ${formatTime(notes[0].at)} ${truncateText(notes[0].text, Math.max(8, maxLineWidth - 16))}`,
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
  const selectedSession = sessions[selectedSessionIdx] ?? null;
  const actionBar = h(
    Box,
    { gap: SPACING.gap, marginBottom: 1 },
    h(Text, { bold: true, color: THEME.base, backgroundColor: THEME.success }, ' n/S:Launch '),
    selectedSession
      ? h(Text, { bold: true, color: THEME.base, backgroundColor: THEME.warning }, ' x:Dismiss ')
      : h(Text, { color: THEME.textDim }, ' x:Dismiss '),
    selectedSession
      ? h(Text, { bold: true, color: THEME.base, backgroundColor: THEME.accent }, ' Enter/v:Chat ')
      : null,
  );

  if (sessions.length === 0) {
    return h(
      Box,
      { flexDirection: 'column' },
      actionBar,
      h(Text, { color: THEME.textDim }, 'No sessions linked to this goal. Press n or S to launch one.'),
    );
  }
  return h(
    Box,
    { flexDirection: 'column' },
    actionBar,
    h(Text, { bold: true, color: THEME.textSecondary }, `Sessions (${sessions.length}):`),
    sessions.slice(0, Math.max(2, maxRows - 2)).map((s, idx) => {
      const isSelected = isFocused && idx === selectedSessionIdx;
      return h(
        Box,
        {
          key: s.id,
          height: 1,
          overflow: 'hidden',
          justifyContent: 'space-between',
          backgroundColor: isSelected ? THEME.activeFill : undefined,
        },
        h(
          Box,
          { flexShrink: 1, overflow: 'hidden' },
          h(
            Text,
            {
              bold: isSelected,
              color: isSelected ? THEME.activeText : THEME.text,
              backgroundColor: isSelected ? THEME.activeFill : undefined,
              wrap: 'truncate-end',
            },
            h(Text, { color: isSelected ? THEME.accent : THEME.textDim, bold: isSelected }, isSelected ? '▎ ' : '  '),
            truncateText(s.shortTitle || s.title || s.id, maxLineWidth - 18),
            h(Text, { color: isSelected ? THEME.textSecondary : THEME.modelMuted }, ` ${engineTag(s)}`),
          ),
        ),
        h(StatusIndicator, {
          status: s.status,
          isSelected,
          timestamp: s.updatedAt || s.createdAt,
        }),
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
  workspace = null,
  goal,
  details: passedDetails,
  section,
  isFocused,
  isPinned = false,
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
  const details = useMemo(
    () => passedDetails ?? loadGoalDetails(db, goal?.id ?? null),
    [passedDetails, db, goal?.id, refreshTick],
  );
  const overviewItems = useMemo(() => buildOverviewItems(details), [details]);
  const maxLineWidth = Math.max(24, width - 4);
  const maxRows = Math.max(4, height - 7);
  const compact = height < 24 || width < 60;
  const [, setStatusTick] = useState(0);
  useEffect(() => {
    if (!workspace || !goal) return undefined;
    const timer = setInterval(() => setStatusTick((t) => t + 1), 3000);
    return () => clearInterval(timer);
  }, [workspace, goal?.id, goal?.autopilot]);
  const loopLine = loopStatus({ db, workspace, goal });

  if (!goal) {
    return h(
      Box,
      {
        flexDirection: 'column',
        width,
        height,
        overflow: 'hidden',
        borderStyle: 'round',
        borderColor: isFocused ? THEME.focusBorder : THEME.border,
        paddingX: 2,
      },
      h(Text, { color: THEME.textDim }, 'Select a goal to inspect. Press n to create a new goal or chat.'),
    );
  }

  const closed = isClosed(goal.status);
  const reopenable = closed && canReopen(goal);
  const clampedOverviewIdx =
    overviewItems.length === 0 ? 0 : Math.max(0, Math.min(overviewIdx, overviewItems.length - 1));
  const selectedOverview = overviewItems[clampedOverviewIdx] ?? null;
  const pinHint = isPinned ? 'e:done when · P:unpin' : 'e:done when · P:pin';
  let actionHints;
  const pauseHint = details.blockedReason ? 'u:resume' : 'u:pause';
  if (!isFocused) {
    actionHints = closed
      ? 'l:focus · Enter:open · a:autopilot · L:loop · R:rules · v:chat'
      : `l:focus · Enter:open · d:done · x:drop · a:autopilot · ${pauseHint} · ${pinHint} · L:loop · R:rules · S:session · v:chat`;
  } else if (section === 'batches') {
    actionHints = '1-5:tab · h/Esc:back';
  } else if (section === 'overview' && selectedOverview?.type === 'gate') {
    actionHints = `1-5:tab · j/k:hop · Enter:gates · a:approve · x:dismiss · ${pauseHint} · ${pinHint} · L:loop · R:rules · h/Esc:back`;
  } else if (section === 'overview' && selectedOverview?.type === 'session') {
    actionHints = `1-5:tab · j/k:hop · Enter/v:chat · n/S:launch · x:dismiss · ${pauseHint} · ${pinHint} · L:loop · R:rules · h/Esc:back`;
  } else {
    actionHints = closed
      ? '1-5:tab · h/Esc:back · Enter:open · a:autopilot · L:loop · R:rules · v:chat'
      : `1-5:tab · h/Esc:back · Enter:open · d:done · x:drop · a:autopilot · ${pauseHint} · ${pinHint} · L:loop · R:rules · S:session · v:chat`;
  }

  const isBatches = section === 'batches';
  let body;
  if (isBatches) {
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
      height: Math.max(9, height - 5),
    });
  } else if (section === 'notes') body = renderNotesSection(details, maxRows, maxLineWidth);
  else if (section === 'gates') body = renderGatesSection(details, maxRows, maxLineWidth);
  else if (section === 'tasks') body = renderTasksSection(details, maxRows, maxLineWidth);
  else body = renderOverview(goal, details, clampedOverviewIdx, isFocused, maxLineWidth, maxRows, isUnseen, compact);

  // One header + one status strip. Autopilot and loop state share a line so the
  // drill-down does not stack near-identical status rows on top of each other.
  const headerTitle = h(
    Text,
    { bold: true, color: THEME.text, wrap: 'truncate-end', flexShrink: 0 },
    h(Text, { bold: true, color: THEME.accent }, `#${goal.id} `),
    isPinned ? h(Text, { bold: true, color: THEME.base, backgroundColor: THEME.warning }, ' ★ MAIN ') : null,
    h(Text, { bold: true, color: statusColor(goal.status) }, `[${goal.status}] `),
    goal.kind === 'group' ? h(Text, { color: THEME.textDim }, '[group] ') : null,
    truncateText(goal.title, Math.max(12, maxLineWidth - 20)),
  );
  const headerStatus = isBatches
    ? null
    : h(
        Text,
        { wrap: 'truncate-end' },
        goal.project ? h(Text, { color: THEME.accent }, `@${goal.project}  `) : null,
        h(Text, { color: goal.autopilot ? THEME.success : THEME.textDim }, `autopilot:${goal.autopilot ? 'on' : 'off'}`),
        '  ',
        details.loopTemplate
          ? h(
              Text,
              { bold: true, color: THEME.accent },
              `↻ loop:${details.loopTemplate.name} (step ${details.goalLoop?.currentStep ?? 0})`,
            )
          : h(Text, { color: THEME.textDim }, 'loop:none'),
        loopLine
          ? h(
              Text,
              { color: loopLine.state === 'stopped' ? THEME.warning : THEME.success },
              `  ${loopLine.text.replace(/\s+/g, ' ')}`,
            )
          : null,
      );

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      overflow: 'hidden',
      borderStyle: 'round',
      borderColor: isFocused ? THEME.focusBorder : THEME.border,
      paddingX: 2,
      justifyContent: 'space-between',
    },
    h(
      Box,
      { flexDirection: 'column', overflow: 'hidden', flexShrink: 0 },
      headerTitle,
      headerStatus,
    ),
    h(
      Box,
      { flexDirection: 'column', flexShrink: 0 },
      h(SectionTabs, {
        section,
        compact,
        counts: {
          batches: details.batchesCount,
          notes: details.totalNotes,
          gates: details.gates.length,
          tasks: details.tasks.length,
        },
      }),
    ),
    h(Box, { flexDirection: 'column', flexShrink: 0 }, body),
    isBatches
      ? null
      : h(
          Text,
          { color: THEME.textDim, wrap: 'truncate-end' },
          reopenable ? h(Text, { bold: true, color: THEME.base, backgroundColor: THEME.accent }, ' r:reopen ') : null,
          reopenable ? ' · ' : null,
          actionHints,
        ),
  );
}

function DoneWhenPane({ goal, onSave, onCancel, width, height }) {
  const field = useTextField(width - 4);
  useEffect(() => {
    field.setText(goal.doneWhen ?? '');
  }, [goal.id]);

  useInput((input, key) => {
    if (key.escape) onCancel();
    else if (key.return) onSave(field.text.trim());
    else if (field.handleKey(input, key)) return;
    else if (input && !key.ctrl && !key.meta && !key.tab) field.insert(input);
  });

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      overflow: 'hidden',
      borderStyle: 'round',
      borderColor: THEME.accent,
      paddingX: SPACING.panelPaddingX,
    },
    h(Text, { bold: true, color: THEME.accent, wrap: 'truncate-end' }, `DONE WHEN · #${goal.id} ${goal.shortTitle || goal.title}`),
    h(Text, { color: THEME.textDim }, 'The result you expect. Enter:save · Esc:cancel'),
    field.lines(true, Math.max(3, height - 5)).map((line, i) => h(Text, { key: i, color: THEME.text }, line)),
  );
}

function RulesPane({ goal, onSave, onCancel, width, height }) {
  const field = useTextField(width - 4);
  useEffect(() => {
    field.setText(goal.rules ?? '');
  }, [goal.id]);

  useInput((input, key) => {
    if (key.escape) onCancel();
    else if (key.return) onSave(field.text.trim());
    else if (field.handleKey(input, key)) return;
    else if (input && !key.ctrl && !key.meta && !key.tab) field.insert(input);
  });

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      overflow: 'hidden',
      borderStyle: 'round',
      borderColor: THEME.accent,
      paddingX: SPACING.panelPaddingX,
    },
    h(Text, { bold: true, color: THEME.accent, wrap: 'truncate-end' }, `ORCHESTRATOR RULES & CONTEXT · #${goal.id} ${goal.shortTitle || goal.title}`),
    h(Text, { color: THEME.textDim }, 'Rules/context injected into every loop & session turn. Enter:save · Esc:cancel'),
    field.lines(true, Math.max(3, height - 5)).map((line, i) => h(Text, { key: i, color: THEME.text }, line)),
  );
}

function LoopPickerPane({ db, goal, currentLoop = null, onDone, onCancel, onEditRules, onStatus, width, height }) {
  const templates = useMemo(() => {
    if (!db) return [];
    try {
      ensureLoopsSchema(db);
      return listLoopTemplates(db) ?? [];
    } catch {
      return [];
    }
  }, [db]);

  const items = useMemo(() => {
    const list = templates.map((template) => ({ type: 'template', template }));
    if (currentLoop) {
      list.push({ type: 'detach' });
    }
    return list;
  }, [templates, currentLoop]);

  const initialIdx = useMemo(() => {
    if (!currentLoop) return 0;
    const idx = items.findIndex((item) => item.type === 'template' && item.template.id === currentLoop.templateId);
    return idx >= 0 ? idx : 0;
  }, [items, currentLoop]);

  const [cursor, setCursor] = useState(initialIdx);
  const clamped = items.length === 0 ? 0 : Math.max(0, Math.min(cursor, items.length - 1));
  const selected = items[clamped] ?? null;

  useInput((input, key) => {
    if (key.escape || input === 'h' || key.leftArrow) {
      onCancel?.();
      return;
    }
    if (input === 'r') {
      onEditRules?.();
      return;
    }
    if (key.downArrow || input === 'j') {
      if (items.length > 0) setCursor((prev) => Math.min(items.length - 1, prev + 1));
      return;
    }
    if (key.upArrow || input === 'k') {
      if (items.length > 0) setCursor((prev) => Math.max(0, prev - 1));
      return;
    }
    if (key.return && selected && db && goal) {
      try {
        ensureLoopsSchema(db);
        if (selected.type === 'detach') {
          detachGoalLoop(db, goal.id);
          const msg = `Detached loop from goal #${goal.id}.`;
          onStatus?.(msg);
          onDone?.(msg);
        } else {
          attachGoalLoop(db, { goalId: goal.id, templateId: selected.template.id });
          const msg = `Pinned loop "${selected.template.name}" to goal #${goal.id}.`;
          onStatus?.(msg);
          onDone?.(msg);
        }
      } catch (err) {
        onStatus?.(err?.message || 'Failed to update goal loop.');
      }
    }
  });

  const maxLineWidth = Math.max(24, width - 4);
  const formatStep = (step) => {
    if (typeof step === 'string') return step;
    if (step && typeof step === 'object') return step.id || step.prompt || JSON.stringify(step);
    return String(step);
  };

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      overflow: 'hidden',
      borderStyle: 'round',
      borderColor: THEME.accent,
      paddingX: SPACING.panelPaddingX,
      justifyContent: 'space-between',
    },
    h(
      Box,
      { flexDirection: 'column', gap: SPACING.xs, overflow: 'hidden' },
      h(
        Text,
        { bold: true, color: THEME.accent, wrap: 'truncate-end' },
        `Pin / Attach Loop to Goal #${goal?.id ?? ''}`,
      ),
      h(Text, { color: THEME.textSecondary, wrap: 'truncate-end' }, truncateText(goal?.title ?? '', maxLineWidth)),
      h(Text, { color: THEME.border, wrap: 'truncate-end' }, '─'.repeat(Math.max(12, maxLineWidth))),
      items.length === 0
        ? h(
            Box,
            { flexDirection: 'column', gap: SPACING.xs },
            h(Text, { color: THEME.textDim }, 'No loop templates found yet.'),
            h(
              Text,
              { color: THEME.textSecondary, wrap: 'wrap' },
              'Create one in 2:config -> Loops (press a), or run: relie loop add <name> --steps "step1,step2"',
            ),
          )
        : h(
            Box,
            { flexDirection: 'column' },
            items.map((item, idx) => {
              const isSelected = idx === clamped;
              if (item.type === 'detach') {
                return h(
                  Text,
                  {
                    key: 'detach',
                    bold: isSelected,
                    color: isSelected ? THEME.warning : THEME.textDim,
                    backgroundColor: isSelected ? THEME.activeFill : undefined,
                    wrap: 'truncate-end',
                  },
                  isSelected ? '▎ ' : '  ',
                  '✕ Detach current loop',
                );
              }
              const tpl = item.template;
              const isAttached = currentLoop && currentLoop.templateId === tpl.id;
              return h(
                Text,
                {
                  key: tpl.id,
                  bold: isSelected,
                  color: isSelected ? THEME.activeText : THEME.text,
                  backgroundColor: isSelected ? THEME.activeFill : undefined,
                  wrap: 'truncate-end',
                },
                h(Text, { color: isSelected ? THEME.accent : THEME.textDim }, isSelected ? '▎ ' : '  '),
                `#${tpl.id} ${tpl.name} (${tpl.steps.length} steps)`,
                isAttached ? h(Text, { color: THEME.success, bold: true }, ' ● pinned') : null,
              );
            }),
          ),
      selected?.type === 'template'
        ? h(
            Box,
            { flexDirection: 'column', marginTop: 1 },
            selected.template.description
              ? h(Text, { color: THEME.textSecondary, wrap: 'wrap' }, truncateText(selected.template.description, maxLineWidth * 2))
              : null,
            h(
              Text,
              { color: THEME.textDim, wrap: 'wrap' },
              `Steps: ${selected.template.steps.length > 0 ? selected.template.steps.map(formatStep).join(' → ') : '(none)'}`,
            ),
            selected.template.hardStops?.length > 0
              ? h(
                  Text,
                  { color: THEME.warning, wrap: 'truncate-end' },
                  `Hard stops: ${selected.template.hardStops.join(', ')}`,
                )
              : null,
          )
        : null,
    ),
    goal?.rules
      ? h(Text, { color: THEME.textSecondary, wrap: 'truncate-end' }, `Rules: ${truncateText(goal.rules, Math.max(10, maxLineWidth - 7))}`)
      : h(Text, { color: THEME.textDim, wrap: 'truncate-end' }, 'Rules: (not set — press r to add orchestrator rules/context)'),
    h(Text, { color: THEME.textDim, wrap: 'truncate-end' }, 'j/k:select · Enter:pin/detach · r:rules · Esc:cancel'),
  );
}

const ENGINE_OPTIONS = listEngineIds();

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
  const loopChoices = useMemo(() => {
    const base = [{ id: null, label: '(none)' }];
    if (!db) return base;
    try {
      ensureLoopsSchema(db);
      const list = listLoopTemplates(db) ?? [];
      return [...base, ...list.map((t) => ({ id: t.id, label: `${t.name} (${t.steps.length} steps)` }))];
    } catch {
      return base;
    }
  }, [db]);
  const [loopId, setLoopId] = useState(null);
  const selectedLoop = loopChoices.find((c) => c.id === loopId) ?? loopChoices[0];
  const titleField = useTextField(width - 30, { singleLine: true });
  const messageField = useTextField(width - 8);
  const goalTitle = titleField.text;
  const message = messageField.text;
  const fields = isGoalSession
    ? ['engine', 'model', 'message']
    : type === 'goal'
      ? ['type', 'project', 'engine', 'model', 'loop', 'title', 'message']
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
      loopId: type === 'goal' ? selectedLoop.id : null,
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
      const nextEng = cycleOption(listEngineIds(models), engine, 1);
      setEngine(nextEng);
      setModel('(default)');
      return;
    }
    if (input === 'm') {
      focusField('model', false);
      setModel((prev) => cycleOption(modelChoices, prev, 1));
      return;
    }
    if (input === 'l' && !isGoalSession) {
      if (type !== 'goal') setType('goal');
      const goalFields = ['type', 'project', 'engine', 'model', 'loop', 'title', 'message'];
      setFieldIdx(goalFields.indexOf('loop'));
      setEditingField(null);
      const ids = loopChoices.map((c) => c.id);
      setLoopId((prev) => cycleOption(ids, prev, 1));
      return;
    }
    if (input === 'd' && !isGoalSession) {
      if (type !== 'goal') setType('goal');
      const goalFields = ['type', 'project', 'engine', 'model', 'loop', 'title', 'message'];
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
        const nextEng = cycleOption(listEngineIds(models), engine, key.leftArrow ? -1 : 1);
        setEngine(nextEng);
        setModel('(default)');
        return;
      }
    } else if (activeField === 'model') {
      if (key.leftArrow || key.rightArrow || input === ' ') {
        setModel((prev) => cycleOption(modelChoices, prev, key.leftArrow ? -1 : 1));
        return;
      }
    } else if (activeField === 'loop' && !isGoalSession && type === 'goal') {
      if (key.leftArrow || key.rightArrow || input === ' ') {
        const ids = loopChoices.map((c) => c.id);
        setLoopId((prev) => cycleOption(ids, prev, key.leftArrow ? -1 : 1));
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
        color: active ? THEME.activeText : THEME.text,
        backgroundColor: active ? THEME.activeFill : undefined,
        wrap: 'truncate-end',
      },
      h(Text, { color: active ? THEME.accent : THEME.textDim }, active ? '▎ ' : '  '),
      `[${hotkey}] ${label}: ◀ ${value} ▶`,
    );
  };

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      borderStyle: 'round',
      borderColor: THEME.accent,
      paddingX: SPACING.panelPaddingX,
      justifyContent: 'space-between',
    },
    h(
      Box,
      { flexDirection: 'column', gap: height < 20 ? 0 : SPACING.gap },
      h(
        Box,
        { gap: SPACING.gap },
        h(
          Text,
          { bold: true, color: THEME.accent },
          isGoalSession
            ? `New Session for Goal #${targetGoal.id}`
            : type === 'goal'
              ? 'New Goal + Chat'
              : 'New Chat',
        ),
        h(
          Text,
          { color: THEME.textDim, wrap: 'truncate-end' },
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
        !isGoalSession && type === 'goal' ? renderOptionRow('loop', 'l', 'Loop', selectedLoop.label) : null,
      ),
      !isGoalSession && type === 'goal'
        ? h(
            Box,
            {
              borderStyle: 'round',
              borderColor: editingField === 'title' ? THEME.accent : activeField === 'title' ? THEME.text : THEME.border,
              paddingX: SPACING.panelPaddingX,
            },
            h(
              Text,
              { wrap: 'truncate-end', color: editingField === 'title' || activeField === 'title' ? THEME.text : THEME.textDim },
              `[d] Title (optional): ${editingField === 'title' ? titleField.lines(true, 1)[0].slice(2) : truncateText(goalTitle, maxLine - 22)}`,
            ),
          )
        : null,
      h(
        Box,
        {
          flexDirection: 'column',
          borderStyle: 'round',
          borderColor: editingField === 'message' ? THEME.accent : activeField === 'message' ? THEME.text : THEME.border,
          paddingX: SPACING.panelPaddingX,
          height: msgBoxHeight,
          overflow: 'hidden',
        },
        visibleMsgLines.map((lineText, idx) =>
          h(
            Text,
            {
              key: `new-msg-${idx}`,
              wrap: 'truncate-end',
              color: editingField === 'message' || activeField === 'message' ? THEME.text : THEME.textMuted,
            },
            lineText,
          ),
        ),
      ),
      h(SuggestionList, {
        lines: completion.lines(width - 4, height - msgBoxHeight - (isGoalSession ? 9 : type === 'goal' ? 16 : 11)),
      }),
    ),
    h(
      Text,
      { color: THEME.textDim, wrap: 'truncate-end' },
      editingField
        ? 'Typing · Ctrl+V/Alt+V:paste · Shift+Enter/Ctrl+J:newline · Enter:send · Esc:hotkeys'
        : isGoalSession
          ? 'e:engine · m:model · i:prompt · Left/Right:option · Enter:launch · Esc:cancel'
          : 't:type · p:project · e:engine · m:model · l:loop · d:title · i:prompt · Enter:send · Esc:cancel',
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
  api = null,
  goals = [],
  sessions = [],
  models = null,
  refreshTick = 0,
  selectedIndex = 0,
  selectedSessionIndex = 0,
  activeSessionId = null,
  pinnedGoalIds = [],
  jumpGoalRequest = null,
  commandRequest = null,
  onCommandComplete = null,
  onActiveGoalChange = null,
  onCommand = null,
  isUnseen = null,
  onMarkSessionSeen = null,
  onTogglePin = null,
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
  const [loopPickerGoal, setLoopPickerGoal] = useState(null);
  const [loopTick, setLoopTick] = useState(0);
  const [doneWhenGoal, setDoneWhenGoal] = useState(null);
  const [rulesGoal, setRulesGoal] = useState(null);
  const [confirmClose, setConfirmClose] = useState(null);
  const selectedIdRef = useRef(null);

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

  const pinnedSet = useMemo(
    () => new Set((Array.isArray(pinnedGoalIds) ? pinnedGoalIds : []).map((id) => Number(id))),
    [pinnedGoalIds],
  );
  const pinnedGoals = useMemo(() => {
    const byId = new Map((goals ?? []).map((g) => [Number(g.id), g]));
    return (Array.isArray(pinnedGoalIds) ? pinnedGoalIds : [])
      .map((id) => byId.get(Number(id)))
      .filter((g) => g && !isClosed(g.status));
  }, [goals, pinnedGoalIds]);

  const isGrouped = activeProject === 'all' && groupByProject;
  const { rows: groupedRows, navGoals } = useMemo(
    () => (isGrouped ? groupGoalsByProject(filtered, pinnedGoalIds) : { rows: [], navGoals: filtered }),
    [filtered, isGrouped, pinnedGoalIds],
  );

  const flatGoals = useMemo(() => {
    if (isGrouped || pinnedSet.size === 0) return filtered;
    const pinOrder = new Map((Array.isArray(pinnedGoalIds) ? pinnedGoalIds : []).map((id, i) => [Number(id), i]));
    const pinned = filtered.filter((g) => pinOrder.has(Number(g.id)));
    pinned.sort((a, b) => pinOrder.get(Number(a.id)) - pinOrder.get(Number(b.id)));
    const rest = filtered.filter((g) => !pinOrder.has(Number(g.id)));
    return [...pinned, ...rest];
  }, [filtered, isGrouped, pinnedSet, pinnedGoalIds]);

  const displayGoals = isGrouped ? navGoals : flatGoals;
  // Pinning and activity re-sort the list, so the selection follows the goal rather than the row.
  const followedIdx = displayGoals.findIndex((g) => g.id === selectedIdRef.current);
  const clampedIdx =
    followedIdx >= 0 ? followedIdx : Math.max(0, Math.min(selectedIndex, displayGoals.length - 1));
  const currentGoal = displayGoals[clampedIdx] ?? null;
  selectedIdRef.current = currentGoal?.id ?? null;
  const selectGoal = (idx, goal) => {
    selectedIdRef.current = goal?.id ?? null;
    onSelect?.(idx, goal);
  };

  useEffect(() => {
    if (currentGoal && clampedIdx !== selectedIndex) onSelect?.(clampedIdx, currentGoal);
  }, [clampedIdx, selectedIndex, currentGoal?.id]);


  useEffect(() => {
    if (!jumpGoalRequest?.goalId) return;
    const targetId = Number(jumpGoalRequest.goalId);
    setListMode('goals');
    setNewComposeMode(null);
    setNewComposeGoal(null);
    setLoopPickerGoal(null);
    setDoneWhenGoal(null);
    setSection('overview');
    setFocusPane('left');
    let nextProject = activeProject;
    let nextStatus = statusFilter;
    let idx = displayGoals.findIndex((g) => Number(g.id) === targetId);
    if (idx < 0) {
      nextProject = 'all';
      nextStatus = 'active';
      setProjectFilter('all');
      setStatusFilter('active');
      const nextFiltered = filterGoals(goals, { project: nextProject, status: nextStatus });
      const nextList = groupByProject ? groupGoalsByProject(nextFiltered, pinnedGoalIds).navGoals : nextFiltered;
      idx = nextList.findIndex((g) => Number(g.id) === targetId);
      if (idx >= 0) selectGoal(idx, nextList[idx]);
    } else {
      selectGoal(idx, displayGoals[idx]);
    }
  }, [jumpGoalRequest?.seq]);

  const { rows: sessionRows, navOrder: sessionNavOrder } = useMemo(
    () => groupSessionsByProject(safeSessions),
    [safeSessions],
  );
  const clampedSessIdx =
    safeSessions.length > 0 ? Math.max(0, Math.min(selectedSessionIndex, safeSessions.length - 1)) : -1;
  const selectedSidebarSession = clampedSessIdx >= 0 ? safeSessions[clampedSessIdx] : null;

  const attachedLoops = useMemo(() => loadAttachedLoopMap(db), [db, refreshTick, loopTick]);

  const activeGoalDetails = useMemo(
    () =>
      currentGoal
        ? loadGoalDetails(db, currentGoal.id)
        : { notes: [], totalNotes: 0, gates: [], sessions: [], tasks: [], batchesCount: 0, goalLoop: null, loopTemplate: null },
    [db, currentGoal?.id, refreshTick, loopTick],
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
    onInputCapture?.(Boolean(newComposeMode) || Boolean(loopPickerGoal) || Boolean(doneWhenGoal) || Boolean(rulesGoal) || Boolean(confirmClose) || chatCapturing);
  }, [newComposeMode, loopPickerGoal, doneWhenGoal, rulesGoal, confirmClose, chatCapturing, onInputCapture]);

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

  // Tell the shell which goal is active so palette commands can be gated and
  // labelled against the same selection the list shows.
  useEffect(() => {
    onActiveGoalChange?.(currentGoal);
  }, [currentGoal?.id, onActiveGoalChange]);

  // The shell owns the Ctrl+K palette; goal-scoped commands run here because
  // only this view knows the live filter, selection, and pane focus.
  useEffect(() => {
    const requestId = typeof commandRequest === 'string' ? commandRequest : commandRequest?.id;
    if (!requestId) return;
    const seq = typeof commandRequest === 'object' ? commandRequest?.seq : null;
    const finish = () => {
      if (seq != null) onCommandComplete?.(seq);
    };
    const id = normalizeCommandId(requestId);
    const goal = currentGoal;
    onCommand?.(id, { goal, session: rightSession });

    if (id === 'focus-left') {
      setFocusPane('left');
      if (collapsed) setCollapsed(false);
      finish();
      return;
    }
    if (id === 'focus-right') {
      setFocusPane('right');
      if (collapsed) setCollapsed(false);
      finish();
      return;
    }

    if (!goal) {
      onStatus?.('No goal selected.');
      finish();
      return;
    }

    const overviewItems = buildOverviewItems(activeGoalDetails);
    const overviewPos =
      overviewItems.length === 0 ? 0 : Math.max(0, Math.min(overviewIdx, overviewItems.length - 1));
    const selectedOverview = overviewItems[overviewPos] ?? null;
    const targetSession =
      rightSession ??
      (selectedOverview?.type === 'session' ? selectedOverview.session : null) ??
      (activeGoalDetails.sessions ?? []).find((s) => s.status !== 'closed') ??
      (activeGoalDetails.sessions ?? [])[0] ??
      null;

    if (id === 'open') {
      onClearActiveSession?.();
      setSection('overview');
      setFocusPane('right');
    } else if (id === 'open-chat') {
      if (targetSession) onAction?.('open-session', targetSession);
      else onAction?.('open', goal);
    } else if (id === 'launch-session') {
      onClearActiveSession?.();
      setNewComposeGoal(goal);
      setNewComposeMode('goal-session');
      setFocusPane('right');
    } else if (id === 'attach-loop') {
      onClearActiveSession?.();
      setLoopPickerGoal(goal);
      setFocusPane('right');
    } else if (id === 'toggle-autopilot') {
      onAction?.('toggle-autopilot', goal);
    } else if (id === 'pause') {
      onAction?.('pause', goal);
    } else if (id === 'resume') {
      onAction?.('resume', goal);
    } else if (id === 'done') {
      onAction?.('done', goal);
    } else if (id === 'drop') {
      onAction?.('drop', goal);
    } else if (id === 'dismiss-session') {
      if (targetSession) {
        onAction?.('dismiss-session', targetSession);
      } else if (activeGoalDetails.pending?.id != null) {
        onAction?.('dismiss-pending', { ...goal, pendingId: activeGoalDetails.pending.id });
      } else {
        onStatus?.('Nothing to dismiss.');
      }
    }
    finish();
  }, [commandRequest?.seq]);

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

      if (confirmClose) {
        if (input === 'y') onAction?.(confirmClose.action, confirmClose.goal);
        setConfirmClose(null);
        return;
      }
      if (input === 'w' && !rightSession && currentGoal && onOpenBatchPlan) {
        const [plan] = listBatchPlans(db, { goalId: currentGoal.id });
        if (plan) onOpenBatchPlan(plan.sessionId);
        else onStatus?.(`Goal #${currentGoal.id} has no batch plan waiting.`);
        return;
      }
      const onGoal = focusPane === 'right' ? !rightSession && section !== 'batches' : listMode === 'goals';
      if (onGoal && currentGoal && !isClosed(currentGoal.status)) {
        if (activeGoalDetails.blockedReason) {
          const { pending } = activeGoalDetails;
          const target = { ...currentGoal, pendingId: pending?.id };
          if (input === 'u') {
            onAction?.('resume', target);
            return;
          }
          if (input === 'y' && pending && pending.kind !== 'done') {
            onAction?.('run-pending', target);
            return;
          }
          if (input === 'X' && pending) {
            onAction?.('dismiss-pending', target);
            return;
          }
        } else if (input === 'u') {
          onAction?.('pause', currentGoal);
          return;
        }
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
            setConfirmClose({ action: 'done', goal: currentGoal });
          } else if (input === 'x' && currentGoal && !isClosed(currentGoal.status)) {
            setConfirmClose({ action: 'drop', goal: currentGoal });
          } else if (input === 'r' && currentGoal && isClosed(currentGoal.status) && canReopen(currentGoal)) {
            onAction?.('reopen', currentGoal);
          } else if (input === 'a' && currentGoal) {
            onAction?.('toggle-autopilot', currentGoal);
          } else if (input === 'P' && currentGoal && !isClosed(currentGoal.status)) {
            onTogglePin?.(currentGoal);
          } else if (input === 'e' && currentGoal && !isClosed(currentGoal.status)) {
            onClearActiveSession?.();
            setDoneWhenGoal(currentGoal);
          } else if (input === 'R' && currentGoal && !isClosed(currentGoal.status)) {
            onClearActiveSession?.();
            setRulesGoal(currentGoal);
            setFocusPane('right');
          } else if (input === 'p' && currentGoal && !isClosed(currentGoal.status)) {
            onAction?.('pause', currentGoal);
          } else if (input === 'L' && currentGoal) {
            onClearActiveSession?.();
            setLoopPickerGoal(currentGoal);
            setFocusPane('right');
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
          selectGoal(next, displayGoals[next] ?? null);
        }
      } else if (key.upArrow || input === 'k') {
        if (displayGoals.length > 0) {
          const prev = Math.max(0, clampedIdx - 1);
          onClearActiveSession?.();
          selectGoal(prev, displayGoals[prev] ?? null);
        }
      } else if (input === 'p') {
        const nextIdx = (projectOptions.indexOf(activeProject) + 1) % projectOptions.length;
        const nextProject = projectOptions[nextIdx];
        setProjectFilter(nextProject);
        const nextFiltered = filterGoals(goals, { project: nextProject, status: statusFilter });
        const nextList = nextProject === 'all' && groupByProject ? groupGoalsByProject(nextFiltered, pinnedGoalIds).navGoals : nextFiltered;
        selectGoal(0, nextList[0] ?? null);
      } else if (input === 's') {
        const nextIdx = (STATUS_FILTERS.indexOf(statusFilter) + 1) % STATUS_FILTERS.length;
        const nextStatus = STATUS_FILTERS[nextIdx];
        setStatusFilter(nextStatus);
        const nextFiltered = filterGoals(goals, { project: activeProject, status: nextStatus });
        const nextList = isGrouped ? groupGoalsByProject(nextFiltered, pinnedGoalIds).navGoals : nextFiltered;
        selectGoal(0, nextList[0] ?? null);
      } else if (input === 'g' && activeProject === 'all') {
        setGroupByProject((prev) => !prev);
      } else if (input === 'c') {
        setProjectFilter('all');
        setStatusFilter('active');
        const nextFiltered = filterGoals(goals, { project: 'all', status: 'active' });
        const nextList = groupByProject ? groupGoalsByProject(nextFiltered, pinnedGoalIds).navGoals : nextFiltered;
        selectGoal(0, nextList[0] ?? null);
      } else if (input === 'v') {
        setSection((prev) => DRILLDOWN_SECTIONS[(DRILLDOWN_SECTIONS.indexOf(prev) + 1) % DRILLDOWN_SECTIONS.length]);
      } else if (key.return && currentGoal) {
        onAction?.('open', currentGoal);
      } else if (input === 'd' && currentGoal && !isClosed(currentGoal.status)) {
        setConfirmClose({ action: 'done', goal: currentGoal });
      } else if (input === 'x' && currentGoal && !isClosed(currentGoal.status)) {
        setConfirmClose({ action: 'drop', goal: currentGoal });
      } else if (input === 'r' && currentGoal && isClosed(currentGoal.status) && canReopen(currentGoal)) {
        onAction?.('reopen', currentGoal);
      } else if (input === 'a' && currentGoal) {
        onAction?.('toggle-autopilot', currentGoal);
      } else if (input === 'P' && currentGoal && !isClosed(currentGoal.status)) {
        onTogglePin?.(currentGoal);
      } else if (input === 'e' && currentGoal && !isClosed(currentGoal.status)) {
        onClearActiveSession?.();
        setDoneWhenGoal(currentGoal);
        setFocusPane('right');
      } else if (input === 'R' && currentGoal && !isClosed(currentGoal.status)) {
        onClearActiveSession?.();
        setRulesGoal(currentGoal);
        setFocusPane('right');
      } else if (input === 'L' && currentGoal) {
        onClearActiveSession?.();
        setLoopPickerGoal(currentGoal);
        setFocusPane('right');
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
    { isActive: !chatCapturing && !newComposeMode && !loopPickerGoal && !doneWhenGoal && !rulesGoal },
  );

  const remainingHeight = Math.max(12, height - 3);
  // With nothing pinned, say how to pin: the feature is otherwise invisible.
  const showPinHint = !confirmClose && pinnedGoals.length === 0 && Boolean(currentGoal) && remainingHeight >= 20;
  const upperHeight = Math.max(8, remainingHeight - (showPinHint || confirmClose ? 1 : 0));
  const leftWidth = collapsed ? 0 : Math.max(26, Math.floor(width * 0.3));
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
    confirmClose
      ? h(
          Text,
          { bold: true, color: THEME.warning, wrap: 'truncate-end' },
          ` ${confirmClose.action === 'done' ? 'Mark' : 'Drop'} goal #${confirmClose.goal.id}${confirmClose.action === 'done' ? ' done' : ''}? y to confirm, any other key cancels`,
        )
      : null,
    showPinHint
        ? h(
            Text,
            { color: THEME.accent, wrap: 'truncate-end' },
            ' ★ MAIN is empty: select your main goal and press Shift+P',
          )
        : null,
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
              pinnedSet,
              attachedLoops,
              width: leftWidth,
              height: upperHeight,
            })
        : null,
      doneWhenGoal
        ? h(DoneWhenPane, {
            goal: doneWhenGoal,
            onSave: (text) => {
              setDoneWhenGoal(null);
              setFocusPane('left');
              if (collapsed) setCollapsed(false);
              onAction?.('set-done-when', { ...doneWhenGoal, doneWhen: text });
            },
            onCancel: () => {
              setDoneWhenGoal(null);
              setFocusPane('left');
              if (collapsed) setCollapsed(false);
            },
            width: rightWidth,
            height: upperHeight,
          })
        : rulesGoal
        ? h(RulesPane, {
            goal: rulesGoal,
            onSave: (text) => {
              setRulesGoal(null);
              setFocusPane('left');
              if (collapsed) setCollapsed(false);
              onAction?.('set-rules', { ...rulesGoal, rules: text });
            },
            onCancel: () => {
              setRulesGoal(null);
              setFocusPane('left');
              if (collapsed) setCollapsed(false);
            },
            width: rightWidth,
            height: upperHeight,
          })
        : loopPickerGoal
        ? h(LoopPickerPane, {
            db,
            goal: loopPickerGoal,
            currentLoop: activeGoalDetails.goalLoop,
            onStatus,
            onEditRules: () => {
              const target = loopPickerGoal;
              setLoopPickerGoal(null);
              setRulesGoal(target);
              setFocusPane('right');
            },
            onDone: () => {
              setLoopPickerGoal(null);
              setLoopTick((t) => t + 1);
              onAction?.('loop-changed', loopPickerGoal);
            },
            onCancel: () => {
              setLoopPickerGoal(null);
            },
            width: rightWidth,
            height: upperHeight,
          })
        : newComposeMode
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
              height: upperHeight,
            })
          : h(GoalDrillDown, {
              db,
              workspace,
              goal: currentGoal,
              details: activeGoalDetails,
              section,
              isFocused: focusPane === 'right',
              isPinned: Boolean(currentGoal && pinnedSet.has(Number(currentGoal.id))),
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
              height: upperHeight,
            }),
    ),
  );
}
