// Zero-dependency Markdown → ANSI terminal renderer.
//
//   renderMarkdown(text, width = 80, { ansi = true }) → string
//
// Supports ATX/setext headings, fenced code blocks (rendered indented, never
// reflowed), bullet/ordered lists with hanging indents and nesting,
// blockquotes (nestable), tables, horizontal rules, **bold**, *italic*, ~~strike~~,
// `inline code`, [links](url) and <autolinks>. Wrapping is ANSI-aware: escape
// sequences have zero width and styles are closed at the end of each wrapped
// line and reopened at the start of the next.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { splitRow } from '../domain/batch-plan.mjs';
import { stringWidth } from './term/width.mjs';

const ESC = '\x1b[';
const OSC8_CLOSE = '\x1b]8;;\x1b\\';
const ANSI_RE = /\x1b\[[0-9;]*m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const SGR_START = /^\x1b\[([0-9;]*)m/;
const OSC8_START = /^\x1b\]8;[^;]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/;
const OSC_START = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/;

const osc8Open = (uri) => `\x1b]8;;${uri}\x1b\\`;

/** Strip ANSI SGR and OSC sequences. */
export function stripAnsi(str) {
  return String(str).replace(ANSI_RE, '');
}

/** Visible width of a string (ANSI sequences count as 0, code points as 1). */
export function visibleLength(str) {
  let n = 0;
  for (const _ of stripAnsi(str)) n++;
  return n;
}

// ── SGR state tracking (so wrapped lines can reopen active styles) ─────────

function applySgr(state, params) {
  const ps = params === '' ? ['0'] : params.split(';');
  for (let i = 0; i < ps.length; i++) {
    const p = Number(ps[i]);
    if (p === 0) state.clear();
    else if (p === 1 || p === 2) state.set(`w${p}`, String(p));
    else if (p === 22) { state.delete('w1'); state.delete('w2'); }
    else if (p === 3 || p === 4 || p === 7 || p === 9) state.set(`s${p}`, String(p));
    else if (p === 23 || p === 24 || p === 27 || p === 29) state.delete(`s${p - 20}`);
    else if ((p >= 30 && p <= 37) || (p >= 90 && p <= 97)) state.set('fg', String(p));
    else if (p === 39) state.delete('fg');
    else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) state.set('bg', String(p));
    else if (p === 49) state.delete('bg');
    else if (p === 38 || p === 48) {
      const n = ps[i + 1] === '5' ? 2 : ps[i + 1] === '2' ? 4 : 0;
      state.set(p === 38 ? 'fg' : 'bg', ps.slice(i, i + 1 + n).join(';'));
      i += n;
    }
  }
}

function reopen(state) {
  // One sequence per style: Ink's tokenizer can't close a combined `4;34m`, so the underline leaks.
  return [...state.values()].map((v) => `${ESC}${v}m`).join('');
}

/**
 * Word-wrap `text` to `width` visible columns. Whitespace runs collapse to a
 * single space; words longer than `width` are hard-broken. Returns lines.
 */
export function wrapAnsi(text, width) {
  width = Math.max(1, Math.floor(width) || 1);
  const words = String(text).split(/[ \t\n]+/).filter((w) => stripAnsi(w).length || w.length);
  const lines = [];
  const state = new Map();
  let activeLink = null;
  let cur = '';
  let len = 0;

  const closeLine = (s) => s + (state.size ? `${ESC}0m` : '') + (activeLink ? OSC8_CLOSE : '');
  const reopenLine = () => (activeLink ? osc8Open(activeLink) : '') + reopen(state);

  const flush = () => {
    lines.push(closeLine(cur));
    cur = reopenLine();
    len = 0;
  };

  const consume = (word) => {
    // Append char by char, tracking SGR and OSC 8 state; hard-breaks when the line fills.
    let i = 0;
    while (i < word.length) {
      const rest = word.slice(i);
      const m = SGR_START.exec(rest);
      if (m) {
        cur += m[0];
        applySgr(state, m[1]);
        i += m[0].length;
        continue;
      }
      const o8 = OSC8_START.exec(rest);
      if (o8) {
        cur += o8[0];
        activeLink = o8[1] || null;
        i += o8[0].length;
        continue;
      }
      const osc = OSC_START.exec(rest);
      if (osc) {
        cur += osc[0];
        i += osc[0].length;
        continue;
      }
      const ch = String.fromCodePoint(word.codePointAt(i));
      if (len >= width) flush();
      cur += ch;
      len++;
      i += ch.length;
    }
  };

  for (const word of words) {
    const wl = visibleLength(word);
    if (wl === 0) { consume(word); continue; }
    if (len > 0) {
      if (len + 1 + wl <= width) { cur += ' '; len++; }
      else flush();
    }
    consume(word);
  }
  if (len > 0 || stripAnsi(cur) !== cur || lines.length === 0) {
    lines.push(closeLine(cur));
  }
  return lines;
}

// ── Inline formatting ──────────────────────────────────────────────────────

function makeStyles(ansi) {
  const w = (open, close) => (s) => (ansi ? `${ESC}${open}m${s}${ESC}${close}m` : s);
  return {
    bold: w(1, 22),
    dim: w(2, 22),
    italic: w(3, 23),
    underline: w(4, 24),
    strike: w(9, 29),
    code: w(36, 39),
    codeBlock: w(33, 39),
    heading: w(35, 39),
    link: w(34, 39),
  };
}

function resolveUri(target, baseDirs) {
  if (!target || target.startsWith('#')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(target)) return target;
  const hashIdx = target.indexOf('#');
  const clean = hashIdx === -1 ? target : target.slice(0, hashIdx);
  const frag = hashIdx === -1 ? '' : target.slice(hashIdx);
  if (!clean) return null;
  if (path.isAbsolute(clean)) return pathToFileURL(clean).href + frag;
  const dirs = Array.isArray(baseDirs) ? baseDirs : baseDirs ? [baseDirs] : [];
  if (dirs.length === 0) return null;
  let chosen = null;
  for (const dir of dirs) {
    if (!dir) continue;
    const cand = path.resolve(dir, clean);
    if (fs.existsSync(cand)) { chosen = cand; break; }
  }
  if (!chosen) {
    const first = dirs.find(Boolean);
    if (!first) return null;
    chosen = path.resolve(first, clean);
  }
  return pathToFileURL(chosen).href + frag;
}

function splitTrailingPunct(url) {
  let end = url.length;
  while (end > 0) {
    const ch = url[end - 1];
    if ('.,;:!?\'"\]'.includes(ch)) {
      end--;
    } else if (ch === ')') {
      const body = url.slice(0, end - 1);
      const opens = (body.match(/\(/g) || []).length;
      const closes = (body.match(/\)/g) || []).length;
      if (opens > closes) break;
      end--;
    } else {
      break;
    }
  }
  return [url.slice(0, end), url.slice(end)];
}

/** Render inline Markdown (code, links, bold, italic, strike) to ANSI. */
export function renderInline(text, { ansi = true, hyperlinks = ansi, baseDirs } = {}) {
  const st = makeStyles(ansi);
  const slots = [];
  const hold = (s) => `\u0000${slots.push(s) - 1}\u0000`;
  const osc8 = (uri, inner) => (hyperlinks && uri ? `${osc8Open(uri)}${inner}${OSC8_CLOSE}` : inner);
  let s = String(text).replace(/\u0000/g, '');

  // Escapes and code spans are protected from further processing.
  s = s.replace(/\\([\\`*_{}\[\]()#+\-.!>~|])/g, (_, c) => hold(c));
  s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_, _t, code) => {
    const body = code.length > 2 && code.startsWith(' ') && code.endsWith(' ') ? code.slice(1, -1) : code;
    return hold(st.code(body));
  });

  // Links: [text](url "title"), <scheme://autolinks>, and bare https?:// URLs.
  s = s.replace(/!?\[([^\]]*)\]\(\s*<?([^)\s>]*)>?(?:\s+["'][^"']*["'])?\s*\)/g, (_, label, url) => {
    const uri = hyperlinks ? resolveUri(url, baseDirs) : null;
    if (!label || label === url) return hold(osc8(uri, st.underline(st.link(url))));
    const styledLabel = st.underline(st.link(label));
    const linked = hyperlinks && uri ? `${hold(osc8Open(uri))}${styledLabel}${hold(OSC8_CLOSE)}` : styledLabel;
    return linked + hold(st.dim(` (${url})`));
  });
  s = s.replace(/<((?:https?|ftp|mailto):[^\s>]+)>/g, (_, url) =>
    hold(osc8(url, st.underline(st.link(url)))));
  s = s.replace(/\bhttps?:\/\/[^\s<>\u0000]+/g, (raw) => {
    const [url, trail] = splitTrailingPunct(raw);
    if (!url) return raw;
    return hold(osc8(url, st.underline(st.link(url)))) + trail;
  });

  // Emphasis. Bold before italic so `**` isn't consumed as two `*`.
  s = s.replace(/\*\*\*(?=\S)([\s\S]*?\S)\*\*\*/g, (_, t) => st.bold(st.italic(t)));
  s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, (_, t) => st.bold(t));
  s = s.replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, (_, p, t) => p + st.bold(t));
  s = s.replace(/(^|[^\w*])\*(?=[^\s*])([^*]*?[^\s*]|[^\s*])\*(?![\w*])/g, (_, p, t) => p + st.italic(t));
  s = s.replace(/(^|[^\w])_(?=[^\s_])([^_]*?[^\s_]|[^\s_])_(?!\w)/g, (_, p, t) => p + st.italic(t));
  s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, (_, t) => st.strike(t));

  // Restore protected slots (they may nest, e.g. a link label holding a slot).
  for (let pass = 0; pass < 4 && s.includes('\u0000'); pass++) {
    s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => slots[Number(n)]);
  }
  return s;
}

// ── Block parsing ──────────────────────────────────────────────────────────

const FENCE_RE = /^( {0,3})(`{3,}|~{3,})\s*([^`\s]*).*$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RULE_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE_RE = /^ {0,3}> ?(.*)$/;
const LIST_RE = /^( *)([-*+]|\d{1,9}[.)])( {1,4}|$)(.*)$/;
const SETEXT_RE = /^ {0,3}(=+|-+)[ \t]*$/;

const indentOf = (line) => line.length - line.trimStart().length;
const isBlank = (line) => line.trim() === '';

function startsBlock(line) {
  return FENCE_RE.test(line) || HEADING_RE.test(line) || RULE_RE.test(line)
    || QUOTE_RE.test(line) || (LIST_RE.test(line) && !isBlank(line.replace(LIST_RE, '$4')));
}

/** True when `lines[i]` is a table header: a piped row followed by a `| --- |` row with as many cells. */
function isTableStart(lines, i) {
  const next = lines[i + 1];
  if (next === undefined || !lines[i].includes('|') || !next.includes('|')) return false;
  const delims = splitRow(next);
  return delims.every((d) => /^:?-+:?$/.test(d)) && splitRow(lines[i]).length === delims.length;
}

const BULLETS = ['•', '◦', '▪'];

function renderBlocks(lines, width, ctx) {
  const { st, opts, tight } = ctx;
  width = Math.max(1, width);
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }

    // Fenced code block: indented, colored, never reflowed (long lines hard-break).
    let m = FENCE_RE.exec(line);
    if (m) {
      const [, ind, fence] = m;
      const closeRe = new RegExp(`^ {0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}[ \\t]*$`);
      const body = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i])) {
        const l = lines[i];
        body.push(l.slice(Math.min(ind.length, indentOf(l))));
        i++;
      }
      i++; // closing fence (or EOF)
      const pad = '    ';
      const avail = Math.max(1, width - pad.length);
      const out = [];
      for (const l of body.length ? body : ['']) {
        const cps = [...l];
        if (cps.length === 0) { out.push(''); continue; }
        for (let k = 0; k < cps.length; k += avail) {
          out.push(pad + st.codeBlock(cps.slice(k, k + avail).join('')));
        }
      }
      blocks.push(out);
      continue;
    }

    // ATX heading.
    m = HEADING_RE.exec(line);
    if (m) {
      blocks.push(renderHeading(m[1].length, m[2] || '', width, st, opts));
      i++;
      continue;
    }

    // Horizontal rule.
    if (RULE_RE.test(line)) {
      blocks.push([st.dim('─'.repeat(width))]);
      i++;
      continue;
    }

    // Blockquote (recursive, so quotes can hold lists, code and nested quotes).
    if (QUOTE_RE.test(line)) {
      const inner = [];
      while (i < lines.length && !isBlank(lines[i])) {
        const q = QUOTE_RE.exec(lines[i]);
        if (q) inner.push(q[1]);
        else if (startsBlock(lines[i])) break;
        else inner.push(lines[i]); // lazy continuation
        i++;
      }
      const bar = st.dim('│');
      const body = renderBlocks(inner, width - 2, { ...ctx, tight: false });
      blocks.push(body.map((l) => (l === '' ? bar : `${bar} ${st.italic(l)}`)));
      continue;
    }

    // List (items rendered recursively with a hanging indent).
    m = LIST_RE.exec(line);
    if (m && !isBlank(m[4])) {
      const res = parseList(lines, i);
      i = res.next;
      blocks.push(renderList(res.items, width, ctx));
      continue;
    }

    // Table.
    if (isTableStart(lines, i)) {
      const header = splitRow(line);
      const aligns = splitRow(lines[i + 1]).map((d) => (d.endsWith(':') ? (d.startsWith(':') ? 'center' : 'right') : 'left'));
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && !startsBlock(lines[i])) {
        const cells = splitRow(lines[i]);
        rows.push(header.map((_, c) => cells[c] ?? ''));
        i++;
      }
      blocks.push(renderTable(header, aligns, rows, width, ctx));
      continue;
    }

    // Paragraph (possibly a setext heading).
    const para = [];
    let setext = 0;
    while (i < lines.length && !isBlank(lines[i])) {
      if (para.length && SETEXT_RE.test(lines[i])) {
        setext = lines[i].trim()[0] === '=' ? 1 : 2;
        i++;
        break;
      }
      if (para.length && (startsBlock(lines[i]) || isTableStart(lines, i))) break;
      para.push(lines[i].trim());
      i++;
    }
    const joined = para.join(' ');
    if (setext) blocks.push(renderHeading(setext, joined, width, st, opts));
    else blocks.push(wrapAnsi(renderInline(joined, opts), width));
  }

  const out = [];
  blocks.forEach((b, k) => {
    if (k > 0 && !tight) out.push('');
    out.push(...b);
  });
  return out;
}

function renderHeading(level, text, width, st, opts) {
  const body = renderInline(text.trim(), opts);
  const styled = level === 1 ? st.bold(st.underline(st.heading(body)))
    : level === 2 ? st.bold(st.heading(body))
      : st.bold(body);
  return wrapAnsi(styled, width);
}

const MIN_COL = 14;

/** Shares `avail` columns out: narrow columns keep their natural width, wide ones split what is left. */
function fitColumns(natural, avail) {
  const widths = [...natural];
  let left = avail;
  natural
    .map((w, c) => ({ w, c }))
    .sort((a, b) => a.w - b.w)
    .forEach(({ w, c }, k) => {
      widths[c] = Math.min(w, Math.floor(left / (natural.length - k)));
      left -= widths[c];
    });
  return widths;
}

function padCell(text, width, align) {
  const gap = Math.max(0, width - stringWidth(text));
  const before = align === 'right' ? gap : align === 'center' ? Math.floor(gap / 2) : 0;
  return ' '.repeat(before) + text + ' '.repeat(gap - before);
}

function renderTable(header, aligns, rows, width, { st, opts }) {
  const inline = (cell) => cell.split(/<br\s*\/?>/i).map((part) => renderInline(part.trim(), opts));
  const head = header.map((c) => inline(c).map((part) => st.bold(part)));
  const body = rows.map((r) => r.map(inline));
  const natural = header.map((_, c) =>
    Math.max(1, ...[head, ...body].flatMap((r) => r[c].map((part) => stringWidth(part)))));
  const widths = fitColumns(natural, width - 3 * (header.length - 1));

  // Too narrow for columns: one "Header: value" block per row.
  if (widths.some((w, c) => w < Math.min(natural[c], MIN_COL))) {
    return body.flatMap((r, k) => [
      ...(k > 0 ? [st.dim('─'.repeat(width))] : []),
      ...r.flatMap((cell, c) =>
        wrapAnsi(`${st.bold(renderInline(header[c], opts))}: ${cell.join(' ')}`, width - 2)
          .map((l, j) => (j === 0 ? l : `  ${l}`))),
    ]);
  }

  const layout = (r) => {
    const cells = r.map((parts, c) => parts.flatMap((part) => wrapAnsi(part, widths[c])));
    const height = Math.max(...cells.map((c) => c.length));
    return Array.from({ length: height }, (_, j) =>
      cells.map((c, k) => padCell(c[j] ?? '', widths[k], aligns[k])).join(st.dim(' │ ')));
  };
  const rule = st.dim(widths.map((w) => '─'.repeat(w)).join('─┼─'));
  const laid = body.map(layout);
  // Rows that wrap need a rule between them to stay readable.
  const ruled = laid.some((l) => l.length > 1);
  return [...layout(head), rule, ...laid.flatMap((l, k) => (ruled && k > 0 ? [rule, ...l] : l))];
}

const listKind = (marker) => (/\d/.test(marker) ? marker.slice(-1) : marker);

function parseList(lines, start) {
  const items = [];
  let i = start;
  let baseIndent = null;
  let cur = null;

  while (i < lines.length) {
    const line = lines[i];
    const m = LIST_RE.exec(line);
    const ind = indentOf(line);

    if (m && !isBlank(m[4]) && !RULE_RE.test(line) && (baseIndent === null || (ind < (cur ? cur.contentCol : Infinity) && ind >= baseIndent - 3))) {
      const marker = m[2];
      // A different bullet char or ordered delimiter starts a new list.
      if (cur && listKind(marker) !== listKind(cur.marker)) break;
      if (baseIndent === null) baseIndent = ind;
      cur = {
        marker,
        ordered: /\d/.test(marker),
        contentCol: m[1].length + marker.length + Math.max(1, m[3].length),
        lines: [m[4]],
      };
      items.push(cur);
      i++;
      continue;
    }
    if (isBlank(line)) {
      // Blank lines continue the list only if more list content follows.
      let j = i + 1;
      while (j < lines.length && isBlank(lines[j])) j++;
      if (j < lines.length && (indentOf(lines[j]) >= cur.contentCol
        || (LIST_RE.test(lines[j]) && indentOf(lines[j]) >= baseIndent && indentOf(lines[j]) < cur.contentCol))) {
        for (; i < j; i++) cur.lines.push('');
        continue;
      }
      break;
    }
    if (ind >= cur.contentCol) {
      cur.lines.push(line.slice(cur.contentCol));
      i++;
      continue;
    }
    // Lazy paragraph continuation.
    if (!isBlank(cur.lines[cur.lines.length - 1]) && !startsBlock(line)) {
      cur.lines.push(line.trim());
      i++;
      continue;
    }
    break;
  }
  return { items, next: i };
}

function renderList(items, width, ctx) {
  const { st, depth } = ctx;
  const bullet = BULLETS[depth % BULLETS.length];
  let n = items[0].ordered ? parseInt(items[0].marker, 10) : 0;
  const markers = items.map((it) => (it.ordered ? `${n++}.` : bullet));
  const mw = Math.max(...markers.map((m) => [...m].length));
  const out = [];
  items.forEach((it, k) => {
    const mk = markers[k];
    const label = it.ordered ? mk.padStart(mw) : mk.padEnd(mw);
    const prefix = `${it.ordered ? label : st.dim(label)} `;
    const hang = ' '.repeat(mw + 1);
    const body = renderBlocks(it.lines, width - mw - 1, { ...ctx, depth: depth + 1, tight: true });
    if (body.length === 0) body.push('');
    body.forEach((l, j) => out.push((j === 0 ? prefix : l === '' ? '' : hang) + l));
  });
  return out;
}

/**
 * Render Markdown `text` for a terminal `width` columns wide.
 * @param {string} text
 * @param {number} [width=80]
 * @param {{ansi?: boolean, hyperlinks?: boolean, baseDirs?: string[]}} [opts]
 * @returns {string} lines joined by "\n" (no trailing newline)
 */
export function renderMarkdown(text, width = 80, opts = {}) {
  const ansi = opts.ansi !== false;
  const hyperlinks = opts.hyperlinks !== undefined ? Boolean(opts.hyperlinks) : ansi;
  const w = Math.max(10, Math.floor(Number(width)) || 80);
  const lines = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .split('\n');
  const ctx = {
    st: makeStyles(ansi),
    opts: { ansi, hyperlinks, baseDirs: opts.baseDirs },
    depth: 0,
    tight: false,
  };
  return renderBlocks(lines, w, ctx).map((l) => l.replace(/[ \t]+$/, '')).join('\n');
}

const CACHE_MAX = 200;
const renderCache = new Map();

/**
 * Cached wrapper around `renderMarkdown` (LRU capacity 200, keyed on width + text).
 * @param {string} text
 * @param {number} [width=80]
 * @param {{ansi?: boolean, hyperlinks?: boolean, baseDirs?: string[]}} [opts]
 * @returns {string}
 */
export function renderMarkdownCached(text, width = 80, opts = {}) {
  const w = Math.max(10, Math.floor(Number(width)) || 80);
  const key = `${w}\u0000${String(text ?? '')}`;
  if (renderCache.has(key)) {
    const val = renderCache.get(key);
    renderCache.delete(key);
    renderCache.set(key, val);
    return val;
  }
  const out = renderMarkdown(text, width, opts);
  renderCache.set(key, out);
  if (renderCache.size > CACHE_MAX) {
    renderCache.delete(renderCache.keys().next().value);
  }
  return out;
}

export default renderMarkdown;
