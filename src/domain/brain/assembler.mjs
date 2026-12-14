/**
 * Context assembler and per-source token instrumentation for Relie's learning brain.
 * Formats selected brain items with explicit `[B#<id>]` tags so injected knowledge
 * is observable and auditable.
 */
import { estimateTokens } from './nlp.mjs';

const KIND_LABELS = Object.freeze({
  rule: 'rule',
  pitfall: 'gotcha',
  gotcha: 'gotcha',
  postmortem: 'postmortem',
  decision: 'decision',
  reference: 'ref',
  note: 'note',
  check: 'check',
});

function oneLine(text, maxChars = 280) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

/**
 * Formats selected brain items into a compact, ID-tagged prompt block.
 * @param {Array<object>} items
 * @returns {{ block: string, injectedIds: number[], tokenEst: number }}
 */
export function assembleBrainBlock(items = []) {
  if (!Array.isArray(items) || items.length === 0) {
    return { block: '', injectedIds: [], tokenEst: 0 };
  }

  const lines = ['## Playbook & Brain context'];
  const injectedIds = [];

  for (const item of items) {
    const id = Number(item.id);
    if (Number.isInteger(id)) injectedIds.push(id);
    const kind = KIND_LABELS[item.kind] ?? item.kind ?? 'rule';
    const title = oneLine(item.title ?? '', 120);
    const body = oneLine(item.body ?? '', 240);
    const text = title && body && body !== title ? `${title}: ${body}` : title || body;
    if (!text) continue;
    lines.push(`- [B#${id}] (${kind}) ${text}`);
  }

  if (lines.length === 1) {
    return { block: '', injectedIds: [], tokenEst: 0 };
  }

  const block = lines.join('\n');
  return {
    block,
    injectedIds,
    tokenEst: estimateTokens(block),
  };
}

/**
 * Measures approximate tokens contributed by each context source on a turn.
 * @param {Record<string, string | null | undefined>} sources
 * @returns {{ totalTokens: number, bySource: Record<string, number> }}
 */
export function measureTurnContextSources(sources = {}) {
  const bySource = {};
  let totalTokens = 0;
  for (const [key, val] of Object.entries(sources)) {
    const tok = estimateTokens(val ?? '');
    if (tok > 0) {
      bySource[key] = tok;
      totalTokens += tok;
    }
  }
  if (Object.hasOwn(bySource, 'totalNote')) {
    totalTokens = bySource.totalNote;
  }
  return { totalTokens, bySource };
}
