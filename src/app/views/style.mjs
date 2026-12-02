/**
 * Shared row styling for the cockpit's list views. Pure.
 */

const RESET = '\x1b[0m';
const DIM = '\x1b[2m';

/** Background of the selected row: a dark grey bar that keeps each part's own text colour readable. */
export const HIGHLIGHT = '\x1b[48;5;237m\x1b[1m';

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

/** Visible character count (ANSI stripped). */
export function visLen(s) {
  return Array.from(String(s).replace(ANSI_RE, '')).length;
}

/** Pads with spaces up to `n` visible characters. */
export function padVisible(s, n) {
  return s + ' '.repeat(Math.max(0, n - visLen(s)));
}

/**
 * Cuts a styled string to at most `max` visible characters, ending in "…" when cut.
 * ANSI codes are kept, and a reset is added after a cut so no colour leaks into the next line.
 */
export function clipVisible(s, max) {
  const str = String(s);
  if (!(Number.isFinite(max) && max > 0) || visLen(str) <= max) return str;
  let out = '';
  let seen = 0;
  let i = 0;
  while (i < str.length) {
    if (str[i] === '\x1b') {
      const m = /^\x1b\[[0-9;]*[A-Za-z]/.exec(str.slice(i));
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    const ch = String.fromCodePoint(str.codePointAt(i));
    if (seen === max - 1) break;
    out += ch;
    seen += 1;
    i += ch.length;
  }
  return `${out}…${RESET}`;
}

/**
 * Marks a row as selected: a full-width dark bar with bold text. Unlike reverse video it keeps
 * coloured parts readable, and it survives the resets inside the row. Dim parts are shown at normal
 * brightness so they don't fade into the bar.
 */
export function highlightRow(text, width = null) {
  let row = String(text).replaceAll(DIM, '');
  if (Number.isFinite(width) && width > 0) row = padVisible(clipVisible(row, width - 1), width - 1);
  return `${HIGHLIGHT}${row.replaceAll(RESET, `${RESET}${HIGHLIGHT}`)}${RESET}`;
}

/** Fits an unselected row to the terminal width so it never wraps. */
export function fitRow(text, width = null) {
  return Number.isFinite(width) && width > 0 ? clipVisible(text, width - 1) : text;
}
