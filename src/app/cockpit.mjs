import readline from 'node:readline';
import { decide, listParked, listProposals } from '../infra/db/board.mjs';
import { listGoals } from '../infra/db/goals.mjs';
import { projectTree } from '../infra/db/projects.mjs';
import { resumeCommand, runResume } from './resume.mjs';
import { boardKey, renderBoardView } from './views/board.mjs';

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

/**
 * Pure renderer for the cockpit TUI.
 * Takes { tree, cursor, statusMessage } and returns the rendered frame string.
 */
export function render(state) {
  const tree = state?.tree ?? [];
  const cursor = state?.cursor ?? 0;
  const statusMessage = state?.statusMessage ?? '';
  const lines = [];

  lines.push(`${ANSI.bold}Relie Cockpit${ANSI.reset}`);
  lines.push('');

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
  lines.push(`${ANSI.dim}↑/↓ move · Enter resume · q quit${ANSI.reset}`);

  return lines.join('\n');
}

function setRaw(stdin, enabled) {
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
    stdin.setRawMode(enabled);
  }
}

function loadSessionsState(db) {
  const tree = projectTree(db);
  const items = flattenSessions(tree);
  return {
    tree,
    items,
    cursor: items.length > 0 ? 0 : -1,
  };
}

function loadBoardState(db) {
  const goals = listGoals(db);
  const proposals = listProposals(db);
  const parked = listParked(db);
  return {
    goals,
    proposals,
    parked,
    cursor: proposals.length > 0 ? 0 : -1,
  };
}

/**
 * Renders a single non-interactive cockpit frame for the given tab (`sessions` or `board`).
 */
export function snapshotCockpit({ db, tab = 'sessions' } = {}) {
  if (tab === 'board') {
    return renderBoardView(loadBoardState(db));
  }
  const { tree, cursor } = loadSessionsState(db);
  return render({ tree, cursor, statusMessage: '' });
}

/**
 * Runs the interactive cockpit loop using readline keypresses and ANSI rendering,
 * or prints a single frame when `snapshot` is true.
 */
export async function runCockpit({
  db,
  workspace,
  stdin = process.stdin,
  stdout = process.stdout,
  spawn,
  snapshot = false,
  tab = 'sessions',
} = {}) {
  let activeTab = tab === 'board' ? 'board' : 'sessions';

  if (snapshot) {
    stdout.write(`${snapshotCockpit({ db, tab: activeTab })}\n`);
    return;
  }

  let sessionsState = loadSessionsState(db);
  let boardState = loadBoardState(db);
  let statusMessage = '';
  let busy = false;

  const draw = () => {
    const frame =
      activeTab === 'board'
        ? renderBoardView(boardState)
        : render({ tree: sessionsState.tree, cursor: sessionsState.cursor, statusMessage });
    stdout.write(`${ANSI.clearScreen}${frame}\n`);
  };

  readline.emitKeypressEvents(stdin);
  setRaw(stdin, true);
  if (typeof stdin.resume === 'function') {
    stdin.resume();
  }

  draw();

  return await new Promise((resolve) => {
    const cleanup = () => {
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

      if (key.name === 'tab') {
        activeTab = activeTab === 'sessions' ? 'board' : 'sessions';
        statusMessage = '';
        if (activeTab === 'board') {
          boardState = loadBoardState(db);
        } else {
          sessionsState = loadSessionsState(db);
        }
        draw();
        return;
      }

      if (activeTab === 'board') {
        const { state: nextState, intent } = boardKey(boardState, key.name ? key : str);
        if (intent?.type === 'decide') {
          decide(db, intent.id, intent.action);
          const prevCursor = nextState.cursor;
          boardState = loadBoardState(db);
          if (boardState.proposals.length > 0) {
            boardState.cursor = Math.min(Math.max(prevCursor, 0), boardState.proposals.length - 1);
          }
          draw();
          return;
        }
        if (nextState !== boardState) {
          boardState = nextState;
          draw();
        }
        return;
      }

      if (key.name === 'up') {
        const { items, cursor } = sessionsState;
        if (items.length > 0) {
          sessionsState.cursor = (cursor - 1 + items.length) % items.length;
          statusMessage = '';
          draw();
        }
        return;
      }

      if (key.name === 'down') {
        const { items, cursor } = sessionsState;
        if (items.length > 0) {
          sessionsState.cursor = (cursor + 1) % items.length;
          statusMessage = '';
          draw();
        }
        return;
      }

      if (key.name === 'return' || key.name === 'enter') {
        const { items, cursor } = sessionsState;
        if (cursor < 0 || cursor >= items.length) return;
        const selected = items[cursor].session;
        if (!resumeCommand(selected, { workspace })) {
          statusMessage = `Cannot resume ${selected.id}: requires claude or agy session with cliId`;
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
          const prevCursor = sessionsState.cursor;
          sessionsState = loadSessionsState(db);
          if (sessionsState.items.length === 0) {
            sessionsState.cursor = -1;
          } else {
            sessionsState.cursor = Math.min(prevCursor, sessionsState.items.length - 1);
          }
          setRaw(stdin, true);
          busy = false;
          draw();
        }
      }
    };

    stdin.on('keypress', onKeypress);
  });
}
