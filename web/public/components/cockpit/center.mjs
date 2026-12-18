/**
 * Cockpit center region. Moved verbatim from main.mjs `renderCenter`.
 * `ctx` carries the app-scope pieces it needs (store, DOM regions, actions); main.mjs builds it.
 *
 * @param {object} st  store state
 * @param {{ answer, currentGoal, goalAction, isGoalMenuOpen, isResuming, openGateModalFor, openOmnibar, openPlanForReview, openSpawnForGoal, regions, setGoalMenuOpen, syncFlow, toast, toggleRightPanel, openSession, openBatchModalFor, openPauseReviewModalFor }} ctx
 */
import { isClosed, isRunning, statusLabel } from '../../lib/goals.mjs';
import { describeLoopActivity, isResumeAfterPending } from '../../lib/loop-activity.mjs';
import { h, mount } from '../../lib/h.mjs';
import { goalTitle, svgIcon } from './shared.mjs';
import { renderTracker } from './tracker.mjs';
import { renderLoopActivity } from '../loop-panel.mjs';
import { buildFlowGraph } from '../../lib/flow-graph.mjs';

export function renderCenter(st, ctx, { forceFlow = false } = {}) {
  const { answer, currentGoal, goalAction, isGoalMenuOpen, isResuming, openGateModalFor, openOmnibar, openPlanForReview, openSpawnForGoal, regions, setGoalMenuOpen, syncFlow, toast, toggleRightPanel } = ctx;
  const outputs = h('button', {
    type: 'button', class: 'btn btn-small btn-icon flow-outputs', 'aria-label': 'Outputs', title: 'Toggle outputs (Ctrl+.)',
    'aria-expanded': String(st.rightOpen), onClick: toggleRightPanel,
  }, svgIcon('outputs', 17));
  const newSession = (label, onClick) => h('button', {
    type: 'button', class: 'btn btn-primary btn-small btn-icon', title: label, 'aria-label': label, onClick,
  }, svgIcon('new_session', 19));
  const g = currentGoal();
  const d = g && st.goalDetail?.goal?.id === g.id ? st.goalDetail : null;
  const dSessions = d?.sessions ?? [];
  const dPlans = d?.plans ?? [];
  const dGates = d?.gates ?? [];
  const runningCount = dSessions.filter((s) => isRunning(s.status)).length;
  const goalSessionIds = new Set(dSessions.map((s) => s.id));
  const goalApprovals = (st.approvals ?? []).filter((a) => !a.sessionId || goalSessionIds.has(a.sessionId));

  const closed = g ? isClosed(g.status) : false;
  const resumingNow = g ? isResuming(g.id) : false;
  const headActivity = g ? describeLoopActivity({ goal: g, detail: d, worker: st.worker, resuming: resumingNow }) : null;
  const pinned = g ? (st.pins ?? []).map(Number).includes(Number(g.id)) : false;
  const paused = Boolean(d?.loop?.state?.paused) || g?.status === 'blocked';
  const menuItem = (label, action, extraClass = '') =>
    h(
      'button',
      {
        type: 'button',
        role: 'menuitem',
        class: `flow-menu-item${extraClass ? ` ${extraClass}` : ''}`,
        onClick: () => {
          setGoalMenuOpen(false);
          void goalAction(action, g);
        },
      },
      label,
    );

  mount(
    regions.flowHead,
    g
      ? h(
          'div',
          { class: 'header-row' },
          h(
            'div',
            { class: 'flow-head-left' },
            h('div', { class: 'flow-head-icon' }, svgIcon('memory', 15)),
            h(
              'div',
              { class: 'flow-head-meta' },
              h(
                'div',
                { class: 'flow-head-title-row' },
                h('h1', { class: 'flow-head-title', title: `#${g.id} ${goalTitle(g)}` }, h('span', { class: 'flow-head-id' }, `#${g.id}`), ` ${goalTitle(g)}`),
                g.autopilot ? h('span', { class: 'flow-head-pill', title: 'Autopilot on' }, 'autopilot') : null,
              ),
              h(
                'div',
                { class: 'flow-head-sub' },
                // Between loop sessions, say what the loop is doing instead of a static status.
                headActivity?.busy
                  ? renderLoopActivity(h, headActivity, 'is-inline')
                  : h(
                      'span',
                      { class: ['flow-head-state', paused || goalApprovals.length || dPlans.length ? 'is-blocked' : runningCount > 0 ? 'is-running' : closed ? 'is-closed' : 'is-idle'] },
                      h('span', { class: 'flow-head-state-dot', 'aria-hidden': 'true' }),
                      paused ? 'Blocked' : goalApprovals.length ? 'Needs approval' : dPlans.length ? 'Plan review' : runningCount > 0 ? `${runningCount} running` : statusLabel(g.status),
                    ),
                h('span', { class: 'flow-head-sep', 'aria-hidden': 'true' }, '•'),
                h('span', { class: 'flow-head-status' }, `${dSessions.length} session${dSessions.length === 1 ? '' : 's'}`),
                g.project ? h('span', { class: 'flow-head-sep', 'aria-hidden': 'true' }, '•') : null,
                g.project ? h('span', { class: 'flow-head-project' }, `@${g.project}`) : null,
              ),
            ),
          ),
          h(
            'div',
            { class: 'flow-head-actions' },
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-small btn-icon flow-head-side',
                title: 'Attach a side Q&A session to this goal',
                'aria-label': 'Attach Side Session',
                onClick: () => openSpawnForGoal(g, d),
              },
              svgIcon('add_comment', 17),
            ),
            dPlans.length > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-small btn-warn-soft',
                    title: 'Review engine/model configuration and launch batch plan',
                    onClick: () => openPlanForReview(dPlans[0], g.id),
                  },
                  `Launch Plan${dPlans.length > 1 ? ` (${dPlans.length})` : ''}`,
                )
              : null,
            !closed
              ? paused && (resumingNow || isResumeAfterPending(d?.loop))
                ? h('button', { type: 'button', class: 'btn btn-small is-busy', disabled: true, 'aria-busy': 'true' }, 'Resuming…')
                : h('button', {
                    type: 'button', class: 'btn btn-small btn-icon',
                    title: paused ? 'Resume' : 'Pause', 'aria-label': paused ? 'Resume' : 'Pause',
                    onClick: () => void goalAction(paused ? 'resume' : 'pause', g),
                  }, svgIcon(paused ? 'play' : 'pause', 16))
              : h('button', { type: 'button', class: 'btn btn-small', onClick: () => void goalAction('reopen', g) }, 'Reopen'),
            newSession('New session (N)', () => openOmnibar({ goalId: g.id })),
            outputs,
            h(
              'div',
              { class: isGoalMenuOpen() ? 'flow-menu is-open' : 'flow-menu' },
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small btn-icon flow-menu-trigger',
                  title: 'More goal actions',
                  'aria-label': 'More goal actions',
                  'aria-haspopup': 'menu',
                  'aria-expanded': String(isGoalMenuOpen()),
                  onClick: () => setGoalMenuOpen(!isGoalMenuOpen()),
                },
                svgIcon('more', 15),
              ),
              h(
                'div',
                { class: 'flow-menu-list', role: 'menu' },
                menuItem(pinned ? 'Unpin' : 'Pin', 'pin'),
                !closed ? menuItem(g.autopilot ? 'Autopilot off' : 'Autopilot on', 'autopilot') : null,
                !closed ? menuItem('Mark done', 'done') : null,
                !closed ? h('div', { class: 'flow-menu-sep', role: 'separator' }) : null,
                !closed ? menuItem('Drop goal', 'drop', 'is-danger') : null,
              ),
            ),
          ),
        )
      : h(
          'div',
          { class: 'header-row' },
          h('div', { class: 'flow-head-left' }, h('div', { class: 'flow-head-icon' }, svgIcon('memory', 18)), h('h1', { class: 'flow-head-title' }, 'Orchestration Workspace')),
          h('div', { class: 'flow-head-actions' }, newSession('New goal or chat (Ctrl+K)', () => openOmnibar()), outputs),
        ),
  );

  // Floating canvas toolbar (top-right of the graph): layout reset and full-screen view.
  regions.flowToolbar.style.display = g ? '' : 'none';
  mount(
    regions.flowToolbar,
    h(
      'div',
      { class: 'flow-toolbar-actions', role: 'toolbar', 'aria-label': 'Diagram tools' },
      h(
        'button',
        {
          type: 'button',
          class: 'flow-tool-btn',
          title: 'Auto layout',
          'aria-label': 'Auto layout',
          disabled: !g,
          onClick: () => {
            if (!g) return;
            syncFlow(buildFlowGraph({ goal: g, detail: d, approvals: st.approvals, expanded: st.flowExpanded }), true);
            toast('Layout reset');
          },
        },
        svgIcon('account_tree', 14),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'flow-tool-btn',
          title: 'Expand diagram',
          'aria-label': 'Expand Diagram',
          disabled: !g,
          onClick: () => regions.flowHost.querySelector?.('[data-flow-expand="true"]')?.click?.(),
        },
        svgIcon('open_in_full', 14),
      ),
    ),
  );

  const steps = (d?.loop?.ledger ?? []).filter(step=>!step.retired);
  renderTracker(regions.flowLoop, g, d, steps, closed, resumingNow, ctx);
  const hasQuickItems = Boolean(g && (goalApprovals.length > 0 || dGates.length > 0 || dPlans.length > 0));
  mount(
    regions.flowQuickBar,
    h("div",{class:"progress-area"},hasQuickItems
      ? h(
          'div',
          { class: paused ? 'flow-quick-bar blocked' : 'flow-quick-bar' },
          ...goalApprovals.slice(0, 2).map((a) =>
            h(
              'div',
              { class: 'flow-quick-item' },
              h('span', { class: 'flow-quick-label' }, `⚠ ${a.tool ?? 'Approval'}:`),
              h('span', { class: 'flow-quick-text' }, a.summary || JSON.stringify(a.input ?? {}).slice(0, 120)),
              h('button', { type: 'button', class: 'btn btn-small btn-ok', onClick: () => void answer(a, true, false) }, 'Allow'),
              h('button', { type: 'button', class: 'btn btn-small', onClick: () => void answer(a, true, true) }, 'Allow session'),
              h('button', { type: 'button', class: 'btn btn-small btn-danger', onClick: () => void answer(a, false, false) }, 'Deny'),
            ),
          ),
          ...dGates.slice(0, 2).map((gate) =>
            h(
              'div',
              { class: 'flow-quick-item' },
              h('span', { class: 'flow-quick-label' }, 'Gate:'),
              h('span', { class: 'flow-quick-text' }, gate.text || `Gate #${gate.id}`),
              h('button', { type: 'button', class: 'btn btn-small', onClick: () => openGateModalFor(gate) }, 'Review gate →'),
            ),
          ),
          ...dPlans.slice(0, 1).map((plan) =>
            h(
              'div',
              { class: 'flow-quick-item' },
              h('span', { class: 'flow-quick-label' }, 'Batch Plan:'),
              h('span', { class: 'flow-quick-text' }, plan.title || `${(plan.tasks ?? []).length} tasks ready`),
              h('button', { type: 'button', class: 'btn btn-small btn-primary', onClick: () => openPlanForReview(plan, g.id) }, 'Review & Launch'),
            ),
          ),
        )
      : null),
  );

  if (!g) {
    regions.flowHost.style.display = 'none';
    mount(
      regions.flowEmpty,
      h(
        'div',
        { class: 'empty big-empty' },
        h('img', { class: 'empty-brand-logo', src: './icons/logo.svg', alt: 'Relie', width: 64, height: 64 }),
        h('h2', null, 'Pick a goal'),
        h('p', null, 'Choose a goal below, Ctrl+P to jump, or Ctrl+K to start a new goal or chat. Pin core goals with ★ so they stay on top as MAIN.'),
        h('button', { type: 'button', class: 'btn btn-primary', onClick: () => openOmnibar() }, 'New goal or chat', h('kbd', null, 'Ctrl+K')),
      ),
    );
    return;
  }

  regions.flowHost.style.display = 'flex';
  mount(regions.flowEmpty, h('div', null));
  const graph = buildFlowGraph({ goal: g, detail: d, approvals: st.approvals, expanded: st.flowExpanded });
  for (const node of graph.nodes) {
    const ref = node.data.ref;
    const session = ref.type==='session' && dSessions.find(s=>s.id===ref.id);
    if (session) node.data.model = session.model || session.engine;
    const batch = d?.batches?.find(b=>'batch-'+b.id===node.id || node.id.startsWith('task-'+b.id+'-'));
    if (batch) {
      const task = batch.tasks?.find(t=>'task-'+batch.id+'-'+t.id===node.id);
      node.data.wave = task?.wave;
      node.data.batchStatus = batch.status;
      node.data.waves = [...new Set((batch.tasks||[]).map(t=>t.wave).filter(Boolean))].length;
    }
    const step = steps.find(s=> (ref.type==='session' && s.refs?.sessions?.includes(ref.id)) ||
      (ref.type==='batch' && s.refs?.batches?.includes(ref.id)));
    if (step) node.data.loopStep = step.title;
  }
  syncFlow(graph, forceFlow);
}
