/**
 * The cockpit's Sessions list: category → project → session, with collapsible projects,
 * a text filter, hidden empty projects and a scrolling viewport. Pure.
 */

import { clipVisible, fitRow, highlightRow, visLen } from './style.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  reverse: '\x1b[7m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  magenta: '\x1b[35m',
};

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export function spinnerChar(frame = 0) {
  const n = Number.isFinite(frame) ? Math.trunc(frame) : 0;
  const idx = ((n % SPINNER_FRAMES.length) + SPINNER_FRAMES.length) % SPINNER_FRAMES.length;
  return SPINNER_FRAMES[idx];
}

function getActivity(activity, id) {
  if (!activity || !id) return null;
  if (typeof activity.get === 'function') return activity.get(id) ?? null;
  return activity[id] ?? null;
}

export function formatActivityLine(activity, sessionId, { indent = '    ', width = null } = {}) {
  const act = getActivity(activity, sessionId);
  if (!act || typeof act !== 'object') return null;
  const step = String(act.activeStep ?? act.step ?? '').trim().replace(/\s+/g, ' ');
  const filesCount = Array.isArray(act.files)
    ? act.files.length
    : typeof act.files?.size === 'number'
      ? act.files.size
      : Number.isFinite(Number(act.files))
        ? Number(act.files)
        : Number.isFinite(Number(act.filesCount))
          ? Number(act.filesCount)
          : 0;
  const filesText = filesCount > 0 ? `+${filesCount} ${filesCount === 1 ? 'file' : 'files'}` : '';
  const parts = [step, filesText].filter(Boolean);
  if (parts.length === 0) return null;
  const raw = `${indent}↳ ${parts.join(' · ')}`;
  if (Number.isFinite(width) && width > 0) {
    const chars = Array.from(raw);
    const clipped = chars.length > width
      ? (width <= 1 ? chars.slice(0, width).join('') : `${chars.slice(0, width - 1).join('')}…`)
      : raw;
    return `${ANSI.dim}${clipped}${ANSI.reset}`;
  }
  return `${ANSI.dim}${raw}${ANSI.reset}`;
}

/**
 * The first message sent to a session, cleaned up for a one-line preview: whitespace collapsed,
 * a leading "goal:" dropped and attached image paths shortened to "[image]".
 */
export function promptPreview(text) {
  return String(text ?? '')
    .replace(/\[image:[^\]]*\]/gi, '[image]')
    .replace(/^\s*goal:\s*/i, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

/**
 * What a session row shows: its short title, else the start of the first message sent to it
 * (sessions started inside a goal inherit the goal's title, so the message is what tells them apart),
 * else its title.
 */
export function sessionLabel(s) {
  return s?.shortTitle || promptPreview(s?.firstPrompt) || String(s?.title || s?.id || '');
}

export const GENERAL = 'General';
export const GOAL_FILTERS = ['all', 'goals', 'no-goal'];

export function nextGoalFilter(current) {
  const idx = GOAL_FILTERS.indexOf(current);
  return GOAL_FILTERS[(idx + 1) % GOAL_FILTERS.length];
}

export function matchesGoalFilter(session, goalFilter = 'all') {
  if (goalFilter === 'goals') return session?.goalId != null;
  if (goalFilter === 'no-goal') return session?.goalId == null;
  return true;
}

export function projectKey(category, project) {
  return `${category}\u0000${project}`.toLowerCase();
}

function haystack(category, project, s) {
  const goalTag = s.goalId != null ? `#${s.goalId} goal` : 'nogoal no-goal loose';
  return [category, project, s.title, s.shortTitle, s.firstPrompt, s.engine, s.status, goalTag, s.id]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

/** Every filter word must appear somewhere in the row (category, project, title, engine, status, #goal, id). */
export function matchesFilter(filter, category, project, session) {
  const words = String(filter ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = haystack(category, project, session);
  return words.every((w) => hay.includes(w));
}

/**
 * Lays the tree out as display rows plus the selectable items they point at.
 * Items are sessions of expanded projects and the header of each collapsed project
 * (so a collapsed project can be selected and expanded again).
 * With no filter, no collapsed projects and showEmpty, items are exactly the sessions in tree order.
 */
export function buildSessionList(
  tree,
  {
    filter = '',
    goalFilter = 'all',
    groupByGoal = false,
    collapsed = new Set(),
    showEmpty = false,
    expandedGoals = new Set(),
    goals = null,
    isUnseen = null,
  } = {},
) {
  const rows = [];
  const items = [];
  let hiddenEmpty = 0;
  const textFiltering = String(filter ?? '').trim().length > 0;
  const filtering = textFiltering || goalFilter !== 'all';

  for (const cat of tree ?? []) {
    const catRows = [];
    for (const proj of cat.projects ?? []) {
      const all = proj.sessions ?? [];
      const sessions = filtering
        ? all.filter((s) => matchesGoalFilter(s, goalFilter) && matchesFilter(filter, cat.category, proj.name, s))
        : all;
      if (filtering && sessions.length === 0) continue;
      if (!filtering && all.length === 0 && !showEmpty) {
        hiddenEmpty += 1;
        continue;
      }
      const key = projectKey(cat.category, proj.name);
      const isCollapsed = !filtering && collapsed.has(key) && sessions.length > 0;
      const running = sessions.filter((s) => s.status === 'running').length;
      const unseen = isUnseen ? sessions.filter((s) => isUnseen(s)).length : 0;
      const header = { kind: 'project', category: cat.category, project: proj.name, archived: Boolean(proj.archived), count: sessions.length, running, unseen, collapsed: isCollapsed, key };
      if (isCollapsed) {
        header.item = items.length;
        items.push({ type: 'project', category: cat.category, project: proj.name, key });
      }
      catRows.push(header);
      if (isCollapsed) continue;
      if (sessions.length === 0) {
        catRows.push({ kind: 'empty' });
        continue;
      }
      const hiddenByGoal = textFiltering ? new Map() : foldGoals(sessions, key, expandedGoals, isUnseen);
      if (groupByGoal) {
        const byGoal = new Map();
        const noGoal = [];
        for (const s of sessions) {
          if (s.goalId == null) {
            noGoal.push(s);
          } else {
            if (!byGoal.has(s.goalId)) byGoal.set(s.goalId, []);
            byGoal.get(s.goalId).push(s);
          }
        }
        for (const [goalId, groupSessions] of byGoal) {
          const goalKey = `${key}\u0000#${goalId}`;
          const goalRunning = groupSessions.filter((s) => s.status === 'running').length;
          catRows.push({
            kind: 'goal',
            goalId,
            title: goals?.get?.(goalId) ?? '',
            count: groupSessions.length,
            running: goalRunning,
            item: items.length,
          });
          items.push({ type: 'goal', category: cat.category, project: proj.name, goalId, goalKey, key });
          const fold = hiddenByGoal.get(goalId);
          let moreShown = false;
          for (const s of groupSessions) {
            if (fold?.hidden.has(s.id)) {
              if (!moreShown) {
                moreShown = true;
                catRows.push({ kind: 'more', goalId, count: fold.hidden.size, title: goals?.get?.(goalId) ?? '', item: items.length });
                items.push({ type: 'more', category: cat.category, project: proj.name, goalId, goalKey, key });
              }
              continue;
            }
            catRows.push({ kind: 'session', session: s, grouped: true, item: items.length });
            items.push({ type: 'session', category: cat.category, project: proj.name, session: s, key, goalKey });
          }
        }
        if (noGoal.length > 0) {
          catRows.push({ kind: 'nogoal', count: noGoal.length });
          for (const s of noGoal) {
            catRows.push({ kind: 'session', session: s, grouped: true, item: items.length });
            items.push({ type: 'session', category: cat.category, project: proj.name, session: s, key, goalKey: null });
          }
        }
        continue;
      }

      const moreShown = new Set();
      for (const s of sessions) {
        const fold = s.goalId != null ? hiddenByGoal.get(s.goalId) : null;
        if (fold?.hidden.has(s.id)) {
          if (!moreShown.has(s.goalId)) {
            moreShown.add(s.goalId);
            const goalKey = `${key}\u0000#${s.goalId}`;
            catRows.push({ kind: 'more', goalId: s.goalId, count: fold.hidden.size, title: goals?.get?.(s.goalId) ?? '', item: items.length });
            items.push({ type: 'more', category: cat.category, project: proj.name, goalId: s.goalId, goalKey, key });
          }
          continue;
        }
        catRows.push({ kind: 'session', session: s, item: items.length });
        items.push({ type: 'session', category: cat.category, project: proj.name, session: s, key, goalKey: s.goalId != null ? `${key}\u0000#${s.goalId}` : null });
      }
    }
    if (catRows.length > 0) {
      rows.push({ kind: 'category', category: cat.category });
      rows.push(...catRows);
    }
  }
  return { rows, items, hiddenEmpty };
}

/** A goal with more chats than this in one project folds the older idle ones into a "⋯ N more" row. */
export const GOAL_FOLD_AT = 3;
const GOAL_KEEP = 2;

/**
 * For each goal in a project's (newest-first) session list, the ids to hide:
 * everything but running chats, chats finished since the user last opened them and the newest
 * GOAL_KEEP, unless the goal is expanded.
 */
function foldGoals(sessions, projKey, expandedGoals, isUnseen = null) {
  const byGoal = new Map();
  for (const s of sessions) {
    if (s.goalId == null) continue;
    if (!byGoal.has(s.goalId)) byGoal.set(s.goalId, []);
    byGoal.get(s.goalId).push(s);
  }
  const out = new Map();
  for (const [goalId, list] of byGoal) {
    if (list.length <= GOAL_FOLD_AT || expandedGoals.has(`${projKey}\u0000#${goalId}`)) continue;
    const hidden = new Set();
    let kept = 0;
    for (const s of list) {
      if (s.status === 'running' || isUnseen?.(s)) continue;
      if (kept < GOAL_KEEP) {
        kept += 1;
        continue;
      }
      hidden.add(s.id);
    }
    if (hidden.size > 1) out.set(goalId, { hidden });
  }
  return out;
}

/** Short relative age ("now", "5m", "3h", "2d") of an ISO timestamp. */
export function age(iso, now = Date.now()) {
  const t = Date.parse(iso ?? '');
  if (!Number.isFinite(t)) return '';
  const mins = Math.max(0, Math.round((now - t) / 60000));
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function rowLines(row, cursor, { now, badgeForSession = null, activity = null, frame = 0, width = null, isUnseen = null } = {}) {
  if (row.kind === 'category') return [fitRow(`${ANSI.bold}${ANSI.cyan}${row.category}${ANSI.reset}`, width)];
  if (row.kind === 'empty') return [`    ${ANSI.dim}(no open sessions)${ANSI.reset}`];
  if (row.kind === 'nogoal') return [`    ${ANSI.dim}◇ No goal (${row.count})${ANSI.reset}`];
  if (row.kind === 'goal') {
    const selected = row.item === cursor;
    const marker = selected ? '>' : ' ';
    const title = row.title ? ` ${row.title.length > 50 ? `${row.title.slice(0, 49)}…` : row.title}` : '';
    const run = row.running ? ` ${ANSI.cyan}${row.running} running${ANSI.reset}` : '';
    const text = `  ${marker} ${ANSI.magenta}◈ #${row.goalId}${ANSI.reset}${title} ${ANSI.dim}(${row.count})${ANSI.reset}${run}`;
    return [selected ? highlightRow(text, width) : fitRow(text, width)];
  }
  if (row.kind === 'more') {
    const title = row.title ? ` ${row.title.length > 50 ? `${row.title.slice(0, 49)}…` : row.title}` : '';
    const text = `  ${row.item === cursor ? '>' : ' '} ${ANSI.dim}⋯ ${row.count} more in${ANSI.reset} ${ANSI.magenta}#${row.goalId}${ANSI.reset}${ANSI.dim}${title} (Enter shows them)${ANSI.reset}`;
    return [row.item === cursor ? highlightRow(text, width) : fitRow(text, width)];
  }
  if (row.kind === 'project') {
    const archived = row.archived ? ` ${ANSI.dim}(archived)${ANSI.reset}` : '';
    if (row.collapsed) {
      const run = row.running ? ` ${ANSI.green}${row.running} running${ANSI.reset}` : '';
      const fresh = row.unseen ? ` ${ANSI.bold}${ANSI.green}${row.unseen} new${ANSI.reset}` : '';
      const text = `  ▸ ${ANSI.bold}${row.project}${ANSI.reset}${archived} ${ANSI.dim}(${row.count})${ANSI.reset}${run}${fresh}`;
      return [row.item === cursor ? highlightRow(text, width) : fitRow(text, width)];
    }
    return [fitRow(`  ${ANSI.bold}${row.project}${ANSI.reset}${archived}`, width)];
  }
  const s = row.session;
  const selected = row.item === cursor;
  const marker = selected ? '>' : ' ';
  const unseen = Boolean(isUnseen?.(s));
  const bullet =
    s.status === 'running'
      ? `${ANSI.cyan}${spinnerChar(frame)}${ANSI.reset}`
      : unseen
        ? `${ANSI.bold}${ANSI.green}●${ANSI.reset}`
        : s.status === 'closed'
          ? `${ANSI.dim}✕${ANSI.reset}`
          : `${ANSI.dim}○${ANSI.reset}`;
  const rawLabel = sessionLabel(s).trim().split(/\s+/).filter(Boolean).join(' ');
  const when = now && s.updatedAt ? ` · ${age(s.updatedAt, now)}` : '';
  // Running and idle are told apart by the bullet; only unusual states are spelled out.
  const status = QUIET_STATUS.has(s.status) ? '' : ` (${s.status})`;
  const indent = row.grouped ? '    ' : '  ';
  let head;
  let tail;
  if (badgeForSession) {
    const rawBadge = badgeForSession(s);
    const badge = rawBadge ? ` ${rawBadge}` : '';
    // Rows grouped under their goal's header don't repeat the goal.
    const goalTag = s.goalId != null && !row.grouped ? ` ${ANSI.cyan}goal:#${s.goalId}${ANSI.reset}` : '';
    head = `${indent}${marker} ${bullet}${badge} `;
    tail = ` ${ANSI.dim}[${s.engine}]${status}${when}${ANSI.reset}${goalTag}`;
  } else {
    const goal = s.goalId != null ? ` ${ANSI.magenta}#${s.goalId}${ANSI.reset}` : '';
    const noGoal = s.goalId == null ? ' · no goal' : '';
    head = `${indent}${marker} ${bullet} `;
    tail = `${goal} ${ANSI.dim}[${s.engine}]${status}${when}${noGoal}${ANSI.reset}`;
  }
  // Long titles are shortened (not the engine/age/goal after them), so every row stays on one line.
  const room = Number.isFinite(width) && width > 0 ? Math.max(12, width - 1 - visLen(head) - visLen(tail)) : null;
  const shown = room ? clipVisible(rawLabel, room) : rawLabel;
  const label = unseen ? `${ANSI.bold}${ANSI.green}${shown}${ANSI.reset}` : shown;
  const text = `${head}${label}${tail}`;
  const mainLine = selected ? highlightRow(text, width) : fitRow(text, width);
  if (s.status === 'running') {
    const sub = formatActivityLine(activity, s.id, { indent: `${indent}  `, width });
    if (sub) return [mainLine, sub];
  }
  return [mainLine];
}

const QUIET_STATUS = new Set(['running', 'idle']);

/**
 * Renders the list body. With `height`, only a window around the cursor is shown,
 * with "↑ N more" / "↓ N more" markers. Returns an array of lines.
 */
export function renderSessionList(
  list,
  { cursor = 0, height = null, width = null, now = null, badgeForSession = null, activity = null, frame = 0, isUnseen = null } = {},
) {
  const lines = [];
  const rowLineIndex = new Array(list.rows.length);
  for (let i = 0; i < list.rows.length; i += 1) {
    rowLineIndex[i] = lines.length;
    lines.push(...rowLines(list.rows[i], cursor, { now, badgeForSession, activity, frame, width, isUnseen }));
  }
  if (!height || lines.length <= height) return lines;

  const body = Math.max(3, height);
  const cursorRow = list.rows.findIndex((r) => r.item === cursor);
  let cursorLine = cursorRow >= 0 ? rowLineIndex[cursorRow] : 0;
  // Pull the cursor's category and project header into view when they fit.
  let anchor = cursorLine;
  if (cursorRow >= 0) {
    for (let i = cursorRow; i >= 0 && cursorLine - rowLineIndex[i] < Math.floor(body / 2); i -= 1) {
      if (list.rows[i].kind === 'category') {
        anchor = rowLineIndex[i];
        break;
      }
    }
  }
  const inner = body - 2; // room for the two "more" markers
  let start = Math.max(0, Math.min(anchor, cursorLine - inner + 1));
  start = Math.min(start, Math.max(0, lines.length - inner));
  const end = Math.min(lines.length, start + inner);
  const above = start;
  const below = lines.length - end;
  return [
    above > 0 ? `${ANSI.dim}  ↑ ${above} more${ANSI.reset}` : '',
    ...lines.slice(start, end),
    below > 0 ? `${ANSI.dim}  ↓ ${below} more${ANSI.reset}` : '',
  ];
}

/** Index of the first item in the next (dir=1) or previous (dir=-1) project, wrapping. */
export function jumpProject(items, cursor, dir) {
  if (items.length === 0) return -1;
  const cur = items[cursor]?.key;
  if (dir > 0) {
    for (let i = cursor + 1; i < items.length; i += 1) if (items[i].key !== cur) return i;
    return 0;
  }
  // Go to the start of the current project first, then to the start of the previous one.
  let i = cursor;
  while (i > 0 && items[i - 1].key === cur) i -= 1;
  if (i !== cursor) return i;
  if (i === 0) {
    let j = items.length - 1;
    while (j > 0 && items[j - 1].key === items[items.length - 1].key) j -= 1;
    return j;
  }
  const prev = items[i - 1].key;
  let j = i - 1;
  while (j > 0 && items[j - 1].key === prev) j -= 1;
  return j;
}
