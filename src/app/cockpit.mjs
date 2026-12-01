import readline from 'node:readline';
import { decide, listParked, listProposals } from '../infra/db/board.mjs';
import { listGoals } from '../infra/db/goals.mjs';
import { projectTree } from '../infra/db/projects.mjs';
import { getSession, getTurns } from '../infra/db/sessions.mjs';
import { resumeCommand, runResume } from './resume.mjs';
import { boardKey, renderBoardView } from './views/board.mjs';
import { renderTranscript, transcriptKey } from './views/transcript.mjs';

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

function readSessionsState(db, showClosed, prevItems = [], prevCursor = -1) {
  const tree = projectTree(db, { includeClosed: showClosed });
  const items = flattenSessions(tree);
  const cursor = keepCursorById(prevItems, prevCursor, items, (it) => it.session.id);
  return { tree, items, cursor };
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

/**
 * Pure renderer for the cockpit TUI.
 * Supports Sessions tab, Board tab, and Transcript sub-view.
 */
export function render(state = {}) {
  if (state?.transcript) {
    return renderTranscript({
      ...state.transcript,
      height: state.height,
      width: state.width,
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
    });
    const lines = [renderTabs('board'), '', boardFrame];
    if (statusMessage) {
      lines.push('', `${ANSI.yellow}${statusMessage}${ANSI.reset}`);
    }
    lines.push(`${ANSI.dim}Tab/1-2 tabs · q quit${ANSI.reset}`);
    return lines.join('\n');
  }

  const tree = state?.tree ?? [];
  const cursor = state?.cursor ?? 0;
  const showClosed = Boolean(state?.showClosed);
  const lines = [renderTabs('sessions'), ''];

  if (tree.length === 0) {
    lines.push(`${ANSI.dim}(no projects)${ANSI.reset}`);
  } else {
    let sessionIdx = 0;
    for (const cat of tree) {
      lines.push(`${ANSI.bold}${ANSI.cyan}${cat.category}${ANSI.reset}`);
      for (const proj of cat.projects ?? []) {
        const archivedTag = proj.archived ? ` ${ANSI.dim}(archived)${ANSI.reset}` : '';
        lines.push(`  ${ANSI.bold}${proj.name}${ANSI.reset}${archivedTag}`);
        const sessions = proj.sessions ?? [];
        if (sessions.length === 0) {
          lines.push(`    ${ANSI.dim}(no open sessions)${ANSI.reset}`);
          continue;
        }
        for (const s of sessions) {
          const selected = sessionIdx === cursor;
          const marker = selected ? '>' : ' ';
          const bullet = s.status === 'running' ? `${ANSI.green}●${ANSI.reset}` : `${ANSI.dim}○${ANSI.reset}`;
          const label = s.shortTitle || s.title || s.id;
          const meta = `${ANSI.dim}[${s.engine}] (${s.status})${ANSI.reset}`;
          const row = `  ${marker} ${bullet} ${label} ${meta}`;
          lines.push(selected ? `${ANSI.reverse}${row}${ANSI.reset}` : row);
          sessionIdx += 1;
        }
      }
    }
  }

  lines.push('');
  if (statusMessage) {
    lines.push(`${ANSI.yellow}${statusMessage}${ANSI.reset}`);
  }
  const closedState = showClosed ? 'on' : 'off';
  lines.push(
    `${ANSI.dim}↑/↓ move · →/v view · Enter resume · c closed (${closedState}) · Tab/1-2 tabs · q quit${ANSI.reset}`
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
  const sessions = readSessionsState(db, includeClosed);
  return render({
    tab: 'sessions',
    ...sessions,
    cursor: cursor ?? sessions.cursor,
    showClosed: includeClosed,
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
  refreshMs = 2000,
  snapshot: isSnapshot = false,
  tab: initialTab = 'sessions',
} = {}) {
  let tab = initialTab === 'board' ? 'board' : 'sessions';

  if (isSnapshot) {
    stdout.write(`${snapshot({ db, tab })}\n`);
    return;
  }

  let showClosed = false;
  let sessionsState = readSessionsState(db, showClosed);
  let boardState = readBoardState(db);
  let transcript = null;
  let statusMessage = '';
  let busy = false;

  const refresh = () => {
    sessionsState = readSessionsState(db, showClosed, sessionsState.items, sessionsState.cursor);
    boardState = readBoardState(db, boardState.proposals, boardState.cursor);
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
    const frame = transcript
      ? render({ transcript, height: stdout.rows, width: stdout.columns })
      : tab === 'board'
        ? render({ tab: 'board', ...boardState, statusMessage })
        : render({ tab: 'sessions', ...sessionsState, showClosed, statusMessage });
    stdout.write(`${ANSI.clearScreen}${frame}\n`);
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
            if (busy) return;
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

      if (str === 'q' || key.name === 'q' || (key.ctrl && key.name === 'c')) {
        cleanup();
        resolve();
        return;
      }

      if (transcript) {
        const keyInput = key && (key.name || key.sequence) ? key : str;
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
        if (intent?.type === 'decide') {
          decide(db, intent.id, intent.action);
          boardState = readBoardState(db, boardState.proposals, boardState.cursor);
          statusMessage = `Decided #${intent.id} (${intent.action})`;
          draw();
          return;
        }
        if (nextBoard.cursor !== boardState.cursor) {
          boardState = { ...boardState, cursor: nextBoard.cursor };
          statusMessage = '';
          draw();
        }
        return;
      }

      const items = sessionsState.items;
      if (key.name === 'up') {
        if (items.length > 0) {
          const cursor = (sessionsState.cursor - 1 + items.length) % items.length;
          sessionsState = { ...sessionsState, cursor };
          statusMessage = '';
          draw();
        }
        return;
      }

      if (key.name === 'down') {
        if (items.length > 0) {
          const cursor = (sessionsState.cursor + 1) % items.length;
          sessionsState = { ...sessionsState, cursor };
          statusMessage = '';
          draw();
        }
        return;
      }

      if (str === 'c' || key.name === 'c') {
        showClosed = !showClosed;
        sessionsState = readSessionsState(db, showClosed, sessionsState.items, sessionsState.cursor);
        statusMessage = '';
        draw();
        return;
      }

      if (str === 'v' || key.name === 'v' || key.name === 'right') {
        const cursor = sessionsState.cursor;
        if (cursor < 0 || cursor >= items.length) return;
        const selected = items[cursor].session;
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
        const cursor = sessionsState.cursor;
        if (cursor < 0 || cursor >= items.length) return;
        const selected = items[cursor].session;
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
