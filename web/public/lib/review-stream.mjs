/**
 * Progressive extraction of optional v1 `<review>` blocks from chat text.
 * Pure and display-only: stored transcripts are never mutated. Fenced code and inline code are left
 * alone, other protocol tags (`<next-steps>`, `<loop-questions>`, ...) pass through untouched, and
 * malformed or still-streaming blocks fall back safely to plain text / a pending flag.
 */

import { parseReplySections, replyToPlainText, replyToReview } from './reply-sections.mjs';

export const REVIEW_TAG = 'review';
const OPEN = `<${REVIEW_TAG}>`;
const CLOSE = `</${REVIEW_TAG}>`;

// Check the shapes used by the visual components before iterating nested data.
function renderable(block) {
  if (!block?.target_id) return false;
  const rows = value => Array.isArray(value) && value.every(row => row && typeof row === 'object');
  switch (block.kind) {
    case 'comparison':
      return Array.isArray(block.criteria) && rows(block.options) &&
        block.options.every(option => Array.isArray(option.values) && option.values.every(cell => cell != null));
    case 'flow': return rows(block.nodes) && rows(block.edges ?? []);
    case 'sequence': return rows(block.participants) && rows(block.messages ?? []);
    case 'diff': return typeof block.before === 'string' && typeof block.after === 'string';
    case 'metrics': return rows(block.items);
    case 'bullets': return Array.isArray(block.items) && block.items.every(item => typeof item === 'string');
    default: return false;
  }
}

function parseBlock(body) {
  const trimmed = body.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1').trim();
  try {
    const data = JSON.parse(trimmed);
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.v !== 1) return null;
    if (typeof data.id !== 'string' || !data.id || !Number.isSafeInteger(data.rev) || data.rev < 1 ||
        typeof data.thesis !== 'string' || !data.thesis.trim() ||
        !Array.isArray(data.blocks) || data.blocks.length > 2 ||
        !data.blocks.every(renderable)) return null;
    for (const key of ['notes', 'risks', 'disclosures', 'questions']) {
      if (key in data && (!Array.isArray(data[key]) || data[key].some(item => !item || typeof item !== 'object'))) return null;
    }
    return data;
  } catch {
    return null;
  }
}

const REPLY_RE = /<review-reply>([\s\S]*?)<\/review-reply\s*>/i;

/**
 * Readable one-line summary of a submitted `<review-reply>` delta, or null when the text has none.
 * Example: "Review reply · r2 · retry_policy: exponential · accepted defaults · 1 note".
 */
export function summarizeReviewReply(input) {
  const m = REPLY_RE.exec(String(input ?? ''));
  if (!m) return null;
  let delta;
  try { delta = JSON.parse(m[1]); } catch { return 'Review reply'; }
  if (!delta || typeof delta !== 'object') return 'Review reply';
  const show = (v) => (Array.isArray(v) ? v.join(', ') : v && typeof v === 'object' ? (v.other ?? JSON.stringify(v)) : String(v));
  const parts = ['Review reply'];
  if (Number.isSafeInteger(delta.rev)) parts.push(`r${delta.rev}`);
  for (const [k, v] of Object.entries(delta.answers ?? {})) parts.push(`${k}: ${show(v)}`);
  if (delta.accept_defaults) parts.push('accepted defaults');
  const n = Array.isArray(delta.notes) ? delta.notes.length : 0;
  if (n) parts.push(`${n} note${n === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

/**
 * Extract only outside Markdown code. A review may itself contain fenced JSON.
 * Sectioned `<reply>` turns (reviewCards: always) convert to the same block shape when closed;
 * while streaming, `reply` carries the progressive parse and `pending` is true.
 */
export function extractReviewBlocks(input) {
  const raw = String(input ?? '');
  const reply = raw.includes('<reply') ? parseReplySections(raw) : null;
  if (reply) {
    const out = { text: [reply.before, reply.after].filter(Boolean).join('\n\n'), blocks: [], pending: !reply.closed, malformed: 0, reply };
    if (reply.closed) {
      const review = replyToReview(reply);
      const block = review ? parseBlock(JSON.stringify(review)) : null;
      if (block) out.blocks.push(block);
      else {
        // Unusable reply (e.g. no TL;DR): keep every word readable as plain text.
        out.malformed++;
        out.text = replyToPlainText(raw);
      }
    }
    return out;
  }
  const source = raw;
  const out = { text: source, blocks: [], pending: false, malformed: 0, reply: null };
  if (!source.includes(OPEN)) return out;

  const token = /^( {0,3}```[^\n]*)|`+[^`\n]*`+|<review>/gm;
  let fenced = false;
  let cursor = 0;
  let text = '';
  for (let match; (match = token.exec(source)); ) {
    if (match[1]) {
      if (!fenced || /^ {0,3}`{3}\s*$/.test(match[0])) fenced = !fenced;
      continue;
    }
    if (fenced || match[0] !== OPEN) continue;
    text += source.slice(cursor, match.index);
    const end = source.indexOf(CLOSE, token.lastIndex);
    if (end < 0) {
      out.pending = true;
      out.text = text.trimEnd();
      return out;
    }
    const body = source.slice(token.lastIndex, end);
    const block = parseBlock(body);
    if (block) out.blocks.push(block);
    else {
      out.malformed++;
      text += '\n```json\n' + body.trim() + '\n```\n';
    }
    cursor = token.lastIndex = end + CLOSE.length;
  }
  out.text = text + source.slice(cursor);
  return out;
}
