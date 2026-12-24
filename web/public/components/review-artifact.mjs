import { h } from '../lib/h.mjs';
import { openReviewInspector } from './review-inspector.mjs';

function renderDetail(result) {
  const value = result?.detail ?? result;
  if (typeof value === 'string') return h('p', value);
  return h('div', null, [value?.text, value?.evidence, value?.assumption, value?.assumptions].flat()
    .filter(Boolean).map(item => h('p', null, item.text ?? item.label ?? String(item))));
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
  }, h('summary', null, h('strong', title), h('span', summary)), body);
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
            if (typeof cell === 'string') return h('td', cell);
            const label = [option.label, criteria[i], cell.value].join(' · ');
            return h('td', null, inspect({ ...cell, label }, cell.value));
          }));
      }))));
}

function visual(block, inspect) {
  switch (block.kind) {
    case 'comparison': return comparison(block, inspect);
    case 'flow': {
      if (block.edges?.length) {
        const labels = new Map(block.nodes.map(node => [node.target_id, node.label]));
        return h('ul', { class: 'review-graph' }, block.nodes.map(node =>
          h('li', null, inspect(node, node.label),
            block.edges.filter(edge => edge.from === node.target_id).map(edge =>
              h('span', null, ' → ', edge.label && edge.label + ': ', labels.get(edge.to))))));
      }
      return h('ol', { class: 'review-flow' }, block.nodes.map(node =>
        h('li', null, inspect(node, node.label))));
    }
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
  return h('ul', null, items.slice(0, 4).map(item => h('li', null, item)));
}

/** Render one visual block without inspection targets (used while a sectioned reply streams). */
export function renderReviewBlock(block) {
  return visual(block, (_target, content) => content) ?? null;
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
  function inspect(target, content) {
    const { target_id, label = target.text ?? target.path } = target;
    if (!target_id) return content;
    const button = h('button', {
      type: 'button', class: 'review-target', dataset: { targetId: target_id },
      'aria-label': 'Inspect ' + label, 'aria-expanded': 'false',
      onClick() {
        active?.setAttribute('aria-expanded', 'false');
        active = button;
        openReviewInspector({
          container: host, trigger: button, target: { ...target, label }, note: drafts.get(target_id),
          onNote(note) {
            if (note.text.trim()) drafts.set(target_id, note.text);
            else drafts.delete(target_id);
            button.dataset.noted = String(drafts.has(target_id));
            onNote?.(note);
            onNotesChange?.(Array.from(drafts, ([target_id, text]) => ({ target_id, text })));
          },
        });
      },
    }, content);
    button.dataset.noted = String(drafts.has(target_id));
    return button;
  }

  return h('article', { class: 'review-artifact', dataset: { artifactId: artifact.id, rev: artifact.rev } },
    h('header', null, h('small', null, artifact.provenance ?? artifact.id, ' · r', artifact.rev),
      h('p', null, artifact.thesis)),
    artifact.blocks.slice(0, 2).map(block => {
      const label = block.title ?? block.kind;
      return h('figure', null, h('figcaption', null, inspect({ ...block, label }, label)), visual(block, inspect));
    }),
    (artifact.risks ?? []).map(risk => h('aside', { class: 'review-risk' },
      h('strong', risk.severity), inspect(risk, risk.text), risk.requires_consent && h('b', 'Consent required'))),
    (artifact.questions ?? []).filter(q => q.requires_consent).map(q =>
      h('aside', { class: 'review-risk' }, h('strong', 'Consent required'), q.text)),
    host,
    (artifact.disclosures ?? []).map(section => disclosure(section, load)));
}
