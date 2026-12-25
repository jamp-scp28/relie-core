/**
 * Zero-dependency Markdown -> safe HTML renderer.
 * Always escapes raw HTML characters before applying markdown formatting and
 * blocks unsafe URL schemes (e.g. javascript:, data:, vbscript:).
 */

import { extractReviewBlocks } from './review-stream.mjs';

const HTML_ESCAPE_RE = /[&<>"']/g;
const HTML_ENTITIES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const FENCE_OPEN_RE = /^```([^\s`]*)(?:\s+[^`]*)?$/;
const HR_RE = /^\s*(?:[-*_]\s*){3,}$/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;

/**
 * Escape HTML special characters so untrusted text cannot inject markup.
 * @param {unknown} str
 * @returns {string}
 */
export function escapeHtml(str) {
  return String(str ?? '').replace(HTML_ESCAPE_RE, (ch) => HTML_ENTITIES[ch]);
}

function isSafeUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../') || trimmed.startsWith('#')) {
    return true;
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (!schemeMatch) return true;
  const scheme = schemeMatch[1].toLowerCase();
  return scheme === 'http' || scheme === 'https' || scheme === 'mailto' || scheme === 'file';
}

function replaceMarkdownLinks(str, onLink) {
  let result = '';
  let pos = 0;
  while (pos < str.length) {
    const mid = str.indexOf('](', pos);
    if (mid === -1) {
      result += str.slice(pos);
      break;
    }
    const open = str.lastIndexOf('[', mid - 1);
    const prevClose = str.lastIndexOf(']', mid - 1);
    if (open < pos || prevClose > open || mid === open + 1) {
      result += str.slice(pos, mid + 2);
      pos = mid + 2;
      continue;
    }
    const urlStart = mid + 2;
    let j = urlStart;
    let depth = 1;
    let valid = true;
    while (j < str.length && depth > 0) {
      const ch = str[j];
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) break;
      } else if (/\s/.test(ch) || ch === '\x00') {
        valid = false;
        break;
      }
      j += 1;
    }
    if (!valid || depth !== 0 || j === urlStart) {
      result += str.slice(pos, mid + 2);
      pos = mid + 2;
      continue;
    }
    const label = str.slice(open + 1, mid);
    const url = str.slice(urlStart, j);
    result += str.slice(pos, open);
    result += onLink(label, url);
    pos = j + 1;
  }
  return result;
}

/**
 * Render inline markdown (code spans, links, bold, italic, strikethrough) from plain text.
 * Escapes all HTML first.
 * @param {string} text
 * @returns {string}
 */
export function renderInline(text) {
  const input = String(text ?? '');
  const codeSpans = [];

  // Extract inline code spans before escaping/formatting so inner markers stay literal.
  const withPlaceholders = input.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return `\x00CODE${idx}\x00`;
  });

  let out = escapeHtml(withPlaceholders);

  // Links: [label](url) — linear balanced-parenthesis scan (avoids ReDoS on streaming/unclosed URLs)
  out = replaceMarkdownLinks(out, (label, url) => {
    const rawUrl = url.replace(/^([A-Za-z]:\/)/, 'file:///$1')
      .replace(/&amp;/g, '&')
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
    if (!isSafeUrl(rawUrl)) {
      return label;
    }
    // Hold the anchor as a placeholder so the emphasis passes below cannot rewrite `_`/`*` inside the href.
    const idx = codeSpans.length;
    codeSpans.push(`<a href="${escapeHtml(rawUrl)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    return `\x00CODE${idx}\x00`;
  });

  // Bare http(s) URLs (release links get pasted as-is). Trailing punctuation stays outside the link.
  out = out.replace(/(^|[\s(])(https?:\/\/[^\s<\x00]+)/g, (_, lead, escapedUrl) => {
    const trail = /[.,;:!?)]+$/.exec(escapedUrl)?.[0] ?? '';
    const shown = trail ? escapedUrl.slice(0, -trail.length) : escapedUrl;
    const rawUrl = shown.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
    if (!isSafeUrl(rawUrl)) return `${lead}${escapedUrl}`;
    const idx = codeSpans.length;
    codeSpans.push(`<a href="${escapeHtml(rawUrl)}" target="_blank" rel="noopener noreferrer">${shown}</a>`);
    return `${lead}\x00CODE${idx}\x00${trail}`;
  });

  // Bold, italic, strikethrough
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  out = out.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, '$1<em>$2</em>');

  // Restore code spans
  out = out.replace(/\x00CODE(\d+)\x00/g, (_, idx) => codeSpans[Number(idx)] ?? '');

  return out;
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line) {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

// review-reply is shown as a readable summary by the chat bubble (summarizeReviewReply), never as raw JSON.
const HIDDEN_TAG_NAMES = '(?:wave-plan|next-steps|loop-decision|loop-outcome|batch-plan|loop-questions|review-reply)';
const HIDDEN_PAIRED_RE = new RegExp(`<(${HIDDEN_TAG_NAMES})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1\\s*>`, 'gi');
const HIDDEN_UNCLOSED_RE = new RegExp(`<(${HIDDEN_TAG_NAMES})(?:\\s[^>]*)?>[\\s\\S]*$`, 'gi');
const HIDDEN_STRAY_RE = new RegExp(`<\\/?(${HIDDEN_TAG_NAMES})(?:\\s[^>]*)?>`, 'gi');

function stripTagsOutsideInlineCode(chunk) {
  const inlineSpans = [];
  const protectedChunk = chunk.replace(/`([^`\n]+)`/g, (match) => {
    const idx = inlineSpans.length;
    inlineSpans.push(match);
    return `\x00ICODE${idx}\x00`;
  });
  const stripped = protectedChunk
    .replace(HIDDEN_PAIRED_RE, '')
    .replace(HIDDEN_UNCLOSED_RE, '')
    .replace(HIDDEN_STRAY_RE, '');
  return stripped.replace(/\x00ICODE(\d+)\x00/g, (_, idx) => inlineSpans[Number(idx)] ?? '');
}

/**
 * Hides internal Relie protocol tags (`<wave-plan>`, `<next-steps>`, `<loop-decision>`,
 * `<loop-outcome>`, `<batch-plan>`, `<loop-questions>`, including unclosed streaming blocks or stray closing tags)
 * for display only — never mutating stored transcripts. Preserves tags inside fenced code blocks
 * and inline code spans.
 * @param {string} markdown
 * @returns {string}
 */
export function stripHiddenTags(markdown) {
  const normalized = String(markdown ?? '').replace(/\r\n?/g, '\n');
  if (!normalized) return '';
  const lines = normalized.split('\n');
  const segments = [];
  let textBuf = [];
  let i = 0;

  const flushText = () => {
    if (textBuf.length === 0) return;
    segments.push({ code: false, text: textBuf.join('\n') });
    textBuf = [];
  };

  while (i < lines.length) {
    if (FENCE_OPEN_RE.test(lines[i])) {
      flushText();
      const fenceLines = [lines[i]];
      i += 1;
      while (i < lines.length) {
        fenceLines.push(lines[i]);
        const isEnd = /^```\s*$/.test(lines[i]);
        i += 1;
        if (isEnd) break;
      }
      segments.push({ code: true, text: fenceLines.join('\n') });
      continue;
    }
    textBuf.push(lines[i]);
    i += 1;
  }
  flushText();

  return segments
    .map((seg) => (seg.code ? seg.text : stripTagsOutsideInlineCode(seg.text)))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Render a Markdown document into safe HTML wrapped in `<div class="md">...</div>` or raw blocks.
 * @param {string} markdown
 * @param {{ hideProtocolTags?: boolean }} [opts]
 * @returns {string}
 */
export function renderMarkdown(markdown, { hideProtocolTags = true } = {}) {
  const source = hideProtocolTags ? stripHiddenTags(extractReviewBlocks(markdown).text) : String(markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = source.split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const lang = fenceMatch[1];
      const codeLines = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : '';
      blocks.push(`<pre><code${cls}>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(line)) {
      blocks.push('<hr>');
      i++;
      continue;
    }

    // ATX Heading
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].replace(/\s*#*$/, '').trim();
      blocks.push(`<h${level}>${renderInline(headingText)}</h${level}>`);
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push(`<blockquote><p>${quoteLines.map(renderInline).join('<br>')}</p></blockquote>`);
      continue;
    }

    // Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const ths = headers.map((h) => `<th>${renderInline(h)}</th>`).join('');
      const trs = rows
        .map((r) => `<tr>${headers.map((_, idx) => `<td>${renderInline(r[idx] ?? '')}</td>`).join('')}</tr>`)
        .join('');
      blocks.push(`<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
      continue;
    }

    // Unordered list (with optional task checkboxes)
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const text = lines[i].replace(/^\s*[-*+]\s+/, '');
        const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(text);
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === 'x' ? ' checked' : '';
          items.push(`<li><input type="checkbox" disabled${checked}>${renderInline(taskMatch[2])}</li>`);
        } else {
          items.push(`<li>${renderInline(text)}</li>`);
        }
        i++;
      }
      blocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const text = lines[i].replace(/^\s*\d+\.\s+/, '');
        items.push(`<li>${renderInline(text)}</li>`);
        i++;
      }
      blocks.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (always consume at least the current line so partial/malformed lines cannot loop)
    const paraLines = [];
    do {
      paraLines.push(lines[i].trim());
      i++;
    } while (
      i < lines.length &&
      lines[i].trim() &&
      !FENCE_OPEN_RE.test(lines[i]) &&
      !HEADING_RE.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !HR_RE.test(lines[i])
    );
    blocks.push(`<p>${paraLines.map(renderInline).join(' ')}</p>`);
  }

  return blocks.join('\n');
}
