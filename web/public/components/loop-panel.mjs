/**
 * Goal loop panel: the goal's loop checklist (template steps copied onto the goal, plus steps,
 * notes and subtasks the coordinator added), the current step, session/batch/PR links, pause
 * reason and loop controls, or an attach list when the goal has no loop.
 * Render-only: data comes in as arguments and every action goes out through a callback.
 */

const list = (value) => (Array.isArray(value) ? value : []);

const STATUS_ICON = {
  done: '✓',
  in_progress: '◐',
  failed: '✕',
  interrupted: '!',
  blocked: '!',
  skipped: '–',
  pending: '○',
};

/** "step N/M" (`currentStep` is a 0-based index or a step key), or `null` when there are no steps. */
export function stepLabel(loop, ledger = []) {
  const total = Number(loop.stepsCount) || ledger.filter((item) => !item.retired).length;
  if (!total) return null;
  let index = Number(loop.currentStep ?? 0);
  if (!Number.isInteger(index)) index = ledger.findIndex((item) => item.key === loop.currentStep);
  return `step ${Math.min(Math.max(index, 0) + 1, total)}/${total}`;
}

/** Index of the step the loop is on: the first one still in progress, else the first unfinished one. */
export function activeStepIndex(ledger) {
  const live = list(ledger);
  const running = live.findIndex((item) => !item.retired && item.status === 'in_progress');
  if (running !== -1) return running;
  return live.findIndex((item) => !item.retired && !['done', 'skipped'].includes(item.status));
}

/**
 * Where the loop stands for the person looking at it:
 * `closed` (goal closed), `finished` (coordinator said done, waiting for you to close the goal),
 * `paused` (waiting on you for another reason) or `running`.
 */
export function loopPhase(loop, closed = false) {
  if (closed) return 'closed';
  if (!loop?.state?.paused) return 'running';
  return loop.state.lastDecision === 'done' ? 'finished' : 'paused';
}

/** `{done, total}` over the non-retired steps. */
export function ledgerCounts(ledger) {
  const live = list(ledger).filter((item) => !item.retired);
  return { done: live.filter((item) => item.status === 'done' || item.status === 'skipped').length, total: live.length };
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

function renderSubtasks(h, subtasks) {
  const items = list(subtasks);
  if (!items.length) return null;
  const done = items.filter((s) => s.status === 'done').length;
  return h(
    'div',
    { class: 'loop-panel-subtasks' },
    h('div', { class: 'loop-panel-sub-head' }, `Subtasks ${done}/${items.length}`),
    h(
      'ul',
      null,
      items.map((s) =>
        h(
          'li',
          { class: ['loop-panel-subtask', `is-${s.status || 'pending'}`] },
          h('span', { class: 'loop-panel-check', 'aria-hidden': 'true' }, s.status === 'done' ? '☑' : '☐'),
          h('span', null, s.title),
        ),
      ),
    ),
  );
}

function renderNotes(h, notes) {
  const items = list(notes);
  if (!items.length) return null;
  return h(
    'ul',
    { class: 'loop-panel-notes' },
    items.slice(-5).map((note) => h('li', null, note)),
  );
}

function renderStep(h, item, index, active, handlers) {
  const status = item.status || 'pending';
  return h(
    'li',
    {
      class: [
        'loop-panel-step',
        `is-${status}`,
        item.retired ? 'is-retired' : '',
        active ? 'is-active' : '',
        item.source === 'orchestrator' ? 'is-added' : '',
      ],
    },
    h(
      'div',
      { class: 'loop-panel-step-head' },
      h('span', { class: 'loop-panel-step-icon', 'aria-hidden': 'true' }, STATUS_ICON[status] ?? '○'),
      h(
        'span',
        { class: 'loop-panel-step-title', title: item.prompt || '' },
        `${index + 1}. ${item.title || item.key}`,
        item.source === 'orchestrator' ? h('span', { class: 'loop-panel-tag' }, 'added by AI') : null,
      ),
      h('span', { class: 'loop-panel-status' }, active && status === 'pending' ? 'next' : status.replace(/_/g, ' ')),
    ),
    item.summary ? h('div', { class: 'loop-panel-summary' }, item.summary) : null,
    renderSubtasks(h, item.subtasks),
    renderNotes(h, item.notes),
    renderRefs(h, item.refs, handlers),
  );
}

function renderManageLoopsButton(h, onManageLoops) {
  if (typeof onManageLoops !== 'function') return null;
  return h(
    'button',
    {
      type: 'button',
      class: ['btn', 'btn-small', 'loop-panel-manage'],
      'data-action': 'manage-loops',
      onClick: () => onManageLoops(),
    },
    'Manage loops',
  );
}

function renderAttach(h, loops, busy, onAttach, onManageLoops) {
  const templates = list(loops);
  const manageBtn = renderManageLoopsButton(h, onManageLoops);
  return h(
    'section',
    { class: ['side-out-card', 'loop-panel', 'is-empty'] },
    h(
      'div',
      { class: 'loop-panel-head' },
      h('div', { class: 'card-title' }, 'Loop'),
      h('span', { class: 'loop-panel-count' }, 'none attached'),
    ),
    h(
      'div',
      { class: 'faint' },
      'Attach a loop so the coordinator runs its steps and tracks them here as a checklist.',
    ),
    loops == null
      ? h('div', { class: 'faint' }, 'Loading loops…')
      : templates.length === 0
        ? h(
            'div',
            { class: 'faint' },
            manageBtn
              ? 'No loop templates yet. Create one with Manage loops.'
              : 'No loop templates yet. Create one in the Relie cockpit config.',
          )
        : h(
            'div',
            { class: 'loop-panel-attach-list' },
            templates.map((t) =>
              h(
                'button',
                {
                  type: 'button',
                  class: ['btn', 'btn-small', 'loop-panel-attach'],
                  disabled: Boolean(busy),
                  title: t.description || `Attach ${t.name}`,
                  'data-template-id': String(t.id),
                  onClick: () => onAttach?.(t.id),
                },
                `＋ Attach ${t.name}${t.steps ? ` (${t.steps} steps)` : ''}`,
              ),
            ),
          ),
    manageBtn ? h('div', { class: 'loop-panel-actions' }, manageBtn) : null,
  );
}

/**
 * @param {Function} h hyperscript helper from `../lib/h.mjs`
 * @param {{
 *   loop?: object | null,   // `detail.loop`: {name, currentStep, stepsCount, state, ledger}
 *   loops?: Array<{id: number, name: string, steps?: number, description?: string}> | null,   // `null` while loading
 *   busy?: boolean,
 *   closed?: boolean,   // the goal is closed: history only, no pulse or controls
 * }} data
 * @param {{
 *   onAttach?: (templateId: number) => void,
 *   onDetach?: () => void,
 *   onPause?: () => void,
 *   onResume?: () => void,
 *   onReviewPause?: () => void,
 *   onComplete?: () => void,   // closes the goal once the loop has finished
 *   onOpenSession?: (sessionId: string) => void,
 *   onOpenBatch?: (batchId: number) => void,   // optional; batches are plain text without it
 *   onManageLoops?: () => void,   // opens workspace loop template configuration
 * }} [handlers]
 */
/** Live "what is the loop doing" strip (from `describeLoopActivity`), shown between sessions. */
export function renderLoopActivity(h, activity, extraClass = '') {
  if (!activity?.text) return null;
  return h(
    'div',
    { class: ['loop-activity', `is-${activity.state}`, activity.busy ? 'is-busy' : '', extraClass], role: 'status', 'aria-live': 'polite' },
    h('span', { class: 'loop-activity-dot', 'aria-hidden': 'true' }),
    h('span', { class: 'loop-activity-text' }, activity.text),
  );
}

export function renderLoopPanel(h, { loop = null, loops = null, busy = false, closed = false, activity = null } = {}, handlers = {}) {
  if (!loop) return renderAttach(h, loops, busy, handlers.onAttach, handlers.onManageLoops);

  const ledger = list(loop.ledger);
  const phase = loopPhase(loop, closed);
  const paused = phase === 'paused';
  const step = stepLabel(loop, ledger);
  const active = activeStepIndex(ledger);
  const { done, total } = ledgerCounts(ledger);
  const pct = total ? Math.round((done / total) * 100) : 0;
  const button = (label, onClick, extra = '') =>
    h('button', { type: 'button', class: ['btn', 'btn-small', extra], disabled: Boolean(busy), onClick: () => onClick?.() }, label);

  const reason = String(loop.state?.pauseReason ?? '').trim();
  let banner = null;
  if (phase === 'finished') {
    banner = h('div', { class: 'loop-panel-finished' }, `✓ Loop finished — close the goal to wrap up.${reason ? ` ${reason}` : ''}`);
  } else if (paused) {
    banner = h('div', { class: 'loop-panel-reason' }, `Paused: ${reason || 'no reason recorded'}`);
  }

  const manageBtn = renderManageLoopsButton(h, handlers.onManageLoops);
  let actions;
  if (phase === 'closed') {
    actions = h('div', { class: 'loop-panel-closed faint' }, 'Goal closed — loop history kept for reference.');
  } else if (phase === 'finished') {
    actions = h(
      'div',
      { class: 'loop-panel-actions' },
      handlers.onComplete ? button('Close goal', handlers.onComplete, 'btn-primary') : null,
      button('Resume…', handlers.onResume),
      button('Detach', handlers.onDetach, 'btn-danger'),
      manageBtn,
    );
  } else {
    actions = h(
      'div',
      { class: 'loop-panel-actions' },
      // The Review pause dialog holds the answers and the Resume controls, so a paused loop needs
      // no separate Resume button here (the header's Resume still resumes in one click).
      paused
        ? button('Review pause', handlers.onReviewPause ?? handlers.onResume, 'btn-primary')
        : button('Pause', handlers.onPause),
      button('Detach', handlers.onDetach, 'btn-danger'),
      manageBtn,
    );
  }

  return h(
    'section',
    {
      class: [
        'side-out-card',
        'loop-panel',
        `is-${phase}`,
        // Only a loop that is actually waiting on you pulses.
        paused || phase === 'finished' ? 'needs-attention' : '',
      ],
    },
    h(
      'div',
      { class: 'loop-panel-head' },
      h('div', { class: 'card-title' }, 'Loop'),
      step ? h('span', { class: 'loop-panel-count' }, step) : null,
    ),
    h(
      'div',
      { class: 'loop-panel-head' },
      h('span', { class: 'loop-panel-name' }, loop.name || 'Unknown loop'),
      total ? h('span', { class: 'loop-panel-count' }, `${done}/${total} done`) : null,
    ),
    total
      ? h(
          'div',
          { class: 'goal-progress-track', role: 'progressbar', 'aria-valuenow': String(pct), 'aria-valuemin': '0', 'aria-valuemax': '100' },
          h('div', { class: 'goal-progress-fill', style: { width: `${pct}%` } }),
        )
      : null,
    banner,
    paused || phase === 'finished' || phase === 'closed' ? null : renderLoopActivity(h, activity),
    ledger.length
      ? h('ol', { class: 'loop-panel-steps' }, ledger.map((item, i) => renderStep(h, item, i, phase !== 'closed' && i === active, handlers)))
      : h('div', { class: 'faint' }, 'This loop has no steps yet.'),
    actions,
  );
}
