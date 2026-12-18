import { h } from '../../lib/h.mjs';
import { activeStepIndex, ledgerCounts, loopPhase, renderLoopStep } from '../loop-panel.mjs';
import { svgIcon } from './shared.mjs';

const issue = step => ['blocked', 'interrupted', 'failed'].includes(step.status);
const name = step => step.title || step.key || 'Untitled step';
const button = (cls, title, click, content) => h('button', {
  type: 'button', class: cls, title, 'aria-label': title, onClick: click,
}, content);

// Keep the rail and modal intact when a snapshot only changes unrelated sessions.
export function renderTracker(slot, goal, detail, steps, closed, resuming, ctx) {
  const loop = detail?.loop;
  const phase = loopPhase(loop, closed, { resuming });
  const key = JSON.stringify([goal?.id, goal?.status, phase, loop?.name, loop?.state?.stepKey,
    loop?.state?.pauseReason, detail?.blockedReason, steps]);
  if (slot.loopKey === key) return;
  const previous = slot.querySelector?.('dialog');
  const reopen = previous?.open && slot.goalId === goal?.id;
  const top = previous?.querySelector('.loop-panel-steps')?.scrollTop;
  slot.loopObserver?.disconnect();
  previous?.close?.();
  slot.loopKey = key;
  slot.goalId = goal?.id;
  slot.replaceChildren();
  if (!loop || !steps.length) return;

  const { done, total } = ledgerCounts(steps);
  const waiting = phase === 'paused' || (phase === 'running' && goal.status === 'blocked');
  const finished = phase === 'closed' || phase === 'finished';
  const checkpoint = steps.findIndex(s => s.key && s.key === loop.state?.stepKey);
  const active = finished ? -1 : waiting && checkpoint >= 0 ? checkpoint : activeStepIndex(steps);
  const focus = active >= 0 ? active : total - 1;
  const needsReview = !finished && phase !== 'resuming' && (waiting || issue(steps[focus]));
  const reason = loop.state?.pauseReason || detail.blockedReason;
  const status = i => {
    if (i === focus && needsReview) return issue(steps[i]) ? steps[i].status : goal.status === 'blocked' ? 'blocked' : 'paused';
    if (i === focus && phase === 'resuming') return 'resuming';
    return (steps[i].status || 'pending').replaceAll('_', ' ');
  };
  const description = i => (i === focus && needsReview && reason) || steps[i].summary || steps[i].prompt || '';
  const review = () => ctx.openPauseReviewModalFor(goal, detail);
  const dialog = h('dialog', { class: 'loop-dialog', 'aria-label': 'Loop details',
    onKeydown: e => e.stopPropagation(), onClick: e => { if (e.target === dialog) dialog.close(); } });
  const leave = action => id => { dialog.close(); action(id); };
  const handlers = {
    onOpenSession: leave(ctx.openSession),
    sessionLabel: id => {
      const session = detail.sessions?.find(s => s.id === id);
      return [svgIcon('chat', 14), session?.shortTitle || session?.title || String(id)];
    },
    onOpenBatch: leave(id => ctx.openBatchModalFor({ batch: detail.batches?.find(b => b.id === id) ?? { id } })),
  };
  function open(index, scrollTop) {
    tip.hidden = true;
    const list = h('ol', { class: 'loop-panel-steps' }, steps.map((s, i) =>
      renderLoopStep(h, s, i, i === active, handlers)));
    const action = needsReview
      ? button('btn btn-small btn-primary', 'Review pause', leave(review), [svgIcon('review', 16), 'Review'])
      : phase === 'running' && active >= 0
        ? button('btn btn-small', 'Pause loop', leave(() => ctx.goalAction('pause', goal)), [svgIcon('pause', 14), 'Pause'])
        : null;
    dialog.replaceChildren(
      h('div', { class: 'loop-dialog-head' }, svgIcon('loop', 22),
        h('strong', null, loop.name || 'Loop'),
        button('loop-close', 'Close loop details', () => dialog.close(), svgIcon('close', 17))),
      h('div', { class: 'loop-count' }, done + ' of ' + total + ' complete',
        h('progress', { max: total, value: done, 'aria-label': 'Loop progress' })),
      h('div', { class: 'loop-overview' },
        h('div', null, h('strong', null, needsReview ? 'Needs review' : finished ? phase :
          active < 0 ? 'Steps complete' : 'Step ' + (active + 1) + ' · ' + status(active)),
          needsReview || active >= 0 ? h('p', null, description(focus) || name(steps[focus])) : null),
        action),
      list);
    dialog.showModal();
    if (scrollTop != null) list.scrollTop = scrollTop;
    else list.children[index]?.scrollIntoView({ block: 'center' });
  }

  const tip = h('div', { class: 'loop-tip', role: 'tooltip', hidden: true });
  const hide = () => { tip.hidden = true; };
  const alert = needsReview ? button('loop-alert', 'Review ' + name(steps[focus]), review, svgIcon('review', 19)) : null;
  const dots = h('div', { class: 'loop-dots', role: 'group', 'aria-label': 'Loop steps', onScroll: () => {
    const target = dots.querySelector(':hover') || dots.querySelector(':focus-visible');
    if (target) hint(Array.from(dots.children).indexOf(target), target);
    else hide();
    positionAlert();
  } });
  function positionAlert() {
    if (!alert) return;
    const dot = dots.children[focus];
    const y = dot.offsetTop + dot.offsetHeight / 2 - dots.scrollTop;
    alert.hidden = y < 0 || y > dots.clientHeight;
    alert.style.top = y + 'px';
  }
  function hint(i, dot) {
    if (dialog.open) return;
    const caption = 'Step ' + (i + 1) + ' / ' + total + ' · ' + status(i);
    tip.replaceChildren(h('small', null, caption), h('strong', null, name(steps[i])),
      description(i) ? h('p', null, description(i)) : null);
    tip.hidden = false;
    const y = dot.offsetTop + dot.offsetHeight / 2 - dots.scrollTop;
    tip.style.top = Math.max(-36, Math.min(dots.clientHeight - tip.offsetHeight, y - tip.offsetHeight / 2)) + 'px';
  }
  steps.forEach((s, i) => {
    const dot = h('button', {
      type: 'button', class: ['loop-dot', s.status, i === active && 'now', needsReview && i === focus && 'attention'],
      'aria-label': (i + 1) + '. ' + name(s) + ' · ' + status(i),
      'aria-current': i === active ? 'step' : null, tabindex: i === focus ? 0 : -1,
      onMouseenter: () => hint(i, dot), onMouseleave: hide, onFocus: () => hint(i, dot), onBlur: hide,
      onClick: () => open(i),
      onKeydown: e => {
        if (e.key === 'Escape') hide();
        if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        const next = dots.children[i + (e.key === 'ArrowDown' ? 1 : -1)];
        if (next) {
          next.scrollIntoView({ block: 'nearest' });
          next.focus({ preventScroll: true });
        }
      },
    });
    dots.appendChild(dot);
  });
  const rail = h('div', { class: 'loop-rail', style: '--steps:' + total },
    button('loop-open', 'View loop · ' + (loop.name || 'Loop') + ' · ' + done + '/' + total,
      () => open(focus), svgIcon('loop', 21)),
    h('div', { class: 'loop-track' }, dots, alert, tip), dialog);
  slot.appendChild(rail);
  positionAlert();
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(() => {
      if (!rail.isConnected) { observer.disconnect(); return; }
      dots.scrollTop = dots.children[focus].offsetTop - (dots.clientHeight - dots.children[focus].offsetHeight) / 2;
      positionAlert();
    });
    slot.loopObserver = observer;
    observer.observe(dots);
  }
  if (reopen) open(focus, top);
}
