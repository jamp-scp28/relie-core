/**
 * Cockpit left region. Moved verbatim from main.mjs `renderLeft`.
 * `ctx` carries the app-scope pieces it needs (store, DOM regions, actions); main.mjs builds it.
 *
 * @param {object} st  store state
 * @param {{ goalAction, goalStatusChip, goalTreeOpts, goalVisible, leftPane, openOmnibar, openPalette, openSession, regions, savePrefs, selectGoal, shell, statusChip, store, toggleCollapsed }} ctx
 */
import { GOAL_STATUS_FILTERS, goalRows, isClosed, isRunning, projectOptions, sessionRows } from '../../lib/goals.mjs';
import { h, mount } from '../../lib/h.mjs';
import { icon, projectIconFor } from '../../lib/sidebar-icons.mjs';
import { stepLabel } from '../loop-panel.mjs';
import { goalTitle, sessionTitle } from './shared.mjs';

export function renderLeft(st, ctx) {
  const { goalAction, goalStatusChip, goalTreeOpts, goalVisible, leftPane, openOmnibar, openPalette, openSession, regions, savePrefs, selectGoal, shell, statusChip, store, toggleCollapsed } = ctx;
  shell.classList?.toggle('left-closed', !st.leftOpen);
  leftPane.classList?.toggle('is-focused', st.focus === 'left');
  const projects = projectOptions((st.goals ?? []).filter((g) => g.kind !== 'group'));
  const visibleGoals = goalVisible(st);
  const setFilter = (patch) => {
    store.setState((p) => ({ filters: { ...p.filters, ...patch } }));
    savePrefs();
  };

  mount(
    regions.leftHead,
    h(
      'div',
      null,
      h(
        'div',
        { class: 'left-tabs' },
        h(
          'button',
          {
            type: 'button',
            class: ['tab', st.leftMode === 'goals' ? 'is-active' : ''],
            onClick: () => {
              store.setState({ leftMode: 'goals' });
              savePrefs();
            },
          },
          'Goals',
          h('span', { class: 'tab-count' }, String(visibleGoals.length)),
        ),
        h(
          'button',
          {
            type: 'button',
            class: ['tab', st.leftMode === 'sessions' ? 'is-active' : ''],
            onClick: () => {
              store.setState({ leftMode: 'sessions' });
              savePrefs();
            },
          },
          'Sessions',
          h('span', { class: 'tab-count' }, String((st.sessions ?? []).length)),
        ),
        h('kbd', { class: 'tab-hint', title: 'Switch Goals / Sessions (m)' }, 'm'),
      ),
      st.leftMode === 'goals'
        ? h(
            'div',
            { class: 'filter-row' },
            h(
              'div',
              { class: 'select-wrap select-wrap--project' },
              h(
                'select',
                { class: 'select', title: 'Project (p)', 'aria-label': 'Project filter', onChange: (e) => setFilter({ project: e.target.value }) },
                ...projects.map((p) => h('option', { value: p, ...(p === st.filters.project ? { selected: true } : {}) }, p === 'all' ? 'All projects' : p)),
              ),
              icon('chevron', { size: 14, className: 'select-chevron' }),
            ),
            h(
              'div',
              { class: 'select-wrap select-wrap--status' },
              h(
                'select',
                { class: 'select', title: 'Status (s)', 'aria-label': 'Status filter', onChange: (e) => setFilter({ status: e.target.value }) },
                ...GOAL_STATUS_FILTERS.map((s) => h('option', { value: s, ...(s === st.filters.status ? { selected: true } : {}) }, s)),
              ),
              icon('chevron', { size: 14, className: 'select-chevron' }),
            ),
            h(
              'button',
              {
                type: 'button',
                class: ['group-toggle', st.filters.grouped ? 'is-on' : ''],
                title: 'Group by project (g)',
                'aria-pressed': String(Boolean(st.filters.grouped)),
                onClick: () => setFilter({ grouped: !st.filters.grouped }),
              },
              icon(st.filters.grouped ? 'tree' : 'list', { size: 14 }),
              st.filters.grouped ? 'grouped' : 'flat',
            ),
          )
        : null,
    ),
  );

  const pins = new Set((st.pins ?? []).map(Number));
  const unseen = new Set(st.unseen ?? []);
  const needsYou = new Set((st.approvals ?? []).map((a) => a.sessionId));
  const approvalsByGoal = new Set();
  for (const a of st.approvals ?? []) {
    const sid = a?.sessionId ?? a?.session;
    if (sid == null) continue;
    const s = (st.sessions ?? []).find((x) => x.id === sid);
    if (s?.goalId != null) approvalsByGoal.add(s.goalId);
  }
  const cursorId = st.leftMode === 'goals' ? st.selectedGoalId : st.selectedSessionId;

  let rows;
  if (st.leftMode === 'goals') {
    const unseenByGoal = new Map();
    for (const s of st.sessions ?? []) {
      if (s.goalId != null && unseen.has(s.id)) unseenByGoal.set(s.goalId, (unseenByGoal.get(s.goalId) ?? 0) + 1);
    }
    rows = goalRows(visibleGoals, st.pins, goalTreeOpts(st)).rows.map((row) => {
      if (row.type === 'header') {
        return h(
          'div',
          { class: ['group-header', row.isMain ? 'is-main' : ''] },
          h(
            'span',
            { class: 'tree-label' },
            row.isMain ? icon('chevron', { size: 12, className: 'tree-chevron' }) : null,
            row.isMain ? icon('star', { size: 12, className: 'main-star' }) : null,
            row.isMain ? 'MAIN' : row.label,
          ),
          h('span', { class: 'count-badge' }, String(row.count)),
        );
      }
      if (row.type === 'category') {
        return h(
          'button',
          {
            type: 'button',
            class: ['group-header', 'tree-category', row.collapsed ? 'is-collapsed' : ''],
            'aria-expanded': String(!row.collapsed),
            title: row.collapsed ? 'Expand category' : 'Collapse category',
            onClick: () => toggleCollapsed(row.key),
          },
          h('span', { class: 'tree-label' }, icon('chevron', { size: 12, className: 'tree-chevron' }), row.label),
          h('span', { class: 'tree-sub' }, `${row.count} project${row.count === 1 ? '' : 's'}`),
        );
      }
      if (row.type === 'project') {
        const pIcon = projectIconFor(row.project);
        return h(
          'div',
          { class: ['tree-project', row.collapsed ? 'is-collapsed' : ''], dataset: { project: row.project ?? '' } },
          h(
            'button',
            {
              type: 'button',
              class: 'tree-project-toggle',
              'aria-expanded': String(!row.collapsed),
              title: row.collapsed ? 'Expand project' : 'Collapse project',
              onClick: () => toggleCollapsed(row.key),
            },
            icon('chevron', { size: 12, className: 'tree-chevron' }),
            h('span', { class: ['project-icon', `tone-${pIcon.tone}`] }, icon(pIcon.icon, { size: 13 })),
            h('span', { class: 'tree-project-name' }, row.label),
            h('span', { class: 'tree-sub' }, `(${row.count})`),
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'tree-add',
              title: row.project ? `New goal in ${row.project}` : 'New goal without a project',
              'aria-label': row.project ? `New goal in ${row.project}` : 'New goal without a project',
              onClick: (e) => {
                e.stopPropagation();
                openOmnibar({ type: 'goal', project: row.project ?? null });
              },
            },
            icon('plus', { size: 14 }),
          ),
        );
      }
      const g = row.goal;
      const pinned = pins.has(Number(g.id));
      const finished = unseenByGoal.get(g.id) ?? 0;
      const pendingApproval = approvalsByGoal.has(g.id);
      const loopStep = g.loop ? stepLabel(g.loop) : null;
      const isPinCard = Boolean(row.pinned);
      return h(
        'div',
        {
          class: [
            'goal-row',
            row.nested ? 'is-nested' : '',
            isPinCard ? 'is-pin-card' : '',
            g.id === cursorId ? 'is-active' : '',
            isClosed(g.status) ? 'is-closed' : '',
            pendingApproval ? 'needs-attention' : '',
          ],
          dataset: { id: g.id },
          onClick: () => selectGoal(g.id),
          onDblclick: () => selectGoal(g.id, { focus: 'right' }),
        },
        isPinCard ? h('span', { class: 'pin-star', 'aria-hidden': 'true' }, icon('star', { size: 13 })) : null,
        h(
          'div',
          { class: 'goal-main' },
          h('div', { class: 'goal-title' }, h('span', { class: 'goal-id' }, `#${g.id}`), h('span', { class: 'goal-name' }, goalTitle(g))),
          h(
            'div',
            { class: 'goal-meta' },
            goalStatusChip(g),
            loopStep ? h('span', { class: 'chip', title: 'Loop progress' }, loopStep) : null,
            (pinned || !st.filters.grouped || st.filters.project !== 'all') && g.project ? h('span', { class: 'chip' }, `@${g.project}`) : null,
            g.liveSessions > 0 ? h('span', { class: 'chip chip-run' }, `${g.liveSessions} live`) : null,
            pendingApproval ? h('span', { class: 'chip chip-wait' }, 'needs you') : null,
            finished > 0 ? h('span', { class: 'chip chip-done' }, `✦ ${finished} finished`) : null,
            g.gates > 0 ? h('span', { class: 'chip chip-wait' }, `${g.gates} gate${g.gates === 1 ? '' : 's'}`) : null,
            g.autopilot ? h('span', { class: 'chip chip-mono', title: 'Autopilot on' }, 'auto') : null,
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            class: ['pin', pinned ? 'is-pinned' : ''],
            title: pinned ? 'Unpin from MAIN (P)' : 'Pin to MAIN (P)',
            'aria-label': pinned ? `Unpin goal #${g.id}` : `Pin goal #${g.id} to MAIN`,
            'aria-pressed': String(pinned),
            onClick: (e) => {
              e.stopPropagation();
              void goalAction('pin', g);
            },
          },
          icon('pin', { size: 13 }),
        ),
      );
    });
  } else {
    rows = sessionRows(st.sessions, { query: st.filters.query }).rows.map((row) => {
      if (row.type === 'header') {
        return h('div', { class: 'group-header' }, h('span', { class: 'tree-label' }, row.label), h('span', { class: 'count-badge' }, String(row.count)));
      }
      const s = row.session;
      return h(
        'div',
        {
          class: ['goal-row', s.id === cursorId ? 'is-active' : ''],
          dataset: { id: s.id },
          onClick: () => openSession(s.id),
        },
        h('span', { class: ['session-dot', isRunning(s.status) ? 'is-live' : ''], 'aria-hidden': 'true' }),
        h(
          'div',
          { class: 'goal-main' },
          h('div', { class: 'goal-title' }, sessionTitle(s)),
          h(
            'div',
            { class: 'goal-meta' },
            statusChip(s.status, s.updatedAt, { unseen: unseen.has(s.id), backgroundAgents: s.backgroundAgents, backgroundCommands: s.backgroundCommands }),
            needsYou.has(s.id) ? h('span', { class: 'chip chip-wait' }, 'needs you') : null,
            s.model || s.engine ? h('span', { class: 'chip' }, s.model || s.engine) : null,
            s.goalId != null ? h('span', { class: 'chip' }, `#${s.goalId}`) : null,
          ),
        ),
      );
    });
  }

  mount(regions.leftList, h('div', null, ...(rows.length ? rows : [h('div', { class: 'empty' }, 'Nothing matches the current filter.')])));
  regions.leftList.querySelector?.('.goal-row.is-active')?.scrollIntoView?.({ block: 'nearest' });

  mount(
    regions.leftFoot,
    h(
      'div',
      null,
      h(
        'div',
        { class: 'left-foot-actions' },
        h('button', { type: 'button', class: 'foot-btn foot-btn--ghost', onClick: () => openPalette() }, 'Jump ', h('kbd', null, 'Ctrl+P')),
        h('button', { type: 'button', class: 'foot-btn foot-btn--primary', onClick: () => openOmnibar({ type: 'goal' }) }, icon('plus', { size: 14 }), 'Add Goal'),
      ),
      h(
        'div',
        { class: 'left-hints' },
        ...(st.leftMode === 'goals'
          ? [['j/k', 'move'], ['Enter', 'open'], ['P', 'pin'], ['n', 'new'], ['a', 'auto'], ['m', 'sessions'], ['/', 'filter']]
          : [['j/k', 'move'], ['Enter', 'open'], ['m', 'goals'], ['/', 'filter']]
        ).map(([k, label]) => h('span', { class: 'hint' }, h('kbd', null, k), ` ${label}`)),
      ),
    ),
  );
}
