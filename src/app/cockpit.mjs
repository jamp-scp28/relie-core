import readline from 'node:readline';
import { projectTree } from '../infra/db/projects.mjs';
import { resumeCommand, runResume } from './resume.mjs';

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

/**
 * Runs the interactive cockpit loop using readline keypresses and ANSI rendering.
 */
export async function runCockpit({ db, stdin = process.stdin, stdout = process.stdout, spawn } = {}) {
  let tree = projectTree(db);
  let items = flattenSessions(tree);
  let cursor = items.length > 0 ? 0 : -1;
  let statusMessage = '';
  let busy = false;

  const draw = () => {
    const frame = render({ tree, cursor, statusMessage });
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

      if (key.name === 'up') {
        if (items.length > 0) {
          cursor = (cursor - 1 + items.length) % items.length;
          statusMessage = '';
          draw();
        }
        return;
      }

      if (key.name === 'down') {
        if (items.length > 0) {
          cursor = (cursor + 1) % items.length;
          statusMessage = '';
          draw();
        }
        return;
      }

      if (key.name === 'return' || key.name === 'enter') {
        if (cursor < 0 || cursor >= items.length) return;
        const selected = items[cursor].session;
        if (!resumeCommand(selected)) {
          statusMessage = `Cannot resume ${selected.id}: requires claude session with cliId`;
          draw();
          return;
        }

        busy = true;
        setRaw(stdin, false);
        try {
          await runResume(selected, spawn ? { spawn } : undefined);
          statusMessage = '';
        } catch (err) {
          statusMessage = `Resume failed: ${err?.message ?? err}`;
        } finally {
          tree = projectTree(db);
          items = flattenSessions(tree);
          if (items.length === 0) {
            cursor = -1;
          } else if (cursor >= items.length) {
            cursor = items.length - 1;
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
