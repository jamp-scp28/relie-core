import nodeFs from 'node:fs';
import readline from 'node:readline';
import { modelSettingKey } from '../infra/api.mjs';
import { summarizeBatch } from '../domain/batches.mjs';
import { normalizeStopKeys } from '../domain/coordinator.mjs';
import { getBatch, listBatches } from '../infra/db/batches.mjs';
import { listProposals } from '../infra/db/board.mjs';
import { getDataVersion } from '../infra/db/mod.mjs';
import { buildSettingsItems, writeProviderSecrets, writeWorkspaceSettings } from '../infra/settings.mjs';
import { connectApi } from '../infra/standalone-api.mjs';
import {
  addNote,
  getGoal,
  goalNotes,
  lastGoalDefaults,
  listGoalClaims,
  listGoalGates,
  listGoals,
  reopenGoal,
  setGoalStatus,
  updateGoal,
} from '../infra/db/goals.mjs';
import {
  deleteProject as deleteProjectDb,
  listProjectMeta,
  listProjects,
  projectTree,
  renameProject as renameProjectDb,
  setProjectMeta,
  tagProjectItem,
  untagProjectItem,
  unfiledSessions,
} from '../infra/db/projects.mjs';
import {
  addNote as addNoteDb,
  deleteNote as deleteNoteDb,
  listNotes as listNotesDb,
  updateNote as updateNoteDb,
} from '../infra/db/notes.mjs';
import {
  addTask as addTaskDb,
  deleteTask as deleteTaskDb,
  listTasks as listTasksDb,
  updateTask as updateTaskDb,
} from '../infra/db/tasks.mjs';
import {
  attachGoalLoop,
  detachGoalLoop,
  ensureLoopsSchema,
  getGoalLoop,
  getLoopTemplate,
  listLoopTemplates,
  updateGoalLoopState,
} from '../infra/db/loops.mjs';
import { getSession, getTurns, listGoalSessions, mapSession, setStatus, SESSION_COLS } from '../infra/db/sessions.mjs';
import { runChat } from './chat.mjs';
import { composeKey, extractDraft, newComposer, renderComposer } from './compose.mjs';
import { editorCommand, runEditor } from './editor.mjs';
import { createHistoryStore, defaultHistoryPath } from './history.mjs';
import { buildInbox, inboxSummary, nextInboxItem } from './inbox.mjs';
import { buildSources, decodeExtendedKey, isEscapeKey, KEYPRESS_OPTS, RESET_KEY_MODES } from './input.mjs';
import { buildPaletteItems, paletteKey, paletteState, renderPalette } from './palette.mjs';
import {
  createPasteCollector,
  DISABLE_BRACKETED_PASTE,
  ENABLE_BRACKETED_PASTE,
  handleClipboardPaste,
  handlePastedText,
  isPasteShortcut,
} from './paste.mjs';
import { resumeCommand, runResume } from './resume.mjs';
import { createSeenStore } from './seen.mjs';
import { createNotifier } from './notify.mjs';
import { createScreen } from './term/screen.mjs';
import { approvalsKey, renderApprovalsView, triageBadge } from './views/approvals.mjs';
import { batchDraftKey, batchLaunchRequest, batchViewKey, renderBatchDraft, renderBatchView } from './views/batch.mjs';
import { openBatchDraft, readSourcePlan, withPlan } from './batch-draft.mjs';
import { configViewKey, renderConfigView } from './views/config.mjs';
import { explorerKey, explorerState, renderExplorer } from './views/explorer.mjs';
import { activeGoals, goalsKey, renderGoalsView } from './views/goals.mjs';
import { goalViewKey, isPushGate, renderGoalView, visibleGoalSessions } from './views/goal.mjs';
import { GENERAL, buildSessionList, jumpProject, nextGoalFilter, renderSessionList } from './views/sessions.mjs';
import { renderTranscript, transcriptKey } from './views/transcript.mjs';
import { openChatWindow, openInNewWindow } from './windows.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  reverse: '\x1b[7m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
};

export const NO_PROJECT = '(no project)';

/** Flattens a projectTree into an ordered list of selectable session entries. */
export function flattenSessions(tree) {
  const items = [];
  for (const cat of tree ?? []) {
    for (const proj of cat.projects ?? []) {
      for (const session of proj.sessions ?? []) {
        items.push({
          category: cat.category,
          project: proj.name,
          session,
        });
      }
    }
  }
  return items;
}

const itemId = (it) =>
  it?.type === 'project'
    ? `p:${it.key}`
    : it?.type === 'goal'
      ? `g:${it.goalKey}`
      : it?.type === 'more'
        ? `m:${it.goalKey}`
        : `s:${it?.session?.id}`;

function keepCursorById(prevItems, prevCursor, nextItems, getId) {
  if (nextItems.length === 0) return -1;
  if (prevCursor >= 0 && prevCursor < prevItems.length) {
    const selectedId = getId(prevItems[prevCursor]);
    const idx = nextItems.findIndex((item) => getId(item) === selectedId);
    if (idx !== -1) return idx;
    return Math.min(prevCursor, nextItems.length - 1);
  }
  return 0;
}

/** projectTree plus a "General" group for sessions not filed under any project. */
export function cockpitTree(db, { includeClosed = false } = {}) {
  const tree = projectTree(db, { includeClosed });
  const unfiled = unfiledSessions(db, { includeClosed });
  if (unfiled.length > 0) {
    tree.push({ category: GENERAL, projects: [{ name: NO_PROJECT, archived: false, sessions: unfiled }] });
  }
  return tree;
}

const DEFAULT_VIEW = {
  showClosed: false,
  showEmpty: false,
  goalFilter: 'all',
  groupByGoal: true,
  collapsed: new Set(),
  expandedGoals: new Set(),
  filter: '',
};

function goalTitles(db) {
  return new Map(safe(() => listGoals(db), []).map((g) => [g.id, g.title]));
}

function readSessionsState(db, view = DEFAULT_VIEW, prevItems = [], prevCursor = -1, isUnseen = null) {
  const tree = cockpitTree(db, { includeClosed: view.showClosed });
  const list = buildSessionList(tree, { ...view, goals: goalTitles(db), isUnseen });
  const cursor = keepCursorById(prevItems, prevCursor, list.items, itemId);
  return { tree, list, items: list.items, cursor };
}

/** Normalizes a tab name; Goals is the default ('board' is its old name). */
function normalizeTab(tab) {
  if (tab === 'sessions') return 'sessions';
  if (tab === 'config') return 'config';
  if (tab === 'files') return 'files';
  return 'goals';
}

function readFilesRoots(db, workspace) {
  const roots = [];
  const seen = new Set();
  const addRoot = (root) => {
    const p = typeof root === 'string' ? root : root?.path;
    if (!p) return;
    const key = String(p).replace(/[\\/]+$/, '').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(root);
  };
  if (workspace) addRoot(workspace);
  const linkRows = safe(() => db.prepare('SELECT name, path FROM links ORDER BY name COLLATE NOCASE').all(), []);
  for (const r of linkRows) {
    if (r?.path) addRoot({ path: r.path, name: r.name });
  }
  return roots;
}

function sameRoots(a = [], b = []) {
  if (a.length !== b.length) return false;
  return a.every((r, i) => {
    const ap = typeof r === 'string' ? r : r?.path;
    const bp = typeof b[i] === 'string' ? b[i] : b[i]?.path;
    const an = typeof r === 'string' ? '' : (r?.name ?? '');
    const bn = typeof b[i] === 'string' ? '' : (b[i]?.name ?? '');
    return ap === bp && an === bn;
  });
}

function readConfigState(db, prev = null, workspace = null) {
  const section = prev?.section ?? 'links';
  const linkRows = safe(() => db.prepare('SELECT name, path FROM links ORDER BY name COLLATE NOCASE').all(), []);
  const itemRows = safe(() => db.prepare("SELECT ref, project FROM project_items WHERE kind = 'link'").all(), []);
  const linkProjects = new Map(itemRows.map((r) => [String(r.ref).toLowerCase(), r.project]));
  const links = linkRows.map((r) => {
    const project = linkProjects.get(String(r.name).toLowerCase()) ?? null;
    return { name: r.name, path: r.path, project, mapped: Boolean(project) };
  });
  const projects = safe(() => listProjectMeta(db), []);
  const notes = safe(() => listNotesDb(db), []);
  const tasks = safe(() => listTasksDb(db, { includeArchived: false, includeDone: true }), []);
  const reminders = tasks.map((t) => ({
    ...t,
    schedule: [t.due, t.dueTime].filter(Boolean).join(' '),
    enabled: !t.doneAt,
  }));
  const settings = safe(() => buildSettingsItems(workspace), []);
  const list =
    section === 'projects'
      ? projects
      : section === 'notes'
        ? notes
        : section === 'reminders'
          ? reminders
          : section === 'settings'
            ? settings
            : links;
  const selectedIndex = list.length === 0 ? 0 : Math.max(0, Math.min(prev?.selectedIndex ?? 0, list.length - 1));
  return { section, selectedIndex, links, projects, notes, reminders, settings };
}

/** Goals with the category of their project, so the Goals tab can group them like Sessions. */
function goalsWithCategory(db) {
  const goals = safe(() => listGoals(db), []);
  const categories = new Map(safe(() => listProjectMeta(db), []).map((m) => [m.name.toLowerCase(), m.category ?? '']));
  return goals.map((g) => ({ ...g, category: g.project ? categories.get(String(g.project).toLowerCase()) ?? '' : '' }));
}

function readGoalsState(db, prevState = null) {
  const goals = goalsWithCategory(db);
  const prevItems = prevState ? activeGoals(prevState.goals) : [];
  const nextItems = activeGoals(goals);
  const cursor = Math.max(0, keepCursorById(prevItems, prevState?.cursor ?? 0, nextItems, (g) => g.id));
  return { goals, cursor };
}

function readGoalDetailState(db, goalId, prevState = null) {
  const goal = getGoal(db, goalId);
  if (!goal) return null;
  const sessions = db
    .prepare(`SELECT ${SESSION_COLS} FROM sessions s WHERE goal_id = ? ORDER BY updated_at DESC, created_at DESC`)
    .all(goalId)
    .map(mapSession);
  const claims = listGoalClaims(db, goalId);
  const gates = listGoalGates(db, goalId);
  const steps = safe(() => listProposals(db), []).filter((p) => p.goal === goalId && p.kind !== 'gate');
  const batches = safe(() => listBatches(db, goalId), []);
  const loop = safe(() => getGoalLoop(db, goalId), null);
  const loopTemplate = loop ? safe(() => getLoopTemplate(db, loop.templateId), null) : null;
  const { notes, total: notesTotal } = safe(() => goalNotes(db, goalId), { notes: [], total: 0 });
  // The `/` filter survives refreshes; the cursor indexes the filtered list, so follow the selected id within it.
  const filter = prevState?.filter ?? '';
  const filterTyping = prevState?.filterTyping ?? false;
  const shown = visibleGoalSessions({ sessions, filter });
  const cursor = shown.length === 0 ? 0 : Math.max(0, keepCursorById(prevState ? visibleGoalSessions(prevState) : [], prevState?.cursor ?? 0, shown, (s) => s.id));
  const stepCursor = steps.length === 0 ? 0 : Math.max(0, keepCursorById(prevState?.steps ?? [], prevState?.stepCursor ?? 0, steps, (s) => s.id));
  const gateCursor = gates.length === 0 ? 0 : Math.max(0, keepCursorById(prevState?.gates ?? [], prevState?.gateCursor ?? 0, gates, (g) => g.id));
  return { goal, loop, loopTemplate, sessions, claims, gates, steps, batches, notes, notesTotal, cursor, stepCursor, gateCursor, filter, filterTyping };
}

function buildBatchDetailState(batch, prev = null, db = null) {
  if (!batch) return null;
  // Batches don't always store their plan (older ones, or launched elsewhere): read it once from the
  // source session and keep it across refreshes.
  const sameBatch = prev?.batch?.id === batch.id;
  const plan = sameBatch && prev?.plan !== undefined ? prev.plan : readSourcePlan(db, batch.sourceSessionId ?? batch.source_session_id);
  batch = withPlan(batch, plan);
  const tasks = Array.isArray(batch.tasks) ? batch.tasks : [];
  const prevTasks = Array.isArray(prev?.batch?.tasks) ? prev.batch.tasks : [];
  const cursor = tasks.length === 0 ? 0 : Math.max(0, keepCursorById(prevTasks, prev?.cursor ?? 0, tasks, (t) => t.id));
  const reviews = Array.isArray(batch.reviews) ? batch.reviews : [];
  const latestReview = reviews.length > 0 ? reviews[reviews.length - 1] : (prev?.summary?.latestReview ?? null);
  const summary = {
    ...summarizeBatch(batch),
    ...(latestReview ? { latestReview } : {}),
  };
  return { batch, summary, cursor, plan: plan ?? null, expanded: sameBatch ? Boolean(prev?.expanded) : false };
}

function formatEngineLimit(engine, info) {
  if (info == null) return '';
  if (typeof info === 'string' || typeof info === 'number') {
    return `${engine} ${info}`;
  }
  if (typeof info === 'object') {
    if (info.limited || info.exhausted) return `${engine} limited`;
    if (typeof info.remaining === 'number') {
      const pct = info.remaining >= 0 && info.remaining <= 1 ? Math.round(info.remaining * 100) : Math.round(info.remaining);
      return `${engine} ${pct}%`;
    }
    if (typeof info.remainingPct === 'number') return `${engine} ${Math.round(info.remainingPct)}%`;
    if (typeof info.percent === 'number') return `${engine} ${Math.round(info.percent)}%`;
    if (info.status) return `${engine} ${info.status}`;
  }
  return '';
}

/** Formats `/limits` payload into a compact header summary, or empty string when unavailable. */
export function formatLimitsSummary(limits) {
  if (!limits || typeof limits !== 'object') return '';
  const parts = [];
  for (const [engine, info] of Object.entries(limits)) {
    const formatted = formatEngineLimit(engine, info);
    if (formatted) parts.push(formatted);
  }
  return parts.length > 0 ? `limits: ${parts.join(' · ')}` : '';
}

function renderTabs(tab, { approvalsCount = 0, limits = null, inbox = [] } = {}) {
  const goals =
    tab === 'goals'
      ? `${ANSI.reverse}${ANSI.bold}[1: Goals]${ANSI.reset}`
      : `${ANSI.dim}1: Goals${ANSI.reset}`;
  const sessions =
    tab === 'sessions'
      ? `${ANSI.reverse}${ANSI.bold}[2: Sessions]${ANSI.reset}`
      : `${ANSI.dim}2: Sessions${ANSI.reset}`;
  const config =
    tab === 'config'
      ? `${ANSI.reverse}${ANSI.bold}[3: Config]${ANSI.reset}`
      : `${ANSI.dim}3: Config${ANSI.reset}`;
  const files =
    tab === 'files'
      ? `${ANSI.reverse}${ANSI.bold}[4: Files]${ANSI.reset}`
      : `${ANSI.dim}4: Files${ANSI.reset}`;
  const aprBadge =
    approvalsCount > 0
      ? `  ${ANSI.yellow}[A: Approvals (${approvalsCount})]${ANSI.reset}`
      : '';
  const inboxText = inboxSummary(inbox);
  const inboxBadge = inboxText ? `  ${ANSI.yellow}${inboxText}${ANSI.reset}` : '';
  const limitsText = formatLimitsSummary(limits);
  const limitsBadge = limitsText ? `  ${ANSI.dim}${limitsText}${ANSI.reset}` : '';
  return `${ANSI.bold}Relie Cockpit${ANSI.reset}  ${goals}  ${sessions}  ${config}  ${files}${aprBadge}${inboxBadge}${limitsBadge}`;
}

/** Triage badge only when the session wants something (approve, answer, failed, stalled). */
function actionBadge(item) {
  const plain = triageBadge(item, { plain: true });
  return ['[RUNNING]', '[IDLE]', '[DONE]'].includes(plain) ? '' : triageBadge(item);
}

function findApprovalForSession(approvals, sessionId) {
  if (!Array.isArray(approvals) || !sessionId) return null;
  return approvals.find((a) => (a?.sessionId ?? a?.session) === sessionId) ?? null;
}

function formatPrompt(prompt) {
  return prompt.confirm ? prompt.label : `${prompt.label}: ${prompt.text ?? ''}_`;
}

function renderPromptOrStatus(prompt, statusMessage) {
  if (prompt) {
    return `${ANSI.bold}${formatPrompt(prompt)}${ANSI.reset}`;
  }
  if (statusMessage) {
    return `${ANSI.yellow}${statusMessage}${ANSI.reset}`;
  }
  return '';
}

export const HELP = [
  ['Anywhere', ''],
  ['Ctrl+K', 'command palette (jump to goal, chat, tab, or action)'],
  ['Tab / 1-4', 'switch Goals / Sessions / Config / Files'],
  ['n', 'new session: prompt, engine, model, project, goal'],
  ['A', 'open pending approvals & questions'],
  ['y', 'quick-approve pending approval for highlighted goal/session'],
  ['.', 'jump to next item needing you (approval, goal, finished chat)'],
  ['?', 'this help'],
  ['q / Ctrl+C', 'quit'],
  ['Goals', ''],
  ['↑ ↓ / k j', 'move (grouped by project; ! = needs you, listed first)'],
  ['d f / [ ]', 'previous / next project'],
  ['Enter / →', 'open the goal'],
  ['Sessions', ''],
  ['↑ ↓ / k j', 'move'],
  ['PgUp PgDn', 'page'],
  ['Home End / g G', 'first / last'],
  ['d f / [ ]', 'previous / next project'],
  ['← / z', "fold a goal's older chats, else collapse the project · Z all"],
  ['Enter on ⋯', "show a goal's older chats"],
  ['→ / v', 'read the transcript (expands a collapsed project)'],
  ['Enter', 'Enter chat here: send, queue, /stop, approvals (default)'],
  ['w', 'same chat in its own window'],
  ['R / W', 'R raw CLI here / W in its own window (claude/agy/codex itself: no queue or status)'],
  ['/', 'filter (words match title, project, #goal, engine, status)'],
  ['Esc', 'clear the filter, else back to Goals'],
  ['green ●', 'finished since you last opened it (opening it clears it)'],
  ['F', 'cycle goal filter: all -> goals -> no-goal'],
  ['b', 'group sessions by goal (◈ #id / ◇ No goal)'],
  ['o', "open the highlighted session's goal (sessions & new chat)"],
  ['x / X', 'stop session / close session (y/N confirm)'],
  ['c / e', 'show closed sessions / empty projects'],
  ['Goal / Transcript', ''],
  ['Enter / w', 'chat here / in its own window'],
  ['B', 'create a batch draft from goal plan steps'],
  ['X', 'close session (y/N confirm)'],
  ['Esc', 'back to previous view'],
  ['New session', ''],
  ['/  @', 'complete skills / repos, plugins and projects'],
  ['Ctrl+E Ctrl+O Ctrl+P', 'engine · model · project'],
  ['Ctrl+G', 'toggle "goal:" (starts a goal the chat works toward)'],
  ['Ctrl+R', 'search prompt history'],
];

function renderHelp() {
  const lines = [`${ANSI.bold}Relie Cockpit${ANSI.reset}  ${ANSI.bold}${ANSI.cyan}Shortcuts${ANSI.reset}`, ''];
  for (const [k, v] of HELP) {
    lines.push(v ? `  ${ANSI.bold}${k.padEnd(22)}${ANSI.reset}${v}` : `${ANSI.cyan}${k}${ANSI.reset}`);
  }
  lines.push('', `${ANSI.dim}any key closes${ANSI.reset}`);
  return lines.join('\n');
}

const HEADER_LINES = 2;
const FOOTER_LINES = 3;

/**
 * Pure renderer for the cockpit TUI.
 * Supports Sessions tab, Goals tab, Approvals overlay, Goal Detail sub-view, Transcript sub-view,
 * the New-session composer, and help.
 */
export function render(state = {}) {
  if (state?.help) return renderHelp();
  if (state?.palette) {
    return renderPalette(state.palette, { width: state.width, height: state.height });
  }
  if (state?.composer) {
    return renderComposer(state.composer, { width: state.width, sources: state.sources, status: state.statusMessage });
  }
  if (state?.approvalsOverlay) {
    return renderApprovalsView({
      ...state.approvalsOverlay,
      statusMessage: state.statusMessage ?? state.approvalsOverlay.statusMessage ?? '',
    });
  }
  if (state?.transcript) {
    const frame = renderTranscript({
      ...state.transcript,
      height: state.height,
      width: state.width,
    });
    const extra = renderPromptOrStatus(state?.prompt, state?.statusMessage);
    return extra ? `${frame}\n${extra}` : frame;
  }
  if (state?.batchDraft) {
    return renderBatchDraft({
      ...state.batchDraft,
      height: state.height,
      width: state.width,
      statusMessage: state.prompt
        ? formatPrompt(state.prompt)
        : (state.statusMessage ?? ''),
    });
  }
  if (state?.batchDetail) {
    return renderBatchView({
      ...state.batchDetail,
      height: state.height,
      width: state.width,
      frame: state.frame ?? 0,
      statusMessage: state.prompt
        ? formatPrompt(state.prompt)
        : (state.statusMessage ?? ''),
    });
  }
  if (state?.goalDetail) {
    return renderGoalView({
      ...state.goalDetail,
      height: state.height,
      width: state.width,
      now: state.now ?? null,
      activity: state.activity ?? null,
      frame: state.frame ?? 0,
      isUnseen: state.isUnseen ?? null,
      statusMessage: state.prompt
        ? formatPrompt(state.prompt)
        : (state.statusMessage ?? ''),
    });
  }

  const tab = normalizeTab(state?.tab);
  const statusMessage = state?.statusMessage ?? '';
  const approvals = state?.approvals ?? [];
  const limits = state?.limits ?? null;
  const prompt = state?.prompt ?? null;
  const inbox = state?.inbox ?? [];
  const header = renderTabs(tab, { approvalsCount: approvals.length, limits, inbox });

  if (tab === 'goals') {
    const bodyHeight = state?.height ? Math.max(3, state.height - HEADER_LINES - FOOTER_LINES) : null;
    const lines = [
      header,
      '',
      renderGoalsView({ goals: state?.goals ?? [], cursor: state?.cursor ?? 0, height: bodyHeight, width: state?.width ?? null, now: state?.now ?? null }),
      '',
    ];
    const extra = renderPromptOrStatus(prompt, statusMessage);
    if (extra) lines.push(extra);
    lines.push(`${ANSI.dim}↑/↓ move · d/f project · Enter open goal · n new session · A approvals · ? help · Tab/1-4 tabs · q quit${ANSI.reset}`);
    return lines.join('\n');
  }

  if (tab === 'config') {
    const lines = [
      header,
      '',
      renderConfigView({ ...(state?.config ?? state), width: state?.width ?? null }),
      '',
    ];
    const extra = renderPromptOrStatus(prompt, statusMessage);
    if (extra) lines.push(extra);
    lines.push(`${ANSI.dim}h/l section · j/k move · a add · e edit · r rename · t tag · Space toggle · d delete · Tab/1-4 tabs · q quit${ANSI.reset}`);
    return lines.join('\n');
  }

  if (tab === 'files') {
    const extra = renderPromptOrStatus(prompt, statusMessage);
    const width = state?.width ?? 80;
    const bodyHeight = state?.height
      ? Math.max(5, state.height - HEADER_LINES - FOOTER_LINES - (extra ? 1 : 0))
      : 18;
    const filesView = renderExplorer(state?.files ?? explorerState(), {
      width,
      height: bodyHeight,
      fs: state?.fs ?? nodeFs,
    });
    const lines = [header, '', filesView, ''];
    if (extra) lines.push(extra);
    lines.push(`${ANSI.dim}Tab/1-4 tabs · q quit${ANSI.reset}`);
    return lines.join('\n');
  }

  const tree = state?.tree ?? [];
  const cursor = state?.cursor ?? 0;
  const view = {
    showClosed: Boolean(state?.showClosed),
    showEmpty: Boolean(state?.showEmpty),
    goalFilter: state?.goalFilter ?? 'all',
    groupByGoal: Boolean(state?.groupByGoal ?? DEFAULT_VIEW.groupByGoal),
    collapsed: state?.collapsed ?? new Set(),
    expandedGoals: state?.expandedGoals ?? new Set(),
    filter: state?.filter ?? '',
  };
  const list = state?.list ?? buildSessionList(tree, view);
  const modeTags = [
    view.goalFilter !== 'all' ? `${view.goalFilter} only` : '',
    view.groupByGoal ? 'by goal' : '',
  ].filter(Boolean);
  const modeSuffix = modeTags.length > 0 ? `  ${ANSI.cyan}[${modeTags.join(' · ')}]${ANSI.reset}` : '';
  const filterLine = state?.filterTyping
    ? `${ANSI.bold}/${ANSI.reset}${view.filter}${ANSI.reverse} ${ANSI.reset}  ${ANSI.dim}${list.items.length} match(es) · Enter keep · Esc clear${ANSI.reset}${modeSuffix}`
    : view.filter
      ? `${ANSI.dim}filter:${ANSI.reset} ${ANSI.bold}${view.filter}${ANSI.reset} ${ANSI.dim}(${list.items.length}) · / edit · Esc clear${ANSI.reset}${modeSuffix}`
      : modeSuffix.trimStart();
  const lines = [header, filterLine];

  if (tree.length === 0) {
    lines.push(`${ANSI.dim}(no projects)${ANSI.reset}`);
  } else if (list.rows.length === 0) {
    lines.push(`${ANSI.dim}${view.filter || view.goalFilter !== 'all' ? '(nothing matches the filter)' : '(no open sessions)'}${ANSI.reset}`);
  } else {
    const bodyHeight = state?.height ? Math.max(3, state.height - HEADER_LINES - FOOTER_LINES) : null;
    lines.push(
      ...renderSessionList(list, {
        cursor,
        height: bodyHeight,
        width: state?.width ?? null,
        now: state?.now ?? null,
        activity: state?.activity ?? null,
        frame: state?.frame ?? 0,
        badgeForSession: (s) => actionBadge(findApprovalForSession(approvals, s.id) ?? s),
        isUnseen: state?.isUnseen ?? null,
      })
    );
  }

  lines.push('');
  const extra = renderPromptOrStatus(prompt, statusMessage);
  if (extra) lines.push(extra);
  const closedState = view.showClosed ? 'on' : 'off';
  const byGoalState = view.groupByGoal ? 'on' : 'off';
  const empty = list.hiddenEmpty ? ` · e ${list.hiddenEmpty} empty` : '';
  lines.push(
    `${ANSI.dim}j/k move · d/f project · / filter · F ${view.goalFilter} · b by-goal (${byGoalState}) · o/G goal · g link · x stop · X close · A approvals · n new · w window · Enter chat · R raw CLI · c closed (${closedState})${empty} · ? help · q quit${ANSI.reset}`
  );

  return lines.join('\n');
}

/**
 * Renders a single cockpit frame for the given DB and tab ('sessions' | 'goals'; 'board' is an alias).
 */
export function snapshot({
  db,
  tab = 'goals',
  workspace = null,
  fs = nodeFs,
  includeClosed = false,
  cursor,
  statusMessage = '',
  approvals = [],
  limits = null,
} = {}) {
  if (normalizeTab(tab) === 'goals') {
    const goals = readGoalsState(db);
    return render({
      tab: 'goals',
      ...goals,
      cursor: cursor ?? goals.cursor,
      now: Date.now(),
      statusMessage,
      approvals,
      limits,
    });
  }
  if (normalizeTab(tab) === 'config') {
    const config = readConfigState(db, null, workspace);
    return render({
      tab: 'config',
      config,
      statusMessage,
      approvals,
      limits,
    });
  }
  if (normalizeTab(tab) === 'files') {
    const files = explorerState({ roots: readFilesRoots(db, workspace) });
    return render({
      tab: 'files',
      files,
      fs,
      statusMessage,
      approvals,
      limits,
    });
  }
  const view = { ...DEFAULT_VIEW, showClosed: includeClosed };
  const sessions = readSessionsState(db, view);
  return render({
    tab: 'sessions',
    ...sessions,
    ...view,
    cursor: cursor ?? sessions.cursor,
    statusMessage,
    approvals,
    limits,
  });
}

function setRaw(stdin, enabled) {
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
    stdin.setRawMode(enabled);
  }
}

/**
 * Renders a single non-interactive cockpit frame for the given tab (`sessions` or `goals`).
 */
export function snapshotCockpit({ db, tab = 'goals', workspace = null, fs = nodeFs } = {}) {
  return snapshot({ db, tab, workspace, fs });
}

function handlePromptKey(prompt, str, key) {
  if (prompt?.confirm) {
    const ch = typeof str === 'string' && str.length > 0 ? str : (typeof key?.sequence === 'string' ? key.sequence : '');
    if (ch === 'y' || ch === 'Y') {
      return { action: 'submit', text: 'y' };
    }
    return { action: 'cancel' };
  }
  const name = String(key?.name ?? '').toLowerCase();
  const seq = typeof key?.sequence === 'string' ? key.sequence : '';
  if (isEscapeKey(str, key)) {
    return { action: 'cancel' };
  }
  if (name === 'return' || name === 'enter' || seq === '\r' || seq === '\n') {
    return { action: 'submit', text: prompt.text ?? '' };
  }
  if (name === 'backspace' || seq === '\x7f' || seq === '\b') {
    const chars = Array.from(prompt.text ?? '');
    chars.pop();
    return { action: 'update', prompt: { ...prompt, text: chars.join('') } };
  }
  if (!key?.ctrl && !key?.meta) {
    const ch =
      typeof str === 'string' && str.length === 1 && str >= ' ' && str !== '\x7f'
        ? str
        : (seq.length === 1 && seq >= ' ' && seq !== '\x7f' ? seq : '');
    if (ch) {
      return { action: 'update', prompt: { ...prompt, text: `${prompt.text ?? ''}${ch}` } };
    }
  }
  return { action: 'noop' };
}

function isPrintable(str, key) {
  return typeof str === 'string' && str.length > 0 && !key?.ctrl && !key?.meta && !/^[\x00-\x1f\x7f]/.test(str);
}

/**
 * Runs the interactive cockpit loop using readline keypresses and ANSI rendering,
 * or prints a single frame when `snapshot` is true.
 */
export async function runCockpit({
  db,
  workspace = null,
  api: injectedApi = null,
  stdin = process.stdin,
  stdout = process.stdout,
  spawn,
  openWindow = null,
  chat = runChat,
  refreshMs = 2000,
  snapshot: isSnapshot = false,
  tab: initialTab = 'goals',
  seenFile = null,
  seen = createSeenStore({ file: seenFile }),
  historyFile = defaultHistoryPath(),
  history = null,
  readClipboard = null,
  notifier = null,
  fs = nodeFs,
  env = process.env,
  platform = process.platform,
  editorCommand: editorCommandFn = editorCommand,
  runEditor: runEditorFn = runEditor,
} = {}) {
  let tab = normalizeTab(initialTab);
  const isUnseen = (s) => seen.isUnseen(s);
  const markSeen = (s) => seen.markSeen(s);
  const historyStore = history ?? createHistoryStore({ file: isSnapshot ? null : historyFile });

  if (isSnapshot) {
    stdout.write(`${snapshot({ db, tab, workspace, fs })}\n`);
    return;
  }

  const screen = createScreen({ stdout });

  let api = injectedApi;
  if (!api && workspace) {
    api = await connectApi({ db, workspace });
  }
  const apiReady = () => Boolean(api && (typeof api.available !== 'function' || api.available()));

  const view = {
    showClosed: false,
    showEmpty: false,
    goalFilter: 'all',
    groupByGoal: DEFAULT_VIEW.groupByGoal,
    collapsed: new Set(),
    expandedGoals: new Set(),
    filter: '',
  };
  let filterTyping = false;
  let sessionsState = readSessionsState(db, view, [], -1, isUnseen);
  let goalsState = readGoalsState(db);
  let configState = readConfigState(db, null, workspace);
  let filesRoots = readFilesRoots(db, workspace);
  let filesState = explorerState({ roots: filesRoots });
  let transcript = null;
  let goalDetail = null;
  let batchDraft = null;
  let batchDetail = null;
  let showApprovals = false;
  let approvalsState = {
    approvals: [],
    cursor: 0,
    optionCursor: 0,
    questionIndex: 0,
    replyMode: false,
    replyText: '',
    answers: {},
  };
  let limits = null;
  let activity = new Map();
  let spinnerFrame = 0;
  let spinnerTimer = null;
  let prompt = null;
  let composer = null;
  let composerDraft = null;
  let palette = null;
  let cachedModels = null;
  let sources = buildSources({ projects: safe(() => listProjects(db), []) });
  let help = false;
  let statusMessage = '';
  let lastInboxKey = null;
  let busy = false;

  const currentInbox = () =>
    buildInbox({
      approvals: approvalsState.approvals,
      goals: goalsState.goals,
      sessions: flattenSessions(sessionsState.tree).map((e) => e.session),
      isUnseen,
    });

  let lastDataVersion = api?.isStandalone ? safe(() => getDataVersion(db), null) : null;

  const runningSessionIds = () => {
    const ids = new Set();
    for (const cat of sessionsState.tree ?? []) {
      for (const proj of cat.projects ?? []) {
        for (const s of proj.sessions ?? []) {
          if (s?.status === 'running') ids.add(s.id);
        }
      }
    }
    for (const s of goalDetail?.sessions ?? []) {
      if (s?.status === 'running') ids.add(s.id);
    }
    return [...ids];
  };

  const hasRunningBatch = () => {
    if (batchDetail?.batch?.status === 'running') return true;
    if (goalDetail?.batches?.some((b) => b.status === 'running')) return true;
    return safe(() => listBatches(db).some((b) => b.status === 'running'), false);
  };

  const reread = () => {
    sessionsState = readSessionsState(db, view, sessionsState.items, sessionsState.cursor, isUnseen);
  };

  const refreshDb = () => {
    if (api?.isStandalone) {
      lastDataVersion = safe(() => getDataVersion(db), lastDataVersion);
    }
    reread();
    goalsState = readGoalsState(db, goalsState);
    configState = readConfigState(db, configState, workspace);
    const nextRoots = readFilesRoots(db, workspace);
    if (!sameRoots(filesRoots, nextRoots)) {
      filesRoots = nextRoots;
      filesState = explorerState({ roots: filesRoots });
    }
    if (goalDetail) {
      goalDetail = readGoalDetailState(db, goalDetail.goal.id, goalDetail);
    }
    if (batchDetail) {
      const updatedBatch = safe(() => getBatch(db, batchDetail.batch.id), null);
      if (updatedBatch) {
        batchDetail = buildBatchDetailState(updatedBatch, batchDetail, db);
      }
    }
    if (transcript) {
      const updated = getSession(db, transcript.session.id);
      transcript = {
        ...transcript,
        session: updated ?? transcript.session,
        turns: getTurns(db, transcript.session.id),
      };
    }
    syncSpinner();
  };

  const refreshRemote = async () => {
    if (!apiReady()) return;
    const [aprRes, limRes] = await Promise.allSettled([
      typeof api.listApprovals === 'function' ? api.listApprovals() : Promise.resolve([]),
      !api?.isStandalone && typeof api.limits === 'function' ? api.limits() : Promise.resolve(null),
    ]);
    if (aprRes.status === 'fulfilled' && Array.isArray(aprRes.value)) {
      const nextApprovals = aprRes.value;
      const nextCursor = keepCursorById(
        approvalsState.approvals,
        approvalsState.cursor,
        nextApprovals,
        (a) => a.id
      );
      approvalsState = {
        ...approvalsState,
        approvals: nextApprovals,
        cursor: Math.max(0, nextCursor),
      };
    }
    if (!api?.isStandalone) {
      if (limRes.status === 'fulfilled') {
        limits = limRes.value ?? null;
      }
      if (goalDetail && typeof api.listBatches === 'function') {
        try {
          const remoteBatches = await api.listBatches(goalDetail.goal.id);
          if (Array.isArray(remoteBatches) && remoteBatches.length > 0) {
            goalDetail = { ...goalDetail, batches: remoteBatches };
          }
        } catch {
          // ignore transient batch list errors during background refresh
        }
      }
      if (batchDetail && typeof api.getBatch === 'function') {
        try {
          const [remoteBatch, reviewsRes] = await Promise.all([
            api.getBatch(batchDetail.batch.id),
            typeof api.listReviews === 'function' ? api.listReviews(batchDetail.batch.id).catch(() => null) : Promise.resolve(null),
          ]);
          if (remoteBatch) {
            const nextState = buildBatchDetailState(remoteBatch, batchDetail, db);
            if (reviewsRes && typeof reviewsRes === 'object') {
              const reviews = Array.isArray(reviewsRes.reviews) ? reviewsRes.reviews : (remoteBatch.reviews ?? []);
              const latestReview = reviews.length > 0 ? reviews[reviews.length - 1] : nextState.summary.latestReview;
              nextState.summary = {
                ...nextState.summary,
                ...(reviewsRes.preflight ? { preflight: reviewsRes.preflight } : {}),
                ...(reviewsRes.riskTier ? { riskTier: reviewsRes.riskTier } : {}),
                ...(latestReview ? { latestReview } : {}),
              };
            }
            batchDetail = nextState;
          }
        } catch {
          // ignore transient batch fetch errors during background refresh
        }
      }
    }
    if (typeof api.getActivity === 'function') {
      const ids = runningSessionIds();
      if (ids.length === 0) {
        activity = new Map();
      } else {
        const results = await Promise.allSettled(ids.map(async (id) => [id, await api.getActivity(id)]));
        const nextActivity = new Map();
        for (let i = 0; i < results.length; i += 1) {
          const res = results[i];
          const id = ids[i];
          if (res.status === 'fulfilled') {
            if (res.value[1] != null) nextActivity.set(id, res.value[1]);
          } else if (activity.has(id)) {
            nextActivity.set(id, activity.get(id));
          }
        }
        activity = nextActivity;
      }
    }
  };

  const draw = () => {
    const size = { height: stdout.rows, width: stdout.columns };
    let frame;
    if (help) {
      frame = render({ help: true });
    } else if (palette) {
      frame = render({ palette, ...size });
    } else if (composer) {
      frame = render({ composer, sources, statusMessage, ...size });
    } else if (showApprovals) {
      frame = render({ approvalsOverlay: approvalsState, statusMessage });
    } else if (transcript) {
      frame = render({ transcript, statusMessage, prompt, ...size });
    } else if (batchDraft) {
      frame = render({ batchDraft, statusMessage, prompt, ...size });
    } else if (batchDetail) {
      frame = render({ batchDetail, statusMessage, prompt, frame: spinnerFrame, ...size });
    } else if (goalDetail) {
      frame = render({ goalDetail, statusMessage, prompt, now: Date.now(), activity, frame: spinnerFrame, isUnseen, ...size });
    } else if (tab === 'goals') {
      frame = render({
        tab: 'goals',
        ...goalsState,
        now: Date.now(),
        ...size,
        approvals: approvalsState.approvals,
        inbox: currentInbox(),
        limits,
        statusMessage,
        prompt,
      });
    } else if (tab === 'config') {
      frame = render({
        tab: 'config',
        config: configState,
        approvals: approvalsState.approvals,
        inbox: currentInbox(),
        limits,
        statusMessage,
        prompt,
        ...size,
      });
    } else if (tab === 'files') {
      frame = render({
        tab: 'files',
        files: filesState,
        fs,
        approvals: approvalsState.approvals,
        inbox: currentInbox(),
        limits,
        statusMessage,
        prompt,
        ...size,
      });
    } else {
      frame = render({
        tab: 'sessions',
        ...sessionsState,
        ...view,
        filterTyping,
        isUnseen,
        approvals: approvalsState.approvals,
        inbox: currentInbox(),
        limits,
        statusMessage,
        prompt,
        now: Date.now(),
        activity,
        frame: spinnerFrame,
        ...size,
      });
    }
    screen.draw(frame);
  };

  const stopSpinner = () => {
    if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
  };

  const syncSpinner = () => {
    if (runningSessionIds().length > 0 || hasRunningBatch()) {
      if (!spinnerTimer) {
        spinnerTimer = setInterval(() => {
          if (runningSessionIds().length === 0 && !hasRunningBatch()) {
            stopSpinner();
            return;
          }
          if (busy || composer || help || palette || showApprovals || transcript || batchDraft) return;
          spinnerFrame = (spinnerFrame + 1) % 10;
          draw();
        }, 150);
        spinnerTimer.unref?.();
      }
    } else {
      stopSpinner();
    }
  };

  let activeKeypress = null;

  const confirmCloseSession = (session) => {
    if (!session) return;
    const label = session.shortTitle || session.title || session.id;
    prompt = {
      confirm: true,
      label: `Close session ${session.id} (${label})? [y/N]`,
      text: '',
      onSubmit: async () => {
        if (apiReady()) {
          await api.closeSession(session.id);
        } else {
          setStatus(db, session.id, 'closed');
        }
        statusMessage = `Closed ${session.id}`;
      },
    };
    draw();
  };

  const runInTerminal = async (fn, errPrefix, selected = null) => {
    if (selected) markSeen(selected);
    busy = true;
    if (activeKeypress) stdin.off('keypress', activeKeypress);
    if (stdout.isTTY) stdout.write(DISABLE_BRACKETED_PASTE);
    setRaw(stdin, false);
    screen.leave();
    if (typeof stdin.pause === 'function') {
      stdin.pause();
    }
    let result;
    try {
      result = await fn();
      statusMessage = '';
    } catch (err) {
      statusMessage = `${errPrefix}: ${err?.message ?? err}`;
    } finally {
      if (selected?.id) markSeen(getSession(db, selected.id) ?? selected);
      refreshDb();
      await refreshRemote();
      // A CLI that ran here may have left extended key reporting on (Shift+X -> ESC[120;2u).
      if (stdout.isTTY) stdout.write(`${RESET_KEY_MODES}${ENABLE_BRACKETED_PASTE}`);
      setRaw(stdin, true);
      screen.enter();
      screen.invalidate();
      if (typeof stdin.resume === 'function') {
        stdin.resume();
      }
      if (activeKeypress) stdin.on('keypress', activeKeypress);
      busy = false;
      draw();
    }
    return result;
  };

  const openChatSession = async (selected) => {
    let current = selected;
    while (current) {
      const nav = await runInTerminal(
        () =>
          chat({
            db,
            id: current.id,
            api: api ?? null,
            workspace,
            stdin,
            stdout,
            refreshMs,
          }),
        'Chat failed',
        current,
      );
      if (!nav?.navigate) break;
      const pick = nav.navigate;
      if (pick.kind === 'session' && pick.item?.id) {
        current = pick.item;
        continue;
      }
      if (pick.kind === 'goal') {
        transcript = null;
        batchDetail = null;
        batchDraft = null;
        showApprovals = false;
        openGoalDetail(pick.item ?? pick.id);
      }
      break;
    }
  };

  const resumeSession = async (selected) => {
    if (!resumeCommand(selected, { workspace })) {
      statusMessage = `Cannot resume ${selected.id}: requires claude/agy/codex session with cliId`;
      draw();
      return;
    }

    await runInTerminal(
      () =>
        runResume(selected, {
          ...(spawn ? { spawn } : {}),
          ...(workspace ? { workspace } : {}),
        }),
      'Resume failed',
      selected,
    );
  };

  const openInEditor = async (filePath) => {
    const spec = editorCommandFn({ file: filePath, env, platform });
    if (!spec) {
      statusMessage = `Cannot open editor for ${filePath}`;
      draw();
      return;
    }
    await runInTerminal(
      () => runEditorFn(spec, { ...(spawn ? { spawn } : {}), env }),
      'Editor failed',
      null,
    );
  };

  const handleFilesKey = async (str, keyInput) => {
    const res = explorerKey(filesState, str, keyInput, { fs });
    filesState = res.state;
    if (res.action?.type === 'open-editor') {
      await openInEditor(res.action.path);
      return;
    }
    if (res.action?.type === 'new-session') {
      openComposer({ text: res.action.path ?? '' });
      return;
    }
    if (res.action?.type === 'close') {
      tab = 'goals';
      statusMessage = '';
      refreshDb();
    }
    draw();
  };

  const selectedItem = () => sessionsState.items[sessionsState.cursor] ?? null;

  const openGoalDetail = (goalOrId) => {
    const goalId = typeof goalOrId === 'object' && goalOrId !== null ? goalOrId.id : goalOrId;
    const detail = readGoalDetailState(db, goalId);
    if (!detail) {
      statusMessage = `Goal #${goalId} not found`;
      draw();
      return;
    }
    goalDetail = detail;
    statusMessage = '';
    draw();
  };

  const moveTo = (cursor) => {
    const n = sessionsState.items.length;
    if (n === 0) return;
    sessionsState = { ...sessionsState, cursor: Math.max(0, Math.min(n - 1, cursor)) };
    statusMessage = '';
    draw();
  };

  const selectSession = (id) => {
    const idx = sessionsState.items.findIndex((it) => it.session?.id === id);
    if (idx >= 0) sessionsState = { ...sessionsState, cursor: idx };
  };

  const openComposer = ({ goal = null, text = '' } = {}) => {
    const defaults = safe(() => lastGoalDefaults(db, goal?.id ?? null), {});
    const fallback = goal ? safe(() => lastGoalDefaults(db), {}) : {};
    const it = tab === 'sessions' ? selectedItem() : null;
    const defaultProject = goal?.project ?? defaults.project ?? null;
    const prefer = defaultProject ?? (it && it.project !== NO_PROJECT ? it.project : null);
    const defaultEngine = defaults.engine || fallback.engine || 'claude';
    const defaultModel = defaults.model || fallback.model || '';
    const activeDraft = !text ? composerDraft : null;
    const fallbackModel = activeDraft?.model || defaultModel;
    composer = newComposer({
      engine: defaultEngine,
      model: defaultModel,
      projects: safe(() => listProjects(db), []),
      project: defaultProject,
      preferProject: prefer,
      ...(text ? { text } : {}),
      ...(activeDraft ? { draft: activeDraft } : {}),
      ...(cachedModels ? { models: cachedModels } : {}),
      ...(goal ? { goalId: goal.id, goalLabel: goal.shortTitle || goal.title } : {}),
    });
    statusMessage = apiReady() ? '' : 'No agent engine connected: cannot launch sessions';
    draw();
    if (!apiReady()) return;
    Promise.all([
      typeof api.models === 'function' ? api.models().catch(() => null) : Promise.resolve(null),
      typeof api.skills === 'function' ? api.skills().catch(() => []) : Promise.resolve([]),
      typeof api.links === 'function' ? api.links().catch(() => []) : Promise.resolve([]),
      typeof api.plugins === 'function' ? api.plugins().catch(() => []) : Promise.resolve([]),
    ]).then(([models, skills, links, plugins]) => {
      sources = buildSources({ skills, links, plugins, projects: safe(() => listProjects(db), []) });
      if (models) cachedModels = models;
      if (composer && models) {
        const pickedModel = composer.models?.[composer.engine]?.[composer.modelIdx]?.id ?? '';
        const keepDefaultModel = !pickedModel && composer.modelIdx === 0 && composer.engine === (activeDraft?.engine || defaultEngine);
        const fresh = newComposer({
          engine: composer.engine,
          model: keepDefaultModel ? fallbackModel : pickedModel,
          projects: [],
          models,
        });
        composer = {
          ...composer,
          models: fresh.models,
          modelIdx: fresh.modelIdx,
        };
      }
      if (composer) draw();
    });
  };

  const launch = async (spec) => {
    busy = true;
    statusMessage = 'Launching…';
    draw();
    try {
      const key = modelSettingKey(spec.engine);
      if (key && typeof api.patchSettings === 'function') {
        await api.patchSettings({ [key]: spec.model ?? '' });
      }
      const created =
        spec.goalId != null
          ? await api.startForGoal(spec.goalId, { prompt: spec.prompt, engine: spec.engine, model: spec.model || null })
          : await api.createSession({ prompt: spec.prompt, engine: spec.engine, project: spec.project });
      composer = null;
      composerDraft = null;
      if (goalDetail && spec.goalId === goalDetail.goal.id) {
        refreshDb();
        if (created?.id) {
          // Select the new session; drop the filter if it would hide it.
          let idx = visibleGoalSessions(goalDetail).findIndex((s) => s.id === created.id);
          if (idx < 0 && goalDetail.filter) {
            goalDetail = { ...goalDetail, filter: '', filterTyping: false };
            idx = goalDetail.sessions.findIndex((s) => s.id === created.id);
          }
          if (idx >= 0) goalDetail = { ...goalDetail, cursor: idx };
        }
      } else {
        tab = 'sessions';
        view.filter = '';
        refreshDb();
        if (created?.id) selectSession(created.id);
      }
      const where = spec.goalId != null ? `goal #${spec.goalId}` : (created?.project ?? spec.project ?? 'General');
      statusMessage = `Launched ${created?.id ?? 'session'} in ${where}. Press w to open its chat window`;
    } catch (err) {
      statusMessage = `Launch failed: ${err?.message ?? err}`;
    } finally {
      busy = false;
      draw();
    }
  };

  const openWindowFor = async (session, { resume = false } = {}) => {
    try {
      let opened;
      if (resume) {
        const spec = resumeCommand(session, { workspace });
        if (!spec) {
          statusMessage = `Cannot resume ${session.id}: requires claude/agy/codex session with cliId`;
          return draw();
        }
        opened = (openWindow ?? openInNewWindow)(
          // Always its own window: a tab in the cockpit's window (`wt -w 0`) dies with it when that window is closed.
          { title: session.shortTitle || session.title || session.id, ...spec },
          spawn ? { spawn } : {},
        );
      } else if (openWindow) {
        opened = openWindow(session, { workspace });
      } else {
        opened = openChatWindow(session, { workspace, ...(spawn ? { spawn } : {}) });
      }
      if (opened === null) {
        if (!resume) {
          await openChatSession(session);
          return;
        }
        // Never take over the cockpit's terminal silently with the raw CLI: R does that on purpose.
        statusMessage = 'No terminal to open a new window (install Windows Terminal). Press R to open it here instead';
        return draw();
      }
      markSeen(session);
      statusMessage = `Opened ${session.shortTitle || session.title || session.id} in a new window`;
    } catch (err) {
      statusMessage = `Could not open a window: ${err?.message ?? err}`;
    }
    draw();
  };

  const jumpNextInbox = async () => {
    const item = nextInboxItem(currentInbox(), lastInboxKey);
    if (!item) {
      lastInboxKey = null;
      statusMessage = 'Nothing needs you';
      draw();
      return;
    }
    lastInboxKey = item.key;
    if (item.kind === 'approval') {
      showApprovals = true;
      statusMessage = '';
      await refreshRemote();
      draw();
      return;
    }
    if (item.kind === 'goal') {
      openGoalDetail(item.id);
      return;
    }
    if (item.kind === 'session') {
      const session =
        flattenSessions(sessionsState.tree)
          .map((e) => e.session)
          .find((s) => s.id === item.id) ??
        safe(() => getSession(db, item.id), null);
      if (session) {
        await openChatSession(session);
      } else {
        statusMessage = `Session ${item.id} not found`;
        draw();
      }
    }
  };

  const findApprovalForTarget = ({ goalId = null, sessionId = null } = {}) => {
    const approvals = approvalsState.approvals ?? [];
    if (sessionId != null) {
      const direct = approvals.find((a) => (a?.sessionId ?? a?.session) === sessionId);
      if (direct) return direct;
    }
    if (goalId != null) {
      const direct = approvals.find((a) => a?.goalId === goalId);
      if (direct) return direct;
      const goalSessions = new Set(safe(() => listGoalSessions(db, goalId), []).map((s) => s.id));
      const viaSession = approvals.find((a) => {
        const sid = a?.sessionId ?? a?.session;
        if (!sid) return false;
        if (goalSessions.has(sid)) return true;
        return safe(() => getSession(db, sid)?.goalId, null) === goalId;
      });
      if (viaSession) return viaSession;
    }
    return null;
  };

  const quickApprove = async ({ goalId = null, sessionId = null } = {}) => {
    const match = findApprovalForTarget({ goalId, sessionId });
    if (!match) {
      statusMessage = 'No pending approval for selected item';
      draw();
      return;
    }
    if (Array.isArray(match.questions) && match.questions.length > 0) {
      const idx = approvalsState.approvals.findIndex((a) => a?.id === match.id);
      approvalsState = { ...approvalsState, cursor: idx >= 0 ? idx : 0 };
      showApprovals = true;
      statusMessage = 'Question requires an answer';
      draw();
      return;
    }
    if (!apiReady()) {
      statusMessage = 'Relie server is not running (no API connection)';
      draw();
      return;
    }
    busy = true;
    try {
      await api.answerApproval(match.id, { allow: true });
      statusMessage = `Approved ${match.id}`;
      refreshDb();
      await refreshRemote();
    } catch (err) {
      statusMessage = `Approval failed: ${err?.message ?? err}`;
    } finally {
      busy = false;
      draw();
    }
  };

  const openPalette = () => {
    const goals = activeGoals(goalsState.goals ?? []).map((g) => ({
      kind: 'goal',
      id: g.id,
      label: `#${g.id} ${g.shortTitle || g.title || ''}`.trim(),
      hint: [g.project, g.status].filter(Boolean).join(' · '),
      item: g,
    }));
    const sessions = flattenSessions(sessionsState.tree).map((entry) => ({
      kind: 'session',
      id: entry.session.id,
      label: entry.session.shortTitle || entry.session.title || entry.session.id,
      hint: [entry.project !== NO_PROJECT ? entry.project : '', entry.session.status].filter(Boolean).join(' · '),
      item: entry.session,
    }));
    const switchTab = (nextTab) => () => {
      goalDetail = null;
      transcript = null;
      batchDetail = null;
      batchDraft = null;
      showApprovals = false;
      tab = nextTab;
      statusMessage = '';
      refreshDb();
      draw();
    };
    const actions = [
      { kind: 'action', id: 'tab:goals', label: 'Switch to Goals tab', hint: '1', item: { run: switchTab('goals') } },
      { kind: 'action', id: 'tab:sessions', label: 'Switch to Sessions tab', hint: '2', item: { run: switchTab('sessions') } },
      { kind: 'action', id: 'tab:config', label: 'Switch to Config tab', hint: '3', item: { run: switchTab('config') } },
      { kind: 'action', id: 'tab:files', label: 'Switch to Files tab', hint: '4', item: { run: switchTab('files') } },
      { kind: 'action', id: 'action:new', label: 'New session', hint: 'n', item: { run: () => openComposer() } },
      {
        kind: 'action',
        id: 'action:approvals',
        label: 'Open Approvals',
        hint: 'A',
        item: {
          run: async () => {
            showApprovals = true;
            statusMessage = '';
            await refreshRemote();
            draw();
          },
        },
      },
      { kind: 'action', id: 'action:inbox', label: 'Next item needing you', hint: '.', item: { run: jumpNextInbox } },
      {
        kind: 'action',
        id: 'action:refresh',
        label: 'Refresh',
        hint: 'r',
        item: {
          run: async () => {
            refreshDb();
            await refreshRemote();
            statusMessage = 'Refreshed';
            draw();
          },
        },
      },
      {
        kind: 'action',
        id: 'action:help',
        label: 'Help',
        hint: '?',
        item: {
          run: () => {
            help = true;
            draw();
          },
        },
      },
    ];
    palette = paletteState(buildPaletteItems({ goals, sessions, actions }));
    statusMessage = '';
    draw();
  };

  await refreshRemote();
  readline.emitKeypressEvents(stdin, { ...KEYPRESS_OPTS });
  setRaw(stdin, true);
  screen.enter();
  const onResize = () => {
    screen.invalidate();
    draw();
  };
  stdout.on?.('resize', onResize);
  if (typeof stdin.resume === 'function') {
    stdin.resume();
  }

  if (stdout.isTTY) stdout.write(`${RESET_KEY_MODES}${ENABLE_BRACKETED_PASTE}`);
  draw();
  syncSpinner();

  return await new Promise((resolve) => {
    const pasteCollector = createPasteCollector();
    let pasting = false;
    const timer =
      refreshMs > 0
        ? setInterval(async () => {
            if (busy || composer || help || palette) return;
            if (api?.isStandalone) {
              const hasRunning =
                sessionsState.items.some((it) => it.session?.status === 'running') ||
                hasRunningBatch();
              if (!hasRunning) {
                const nextVer = safe(() => getDataVersion(db), null);
                if (nextVer !== null && nextVer === lastDataVersion) return;
                lastDataVersion = nextVer;
              }
            }
            refreshDb();
            await refreshRemote();
            draw();
          }, refreshMs)
        : null;
    timer?.unref?.();

    // Desktop notifications run on their own timer so they keep firing while a chat or resumed
    // CLI owns the terminal. Only the real terminal gets one by default, never test doubles.
    const notify =
      notifier ??
      (stdout === process.stdout
        ? createNotifier({
            db,
            stdout,
            intervalMs: refreshMs,
            listApprovals: async () => (apiReady() && typeof api.listApprovals === 'function' ? api.listApprovals() : []),
          })
        : null);
    notify?.start();

    const cleanup = () => {
      if (timer) clearInterval(timer);
      notify?.stop();
      stopSpinner();
      stdout.off?.('resize', onResize);
      if (activeKeypress) stdin.off('keypress', activeKeypress);
      activeKeypress = null;
      if (stdout.isTTY) stdout.write(DISABLE_BRACKETED_PASTE);
      setRaw(stdin, false);
      screen.leave();
      if (stdin === process.stdin && typeof stdin.pause === 'function') {
        stdin.pause();
      }
    };

    const applyComposerPaste = async (pasteFn) => {
      if (!composer || pasting) return;
      pasting = true;
      try {
        const res = await pasteFn(composer.input.text);
        if (composer) {
          composer = { ...composer, input: { ...composer.input, text: res.nextText, sel: 0 }, error: '' };
          statusMessage = res.status || '';
        }
      } catch (err) {
        statusMessage = `Paste failed: ${err?.message ?? err}`;
      } finally {
        pasting = false;
        draw();
      }
    };

    const onKeypress = async (rawStr, rawKey = {}) => {
      if (busy) return;
      const collected = pasteCollector.feed(rawStr, rawKey);
      if (collected.type === 'buffering') return;
      if (collected.type === 'paste') {
        if (composer) {
          await applyComposerPaste((currentText) =>
            handlePastedText({ text: collected.text, currentText, api, workspace }),
          );
          return;
        }
        if (goalDetail?.filterTyping && !prompt) {
          goalDetail = { ...goalDetail, filter: `${goalDetail.filter ?? ''}${collected.text.replace(/\r?\n/g, ' ')}`, cursor: 0 };
          draw();
          return;
        }
        if (filterTyping) {
          view.filter += collected.text.replace(/\r?\n/g, ' ');
          reread();
          sessionsState = { ...sessionsState, cursor: sessionsState.items.length ? 0 : -1 };
          draw();
          return;
        }
        if (prompt && !prompt.confirm) {
          prompt = { ...prompt, text: `${prompt.text ?? ''}${collected.text.replace(/\r?\n/g, ' ')}` };
          draw();
          return;
        }
        return;
      }

      const [str, decodedKey] = decodeExtendedKey(rawStr, rawKey);
      const key = decodedKey ?? {};

      if (key.ctrl && key.name === 'c') {
        cleanup();
        resolve();
        return;
      }

      if (help) {
        help = false;
        draw();
        return;
      }

      if (palette) {
        const res = paletteKey(palette, str, key);
        palette = res.state;
        if (res.cancel) {
          palette = null;
          draw();
          return;
        }
        if (res.pick) {
          const pick = res.pick;
          palette = null;
          if (pick.kind === 'goal') {
            transcript = null;
            batchDetail = null;
            batchDraft = null;
            showApprovals = false;
            openGoalDetail(pick.item ?? pick.id);
            return;
          }
          if (pick.kind === 'session') {
            const session =
              (pick.item?.id ? pick.item : null) ??
              flattenSessions(sessionsState.tree)
                .map((e) => e.session)
                .find((s) => s.id === pick.id) ??
              safe(() => getSession(db, pick.id), null);
            if (session) {
              await openChatSession(session);
            } else {
              statusMessage = `Session ${pick.id} not found`;
              draw();
            }
            return;
          }
          if (pick.kind === 'action' && typeof pick.item?.run === 'function') {
            await pick.item.run();
            return;
          }
          draw();
          return;
        }
        draw();
        return;
      }

      if (composer) {
        if (isPasteShortcut(str, key)) {
          statusMessage = 'Pasting from clipboard…';
          draw();
          await applyComposerPaste((currentText) =>
            handleClipboardPaste({
              currentText,
              api,
              workspace,
              ...(readClipboard ? { readClipboard } : {}),
            }),
          );
          return;
        }
        const res = composeKey(composer, str, key, { ...sources, history: historyStore.list() });
        composer = res.state;
        if (res.cancel) {
          composerDraft = extractDraft(composer);
          composer = null;
          statusMessage = composerDraft ? 'Draft saved (press n to resume)' : '';
        } else if (res.launch) {
          if (!apiReady()) {
            statusMessage = 'No agent engine connected: cannot launch sessions';
          } else {
            historyStore.push(res.launch.prompt);
            await launch(res.launch);
            return;
          }
        }
        draw();
        return;
      }

      if (filterTyping) {
        if (isEscapeKey(str, key)) {
          view.filter = '';
          filterTyping = false;
        } else if (key.name === 'return' || key.name === 'enter') {
          filterTyping = false;
        } else if (key.name === 'backspace') {
          view.filter = view.filter.slice(0, -1);
        } else if (key.ctrl && key.name === 'u') {
          view.filter = '';
        } else if (key.name === 'up' || key.name === 'down') {
          filterTyping = false;
        } else if (isPrintable(str, key)) {
          view.filter += str;
        } else {
          return;
        }
        reread();
        if (filterTyping) sessionsState = { ...sessionsState, cursor: sessionsState.items.length ? 0 : -1 };
        draw();
        if (filterTyping || !(key.name === 'up' || key.name === 'down')) return;
      }

      if (prompt) {
        const res = handlePromptKey(prompt, str, key);
        if (res.action === 'cancel') {
          prompt = null;
          statusMessage = '';
          draw();
          return;
        }
        if (res.action === 'update') {
          prompt = res.prompt;
          draw();
          return;
        }
        if (res.action === 'submit') {
          const activePrompt = prompt;
          prompt = null;
          busy = true;
          try {
            await activePrompt.onSubmit(res.text);
          } catch (err) {
            statusMessage = err?.message ?? String(err);
          } finally {
            refreshDb();
            await refreshRemote();
            busy = false;
            draw();
          }
        }
        return;
      }

      if (((key.ctrl && key.name === 'k') || str === '\x0b') && !filterTyping && !prompt) {
        openPalette();
        return;
      }

      const inFilesInputMode =
        tab === 'files' &&
        !showApprovals &&
        !transcript &&
        !goalDetail &&
        !batchDraft &&
        !batchDetail &&
        filesState.mode !== 'tree';
      const isQuit = !inFilesInputMode && !showApprovals && !transcript && !goalDetail && !batchDraft && !batchDetail && (str === 'q' || key.name === 'q');
      if (isQuit) {
        cleanup();
        resolve();
        return;
      }

      const keyInput = isEscapeKey(str, key)
        ? { ...key, name: 'escape', sequence: '\x1b' }
        : (key && (key.name || key.sequence) ? key : str);

      if (inFilesInputMode) {
        await handleFilesKey(str, keyInput);
        return;
      }

      if (showApprovals) {
        if (!approvalsState.replyMode && (isEscapeKey(str, key) || str === 'q' || key.name === 'q')) {
          showApprovals = false;
          statusMessage = '';
          draw();
          return;
        }
        const { state: nextApr, intent } = approvalsKey(approvalsState, keyInput);
        approvalsState = nextApr;
        if (intent) {
          if (!apiReady()) {
            statusMessage = 'Relie server is not running (no API connection)';
            draw();
            return;
          }
          busy = true;
          try {
            if (intent.type === 'approve') {
              await api.answerApproval(intent.id, {
                allow: true,
                ...(intent.always ? { always: true } : {}),
              });
              statusMessage = intent.always ? `Approved ${intent.id} for session` : `Approved ${intent.id}`;
            } else if (intent.type === 'deny') {
              await api.answerApproval(intent.id, {
                allow: false,
                ...(intent.message ? { message: intent.message } : {}),
              });
              statusMessage = `Denied ${intent.id}`;
            } else if (intent.type === 'answer') {
              await api.answerApproval(intent.id, { allow: true, answers: intent.answers });
              statusMessage = `Answered ${intent.id}`;
            }
            await refreshRemote();
          } catch (err) {
            statusMessage = `Approval failed: ${err?.message ?? err}`;
          } finally {
            busy = false;
          }
        }
        draw();
        return;
      }

      if (transcript) {
        if (str === 'y') {
          await quickApprove({ sessionId: transcript.session?.id, goalId: transcript.session?.goalId ?? null });
          return;
        }
        if (str === 'X') {
          confirmCloseSession(transcript.session);
          return;
        }
        if (str === 'w') {
          await openWindowFor(transcript.session);
          if (transcript) transcript = { ...transcript, turns: getTurns(db, transcript.session.id) };
          draw();
          return;
        }
        if (key.name === 'return' || key.name === 'enter') {
          // Reply / queue / steer from here without leaving the cockpit.
          const session = transcript.session;
          await openChatSession(session);
          if (transcript) transcript = { ...transcript, turns: getTurns(db, session.id) };
          draw();
          return;
        }
        const next = transcriptKey(
          { ...transcript, height: stdout.rows, width: stdout.columns },
          keyInput
        );
        if (next?.back) {
          markSeen(getSession(db, transcript.session.id) ?? transcript.session);
          transcript = null;
          statusMessage = '';
          draw();
          return;
        }
        if (next && next.scroll !== transcript.scroll) {
          transcript = { ...transcript, scroll: next.scroll };
          draw();
        }
        return;
      }

      if (batchDraft) {
        const { state: nextDraft, intent } = batchDraftKey(batchDraft, keyInput);
        batchDraft = nextDraft;
        if (!intent) {
          draw();
          return;
        }
        if (intent.type === 'cancel') {
          batchDraft = null;
          statusMessage = '';
          draw();
          return;
        }
        if (intent.type === 'launchBatch') {
          const draft = intent.draft;
          const activeTasks = (draft?.tasks ?? []).filter((t) => !(t?.skip ?? t?.skipped));
          if (activeTasks.length === 0) {
            statusMessage = 'No active tasks in draft';
            draw();
            return;
          }
          if (!apiReady()) {
            statusMessage = 'Relie server is not running (no API connection)';
            draw();
            return;
          }
          busy = true;
          try {
            const created = await api.startBatch(batchLaunchRequest(draft));
            const startedBatch = created?.batch ?? (created?.id != null ? safe(() => getBatch(db, created.id), null) : null);
            batchDraft = null;
            if (startedBatch) {
              batchDetail = buildBatchDetailState(startedBatch, null, db);
            }
            const batchId = startedBatch?.id ?? created?.id;
            statusMessage = batchId != null ? `Started batch #${batchId}` : 'Started batch';
            refreshDb();
            await refreshRemote();
          } catch (err) {
            statusMessage = `Launch batch failed: ${err?.message ?? err}`;
          } finally {
            busy = false;
            draw();
          }
        }
        return;
      }

      if (batchDetail) {
        const { state: nextBatch, intent } = batchViewKey(batchDetail, keyInput);
        batchDetail = nextBatch;
        if (!intent) {
          draw();
          return;
        }
        if (intent.type === 'back') {
          batchDetail = null;
          statusMessage = '';
          refreshDb();
          draw();
          return;
        }
        if (intent.type === 'viewTaskTranscript') {
          if (!intent.sessionId) {
            statusMessage = 'Task has no session yet';
            draw();
            return;
          }
          const sess = getSession(db, intent.sessionId) ?? {
            id: intent.sessionId,
            title: intent.task?.title ?? intent.sessionId,
            engine: intent.task?.engine ?? 'claude',
            status: intent.task?.status ?? 'idle',
          };
          transcript = {
            session: sess,
            turns: getTurns(db, intent.sessionId),
            scroll: 0,
          };
          statusMessage = '';
          draw();
          return;
        }
        if (!apiReady()) {
          statusMessage = 'Relie server is not running (no API connection)';
          draw();
          return;
        }
        busy = true;
        try {
          const bid = intent.batch.id;
          if (intent.type === 'mergeBatch') {
            await api.mergeBatch(bid);
            statusMessage = `Merged batch #${bid}`;
          } else if (intent.type === 'prBatch') {
            const res = await api.openBatchPr(bid);
            statusMessage = `Opened a pull request for batch #${bid}${res?.prUrl ? `: ${res.prUrl}` : ''}`;
          } else if (intent.type === 'cancelBatch') {
            await api.cancelBatch(bid);
            statusMessage = `Cancelled batch #${bid}`;
          } else if (intent.type === 'retryBatch') {
            const res = await api.retryBatchTasks(bid, intent.engine ? { engine: intent.engine } : {});
            const n = Array.isArray(res?.retried) ? res.retried.length : 0;
            statusMessage = `Relaunched ${n} failed task(s) in batch #${bid}${intent.engine ? ` on ${intent.engine}` : ''}`;
          } else if (intent.type === 'resolveBatch') {
            if (intent.engine) await api.resolveBatch(bid, { engine: intent.engine });
            else await api.resolveBatch(bid);
            statusMessage = `Launched resolver session for batch #${bid}${intent.engine ? ` on ${intent.engine}` : ''} — select it and press v to watch; M/r/F once it reports back`;
          } else if (intent.type === 'reviewBatch') {
            await api.startReview(bid);
            statusMessage = `Started review for batch #${bid}`;
          } else if (intent.type === 'fixBatch') {
            const reviewId = batchDetail?.summary?.latestReview?.id ?? intent.batch?.reviews?.[intent.batch.reviews.length - 1]?.id ?? null;
            if (intent.engine) await api.fixWave(bid, { reviewId, engine: intent.engine });
            else await api.fixWave(bid, reviewId);
            statusMessage = `Spawned fix wave for batch #${bid}${intent.engine ? ` on ${intent.engine}` : ''}`;
          }
          refreshDb();
          await refreshRemote();
        } catch (err) {
          statusMessage = err?.message ?? String(err);
          // A failed merge can still change state (e.g. a recorded conflict task), so show it.
          try {
            refreshDb();
            await refreshRemote();
          } catch {
            // Keep the original error message.
          }
        } finally {
          busy = false;
          draw();
        }
        return;
      }

      if (goalDetail) {
        if (str === 'y' && !goalDetail.filterTyping) {
          const gs = visibleGoalSessions(goalDetail)[goalDetail.cursor];
          await quickApprove({ sessionId: gs?.id ?? null, goalId: goalDetail.goal?.id ?? null });
          return;
        }
        const { state: nextGoal, intent } = goalViewKey(goalDetail, keyInput);
        goalDetail = nextGoal;
        if (!intent) {
          draw();
          return;
        }
        if (intent.type === 'back') {
          goalDetail = null;
          statusMessage = '';
          refreshDb();
          draw();
          return;
        }
        if (intent.type === 'viewTranscript') {
          markSeen(intent.session);
          transcript = {
            session: intent.session,
            turns: getTurns(db, intent.session.id),
            scroll: 0,
          };
          statusMessage = '';
          draw();
          return;
        }
        if (intent.type === 'chat') {
          await openChatSession(intent.session);
          return;
        }
        if (intent.type === 'resume') {
          await resumeSession(intent.session);
          return;
        }
        if (intent.type === 'openWindow') {
          await openWindowFor(intent.session, { resume: intent.resume });
          return;
        }
        if (intent.type === 'newSession') {
          openComposer({ goal: goalDetail.goal });
          return;
        }
        if (intent.type === 'closeSession') {
          confirmCloseSession(intent.session);
          return;
        }
        if (intent.type === 'openBatchDraft') {
          batchDraft = { draft: openBatchDraft(db, intent.goal, intent.steps), cursor: 0 };
          statusMessage = '';
          draw();
          if (apiReady() && typeof api.models === 'function') {
            api.models().then((models) => {
              if (!batchDraft?.draft || !models) return;
              batchDraft = { ...batchDraft, draft: { ...batchDraft.draft, models } };
              draw();
            }).catch(() => {});
          }
          return;
        }
        if (intent.type === 'openBatch') {
          batchDetail = buildBatchDetailState(intent.batch, null, db);
          statusMessage = '';
          draw();
          if (apiReady()) {
            await refreshRemote();
            draw();
          }
          return;
        }
        if (intent.type === 'setStatus') {
          prompt = {
            label: `Status for Goal #${intent.goal.id} (open/working/waiting/blocked/done/dropped)`,
            text: '',
            onSubmit: async (text) => {
              const nextStatus = text.trim().toLowerCase();
              if (!nextStatus) return;
              if (apiReady()) {
                await api.updateGoal(intent.goal.id, { status: nextStatus });
              } else {
                const ok = setGoalStatus(db, intent.goal.id, nextStatus);
                if (!ok) throw new Error(`Cannot transition goal #${intent.goal.id} to ${nextStatus}`);
              }
              statusMessage = `Goal #${intent.goal.id} -> ${nextStatus}`;
            },
          };
          draw();
          return;
        }
        if (intent.type === 'addNote') {
          prompt = {
            label: `Note for Goal #${intent.goal.id}`,
            text: '',
            onSubmit: async (text) => {
              const trimmed = text.trim();
              if (!trimmed) return;
              addNote(db, intent.goal.id, trimmed);
              statusMessage = `Added note to Goal #${intent.goal.id}`;
            },
          };
          draw();
          return;
        }
        if (intent.type === 'setRules') {
          prompt = {
            label: `Rules for Goal #${intent.goal.id} (empty clears)`,
            text: intent.goal.rules ?? '',
            onSubmit: async (text) => {
              const trimmed = text.trim();
              if (apiReady()) {
                await api.updateGoal(intent.goal.id, { rules: trimmed });
              } else {
                updateGoal(db, intent.goal.id, { rules: trimmed });
              }
              statusMessage = trimmed
                ? `Updated rules for Goal #${intent.goal.id}`
                : `Cleared rules for Goal #${intent.goal.id}`;
            },
          };
          draw();
          return;
        }
        if (intent.type === 'manageLoop') {
          ensureLoopsSchema(db);
          const templates = safe(() => listLoopTemplates(db), []);
          const currentTpl = intent.loop ? templates.find((t) => t.id === intent.loop.templateId) : null;
          const names = templates.map((t) => t.name).join(', ') || 'none';
          prompt = {
            label: `Loop for Goal #${intent.goal.id} [${names} | detach]`,
            text: currentTpl?.name ?? '',
            onSubmit: async (text) => {
              const trimmed = text.trim();
              if (!trimmed || trimmed.toLowerCase() === 'detach') {
                const detached = detachGoalLoop(db, intent.goal.id);
                statusMessage = detached
                  ? `Detached loop from Goal #${intent.goal.id}`
                  : `No loop attached to Goal #${intent.goal.id}`;
                return;
              }
              const tpl = getLoopTemplate(db, trimmed);
              if (!tpl) {
                throw new Error(`Loop template "${trimmed}" not found`);
              }
              attachGoalLoop(db, { goalId: intent.goal.id, templateId: tpl.id });
              statusMessage = `Attached loop "${tpl.name}" to Goal #${intent.goal.id}`;
            },
          };
          draw();
          return;
        }
        busy = true;
        try {
          if (intent.type === 'closeGoal') {
            if (apiReady()) {
              await api.updateGoal(intent.goal.id, { status: 'done' });
            } else {
              setGoalStatus(db, intent.goal.id, 'done');
            }
            statusMessage = `Closed Goal #${intent.goal.id}`;
          } else if (intent.type === 'reopenGoal') {
            if (apiReady()) {
              await api.reopenGoal(intent.goal.id);
            } else {
              reopenGoal(db, intent.goal.id);
            }
            statusMessage = `Reopened Goal #${intent.goal.id}`;
          } else if (intent.type === 'toggleAutopilot') {
            if (apiReady()) {
              await api.updateGoal(intent.goal.id, { autopilot: intent.autopilot });
            } else {
              updateGoal(db, intent.goal.id, { autopilot: intent.autopilot });
            }
            statusMessage = `Goal #${intent.goal.id} autopilot ${intent.autopilot ? 'on' : 'off'}`;
          } else if (intent.type === 'pauseGoal') {
            if (apiReady() && typeof api.pauseGoal === 'function') {
              await api.pauseGoal(intent.goal.id);
            } else {
              const loop = safe(() => getGoalLoop(db, intent.goal.id), null);
              if (loop) {
                updateGoalLoopState(db, intent.goal.id, {
                  state: { ...(loop.state ?? {}), paused: true, pauseReason: 'paused by user' },
                });
              } else {
                updateGoal(db, intent.goal.id, { autopilot: false });
              }
            }
            statusMessage = `Paused Goal #${intent.goal.id}`;
          } else if (intent.type === 'resumeGoal') {
            let batchNote = '';
            if (apiReady() && typeof api.resumeGoal === 'function') {
              const res = await api.resumeGoal(intent.goal.id);
              batchNote = res?.batch?.message ? ` — ${res.batch.message}` : '';
            } else {
              const loop = safe(() => getGoalLoop(db, intent.goal.id), null);
              if (loop) {
                const { pendingStops = [], approvedStops = [], ...kept } = loop.state ?? {};
                const approved = normalizeStopKeys([
                  ...(Array.isArray(approvedStops) ? approvedStops : []),
                  ...(Array.isArray(pendingStops) ? pendingStops : []),
                ]);
                updateGoalLoopState(db, intent.goal.id, {
                  consecutiveFailures: 0,
                  state: {
                    ...kept,
                    ...(approved.length ? { approvedStops: approved } : {}),
                    paused: false,
                    pauseReason: null,
                    resumedByUser: true,
                  },
                });
              }
              updateGoal(db, intent.goal.id, { autopilot: true });
            }
            statusMessage = `Resumed Goal #${intent.goal.id}${batchNote}`;
          } else if (intent.type === 'gateAction') {
            const gate = intent.gate ?? intent.gates?.[0] ?? null;
            if (!gate) {
              statusMessage = `No open gates for Goal #${intent.goal.id}`;
            } else if (!apiReady()) {
              statusMessage = 'Relie server is not running (no API connection)';
            } else if (isPushGate(gate)) {
              await api.approveProposal(gate.id);
              statusMessage = `Approved push gate #${gate.id}`;
            } else {
              await api.gateCommit(gate.id);
              statusMessage = `Committed gate #${gate.id}`;
            }
          } else if (intent.type === 'approveStep') {
            if (!apiReady()) {
              statusMessage = 'Relie server is not running (no API connection)';
            } else {
              await api.approveProposal(intent.step.id);
              statusMessage = `Approved step #${intent.step.id}`;
            }
          } else if (intent.type === 'dismissStep') {
            if (!apiReady()) {
              statusMessage = 'Relie server is not running (no API connection)';
            } else {
              await api.dismissProposal(intent.step.id);
              statusMessage = `Dismissed step #${intent.step.id}`;
            }
          }
          refreshDb();
          await refreshRemote();
        } catch (err) {
          statusMessage = err?.message ?? String(err);
        } finally {
          busy = false;
          draw();
        }
        return;
      }

      if (str === '.') {
        await jumpNextInbox();
        return;
      }

      if (str === 'A') {
        showApprovals = true;
        statusMessage = '';
        await refreshRemote();
        draw();
        return;
      }

      if (str === '?' && tab !== 'files') {
        help = true;
        draw();
        return;
      }

      if (str === 'n' && tab !== 'config' && tab !== 'files') {
        openComposer();
        return;
      }
      if (key.name === 'tab') {
        tab = tab === 'goals' ? 'sessions' : tab === 'sessions' ? 'config' : tab === 'config' ? 'files' : 'goals';
        statusMessage = '';
        refreshDb();
        draw();
        return;
      }

      if (str === '1' || key.name === '1') {
        if (tab !== 'goals') {
          tab = 'goals';
          statusMessage = '';
          refreshDb();
          draw();
        }
        return;
      }

      if (str === '2' || key.name === '2') {
        if (tab !== 'sessions') {
          tab = 'sessions';
          statusMessage = '';
          refreshDb();
          draw();
        }
        return;
      }

      if (str === '3' || key.name === '3') {
        if (tab !== 'config') {
          tab = 'config';
          statusMessage = '';
          refreshDb();
          draw();
        }
        return;
      }

      if (str === '4' || key.name === '4') {
        if (tab !== 'files') {
          tab = 'files';
          statusMessage = '';
          refreshDb();
          draw();
        }
        return;
      }

      if (tab === 'files') {
        await handleFilesKey(str, keyInput);
        return;
      }

      if (tab === 'config') {
        const intent = configViewKey(keyInput, configState);
        const list = configState[configState.section] ?? [];
        if (intent.type === 'move') {
          const nextIdx = list.length === 0 ? 0 : Math.max(0, Math.min((configState.selectedIndex ?? 0) + intent.delta, list.length - 1));
          configState = { ...configState, selectedIndex: nextIdx };
          draw();
          return;
        }
        if (intent.type === 'section') {
          configState = { ...configState, section: intent.section, selectedIndex: 0 };
          statusMessage = '';
          draw();
          return;
        }
        if (intent.type === 'toggle' && intent.section === 'reminders' && intent.item) {
          const nextDone = Boolean(intent.item.enabled);
          updateTaskDb(db, intent.item.id, { done: nextDone });
          statusMessage = nextDone ? `Completed reminder #${intent.item.id}` : `Reopened reminder #${intent.item.id}`;
          refreshDb();
          draw();
          return;
        }
        if (intent.type === 'toggle' && intent.section === 'settings' && intent.item) {
          const options = Array.isArray(intent.item.options) ? intent.item.options : [];
          if (options.length > 0) {
            const curIdx = options.indexOf(intent.item.value);
            const nextVal = options[(curIdx + 1) % options.length];
            const patch = { [intent.item.key]: nextVal };
            if (intent.item.key === 'agyPermissionMode' && nextVal !== 'bypassPermissions') {
              patch.agyDangerouslySkipPermissions = false;
            }
            if (workspace) {
              writeWorkspaceSettings(workspace, patch);
            }
            if (typeof api?.patchSettings === 'function') {
              try {
                await api.patchSettings(patch);
              } catch {
                // Local settings.json already persisted; ignore remote sync errors.
              }
            }
            const displayVal = nextVal === '' ? 'inherit' : nextVal;
            statusMessage = `${intent.item.label}: ${displayVal}`;
            refreshDb();
            draw();
          }
          return;
        }
        if (intent.type === 'delete' && intent.item) {
          const label = intent.item.name ?? intent.item.title ?? `#${intent.item.id}`;
          prompt = {
            confirm: true,
            label: `Delete ${intent.section.slice(0, -1)} ${label}? [y/N]`,
            text: '',
            onSubmit: async () => {
              if (intent.section === 'links') {
                db.prepare('DELETE FROM links WHERE name = ?1 COLLATE NOCASE').run(intent.item.name);
                db.prepare("DELETE FROM project_items WHERE kind = 'link' AND ref = ?1 COLLATE NOCASE").run(intent.item.name);
              } else if (intent.section === 'projects') {
                deleteProjectDb(db, intent.item.name);
              } else if (intent.section === 'notes') {
                deleteNoteDb(db, intent.item.id);
              } else if (intent.section === 'reminders') {
                deleteTaskDb(db, intent.item.id);
              }
              statusMessage = `Deleted ${label}`;
              refreshDb();
              draw();
            },
          };
          draw();
          return;
        }
        if (intent.type === 'add') {
          const singular = intent.section.slice(0, -1);
          const hint = intent.section === 'links' ? 'name=path' : singular;
          prompt = {
            label: `Add ${hint}`,
            text: '',
            onSubmit: async (text) => {
              const trimmed = text.trim();
              if (!trimmed) return;
              if (intent.section === 'links') {
                const eq = trimmed.indexOf('=');
                if (eq <= 0) {
                  statusMessage = 'Use name=path';
                } else {
                  const name = trimmed.slice(0, eq).trim().replace(/^@+/, '');
                  const p = trimmed.slice(eq + 1).trim();
                  db.prepare('INSERT OR REPLACE INTO links (name, path, created_at) VALUES (?1, ?2, ?3)').run(name, p, new Date().toISOString());
                  statusMessage = `Added link @${name}`;
                }
              } else if (intent.section === 'projects') {
                setProjectMeta(db, { name: trimmed });
                statusMessage = `Added project ${trimmed}`;
              } else if (intent.section === 'notes') {
                addNoteDb(db, trimmed);
                statusMessage = 'Added note';
              } else if (intent.section === 'reminders') {
                addTaskDb(db, { title: trimmed });
                statusMessage = `Added reminder ${trimmed}`;
              }
              refreshDb();
              draw();
            },
          };
          draw();
          return;
        }
        if (intent.type === 'edit' && intent.item) {
          if (intent.section === 'settings') {
            const isSecret = intent.item.kind === 'secret';
            prompt = {
              label: isSecret
                ? `${intent.item.label} (blank to clear)`
                : `${intent.item.label} (blank for CLI default)`,
              text: isSecret ? '' : String(intent.item.value ?? ''),
              onSubmit: async (text) => {
                const nextVal = text.trim();
                const patch = { [intent.item.key]: nextVal };
                if (workspace) {
                  if (isSecret) {
                    writeProviderSecrets(workspace, patch);
                  } else {
                    writeWorkspaceSettings(workspace, patch);
                  }
                }
                if (!isSecret && typeof api?.patchSettings === 'function') {
                  try {
                    await api.patchSettings(patch);
                  } catch {
                    // Local settings.json already persisted; ignore remote sync errors.
                  }
                }
                statusMessage = isSecret
                  ? `${intent.item.label}: ${nextVal ? 'encrypted in secrets/providers.enc.json' : 'cleared'}`
                  : `${intent.item.label}: ${nextVal || '(CLI default)'}`;
                refreshDb();
                draw();
              },
            };
            draw();
            return;
          }
          const initial = intent.section === 'links'
            ? intent.item.path ?? ''
            : intent.section === 'projects'
              ? intent.item.category ?? ''
              : intent.section === 'notes'
                ? intent.item.text ?? ''
                : intent.item.title ?? '';
          prompt = {
            label: intent.section === 'links' ? `Path for @${intent.item.name}` : intent.section === 'projects' ? `Category for ${intent.item.name}` : 'Edit text',
            text: initial,
            onSubmit: async (text) => {
              const trimmed = text.trim();
              if (!trimmed && intent.section !== 'projects') return;
              if (intent.section === 'links') {
                db.prepare('UPDATE links SET path = ?2 WHERE name = ?1').run(intent.item.name, trimmed);
              } else if (intent.section === 'projects') {
                setProjectMeta(db, { name: intent.item.name, category: trimmed });
              } else if (intent.section === 'notes') {
                updateNoteDb(db, intent.item.id, trimmed);
              } else if (intent.section === 'reminders') {
                updateTaskDb(db, intent.item.id, { title: trimmed });
              }
              statusMessage = 'Updated';
              refreshDb();
              draw();
            },
          };
          draw();
          return;
        }
        if (intent.type === 'rename' && intent.item) {
          prompt = {
            label: `Rename ${intent.item.name} to`,
            text: intent.item.name,
            onSubmit: async (text) => {
              const nextName = text.trim().replace(/^@+/, '');
              if (!nextName || nextName === intent.item.name) return;
              if (intent.section === 'links') {
                db.prepare('UPDATE links SET name = ?2 WHERE name = ?1').run(intent.item.name, nextName);
                db.prepare("UPDATE project_items SET ref = ?2 WHERE kind = 'link' AND ref = ?1").run(intent.item.name, nextName);
              } else if (intent.section === 'projects') {
                renameProjectDb(db, intent.item.name, nextName);
              }
              statusMessage = `Renamed to ${nextName}`;
              refreshDb();
              draw();
            },
          };
          draw();
          return;
        }
        if (intent.type === 'tag' && intent.item) {
          prompt = {
            label: 'Project tag (empty to clear)',
            text: intent.item.project ?? '',
            onSubmit: async (text) => {
              const proj = text.trim() || null;
              if (intent.section === 'links') {
                tagProjectItem(db, { kind: 'link', ref: intent.item.name, project: proj });
              } else if (intent.section === 'reminders') {
                updateTaskDb(db, intent.item.id, { project: proj });
              }
              statusMessage = proj ? `Tagged [${proj}]` : 'Cleared project tag';
              refreshDb();
              draw();
            },
          };
          draw();
          return;
        }
        return;
      }

      if (tab === 'goals') {
        if (str === 'y') {
          const items = activeGoals(goalsState.goals ?? []);
          const cur = Math.max(0, Math.min(items.length - 1, goalsState.cursor ?? 0));
          const goal = items[cur] ?? null;
          await quickApprove({ goalId: goal?.id ?? null });
          return;
        }
        const { state: next, intent } = goalsKey(goalsState, keyInput);
        if (intent?.type === 'openGoal') {
          openGoalDetail(intent.goal);
          return;
        }
        if (next.cursor !== goalsState.cursor) {
          goalsState = { ...goalsState, cursor: next.cursor };
          statusMessage = '';
          draw();
        }
        return;
      }

      const items = sessionsState.items;
      const cursor = sessionsState.cursor;
      const page = Math.max(1, (stdout.rows || 24) - HEADER_LINES - FOOTER_LINES - 2);

      if (key.name === 'up' || str === 'k') {
        if (items.length > 0) moveTo((cursor - 1 + items.length) % items.length);
        return;
      }
      if (key.name === 'down' || str === 'j') {
        if (items.length > 0) moveTo((cursor + 1) % items.length);
        return;
      }
      if (key.name === 'pageup') return moveTo(cursor - page);
      if (key.name === 'pagedown') return moveTo(cursor + page);
      if (key.name === 'home') return moveTo(0);
      if (key.name === 'end') return moveTo(items.length - 1);
      if (str === ']' || str === '[' || str === 'f' || str === 'd') {
        const idx = jumpProject(items, cursor, str === ']' || str === 'f' ? 1 : -1);
        if (idx >= 0) moveTo(idx);
        return;
      }

      if (str === '/') {
        filterTyping = true;
        statusMessage = '';
        draw();
        return;
      }

      if (isEscapeKey(str, key)) {
        if (view.filter) {
          view.filter = '';
          reread();
        } else {
          tab = 'goals';
          statusMessage = '';
          refreshDb();
        }
        draw();
        return;
      }

      if (str === 'c' || key.name === 'c') {
        view.showClosed = !view.showClosed;
        reread();
        statusMessage = '';
        draw();
        return;
      }

      if (str === 'F') {
        view.goalFilter = nextGoalFilter(view.goalFilter);
        reread();
        statusMessage = '';
        draw();
        return;
      }

      if (str === 'b') {
        view.groupByGoal = !view.groupByGoal;
        reread();
        statusMessage = '';
        draw();
        return;
      }

      if (str === 'e') {
        view.showEmpty = !view.showEmpty;
        reread();
        statusMessage = '';
        draw();
        return;
      }

      if (str === 'r') {
        refreshDb();
        await refreshRemote();
        statusMessage = 'Refreshed';
        draw();
        return;
      }

      const selectedEntry = cursor >= 0 && cursor < items.length ? items[cursor] : null;

      if (str === 'y') {
        await quickApprove({
          sessionId: selectedEntry?.session?.id ?? null,
          goalId: selectedEntry?.goalId ?? selectedEntry?.session?.goalId ?? null,
        });
        return;
      }

      if (str === 'Z') {
        const keys = new Set(sessionsState.list.rows.filter((r) => r.kind === 'project').map((r) => r.key));
        const anyOpen = [...keys].some((k) => !view.collapsed.has(k));
        view.collapsed = anyOpen ? keys : new Set();
        reread();
        draw();
        return;
      }

      if (key.name === 'left' || str === 'h' || str === 'z') {
        if (!selectedEntry) return;
        let anchor = (it) => it.key === selectedEntry.key;
        if (selectedEntry.type === 'project') {
          if (str === 'z') view.collapsed.delete(selectedEntry.key);
          else return;
        } else if (selectedEntry.goalKey && view.expandedGoals.has(selectedEntry.goalKey)) {
          view.expandedGoals.delete(selectedEntry.goalKey);
          anchor = (it) => it.goalKey === selectedEntry.goalKey;
        } else {
          view.collapsed.add(selectedEntry.key);
        }
        reread();
        const idx = sessionsState.items.findIndex(anchor);
        if (idx >= 0) sessionsState = { ...sessionsState, cursor: idx };
        draw();
        return;
      }

      if (selectedEntry?.type === 'project') {
        if (key.name === 'right' || str === 'l' || str === 'v' || key.name === 'return' || key.name === 'enter' || str === ' ') {
          view.collapsed.delete(selectedEntry.key);
          reread();
          const idx = sessionsState.items.findIndex((it) => it.key === selectedEntry.key);
          if (idx >= 0) sessionsState = { ...sessionsState, cursor: idx };
          draw();
        }
        return;
      }

      if (str === 'o' || str === 'G') {
        const goalId = selectedEntry?.goalId ?? selectedEntry?.session?.goalId;
        if (goalId != null) {
          openGoalDetail(goalId);
        } else {
          statusMessage = selectedEntry?.session
            ? `Session ${selectedEntry.session.id} is not linked to a goal`
            : 'Selected item has no goal';
          draw();
        }
        return;
      }

      if (selectedEntry?.type === 'goal') {
        if (key.name === 'right' || str === 'l' || str === 'v' || key.name === 'return' || key.name === 'enter' || str === ' ') {
          openGoalDetail(selectedEntry.goalId);
        }
        return;
      }

      if (selectedEntry?.type === 'more') {
        if (key.name === 'right' || str === 'l' || str === 'v' || key.name === 'return' || key.name === 'enter' || str === ' ') {
          view.expandedGoals.add(selectedEntry.goalKey);
          reread();
          draw();
        }
        return;
      }

      const selected = selectedEntry?.session ?? null;
      if (!selected) return;

      if (str === 'x') {
        if (!apiReady()) {
          statusMessage = 'Relie server is not running (no API connection)';
          draw();
          return;
        }
        busy = true;
        try {
          await api.stopSession(selected.id);
          statusMessage = `Stopped ${selected.id}`;
          refreshDb();
          await refreshRemote();
        } catch (err) {
          statusMessage = `Stop failed: ${err?.message ?? err}`;
        } finally {
          busy = false;
          draw();
        }
        return;
      }

      if (str === 'X') {
        confirmCloseSession(selected);
        return;
      }

      if (str === 'g') {
        if (!apiReady()) {
          statusMessage = 'Relie server is not running (no API connection)';
          draw();
          return;
        }
        prompt = {
          label: `Link ${selected.id} to goal # (empty to unlink)`,
          text: selected.goalId != null ? String(selected.goalId) : '',
          onSubmit: async (text) => {
            const trimmed = text.trim().replace(/^#/, '');
            if (!trimmed) {
              await api.setSessionGoal(selected.id, null);
              statusMessage = `Unlinked ${selected.id} from goal`;
              return;
            }
            if (!/^\d+$/.test(trimmed)) {
              throw new Error(`Invalid goal id: ${trimmed}`);
            }
            const goalId = Number.parseInt(trimmed, 10);
            await api.setSessionGoal(selected.id, goalId);
            statusMessage = `Linked ${selected.id} to goal #${goalId}`;
          },
        };
        draw();
        return;
      }

      if (str === 'w' || str === 'W') {
        await openWindowFor(selected, { resume: str === 'W' });
        return;
      }

      if (str === 'v' || str === 'l' || key.name === 'right') {
        markSeen(selected);
        transcript = {
          session: selected,
          turns: getTurns(db, selected.id),
          scroll: 0,
        };
        statusMessage = '';
        draw();
        return;
      }

      if (str === 'R') {
        await resumeSession(selected);
        return;
      }

      if (key.name === 'return' || key.name === 'enter') {
        await openChatSession(selected);
      }
    };

    activeKeypress = onKeypress;
    stdin.on('keypress', onKeypress);
  });
}

function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
