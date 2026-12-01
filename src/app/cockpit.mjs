import readline from 'node:readline';
import { createApi, modelSettingKey } from '../infra/api.mjs';
import { decide, listParked, listProposals } from '../infra/db/board.mjs';
import { getGoal, listGoals } from '../infra/db/goals.mjs';
import { listProjects, projectTree, unfiledSessions } from '../infra/db/projects.mjs';
import { getSession, getTurns, listGoalSessions } from '../infra/db/sessions.mjs';
import { composeKey, newComposer, renderComposer } from './compose.mjs';
import { buildSources } from './input.mjs';
import { resumeCommand, runResume } from './resume.mjs';
import { boardKey, renderBoardView } from './views/board.mjs';
import { goalViewKey, renderGoalView } from './views/goal.mjs';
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
  clearScreen: '\x1b[2J\x1b[H',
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
  groupByGoal: false,
  collapsed: new Set(),
  expandedGoals: new Set(),
  filter: '',
};

function goalTitles(db) {
  return new Map(safe(() => listGoals(db), []).map((g) => [g.id, g.title]));
}

function readSessionsState(db, view = DEFAULT_VIEW, prevItems = [], prevCursor = -1) {
  const tree = cockpitTree(db, { includeClosed: view.showClosed });
  const list = buildSessionList(tree, { ...view, goals: goalTitles(db) });
  const cursor = keepCursorById(prevItems, prevCursor, list.items, itemId);
  return { tree, list, items: list.items, cursor };
}

function readBoardState(db, prevProposals = [], prevCursor = -1) {
  const goals = listGoals(db);
  const proposals = listProposals(db);
  const parked = listParked(db);
  const cursor = keepCursorById(prevProposals, prevCursor, proposals, (p) => p.id);
  return { goals, proposals, parked, cursor };
}

function renderTabs(tab) {
  const sessions =
    tab === 'sessions'
      ? `${ANSI.reverse}${ANSI.bold}[1: Sessions]${ANSI.reset}`
      : `${ANSI.dim}1: Sessions${ANSI.reset}`;
  const board =
    tab === 'board'
      ? `${ANSI.reverse}${ANSI.bold}[2: Board]${ANSI.reset}`
      : `${ANSI.dim}2: Board${ANSI.reset}`;
  return `${ANSI.bold}Relie Cockpit${ANSI.reset}  ${sessions}  ${board}`;
}

export const HELP = [
  ['Anywhere', ''],
  ['Tab / 1 / 2', 'switch Sessions / Board'],
  ['n', 'new session: prompt, engine, model, project, goal'],
  ['?', 'this help'],
  ['q / Ctrl+C', 'quit'],
  ['Sessions', ''],
  ['↑ ↓ / k j', 'move'],
  ['PgUp PgDn', 'page'],
  ['Home End / g G', 'first / last'],
  ['[ ]', 'previous / next project'],
  ['← / z', "fold a goal's older chats, else collapse the project · Z all"],
  ['Enter on ⋯', "show a goal's older chats"],
  ['→ / v', 'read the transcript (expands a collapsed project)'],
  ['w', 'open the chat in its own window (send messages there)'],
  ['W', 'resume the CLI session in a new window'],
  ['Enter', 'resume the CLI session here'],
  ['/', 'filter (words match title, project, #goal, engine, status)'],
  ['Esc', 'clear the filter'],
  ['f', 'cycle goal filter: all -> goals -> no-goal'],
  ['b', 'group sessions by goal (◈ #id / ◇ No goal)'],
  ['o', "open the highlighted session's goal (sessions & new chat)"],
  ['c / e', 'show closed sessions / empty projects'],
  ['Board', ''],
  ['g', 'switch focus between Goals and Proposals'],
  ['Enter / n', 'open selected goal / start a new session for it'],
  ['a / d / p', 'accept / decline / park selected proposal'],
  ['New session', ''],
  ['/  @', 'complete skills / repos, plugins and projects'],
  ['Ctrl+E Ctrl+O Ctrl+P', 'engine · model · project'],
  ['Ctrl+G', 'toggle "goal:" (starts a goal the chat works toward)'],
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
 * Supports Sessions tab, Board tab, Transcript sub-view, the New-session composer and help.
 */
export function render(state = {}) {
  if (state?.help) return renderHelp();
  if (state?.composer) {
    return renderComposer(state.composer, { width: state.width, sources: state.sources, status: state.statusMessage });
  }
  if (state?.transcript) {
    return renderTranscript({
      ...state.transcript,
      height: state.height,
      width: state.width,
    });
  }
  if (state?.goalDetail) {
    return renderGoalView({
      ...state.goalDetail,
      height: state.height,
      now: state.now ?? null,
      statusMessage: state.statusMessage ?? '',
    });
  }

  const tab = state?.tab === 'board' ? 'board' : 'sessions';
  const statusMessage = state?.statusMessage ?? '';

  if (tab === 'board') {
    const boardFrame = renderBoardView({
      goals: state?.goals ?? [],
      proposals: state?.proposals ?? [],
      parked: state?.parked ?? [],
      cursor: state?.cursor ?? 0,
      focus: state?.focus ?? 'proposals',
      goalCursor: state?.goalCursor ?? 0,
    });
    const lines = [renderTabs('board'), '', boardFrame];
    if (statusMessage) {
      lines.push('', `${ANSI.yellow}${statusMessage}${ANSI.reset}`);
    }
    lines.push(`${ANSI.dim}Tab/1-2 tabs · n new session · ? help · q quit${ANSI.reset}`);
    return lines.join('\n');
  }

  const tree = state?.tree ?? [];
  const cursor = state?.cursor ?? 0;
  const view = {
    showClosed: Boolean(state?.showClosed),
    showEmpty: Boolean(state?.showEmpty),
    goalFilter: state?.goalFilter ?? 'all',
    groupByGoal: Boolean(state?.groupByGoal),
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
  const lines = [renderTabs('sessions'), filterLine];

  if (tree.length === 0) {
    lines.push(`${ANSI.dim}(no projects)${ANSI.reset}`);
  } else if (list.rows.length === 0) {
    lines.push(`${ANSI.dim}${view.filter || view.goalFilter !== 'all' ? '(nothing matches the filter)' : '(no open sessions)'}${ANSI.reset}`);
  } else {
    const bodyHeight = state?.height ? Math.max(3, state.height - HEADER_LINES - FOOTER_LINES) : null;
    lines.push(...renderSessionList(list, { cursor, height: bodyHeight, now: state?.now ?? null }));
  }

  lines.push('');
  if (statusMessage) {
    lines.push(`${ANSI.yellow}${statusMessage}${ANSI.reset}`);
  }
  const closedState = view.showClosed ? 'on' : 'off';
  const byGoalState = view.groupByGoal ? 'on' : 'off';
  const empty = list.hiddenEmpty ? ` · e ${list.hiddenEmpty} empty` : '';
  lines.push(
    `${ANSI.dim}↑/↓ move · / filter · f ${view.goalFilter} · b by-goal (${byGoalState}) · o goal · n new · w window · Enter resume · c closed (${closedState})${empty} · ? help · q quit${ANSI.reset}`
  );

  return lines.join('\n');
}

/**
 * Renders a single cockpit frame for the given DB and tab ('sessions' | 'board').
 */
export function snapshot({ db, tab = 'sessions', includeClosed = false, cursor, statusMessage = '' } = {}) {
  const activeTab = tab === 'board' ? 'board' : 'sessions';
  if (activeTab === 'board') {
    const board = readBoardState(db);
    return render({
      tab: 'board',
      ...board,
      cursor: cursor ?? board.cursor,
      statusMessage,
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
  });
}

function setRaw(stdin, enabled) {
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
    stdin.setRawMode(enabled);
  }
}

/**
 * Renders a single non-interactive cockpit frame for the given tab (`sessions` or `board`).
 */
export function snapshotCockpit({ db, tab = 'sessions' } = {}) {
  return snapshot({ db, tab });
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
  stdin = process.stdin,
  stdout = process.stdout,
  spawn,
  api = null,
  openWindow = null,
  refreshMs = 2000,
  snapshot: isSnapshot = false,
  tab: initialTab = 'sessions',
} = {}) {
  let tab = initialTab === 'board' ? 'board' : 'sessions';

  if (isSnapshot) {
    stdout.write(`${snapshot({ db, tab })}\n`);
    return;
  }

  const relie = api ?? createApi({ workspace });
  const view = {
    showClosed: false,
    showEmpty: false,
    goalFilter: 'all',
    groupByGoal: false,
    collapsed: new Set(),
    expandedGoals: new Set(),
    filter: '',
  };
  let filterTyping = false;
  let sessionsState = readSessionsState(db, view);
  let boardState = { ...readBoardState(db), focus: 'proposals', goalCursor: 0 };
  let goalDetail = null;
  let transcript = null;
  let composer = null;
  let sources = buildSources({ projects: safe(() => listProjects(db), []) });
  let help = false;
  let statusMessage = '';
  let busy = false;

  const reread = () => {
    sessionsState = readSessionsState(db, view, sessionsState.items, sessionsState.cursor);
  };

  const refreshGoalDetail = (selectId = null) => {
    if (!goalDetail) return;
    const goal = getGoal(db, goalDetail.goal.id) ?? goalDetail.goal;
    const sessions = listGoalSessions(db, goal.id, { includeClosed: view.showClosed });
    const cursor = selectId
      ? Math.max(0, sessions.findIndex((s) => s.id === selectId))
      : keepCursorById(goalDetail.sessions, goalDetail.cursor, sessions, (s) => s.id);
    goalDetail = { goal, sessions, cursor: cursor < 0 ? 0 : cursor };
  };

  const refresh = () => {
    reread();
    boardState = {
      ...readBoardState(db, boardState.proposals, boardState.cursor),
      focus: boardState.focus,
      goalCursor: boardState.goalCursor,
    };
    refreshGoalDetail();
    if (transcript) {
      const updated = getSession(db, transcript.session.id);
      transcript = {
        ...transcript,
        session: updated ?? transcript.session,
        turns: getTurns(db, transcript.session.id),
      };
    }
  };

  const draw = () => {
    const size = { height: stdout.rows, width: stdout.columns };
    const frame = help
      ? render({ help: true })
      : composer
        ? render({ composer, sources, statusMessage, ...size })
        : transcript
          ? render({ transcript, ...size })
          : goalDetail
            ? render({ goalDetail, statusMessage, now: Date.now(), ...size })
            : tab === 'board'
              ? render({ tab: 'board', ...boardState, statusMessage })
              : render({ tab: 'sessions', ...sessionsState, ...view, filterTyping, statusMessage, now: Date.now(), ...size });
    stdout.write(`${ANSI.clearScreen}${frame}\n`);
  };

  const selectedItem = () => sessionsState.items[sessionsState.cursor] ?? null;

  const openGoalDetail = (goalOrId) => {
    const goal = typeof goalOrId === 'object' && goalOrId !== null ? goalOrId : getGoal(db, goalOrId);
    if (!goal) {
      statusMessage = 'Goal not found';
      draw();
      return;
    }
    const sessions = listGoalSessions(db, goal.id, { includeClosed: view.showClosed });
    goalDetail = { goal, sessions, cursor: 0 };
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

  const openComposer = ({ goal = null } = {}) => {
    const it = tab === 'sessions' ? selectedItem() : null;
    const prefer = goal?.project ?? (it && it.project !== NO_PROJECT ? it.project : null);
    composer = newComposer({
      projects: safe(() => listProjects(db), []),
      preferProject: prefer,
      ...(goal ? { goalId: goal.id, goalLabel: goal.shortTitle || goal.title } : {}),
    });
    statusMessage = relie.available() ? '' : 'Relie is not running: start the app to launch sessions';
    draw();
    if (!relie.available()) return;
    // Models and completion lists come from the server; keep typing while they load.
    Promise.all([
      relie.models().catch(() => null),
      relie.skills().catch(() => []),
      relie.links().catch(() => []),
      relie.plugins().catch(() => []),
    ]).then(([models, skills, links, plugins]) => {
      sources = buildSources({ skills, links, plugins, projects: safe(() => listProjects(db), []) });
      if (composer && models) {
        const fresh = newComposer({ projects: [], models });
        composer = { ...composer, models: fresh.models };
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
      if (spec.model && key) await relie.patchSettings({ [key]: spec.model });
      const created =
        spec.goalId != null
          ? await relie.startForGoal(spec.goalId, { prompt: spec.prompt, engine: spec.engine, model: spec.model || null })
          : await relie.createSession({ prompt: spec.prompt, engine: spec.engine, project: spec.project });
      composer = null;
      if (goalDetail && spec.goalId === goalDetail.goal.id) {
        refresh();
        refreshGoalDetail(created.id);
      } else {
        tab = 'sessions';
        view.filter = '';
        refresh();
        if (created.id) selectSession(created.id);
      }
      const where = spec.goalId != null ? `goal #${spec.goalId}` : (created.project ?? spec.project ?? 'General');
      statusMessage = `Launched ${created.id ?? 'session'} in ${where}. Press w to open its chat window`;
    } catch (err) {
      statusMessage = `Launch failed: ${err?.message ?? err}`;
    } finally {
      busy = false;
      draw();
    }
  };

  const openWindowFor = (session, { resume = false } = {}) => {
    try {
      if (resume) {
        const spec = resumeCommand(session, { workspace });
        if (!spec) {
          statusMessage = `Cannot resume ${session.id}: requires claude/agy session with cliId`;
          return draw();
        }
        (openWindow ?? openInNewWindow)({ title: session.shortTitle || session.title || session.id, ...spec }, spawn ? { spawn } : {});
      } else if (openWindow) {
        openWindow(session, { workspace });
      } else {
        openChatWindow(session, { workspace, ...(spawn ? { spawn } : {}) });
      }
      statusMessage = `Opened ${session.shortTitle || session.title || session.id} in a new window`;
    } catch (err) {
      statusMessage = `Could not open a window: ${err?.message ?? err}`;
    }
    draw();
  };

  readline.emitKeypressEvents(stdin);
  setRaw(stdin, true);
  if (typeof stdin.resume === 'function') {
    stdin.resume();
  }

  draw();

  return await new Promise((resolve) => {
    const timer =
      refreshMs > 0
        ? setInterval(() => {
            if (busy || composer || help) return;
            refresh();
            draw();
          }, refreshMs)
        : null;
    timer?.unref?.();

    const cleanup = () => {
      if (timer) clearInterval(timer);
      stdin.off('keypress', onKeypress);
      setRaw(stdin, false);
      if (stdin === process.stdin && typeof stdin.pause === 'function') {
        stdin.pause();
      }
    };

    const onKeypress = async (str, key = {}) => {
      if (busy) return;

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

      if (composer) {
        const res = composeKey(composer, str, key, sources);
        composer = res.state;
        if (res.cancel) {
          composer = null;
          statusMessage = '';
        } else if (res.launch) {
          if (!relie.available()) {
            statusMessage = 'Relie is not running: start the app to launch sessions';
          } else {
            await launch(res.launch);
            return;
          }
        }
        draw();
        return;
      }

      if (filterTyping) {
        if (key.name === 'escape') {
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
        sessionsState = readSessionsState(db, view, sessionsState.items, sessionsState.cursor);
        if (filterTyping) sessionsState = { ...sessionsState, cursor: sessionsState.items.length ? 0 : -1 };
        draw();
        if (filterTyping || !(key.name === 'up' || key.name === 'down')) return;
      }

      if (str === 'q' || key.name === 'q') {
        cleanup();
        resolve();
        return;
      }

      if (transcript) {
        const keyInput = key && (key.name || key.sequence) ? key : str;
        if (str === 'w') {
          openWindowFor(transcript.session);
          return;
        }
        const next = transcriptKey(
          { ...transcript, height: stdout.rows, width: stdout.columns },
          keyInput
        );
        if (next?.back) {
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

      const resumeHere = async (selected) => {
        if (!resumeCommand(selected, { workspace })) {
          statusMessage = `Cannot resume ${selected.id}: requires claude/agy session with cliId`;
          draw();
          return;
        }
        busy = true;
        setRaw(stdin, false);
        try {
          await runResume(selected, {
            ...(spawn ? { spawn } : {}),
            ...(workspace ? { workspace } : {}),
          });
          statusMessage = '';
        } catch (err) {
          statusMessage = `Resume failed: ${err?.message ?? err}`;
        } finally {
          refresh();
          setRaw(stdin, true);
          busy = false;
          draw();
        }
      };

      if (goalDetail) {
        const keyInput = key && (key.name || key.sequence) ? key : str;
        const { state: nextGoal, intent } = goalViewKey(goalDetail, keyInput);
        if (nextGoal.cursor !== goalDetail.cursor) {
          goalDetail = nextGoal;
          statusMessage = '';
          draw();
          return;
        }
        if (intent?.type === 'back') {
          goalDetail = null;
          statusMessage = '';
          draw();
          return;
        }
        if (intent?.type === 'newSession') {
          openComposer({ goal: goalDetail.goal });
          return;
        }
        if (intent?.type === 'openWindow') {
          openWindowFor(intent.session, { resume: intent.resume });
          return;
        }
        if (intent?.type === 'viewTranscript') {
          transcript = {
            session: intent.session,
            turns: getTurns(db, intent.session.id),
            scroll: 0,
          };
          statusMessage = '';
          draw();
          return;
        }
        if (intent?.type === 'resume') {
          await resumeHere(intent.session);
          return;
        }
        return;
      }

      if (str === '?') {
        help = true;
        draw();
        return;
      }

      if (str === 'n') {
        if (tab === 'board') {
          const keyInput = key && (key.name || key.sequence) ? key : str;
          const { intent } = boardKey(boardState, keyInput);
          if (intent?.type === 'newForGoal') {
            openComposer({ goal: intent.goal });
            return;
          }
        }
        openComposer();
        return;
      }

      if (key.name === 'tab') {
        tab = tab === 'sessions' ? 'board' : 'sessions';
        statusMessage = '';
        refresh();
        draw();
        return;
      }

      if (str === '1' || key.name === '1') {
        if (tab !== 'sessions') {
          tab = 'sessions';
          statusMessage = '';
          refresh();
          draw();
        }
        return;
      }

      if (str === '2' || key.name === '2') {
        if (tab !== 'board') {
          tab = 'board';
          statusMessage = '';
          refresh();
          draw();
        }
        return;
      }

      if (tab === 'board') {
        const keyInput = key && (key.name || key.sequence) ? key : str;
        const { state: nextBoard, intent } = boardKey(boardState, keyInput);
        if (intent?.type === 'openGoal') {
          openGoalDetail(intent.goal);
          return;
        }
        if (intent?.type === 'newForGoal') {
          openComposer({ goal: intent.goal });
          return;
        }
        if (intent?.type === 'decide') {
          decide(db, intent.id, intent.action);
          boardState = {
            ...readBoardState(db, boardState.proposals, boardState.cursor),
            focus: nextBoard.focus,
            goalCursor: nextBoard.goalCursor,
          };
          statusMessage = `Decided #${intent.id} (${intent.action})`;
          draw();
          return;
        }
        if (
          nextBoard.cursor !== boardState.cursor ||
          nextBoard.focus !== boardState.focus ||
          nextBoard.goalCursor !== boardState.goalCursor
        ) {
          boardState = {
            ...boardState,
            cursor: nextBoard.cursor,
            focus: nextBoard.focus,
            goalCursor: nextBoard.goalCursor,
          };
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
      if (key.name === 'home' || str === 'g') return moveTo(0);
      if (key.name === 'end' || str === 'G') return moveTo(items.length - 1);
      if (str === ']' || str === '[') {
        const idx = jumpProject(items, cursor, str === ']' ? 1 : -1);
        if (idx >= 0) moveTo(idx);
        return;
      }

      if (str === '/') {
        filterTyping = true;
        statusMessage = '';
        draw();
        return;
      }

      if (key.name === 'escape') {
        if (view.filter) {
          view.filter = '';
          reread();
          draw();
        }
        return;
      }

      if (str === 'c' || key.name === 'c') {
        view.showClosed = !view.showClosed;
        reread();
        statusMessage = '';
        draw();
        return;
      }

      if (str === 'f') {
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
        refresh();
        statusMessage = 'Refreshed';
        draw();
        return;
      }

      const selectedEntry = cursor >= 0 && cursor < items.length ? items[cursor] : null;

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

      if (str === 'o') {
        const goalId = selectedEntry?.goalId ?? selectedEntry?.session?.goalId;
        if (goalId != null) {
          openGoalDetail(goalId);
        } else {
          statusMessage = 'Selected session has no goal';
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

      if (str === 'w' || str === 'W') {
        if (!selectedEntry) return;
        openWindowFor(selectedEntry.session, { resume: str === 'W' });
        return;
      }

      if (str === 'v' || str === 'l' || key.name === 'right') {
        if (!selectedEntry) return;
        const selected = selectedEntry.session;
        transcript = {
          session: selected,
          turns: getTurns(db, selected.id),
          scroll: 0,
        };
        statusMessage = '';
        draw();
        return;
      }

      if (key.name === 'return' || key.name === 'enter') {
        if (!selectedEntry) return;
        const selected = selectedEntry.session;
        if (!resumeCommand(selected, { workspace })) {
          statusMessage = `Cannot resume ${selected.id}: requires claude/agy session with cliId`;
          draw();
          return;
        }

        busy = true;
        setRaw(stdin, false);
        try {
          await runResume(selected, {
            ...(spawn ? { spawn } : {}),
            ...(workspace ? { workspace } : {}),
          });
          statusMessage = '';
        } catch (err) {
          statusMessage = `Resume failed: ${err?.message ?? err}`;
        } finally {
          refresh();
          setRaw(stdin, true);
          busy = false;
          draw();
        }
      }
    };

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
