/**
 * Progressive extraction of optional v1 `<relie-review>` blocks from chat text.
 * Pure and display-only: stored transcripts are never mutated. Fenced code and inline code are left
 * alone, other protocol tags (`<next-steps>`, `<loop-questions>`, ...) pass through untouched, and
 * malformed or still-streaming blocks fall back safely to plain text / a pending flag.
 */

export const REVIEW_TAG = 'relie-review';
const FENCE_RE = /^```/;
const OPEN_RE = new RegExp(`<${REVIEW_TAG}(?:\s[^>]*)?>`, 'i');
const CLOSE = `</${REVIEW_TAG}>`;

function parseBlock(body) {
  const trimmed = body.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1').trim();
  try {
    const data = JSON.parse(trimmed);
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.v !== 1) return null;
    return data;
  } catch {
    return null;
  }
}

function extractFromChunk(chunk, out) {
  let rest = chunk;
  let text = '';
  for (;;) {
    const open = OPEN_RE.exec(rest);
    if (!open) return text + rest;
    // Skip tags that sit inside an inline code span on the same line.
    const lineStart = rest.lastIndexOf('\n', open.index) + 1;
    if (((rest.slice(lineStart, open.index).match(/`/g) || []).length) % 2 === 1) {
      text += rest.slice(0, open.index + open[0].length);
      rest = rest.slice(open.index + open[0].length);
      continue;
    }
    text += rest.slice(0, open.index);
    const after = rest.slice(open.index + open[0].length);
    const end = after.toLowerCase().indexOf(CLOSE);
    if (end === -1) {
      // Streaming: the block is not complete yet, hide it and flag it.
      out.pending = true;
      return text.replace(/\s+$/, '');
    }
    const body = after.slice(0, end);
    const block = parseBlock(body);
    if (block) out.blocks.push(block);
    else {
      out.malformed += 1;
      text += `\n\`\`\`json\n${body.trim()}\n\`\`\`\n`;
    }
    rest = after.slice(end + CLOSE.length);
  }
}

/**
 * @param {string} input
 * @returns {{ text: string, blocks: object[], pending: boolean, malformed: number }}
 */
export function extractReviewBlocks(input) {
  const source = String(input ?? '');
  const out = { text: source, blocks: [], pending: false, malformed: 0 };
  if (!source.toLowerCase().includes(`<${REVIEW_TAG}`)) return out;

  const lines = source.split('\n');
  const parts = [];
  let buf = [];
  const flush = () => {
    if (buf.length) parts.push({ code: false, text: buf.join('\n') });
    buf = [];
  };
  for (let i = 0; i < lines.length; ) {
    if (FENCE_RE.test(lines[i])) {
      flush();
      const fence = [lines[i++]];
      while (i < lines.length) {
        fence.push(lines[i]);
        if (/^```\s*$/.test(lines[i++])) break;
      }
      parts.push({ code: true, text: fence.join('\n') });
    } else buf.push(lines[i++]);
  }
  flush();

  // Non-code parts are joined first so a block may span lines; code fences stay verbatim.
  let text = '';
  let stopped = false;
  let pendingText = '';
  for (const part of parts) {
    if (stopped) break;
    if (part.code) {
      pendingText += (pendingText ? '\n' : '') + part.text;
      continue;
    }
    const piece = extractFromChunk(part.text, out);
    pendingText += (pendingText ? '\n' : '') + piece;
    if (out.pending) stopped = true;
  }
  text = pendingText;
  out.text = text.replace(/\n{3,}/g, '\n\n').trim();
  return out;
}
