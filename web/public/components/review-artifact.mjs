import { h } from '../lib/h.mjs';
import { openReviewInspector } from './review-inspector.mjs';
import { diagramExpand } from './diagram-viewer.mjs';
import { renderDiagramSvg } from '../lib/diagram-svg.mjs';

import { renderInline, renderMarkdown } from '../lib/markdown.mjs';

export function reviewText(value, insideButton = false) {
  const text = String(value ?? '');
  // Inspection targets are buttons. Keep their label formatting without nesting links.
  const rendered = renderInline(text);
  const html = insideButton ? rendered.replace(/<\/?a(?: [^>]*)?>/g, '') : rendered;
  return html === text ? text : h('span', {class:'review-inline', html});
}

function detailBody(text) {
  // Leave plain evidence as a text node, even when it contains literal HTML.
  return /(?:^|\n)\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s|\|)|\*[^*\n]+\*|__[^_\n]+__|\x60|\]\(|https?:\/\//.test(text)
    ? h('div', {class:'review-evidence', html:renderMarkdown(text)})
    : h('p', null, text);
}

function renderDetail(result) {
  const value = result?.detail ?? result;
  if (typeof value === 'string') return detailBody(value);
  return h('div', null, [value?.text, value?.evidence, value?.assumption, value?.assumptions].flat()
    .filter(Boolean).map(item => detailBody(item.text ?? item.label ?? String(item))));
}

function disclosure(section, load) {
  const { target_id, title, summary } = section;
  const body = h('div', { role: 'status' });
  // Keep the rendered body on collapse, including while the first request is pending.
  let started = false;
  async function expand() {
    if (started) return;
    started = true;
    body.replaceChildren(h('span', 'Loading evidence…'));
    try {
      body.replaceChildren(renderDetail(await load(target_id)));
    } catch {
      started = false;
      body.replaceChildren(h('span', 'Evidence unavailable. '),
        h('button', { type: 'button', onClick: expand }, 'Retry'));
    }
  }
  const details = h('details', {
    dataset: { targetId: target_id },
    onToggle: () => { if (details.open) return expand(); },
  }, h('summary', null, h('strong', null, reviewText(title)), h('span', null, reviewText(summary))), body);
  return details;
}

function comparison(block, inspect) {
  const { criteria, options, recommended } = block;
  return h('div', { class: 'review-scroll', tabindex: '0' },
    h('table', null,
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Option'),
        criteria.map(c => h('th', { scope: 'col' }, c)))),
      h('tbody', null, options.map(option => {
        const best = option.id === recommended;
        return h('tr', { class: best && 'review-best' },
          h('th', { scope: 'row' }, inspect(option, option.label), best && h('small', 'Recommended')),
          option.values.map((cell, i) => {
            // Plain strings have no server-side note target. Never invent an ID from position.
            if (typeof cell === 'string') return h('td', null, reviewText(cell));
            const label = [option.label, criteria[i], cell.value].join(' · ');
            return h('td', null, inspect({ ...cell, label }, cell.value));
          }));
      }))));
}

function syncDiagramTargets(node, drafts) {
  if (!node || typeof node !== 'object') return;
  const targetId = node.dataset?.targetId ?? node.getAttribute?.('data-target-id');
  const commentable = node.getAttribute?.('data-commentable') === 'true' || node['data-commentable'] === 'true';
  if (targetId && commentable) {
    const noted = String(drafts.has(targetId));
    if (node.dataset) node.dataset.noted = noted;
    node.setAttribute?.('data-noted', noted);
    node.setAttribute?.('aria-expanded', 'false');
  }
  const kids = node.childNodes?.length ? node.childNodes : node.children ?? [];
  for (const child of kids) syncDiagramTargets(child, drafts);
}

function diagram(block, onInspect, drafts) {
  const svg = renderDiagramSvg(block, onInspect ? { inspect: onInspect } : undefined);
  if (!onInspect) return svg;
  if (drafts) syncDiagramTargets(svg, drafts);
  return h('div', { class: 'diagram-wrap' },
    svg,
    h('span', { class: 'diagram-comment-badge', 'aria-hidden': 'true' }, 'Comment'));
}

function visual(block, inspect, onInspect, drafts) {
  switch (block.kind) {
    case 'comparison': return comparison(block, inspect);
    case 'flow':
    case 'sequence':
      return diagram(block, onInspect, drafts);
    case 'diff':
      return h('div', { class: 'review-diff' },
        h('del', null, '− ', block.before), h('ins', null, '+ ', block.after));
    case 'metrics':
      return h('dl', null, block.items.map(metric =>
        h('div', null, h('dt', metric.label), h('dd', null, inspect(metric, metric.value)))));
    case 'bullets':
      return bullets(block.items);
  }
}

function bullets(items) {
  return h('ul', null, items.slice(0, 4).map(item => h('li', null, reviewText(item))));
}

/** Render one visual block without inspection targets (used while a sectioned reply streams). */
export function renderReviewBlock(block) {
  if (!block) return null;
  return visual(block, (_target, content) => reviewText(content), null, null) ?? null;
}

/**
 * Render a normalized review. loadDetail receives { artifact_id, rev, target_id }.
 * Supply notes and onNotesChange to preserve the draft across chat refreshes.
 */
export function renderReviewArtifact(artifact, { loadDetail, notes = artifact.notes ?? [], onNotesChange, onNote } = {}) {
  const load = target_id => loadDetail({ artifact_id: artifact.id, rev: artifact.rev, target_id });
  const drafts = new Map(notes.map(note => [note.target_id, note.text]));
  const host = h('div');
  let active;
  function openInspector(target, trigger) {
    const { target_id, label = target.text ?? target.path } = target;
    if (!target_id) return;
    active?.setAttribute('aria-expanded', 'false');
    active = trigger;
    openReviewInspector({
      container: host, trigger, target: { ...target, label }, note: drafts.get(target_id),
      onNote(note) {
        const hasNote = Boolean(note.text.trim());
        if (hasNote) drafts.set(target_id, note.text);
        else drafts.delete(target_id);
        const noted = String(hasNote);
        if (trigger?.dataset) trigger.dataset.noted = noted;
        trigger?.setAttribute?.('data-noted', noted);
        onNote?.(note);
        onNotesChange?.(Array.from(drafts, ([id, text]) => ({ target_id: id, text })));
      },
    });
  }
  function inspect(target, content) {
    const { target_id, label = target.text ?? target.path } = target;
    if (!target_id) return reviewText(content);
    const button = h('button', {
      type: 'button', class: 'review-target', dataset: { targetId: target_id },
      title: 'Comment', 'aria-label': 'Inspect ' + label, 'aria-expanded': 'false',
      onClick: () => openInspector({ ...target, label }, button),
    }, reviewText(content, true));
    button.dataset.noted = String(drafts.has(target_id));
    return button;
  }

  return h('article', { class: 'review-artifact', dataset: { artifactId: artifact.id, rev: artifact.rev } },
    h('header', null, artifact.provenance ? h('small', null, artifact.provenance, ' · r', artifact.rev) : null,
      String(artifact.thesis).split('\n').map(line => h('p', null, reviewText(line)))),
    h('p', { class: 'review-hint' }, 'Click any item to comment'),
    artifact.blocks.slice(0, 2).map(block => {
      const label = block.title ?? block.kind;
      const expand = diagramExpand(block);
      return h('figure', null,
        h('figcaption', expand ? { class: 'diagram-caption' } : null, inspect({ ...block, label }, label), expand),
        visual(block, inspect, openInspector, drafts));
    }),
    (artifact.risks ?? []).map(risk => h('aside', { class: 'review-risk' },
      h('strong', risk.severity), inspect(risk, risk.text), risk.requires_consent && h('b', 'Consent required'))),
    (artifact.questions ?? []).filter(q => q.requires_consent).map(q =>
      h('aside', { class: 'review-risk' }, h('strong', 'Consent required'), q.text)),
    host,
    (artifact.disclosures ?? []).map(section => disclosure(section, load)));
}
