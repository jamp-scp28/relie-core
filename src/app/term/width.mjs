/**
 * Terminal display-width, ANSI-aware truncation, padding, and wrapping utilities.
 */

// Matches CSI, OSC, and 2-byte ESC sequences.
const ANSI_RE =
  /[\u001b\u009b](?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;

const ANSI_TOKEN_RE =
  /([\u001b\u009b](?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_]))/g;

const COMBINING_OR_ZERO_RE = /^[\p{Mn}\p{Me}]$/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * Strip ANSI escape sequences from a string.
 * @param {string} s
 * @returns {string}
 */
export function stripAnsi(s) {
  return String(s ?? '').replace(ANSI_RE, '');
}

/**
 * Check whether a Unicode code point is East Asian Wide / Fullwidth.
 * @param {number} cp
 * @returns {boolean}
 */
function isWideCodePoint(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo init
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || // CJK..Yi
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) || // Vertical Forms
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK Compatibility Forms
    (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth Forms
    (cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth Signs
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) || // Regional Indicator Symbols (flags)
    (cp >= 0x1f200 && cp <= 0x1f2ff) || // Enclosed Ideographic Supplement
    (cp >= 0x20000 && cp <= 0x2fffd) || // CJK Ext B..F
    (cp >= 0x30000 && cp <= 0x3fffd) // CJK Ext G+
  );
}

/**
 * Check whether a single code point is zero-width (control, combining mark, ZWJ, etc.).
 * @param {number} cp
 * @param {string} ch
 * @returns {boolean}
 */
function isZeroWidthCodePoint(cp, ch) {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return true;
  if (cp === 0x00ad) return true; // Soft hyphen
  if (cp >= 0x200b && cp <= 0x200f) return true; // ZWSP, ZWNJ, ZWJ, LRM, RLM
  if (cp >= 0x202a && cp <= 0x202e) return true; // Bidi embeddings
  if (cp >= 0x2060 && cp <= 0x206f) return true; // Word joiner / invisible operators
  if (cp === 0xfeff) return true; // BOM / ZWNBSP
  if (cp >= 0xfe00 && cp <= 0xfe0f) return true; // Variation Selectors
  if (cp >= 0xe0100 && cp <= 0xe01ef) return true; // Variation Selectors Supplement
  return COMBINING_OR_ZERO_RE.test(ch);
}

/**
 * Compute the terminal column width of a single character or grapheme cluster.
 * @param {string} ch
 * @returns {number}
 */
export function charWidth(ch) {
  if (!ch) return 0;
  const plain = stripAnsi(ch);
  if (!plain) return 0;

  if (EXTENDED_PICTOGRAPHIC_RE.test(plain)) {
    return 2;
  }

  for (const sym of plain) {
    const cp = sym.codePointAt(0);
    if (isZeroWidthCodePoint(cp, sym)) {
      continue;
    }
    if (isWideCodePoint(cp)) {
      return 2;
    }
    if (plain.includes('\uFE0F')) {
      return 2;
    }
    return 1;
  }

  return 0;
}

/**
 * Compute the visible terminal column width of a string (ignoring ANSI codes).
 * @param {string} s
 * @returns {number}
 */
export function stringWidth(s) {
  const plain = stripAnsi(s);
  if (!plain) return 0;
  let width = 0;
  for (const { segment } of graphemeSegmenter.segment(plain)) {
    width += charWidth(segment);
  }
  return width;
}

/**
 * Split a string into ANSI tokens and plain text segments.
 * @param {string} s
 * @returns {Array<{ ansi: boolean, value: string }>}
 */
function tokenizeAnsi(s) {
  const str = String(s ?? '');
  if (!str) return [];
  const parts = str.split(ANSI_TOKEN_RE);
  const tokens = [];
  for (let i = 0; i < parts.length; i++) {
    const value = parts[i];
    if (!value) continue;
    tokens.push({ ansi: i % 2 === 1, value });
  }
  return tokens;
}

const OSC8_CLOSE = '\x1b]8;;\x1b\\';
const OSC8_CLOSE_RE = /^\u001b\]8;[^;]*;(?:\u0007|\u001b\\)$/;
const OSC8_OPEN_RE = /^\u001b\]8;[^;]*;.+?(?:\u0007|\u001b\\)$/;

/**
 * Check whether an ANSI token is an OSC 8 hyperlink sequence.
 * @param {string} code
 * @returns {boolean}
 */
function isOsc8(code) {
  return OSC8_CLOSE_RE.test(code) || OSC8_OPEN_RE.test(code);
}

/**
 * Track active OSC 8 hyperlink state so truncated/wrapped lines remain self-contained.
 * @param {string} activeOsc8
 * @param {string} code
 * @returns {string}
 */
function nextOsc8State(activeOsc8, code) {
  if (OSC8_CLOSE_RE.test(code)) {
    return '';
  }
  if (OSC8_OPEN_RE.test(code)) {
    return code;
  }
  return activeOsc8;
}

/**
 * Truncate a string to at most `w` visible columns, preserving ANSI color codes
 * and appending a reset (`\x1b[0m`) if any ANSI codes were present, as well as
 * closing any open OSC 8 hyperlink (`\x1b]8;;\x1b\\`).
 * @param {string} s
 * @param {number} w
 * @param {string} [ellipsis='…']
 * @returns {string}
 */
export function truncate(s, w, ellipsis = '…') {
  const str = String(s ?? '');
  if (w <= 0) return '';
  if (stringWidth(str) <= w) return str;

  const ell = String(ellipsis ?? '…');
  const ellWidth = stringWidth(ell);

  if (ellWidth > w) {
    // Fit as much of the ellipsis itself as possible without exceeding w.
    let out = '';
    let acc = 0;
    for (const { segment } of graphemeSegmenter.segment(stripAnsi(ell))) {
      const gw = charWidth(segment);
      if (acc + gw > w) break;
      out += segment;
      acc += gw;
    }
    return out;
  }

  const target = w - ellWidth;
  let out = '';
  let acc = 0;
  let hasAnsi = false;
  let activeOsc8 = '';
  let stopped = false;

  for (const token of tokenizeAnsi(str)) {
    if (token.ansi) {
      if (!stopped) {
        out += token.value;
        if (isOsc8(token.value)) {
          activeOsc8 = nextOsc8State(activeOsc8, token.value);
        } else {
          hasAnsi = true;
        }
      }
      continue;
    }

    if (stopped) continue;

    for (const { segment } of graphemeSegmenter.segment(token.value)) {
      const gw = charWidth(segment);
      if (acc + gw > target) {
        stopped = true;
        break;
      }
      out += segment;
      acc += gw;
    }
  }

  out += ell;
  if (hasAnsi) {
    out += '\x1b[0m';
  }
  if (activeOsc8) {
    out += OSC8_CLOSE;
  }
  return out;
}

/**
 * Pad the end of a string with spaces (or `fill`) so its visible width is at least `w`.
 * @param {string} s
 * @param {number} w
 * @param {string} [fill=' ']
 * @returns {string}
 */
export function padEnd(s, w, fill = ' ') {
  const str = String(s ?? '');
  const cur = stringWidth(str);
  if (cur >= w) return str;
  const gap = w - cur;
  const fillStr = String(fill || ' ');
  const fillW = stringWidth(fillStr);
  if (fillW <= 0) return str + ' '.repeat(gap);
  if (fillW === 1) return str + fillStr.repeat(gap);
  const count = Math.floor(gap / fillW);
  const rem = gap - count * fillW;
  return str + fillStr.repeat(count) + ' '.repeat(rem);
}

/**
 * Track active SGR ANSI state so wrapped lines remain self-contained.
 * @param {string} activeSgr
 * @param {string} code
 * @returns {string}
 */
function nextSgrState(activeSgr, code) {
  if (code === '\x1b[0m' || code === '\x1b[m') {
    return '';
  }
  if (code.startsWith('\x1b[') && code.endsWith('m')) {
    return activeSgr + code;
  }
  return activeSgr;
}

/**
 * Wrap a string to lines of at most `w` visible columns, preserving ANSI color codes
 * and OSC 8 hyperlinks.
 * @param {string} s
 * @param {number} w
 * @returns {string[]}
 */
export function wrap(s, w) {
  const str = String(s ?? '');
  const maxW = Math.max(1, Math.floor(w));
  const paragraphs = str.split(/\r?\n/);
  const result = [];

  for (const para of paragraphs) {
    if (para === '') {
      result.push('');
      continue;
    }

    let line = '';
    let lineW = 0;
    let activeSgr = '';
    let activeOsc8 = '';

    const closeLine = (text) => {
      let out = text;
      if (activeSgr) out += '\x1b[0m';
      if (activeOsc8) out += OSC8_CLOSE;
      return out;
    };

    const pushLine = () => {
      result.push(line ? closeLine(line) : line);
      line = activeSgr + activeOsc8;
      lineW = 0;
    };

    // Break paragraph into runs of ANSI, whitespace, and non-whitespace words.
    for (const token of tokenizeAnsi(para)) {
      if (token.ansi) {
        line += token.value;
        activeSgr = nextSgrState(activeSgr, token.value);
        activeOsc8 = nextOsc8State(activeOsc8, token.value);
        continue;
      }

      const chunks = token.value.split(/(\s+)/);
      for (const chunk of chunks) {
        if (!chunk) continue;
        const isSpace = /^\s+$/.test(chunk);
        const cw = stringWidth(chunk);

        if (isSpace) {
          if (lineW === 0) continue;
          if (lineW + cw <= maxW) {
            line += chunk;
            lineW += cw;
          } else {
            pushLine();
          }
          continue;
        }

        if (lineW + cw <= maxW) {
          line += chunk;
          lineW += cw;
          continue;
        }

        if (lineW > 0) {
          // Drop trailing whitespace on the line before wrapping to next line.
          line = line.replace(/[ \t]+$/, '');
          pushLine();
        }

        if (cw <= maxW) {
          line += chunk;
          lineW += cw;
        } else {
          // Hard-wrap a single word that exceeds maxW.
          for (const { segment } of graphemeSegmenter.segment(chunk)) {
            const gw = charWidth(segment);
            if (lineW > 0 && lineW + gw > maxW) {
              pushLine();
            }
            line += segment;
            lineW += gw;
          }
        }
      }
    }

    const prefix = activeSgr + activeOsc8;
    if (line !== prefix || result.length === 0) {
      if (line !== prefix) {
        result.push(closeLine(line));
      }
    }
  }

  return result;
}
