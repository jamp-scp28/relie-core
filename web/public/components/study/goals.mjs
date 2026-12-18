import { h } from '../../lib/h.mjs';
import { icon } from '../../lib/sidebar-icons.mjs';
import { goalTitle, svgIcon } from '../cockpit/shared.mjs';
import { goalState, goalStateLabel } from '../../lib/study-model.mjs';

// Keep a pinned goal inside its project, moving both to the top of their lists.
export function projectGroups(st) {
  const pins = new Map((st.pins ?? []).map((id, i) => [Number(id), i]));
  const projects = new Map();
  for (const goal of st.goals ?? []) {
    if (goal.kind === 'group') continue;
    const name = goal.project || 'No project';
    if (!projects.has(name)) projects.set(name, { name, rows: [], rank: Infinity });
    const project = projects.get(name);
    const rank = pins.get(Number(goal.id)) ?? Infinity;
    const state = goalState(goal, { detail: st.goalDetail, sessions: st.sessions, approvals: st.approvals });
    project.rank = Math.min(rank, project.rank);
    project.rows.push({ goal, state, rank, pinned: rank < Infinity });
  }
  for (const p of projects.values()) {
    p.rows.sort((a, b) => a.rank - b.rank || Number(a.state === 'done') - Number(b.state === 'done'));
  }
  return [...projects.values()].sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
}

/** Goals whose title, project, #id, state or one of their sessions' titles contain `query`. */
export function filterGroups(groups, query, sessions = []) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return groups;
  const bySession = new Set(sessions
    .filter((s) => [s.shortTitle, s.title].join(' ').toLowerCase().includes(q))
    .map((s) => Number(s.goalId)));
  return groups.map((p) => ({ ...p, rows: p.rows.filter(({ goal, state }) =>
    [goal.title, goal.shortTitle, p.name, '#' + goal.id, state].join(' ').toLowerCase().includes(q) ||
    bySession.has(Number(goal.id))) })).filter((p) => p.rows.length);
}

/**
 * Left panel of the study layout: goals by project, a search that filters them in place, and the
 * workspace controls (connection, compact loop, theme, classic layout, configuration).
 */
export function createGoalRail({ act, actions, doc }) {
  const list = h('div', { class: 'sg-list' });
  const control = (name, ico, onClick, keys) => h('button', {
    type: 'button', class: 'sg-tool', title: name, 'aria-label': name, 'aria-keyshortcuts': keys, onClick,
  }, ico);
  let query = '', cursor = 0, searching = false;
  const input = h('input', {
    type: 'search', class: 'sg-search', placeholder: 'Filter goals or sessions', 'aria-label': 'Filter goals',
    autocomplete: 'off', spellcheck: 'false',
    onInput: (e) => { query = e.target.value; cursor = 0; draw(); },
    onKeyDown: (e) => onSearchKey(e),
  });
  const searchRow = h('div', { class: 'sg-search-row', hidden: true }, input);
  const count = h('span', { class: 'sg-count' });
  const status = h('span', { class: 'sg-status', role: 'status' });
  const compactBtn = control('Compact loop line', svgIcon('loop', 17), () => actions.toggleCompact());
  const themeBtn = control('Dark theme', svgIcon('moon', 17), () => actions.toggleTheme());
  const toggles = h('div', { class: 'sg-tools' }, compactBtn, themeBtn,
    control('Classic layout (Ctrl+Shift+L)', icon('layout', { size: 17 }), () => actions.setLayout('classic'), 'Control+Shift+L'),
    control('Workspace configuration (Ctrl+,)', icon('sliders', { size: 17 }), () => actions.openConfigModalFor(), 'Control+,'));
  const root = h('nav', { class: 'study-goals', 'aria-label': 'Goals by project' },
    h('div', { class: 'sg-head' }, h('span', { class: 'sg-title' }, 'Goals', count),
      control('Find a goal (Ctrl P)', svgIcon('search', 17), () => openSearch(), 'Control+P'),
      control('New goal (Ctrl K)', svgIcon('plus', 17), () => actions.openOmnibar({ type: 'goal' }), 'Control+K')),
    searchRow, list,
    h('div', { class: 'sg-foot' }, status, toggles));
  let previousId, palette, signature, last;

  function openSearch() {
    searching = true;
    searchRow.hidden = false;
    input.focus?.();
    input.select?.();
  }
  function closeSearch() {
    const had = searching || query;
    searching = false;
    query = input.value = '';
    searchRow.hidden = true;
    if (had && last) draw();
  }
  function onSearchKey(e) {
    const rows = [...list.querySelectorAll('.sg-link')];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      cursor = Math.max(0, Math.min(rows.length - 1, cursor + (e.key === 'ArrowDown' ? 1 : -1)));
      highlight();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const id = rows[cursor]?.dataset.key?.slice(5);
      closeSearch();
      if (id) act('go:' + id);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSearch();
      input.blur?.();
    }
  }
  function highlight() {
    const rows = [...list.querySelectorAll('.sg-row')];
    rows.forEach((el, i) => el.classList.toggle('is-cursor', Boolean(query) && i === cursor));
    if (query) rows[cursor]?.scrollIntoView?.({ block: 'nearest' });
  }

  function drawTools({ st, compact, onMap }) {
    const dark = st.theme === 'navy';
    status.className = 'sg-status ' + (st.error ? 'is-error' : st.connected ? 'is-live' : 'is-off');
    status.title = st.error ? String(st.error) : st.connected ? 'Connected to relie-web' : 'Not connected';
    status.textContent = st.error ? 'Error' : st.connected ? 'Live' : 'Offline';
    const label = (el, text) => { el.title = text; el.setAttribute('aria-label', text); };
    label(compactBtn, compact ? 'Show loop mountains' : 'Compact loop line');
    compactBtn.setAttribute('aria-pressed', String(Boolean(compact)));
    compactBtn.disabled = !onMap;
    label(themeBtn, dark ? 'Light theme' : 'Dark theme');
    if (themeBtn.dataset.icon !== st.theme) {
      themeBtn.dataset.icon = st.theme;
      themeBtn.replaceChildren(svgIcon(dark ? 'sun' : 'moon', 17));
    }
  }

  function draw() {
    const { st, groups, K } = last;
    const shown = filterGroups(groups, query, st.sessions ?? []);
    const active = list.contains(doc.activeElement) ? doc.activeElement.dataset.key : null;
    const changed = previousId !== st.selectedGoalId;
    previousId = st.selectedGoalId;
    const row = ({ goal, state, pinned }) => {
      const selected = goal.id === st.selectedGoalId;
      const label = goalStateLabel(goal, state);
      const pin = (pinned ? 'Unpin ' : 'Pin ') + goalTitle(goal);
      return h('div', { class: ['sg-row', selected && 'is-selected'], dataset: { state } },
        h('button', { type: 'button', class: 'sg-link', dataset: { key: 'goal-' + goal.id },
          'aria-current': selected ? 'page' : null, 'aria-label': goalTitle(goal) + ', ' + label,
          title: '#' + goal.id + ' · ' + goal.title + ' · ' + label, onClick: () => { closeSearch(); act('go:' + goal.id); } },
          h('span', { class: 'sg-marker', 'aria-hidden': 'true', style: { color: K.stateColor(state) } }),
          h('span', { class: 'sg-name' }, goalTitle(goal))),
        h('button', { type: 'button', class: 'sg-pin', dataset: { key: 'pin-' + goal.id },
          title: pin, 'aria-label': pin, 'aria-pressed': String(pinned),
          onClick: () => void actions.goalAction('pin', goal) }, svgIcon('pin', 14)));
    };
    const scroll = list.scrollTop;
    list.replaceChildren(...shown.map(({ name, rows }) => {
      const key = 'study-project:' + name;
      // A filter shows every match, even inside a collapsed project.
      const closed = !query && st.collapsed?.includes(key);
      const selected = rows.some((r) => r.goal.id === st.selectedGoalId);
      return h('section', { class: 'sg-project' },
        h('button', { type: 'button', class: ['sg-group', selected && 'current'], title: name,
          dataset: { key }, 'aria-expanded': String(!closed), onClick: () => actions.toggleCollapsed(key) },
          svgIcon('chevron', 13), h('span', null, name), h('small', null, String(rows.length).padStart(2, '0'))),
        closed ? null : rows.map(row));
    }));
    list.scrollTop = scroll;
    if (!shown.length) list.appendChild(h('p', { class: 'sg-empty' }, query ? 'No goal matches “' + query.trim() + '”' : 'No goals yet'));
    const focus = active && [...list.querySelectorAll('button')].find((el) => el.dataset.key === active);
    if (focus) focus.focus({ preventScroll: true });
    if (changed || active?.startsWith('pin-')) {
      (changed ? list.querySelector('[aria-current], .sg-group.current[aria-expanded="false"]') : focus)
        ?.scrollIntoView?.({ block: 'nearest' });
    }
    highlight();
  }

  function render(st, groups, K, view = {}) {
    drawTools({ st, ...view });
    const next = JSON.stringify([st.selectedGoalId, st.collapsed, query, groups.map((p) =>
      [p.name, p.rows.map(({ goal, state, pinned }) => [goal.id, goal.title, goal.shortTitle, goal.status, goal.sessions, state, pinned])])]);
    last = { st, groups, K };
    if (palette === K && signature === next) return;
    signature = next;
    if (palette !== K) palette = K;
    const total = groups.reduce((n, p) => n + p.rows.length, 0);
    count.textContent = String(total).padStart(2, '0');
    draw();
  }
  const toggleSearch = () => (searching && doc.activeElement === input ? (closeSearch(), input.blur?.()) : openSearch());
  return { root, render, openSearch, toggleSearch, closeSearch };
}
