import { h } from '../lib/h.mjs';

function facts(title, value) {
  return value && h('div', null, h('strong', title), h('p', value));
}

/** Mount inside the current review so the surrounding chat or pause dialog keeps its focus trap. */
export function openReviewInspector({ container, trigger, target, note = '', onNote }) {
  const { target_id, label, evidence, assumption, detail } = target;
  function close() {
    container.replaceChildren();
    trigger?.setAttribute('aria-expanded', 'false');
    trigger?.focus();
  }

  const input = h('textarea', {
    maxlength: 500, rows: 2, value: note, placeholder: 'Add a note for this item',
    onInput: () => onNote?.({ target_id, text: input.value }),
  });
  const panel = h('section', {
    class: 'review-inspector', dataset: { targetId: target_id },
    'aria-label': label, tabindex: '-1',
    onKeydown(event) {
      if (event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        close();
      }
    },
  },
  h('header', null, h('strong', label), h('button', { type: 'button', onClick: close }, 'Close')),
  facts('Detail', detail), facts('Evidence', evidence), facts('Assumptions', assumption),
  h('label', null, 'Note', input));
  container.replaceChildren(panel);
  trigger?.setAttribute('aria-expanded', 'true');
  panel.focus();
  return panel;
}
