/**
 * Goal loop panel: the goal's loop checklist (template steps copied onto the goal, plus steps,
 * notes and subtasks the coordinator added), the current step, session/batch/PR links, pause
 * reason and loop controls, or an attach list when the goal has no loop.
 * Render-only: data comes in as arguments and every action goes out through a callback.
 */
import { isResumeAfterPending } from '../lib/loop-activity.mjs';

const list = (value) => (Array.isArray(value) ? value : []);

const STATUS_ICON = {
  done: '✓',
  running: '◐',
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
  const running = live.findIndex((item) => !item.retired && ['in_progress', 'running'].includes(item.status));
  if (running !== -1) return running;
  return live.findIndex((item) => !item.retired && !['done', 'skipped'].includes(item.status));
}

/**
 * Where the loop stands for the person looking at it:
 * `closed` (goal closed), `finished` (coordinator said done, waiting for you to close the goal),
 * `paused` (waiting on you for another reason) or `running`.
 */
export function loopPhase(loop, closed = false, { resuming = false } = {}) {
  if (closed) return 'closed';
  if (!loop?.state?.paused) return 'running';
  // Answered with "resume when the reply finishes", or Resume was just clicked: not waiting on you.
  if (resuming || isResumeAfterPending(loop)) return 'resuming';
  return loop.state.lastDecision === 'done' ? 'finished' : 'paused';
}

/** `{done, total}` over the non-retired steps. */
export function ledgerCounts(ledger) {
  const live = list(ledger).filter((item) => !item.retired);
  return { done: live.filter((item) => item.status === 'done' || item.status === 'skipped').length, total: live.length };
}

function renderRefs(h, refs, { onOpenSession, onOpenBatch, sessionLabel }) {
  const links = list(refs?.sessions).map((id) =>
    h(
      'button',
      { type: 'button', class: 'loop-panel-link', title: String(id), onClick: () => onOpenSession?.(id) },
      sessionLabel?.(id) || `session ${String(id).slice(0, 13)}`,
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

function renderNotes(h, notes, limit = 5) {
  const items = list(notes);
  if (!items.length) return null;
  return h(
    'ul',
    { class: 'loop-panel-notes' },
    items.slice(-limit).map((note) => h('li', null, note)),
  );
}

/**
 * One checklist row. The active step expands into a highlighted card; when the loop is paused on
 * it, `checkpoint` (reason + Review pause button) renders inside that card.
 */
export function renderLoopStep(h, item, index, active, handlers, checkpoint = null) {
  const status = item.status || 'pending';
  return h(
    'li',
    {
      class: [
        'loop-panel-step',
        `is-${status}`,
        item.retired ? 'is-retired' : '',
        active ? 'is-active' : '',
        checkpoint ? 'is-checkpoint' : '',
        item.source === 'orchestrator' ? 'is-added' : '',
      ],
    },
    h(
      'div',
      { class: 'loop-panel-step-head' },
      h('span', { class: 'loop-panel-step-icon', 'aria-hidden': 'true' }, checkpoint ? 'Ⅱ' : STATUS_ICON[status] ?? '○'),
      h(
        'span',
        { class: 'loop-panel-step-title', title: item.prompt || '' },
        `${index + 1}. ${item.title || item.key}`,
        item.source === 'orchestrator' ? h('span', { class: 'loop-panel-tag' }, 'added by AI') : null,
      ),
      h('span', { class: 'loop-panel-status' }, active && status === 'pending' ? 'next' : status.replace(/_/g, ' ')),
    ),
    item.summary ? h('div', { class: 'loop-panel-summary' }, item.summary) : null,
    checkpoint,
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

const PHASE_PILL = {
  running: { icon: '●', label: 'Running' },
  resuming: { icon: '↻', label: 'Resuming' },
  paused: { icon: 'Ⅱ', label: 'Awaiting input' },
  finished: { icon: '✓', label: 'Finished' },
  closed: { icon: '■', label: 'Closed' },
};

/** Segmented step bar: one segment per live step, coloured by its status. */
function renderSegments(h, ledger, active, pct) {
  const live = ledger.map((item, i) => ({ item, i })).filter(({ item }) => !item.retired);
  return h(
    'div',
    {
      class: 'loop-panel-segments',
      role: 'progressbar',
      'aria-valuenow': String(pct),
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      style: { gridTemplateColumns: `repeat(${Math.max(live.length, 1)}, minmax(0, 1fr))` },
    },
    live.map(({ item, i }) =>
      h('span', { class: ['loop-panel-seg', `is-${item.status || 'pending'}`, i === active ? 'is-current' : ''], title: item.title || item.key || '' }),
    ),
  );
}

// Study's full-width sheet keeps the outline and the selected step independently scrollable.
// The narrower outputs panel below still uses its inline checklist.
function renderReader(h, { reader, ledger, active, phase, actions, checkpoint, banner, activity, handlers }) {
  const live = ledger.filter((s) => !s.retired);
  const steps = [...live, ...ledger.filter((s) => s.retired)];
  const current = phase === 'closed' || phase === 'finished' ? null : ledger[active];
  const selected = steps.find((s) => s.key === reader.key) ?? current ?? live.at(-1) ?? steps[0];
  const index = steps.indexOf(selected);
  const { done, total } = ledgerCounts(ledger);
  const status = (s) => s.retired ? 'Retired' : s === current && phase === 'paused' ? 'Paused'
    : s === current && s.status === 'pending' ? 'Next' : (s.status || 'pending').replaceAll('_', ' ');
  const number = (i) => String(i + 1).padStart(2, '0');
  const name = (s) => s.title || s.key;
  const select = (i) => { if (steps[i]) reader.onSelect(steps[i].key); };
  const row = (s, i) => h('button', {
    type: 'button', class: ['sl-step', 'is-' + s.status, s === current && 'is-current'],
    'aria-current': s === selected ? 'step' : null,
    'aria-label': [s.retired ? 'Retired' : 'Step ' + (i + 1), name(s), status(s)].join(', '),
    onClick: () => select(i),
    onKeyDown: (e) => {
      const target = { ArrowUp: i - 1, ArrowDown: i + 1, Home: 0, End: steps.length - 1 }[e.key];
      if (target == null) return;
      e.preventDefault();
      select(target);
    },
  }, h('span', { class: 'sl-number' }, s.retired ? '–' : number(i)),
    h('span', null, name(s)), h('span', { class: 'sl-mark', 'aria-hidden': 'true' },
      s === current && phase === 'paused' ? 'Ⅱ' : STATUS_ICON[s.status] ?? '○'));
  const pause = selected === current ? checkpoint : null;
  const detail = selected && h('article', { class: 'sl-detail', 'data-step': selected.key, tabindex: '0', 'aria-label': name(selected) },
    h('div', { class: 'sl-meta' },
      h('span', null, selected.retired ? 'History' : 'Step ' + number(index) + ' / ' + number(total)),
      h('span', { class: 'is-' + selected.status }, status(selected)),
      selected.source === 'orchestrator' ? h('span', null, 'Added by AI') : null,
      selected.attempts > 1 ? h('span', null, selected.attempts + ' attempts') : null),
    h('h2', null, name(selected)),
    pause,
    selected.summary ? h('p', { class: 'sl-summary' }, selected.summary) : null,
    selected.prompt ? h('details', { class: 'sl-prompt', open: !selected.summary && !pause },
      h('summary', null, 'Instructions'), h('p', null, selected.prompt)) : null,
    renderSubtasks(h, selected.subtasks),
    list(selected.notes).length ? h('section', null, h('h3', null, 'Notes'), renderNotes(h, selected.notes, Infinity)) : null,
    renderRefs(h, selected.refs, handlers),
    !selected.summary && !selected.prompt && !list(selected.notes).length && !list(selected.subtasks).length && !pause
      ? h('p', { class: 'sl-empty' }, 'No step details recorded yet.') : null);
  return h('section', { class: 'sl-reader' },
    h('div', { class: 'sl-tools' },
      h('div', { class: 'sl-progress' },
        h('div', { class: 'sl-meta' }, h('strong', { class: 'is-' + phase }, PHASE_PILL[phase].label),
          total ? h('span', null, done + ' / ' + total + ' done') : null),
        total ? h('progress', { max: total, value: done, 'aria-label': 'Completed steps' }) : null),
      current && current !== selected ? h('button', { type: 'button', class: 'sl-current',
        onClick: () => reader.onSelect(null) }, 'Current step ↗') : null,
      actions),
    banner, activity,
    selected ? h('div', { class: 'sl-content' },
      h('nav', { class: 'sl-outline', 'aria-label': 'Loop steps' },
        steps.map((s, i) => [i === total ? h('h3', null, 'Retired steps') : null, row(s, i)])),
      h('select', { class: 'sl-picker', 'aria-label': 'Loop step', onChange: (e) => select(Number(e.target.value)) },
        steps.map((s, i) => h('option', { value: i, selected: selected === s },
          (s.retired ? 'Retired' : number(i)) + ' · ' + name(s) + ' · ' + status(s)))),
      detail) : h('p', { class: 'sl-empty' }, 'This loop has no steps yet.'));
}

export function renderLoopPanel(
  h,
  { loop = null, loops = null, busy = false, closed = false, activity = null, resuming = false, reader = null } = {},
  handlers = {},
) {
  if (!loop) return renderAttach(h, loops, busy, handlers.onAttach, handlers.onManageLoops);

  const ledger = list(loop.ledger);
  const phase = loopPhase(loop, closed, { resuming });
  const paused = phase === 'paused';
  const step = stepLabel(loop, ledger);
  const active = activeStepIndex(ledger);
  const { done, total } = ledgerCounts(ledger);
  const pct = total ? Math.round((done / total) * 100) : 0;
  const button = (label, onClick, extra = '') =>
    h('button', { type: 'button', class: ['btn', 'btn-small', extra], disabled: Boolean(busy), onClick: () => onClick?.() }, label);

  const reason = String(loop.state?.pauseReason ?? '').trim();
  const reviewHandler = handlers.onReviewPause ?? handlers.onResume;
  // A pause on a known step renders as a checkpoint inside that step; otherwise as a banner.
  const inlineCheckpoint = paused && active !== -1;
  let banner = null;
  if (phase === 'finished') {
    banner = h('div', { class: 'loop-panel-finished' }, `✓ Loop finished — close the goal to wrap up.${reason ? ` ${reason}` : ''}`);
  } else if (paused && !inlineCheckpoint) {
    banner = h('div', { class: 'loop-panel-reason' }, `Paused: ${reason || 'no reason recorded'}`);
  }
  const checkpoint = inlineCheckpoint
    ? h(
        'div',
        { class: 'loop-panel-checkpoint' },
        h('p', { class: 'loop-panel-reason' }, `Paused: ${reason || 'no reason recorded'}`),
        // The Review pause dialog holds the answers and the Resume controls, so a paused loop needs
        // no separate Resume button here (the header's Resume still resumes in one click).
        reader ? null : h('div', { class: 'loop-panel-checkpoint-actions' }, button('Review pause', reviewHandler, 'btn-primary')),
      )
    : null;

  const manageBtn = renderManageLoopsButton(h, handlers.onManageLoops);
  const detachBtn = () => button('Detach', handlers.onDetach, 'btn-quiet-danger');
  let actions;
  if (phase === 'closed') {
    actions = h('div', { class: 'loop-panel-closed faint' }, 'Goal closed — loop history kept for reference.');
  } else if (phase === 'finished') {
    actions = h(
      'div',
      { class: 'loop-panel-actions' },
      h(
        'div',
        { class: 'loop-panel-actions-main' },
        handlers.onComplete ? button('Close goal', handlers.onComplete, 'btn-primary') : null,
        button('Resume…', handlers.onResume),
        manageBtn,
      ),
      detachBtn(),
    );
  } else {
    const resumingBtn = () =>
      h('button', { type: 'button', class: ['btn', 'btn-small', 'is-busy'], disabled: true, 'aria-busy': 'true' }, 'Resuming…');
    actions = h(
      'div',
      { class: 'loop-panel-actions' },
      h(
        'div',
        { class: 'loop-panel-actions-main' },
        phase === 'resuming'
          ? resumingBtn()
          : paused
            ? (inlineCheckpoint && !reader ? null : button('Review pause', reviewHandler, 'btn-primary'))
            : button('Pause', handlers.onPause),
        manageBtn,
      ),
      detachBtn(),
    );
  }

  if (reader) return renderReader(h, {
    reader, ledger, active, phase, actions, checkpoint, banner, handlers,
    activity: phase === 'running' || phase === 'resuming' ? renderLoopActivity(h, activity) : null,
  });
  const pill = PHASE_PILL[phase] ?? PHASE_PILL.running;
  const progressHint = paused ? 'checkpoint active' : phase === 'resuming' ? 'resuming' : phase === 'finished' ? 'all steps reached' : phase === 'closed' ? 'history' : activity?.busy ? 'working' : 'in progress';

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
      { class: 'loop-panel-top' },
      h(
        'div',
        { class: 'loop-panel-titles' },
        h(
          'div',
          { class: 'loop-panel-kicker' },
          h('span', { class: 'card-title' }, 'Loop'),
          step ? h('span', { class: 'loop-panel-sep', 'aria-hidden': 'true' }, '•') : null,
          step ? h('span', { class: 'loop-panel-count' }, step) : null,
        ),
        h('span', { class: 'loop-panel-name' }, loop.name || 'Unknown loop'),
      ),
      h('span', { class: ['loop-panel-phase', `is-${phase}`] }, h('span', { class: 'loop-panel-phase-icon', 'aria-hidden': 'true' }, pill.icon), pill.label),
    ),
    total
      ? h(
          'div',
          { class: 'loop-panel-progress' },
          renderSegments(h, ledger, phase === 'closed' ? -1 : active, pct),
          h(
            'div',
            { class: 'loop-panel-progress-meta' },
            h('span', { class: 'loop-panel-count' }, `${done}/${total} done`),
            h('span', { class: 'loop-panel-progress-hint' }, progressHint),
          ),
        )
      : null,
    banner,
    paused || phase === 'finished' || phase === 'closed' ? null : renderLoopActivity(h, activity),
    ledger.length
      ? h(
          'ol',
          { class: 'loop-panel-steps' },
          ledger.map((item, i) => {
            const isActive = phase !== 'closed' && i === active;
            return renderLoopStep(h, item, i, isActive, handlers, isActive && inlineCheckpoint ? checkpoint : null);
          }),
        )
      : h('div', { class: 'faint' }, 'This loop has no steps yet.'),
    actions,
  );
}
