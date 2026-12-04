import { truncate } from './width.mjs';

const ENTER_ALT_SCREEN = '\x1b[?1049h\x1b[?25l';
const LEAVE_ALT_SCREEN = '\x1b[?1049l\x1b[?25h';
const CLEAR_HOME = '\x1b[2J\x1b[H';

/**
 * Creates a buffered terminal screen renderer that diffs frames line-by-line on TTYs
 * and falls back to full-screen clear+write when stdout is not a TTY.
 */
export function createScreen({ stdout = process.stdout } = {}) {
  let prevLines = null;

  function enter() {
    prevLines = null;
    if (!stdout.isTTY) return;
    stdout.write(ENTER_ALT_SCREEN);
  }

  function leave() {
    prevLines = null;
    if (!stdout.isTTY) return;
    stdout.write(LEAVE_ALT_SCREEN);
  }

  function invalidate() {
    prevLines = null;
  }

  function draw(frame) {
    const text = String(frame ?? '');
    if (!stdout.isTTY) {
      stdout.write(`${CLEAR_HOME}${text}`);
      return;
    }

    // Last line of defence: a row wider or lower than the terminal would wrap or scroll it,
    // leaving the line diff below out of step with what is on screen.
    let nextLines = text.split(/\r?\n/);
    if (stdout.rows > 0) nextLines = nextLines.slice(0, stdout.rows);
    if (stdout.columns > 0) {
      nextLines = nextLines.map((line) => truncate(line.replace(/\t/g, '    '), stdout.columns));
    }
    let out = '';

    for (let i = 0; i < nextLines.length; i += 1) {
      if (prevLines === null || i >= prevLines.length || nextLines[i] !== prevLines[i]) {
        out += `\x1b[${i + 1};1H\x1b[2K${nextLines[i]}`;
      }
    }

    if (prevLines !== null && prevLines.length > nextLines.length) {
      for (let i = nextLines.length; i < prevLines.length; i += 1) {
        out += `\x1b[${i + 1};1H\x1b[2K`;
      }
    }

    prevLines = nextLines;
    if (out.length > 0) {
      stdout.write(out);
    }
  }

  return { enter, leave, draw, invalidate };
}
