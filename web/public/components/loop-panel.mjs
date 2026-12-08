/**
 * Goal loop panel: template name, current step, per-step ledger with session/batch/PR links,
 * pause reason and loop controls, or an attach picker when the goal has no loop.
 * Render-only: data comes in as arguments and every action goes out through a callback.
 */

const list = (value) => (Array.isArray(value) ? value : []);

/** "step N/M" (`currentStep` is a 0-based index or a step key), or `null` when there are no steps. */
export function stepLabel(loop, ledger = []) {
  const total = Number(loop.stepsCount) || ledger.filter((item) => !item.retired).length;
  if (!total) return null;
  let index = Number(loop.currentStep ?? 0);
  if (!Number.isInteger(index)) index = ledger.findIndex((item) => item.key === loop.currentStep);
  return `step ${Math.min(Math.max(index, 0) + 1, total)}/${total}`;
}

function renderRefs(h, refs, { onOpenSession, onOpenBatch }) {
  const links = list(refs?.sessions).map((id) =>
    h(
      'button',
      { type: 'button', class: 'loop-panel-link', title: String(id), onClick: () => onOpenSession?.(id) },
      `session ${String(id).slice(0, 13)}`,
    ),
  );
  for (const id of list(refs?.batches)) {
    links.push(
      onOpenBatch
        ? h('button', { type: 'button', class: 'loop-panel-link', onClick: () => onOpenBatch(id) }, `batch #${id}`)
        : h('span', { class: 'loop-panel-ref' }, `batch #${id}`),
    );
  }
  // The URL is agent-reported, so only web schemes become a clickable link.
  const prUrl = String(refs?.prUrl ?? '');
  if (/^https?:\/\//i.test(prUrl)) {
    links.push(h('a', { class: 'loop-panel-link', href: prUrl, target: '_blank', rel: 'noopener noreferrer' }, 'PR'));
  }
  return links.length ? h('div', { class: 'loop-panel-refs' }, links) : null;
}

function renderStep(h, item, handlers) {
  const status = item.status || 'pending';
  return h(
    'li',
    { class: ['loop-panel-step', `is-${status}`, item.retired ? 'is-retired' : ''] },
    h(
      'div',
      { class: 'loop-panel-step-head' },
      h('span', { class: 'loop-panel-step-title' }, item.title || item.key),
      h('span', { class: 'loop-panel-status' }, status.replace(/_/g, ' ')),
    ),
    item.summary ? h('div', { class: 'loop-panel-summary' }, item.summary) : null,
    renderRefs(h, item.refs, handlers),
  );
}

function renderAttach(h, loops, busy, onAttach) {
  const templates = list(loops);
  const placeholder = loops == null ? 'Loading loops…' : templates.length ? 'Attach a loop…' : 'No loop templates';
  return h(
    'section',
    { class: ['loop-panel', 'is-empty'] },
    h('div', { class: 'card-title' }, 'Loop'),
    h(
      'select',
      {
        class: 'loop-panel-select',
        'aria-label': 'Attach a loop',
        disabled: Boolean(busy) || templates.length === 0,
        onChange: (event) => {
          const id = Number(event.target.value);
          if (id) onAttach?.(id);
        },
      },
      h('option', { value: '' }, placeholder),
      templates.map((t) => h('option', { value: t.id }, t.steps ? `${t.name} (${t.steps} steps)` : t.name)),
    ),
  );
}

/**
 * @param {Function} h hyperscript helper from `../lib/h.mjs`
 * @param {{
 *   loop?: object | null,   // `detail.loop`: {name, currentStep, stepsCount, state, ledger}
 *   loops?: Array<{id: number, name: string, steps?: number}> | null,   // `null` while loading
 *   busy?: boolean,
 * }} data
 * @param {{
 *   onAttach?: (templateId: number) => void,
 *   onDetach?: () => void,
 *   onPause?: () => void,
 *   onResume?: () => void,
 *   onOpenSession?: (sessionId: string) => void,
 *   onOpenBatch?: (batchId: number) => void,   // optional; batches are plain text without it
 * }} [handlers]
 */
export function renderLoopPanel(h, { loop = null, loops = null, busy = false } = {}, handlers = {}) {
  if (!loop) return renderAttach(h, loops, busy, handlers.onAttach);

  const ledger = list(loop.ledger);
  const paused = Boolean(loop.state?.paused);
  const step = stepLabel(loop, ledger);
  const button = (label, onClick, extra = '') =>
    h('button', { type: 'button', class: ['btn', 'btn-small', extra], disabled: Boolean(busy), onClick: () => onClick?.() }, label);

  return h(
    'section',
    { class: ['loop-panel', paused ? 'is-paused' : '', paused ? 'needs-attention' : ''] },
    h(
      'div',
      { class: 'loop-panel-head' },
      h('span', { class: 'loop-panel-name' }, loop.name || 'Unknown loop'),
      step ? h('span', { class: 'loop-panel-count' }, step) : null,
    ),
    paused ? h('div', { class: 'loop-panel-reason' }, `Paused: ${loop.state.pauseReason || 'no reason recorded'}`) : null,
    ledger.length ? h('ol', { class: 'loop-panel-steps' }, ledger.map((item) => renderStep(h, item, handlers))) : null,
    h(
      'div',
      { class: 'loop-panel-actions' },
      paused ? button('Resume', handlers.onResume, 'btn-primary') : button('Pause', handlers.onPause),
      button('Detach', handlers.onDetach, 'btn-danger'),
    ),
  );
}
