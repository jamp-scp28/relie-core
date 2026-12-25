/**
 * Progressive view of a sectioned `<reply>` while it streams (reviewCards: always).
 *
 * Every section the agent planned gets a slot immediately: finished sections render in place,
 * the section being written streams (or shows "Preparing …" when its body is not readable yet),
 * and upcoming sections wait as quiet "Queued" rows. Sections the agent did not plan never appear.
 * Once the reply closes, the chat swaps this view for the interactive review card.
 */
import { h } from '../lib/h.mjs';
import {
  parseDetails,
  parseRisks,
  SECTION_LABELS,
  sectionToBlock,
} from '../lib/reply-sections.mjs';
import { diagramExpand } from './diagram-viewer.mjs';
import { renderReviewBlock, reviewText } from './review-artifact.mjs';

const STATUS_TEXT = { done: 'Done', writing: 'Writing…', preparing: 'Preparing…', queued: 'Queued', missing: 'Not sent' };

function textLines(body) {
  return String(body ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
}

/** Section body for a finished or partially streamed section; null when nothing is readable yet. */
function sectionBody(section) {
  switch (section.kind) {
    case 'tldr': {
      const lines = textLines(section.body).slice(0, 3);
      return lines.length ? h('div', { class: 'reply-tldr' }, lines.map((l) => h('p', null, reviewText(l)))) : null;
    }
    case 'risks': {
      const risks = parseRisks(section.body);
      return risks.length
        ? h('div', null, risks.map((r) => h('aside', { class: 'review-risk' },
          h('strong', r.severity), h('span', null, reviewText(r.text)), r.requires_consent ? h('b', 'Consent required') : null)))
        : null;
    }
    case 'details': {
      const details = parseDetails(section.body);
      return details.length
        ? h('ul', { class: 'reply-details' }, details.map((d) => h('li', null, h('strong', null, reviewText(d.title)), ' ', h('span', null, reviewText(d.summary)))))
        : null;
    }
    case 'questions':
      // Questions become interactive once the reply closes; never show half-parsed JSON.
      return null;
    default: {
      const block = sectionToBlock(section);
      return block ? renderReviewBlock(block) : null;
    }
  }
}

function slotStatus(kind, section, parsed, final) {
  if (section?.closed) return 'done';
  if (final) return section ? 'done' : 'missing';
  if (parsed.active === kind) return section && sectionBody(section) ? 'writing' : 'preparing';
  return 'queued';
}

/**
 * @param {ReturnType<import('../lib/reply-sections.mjs').parseReplySections>} parsed
 * @param {{ final?: boolean }} [opts] final=true for a finished turn whose reply never closed (cut off).
 */
export function renderReplyProgress(parsed, { final = false } = {}) {
  const order = [...new Set([...parsed.plan, ...parsed.sections.map((s) => s.kind)])];
  const slots = order.map((kind) => {
    const section = parsed.sections.find((s) => s.kind === kind) ?? null;
    const status = slotStatus(kind, section, parsed, final);
    if (status === 'missing') return null;
    const label = section?.attrs?.title || SECTION_LABELS[kind] || kind;
    const body = section && status !== 'queued' ? sectionBody(section) : null;
    return h('section', { class: ['reply-slot', `is-${status}`], dataset: { kind } },
      h('header', { class: 'reply-slot-head' },
        h('span', { class: 'reply-slot-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'reply-slot-label' }, label),
        status === 'done' && body && (kind === 'flow' || kind === 'sequence') ? diagramExpand(sectionToBlock(section)) : null,
        status === 'done' ? null : h('span', { class: 'reply-slot-status' }, status === 'preparing' ? `Preparing ${label.toLowerCase()}…` : STATUS_TEXT[status])),
      body ? h('div', { class: 'reply-slot-body' }, body) : null);
  }).filter(Boolean);

  const waiting = !final && !slots.length;
  return h('article', { class: ['reply-progress', final ? 'is-final' : 'is-live'], 'aria-live': final ? 'off' : 'polite', 'aria-busy': final ? 'false' : 'true' },
    waiting ? h('p', { class: 'reply-preparing', role: 'status' }, 'Preparing response…') : slots,
    final && !parsed.closed ? h('p', { class: 'reply-cutoff' }, 'This response was cut off before it finished.') : null);
}

/** Placeholder bubble body for engines that cannot stream text: "Preparing response…". */
export function renderPreparingResponse() {
  return h('article', { class: 'reply-progress is-live', 'aria-busy': 'true' },
    h('p', { class: 'reply-preparing', role: 'status' }, 'Preparing response…'));
}
