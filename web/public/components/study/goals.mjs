import { h } from '../../lib/h.mjs';
import { icon } from '../../lib/sidebar-icons.mjs';
import { filterGoals, GOAL_STATUS_FILTERS, isClosed } from '../../lib/goals.mjs';
import { goalTitle, svgIcon } from '../cockpit/shared.mjs';
import { goalState, goalStateLabel, hasLiveSession } from '../../lib/study-model.mjs';
import { syncMotion } from './svg.mjs';

const liveFilters = ['running', 'blocked', 'review', 'paused'];
const filters = [...new Set(['active', 'all', ...liveFilters, ...GOAL_STATUS_FILTERS])];
const includesHistory = (filter) => filter === 'all' || filter === 'closed' || isClosed(filter);
const titleCase = (s) => s[0].toUpperCase() + s.slice(1);
const priority = { running: 0, blocked: 1, review: 2, paused: 3, queued: 3, done: 4 };

// Filter before separating pins. Within each activity tier filterGoals supplies newest-first order.
export function projectGroups(st, status = 'active') {
  const pins = new Map((st.pins ?? []).map((id, i) => [Number(id), i]));
  const pinned = [];
  const projects = new Map();
  const byState = liveFilters.includes(status);
  const context = { detail: st.goalDetail, sessions: st.sessions, approvals: st.approvals };
  for (const goal of filterGoals(st.goals, { status: byState ? 'active' : status })) {
    const state = goalState(goal, context);
    const live = state === 'running' || (state !== 'queued' && hasLiveSession(goal, context));
    if (byState && (status === 'running' ? !live : state !== status)) continue;
    const rank = pins.get(Number(goal.id));
    if (rank != null) {
      pinned.push({ goal, state, live, rank, pinned: true });
      continue;
    }
    const name = goal.project || 'No project';
    if (!projects.has(name)) projects.set(name, { name, rows: [] });
    projects.get(name).rows.push({ goal, state, live, pinned: false });
  }
  const groups = [...projects.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const p of groups) p.rows.sort((a, b) => priority[a.state] - priority[b.state]);
  if (pinned.length) groups.unshift({ name: 'Pinned', pinned: true, rows: pinned.sort((a, b) => a.rank - b.rank) });
  return groups;
}

/** Goals whose title, project, #id, state or one of their sessions' titles contain `query`. */
export function filterGroups(groups, query, sessions = []) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return groups;
  const bySession = new Set(sessions
    .filter((s) => [s.shortTitle, s.title, s.firstPrompt].join(' ').toLowerCase().includes(q))
    .map((s) => Number(s.goalId)));
  return groups.map((p) => ({ ...p, rows: p.rows.filter(({ goal, state, live }) =>
    [goal.title, goal.shortTitle, goal.project, p.name, '#' + goal.id, goal.status, state, goalStateLabel(goal, state), live ? 'running' : ''].join(' ').toLowerCase().includes(q) ||
    bySession.has(Number(goal.id))) })).filter((p) => p.rows.length);
}

/**
 * Left panel of the study layout: goals by project, a search that filters them in place, and the
 * workspace controls (connection, compact loop, theme, classic layout, configuration).
 */
export function createGoalRail({ act, actions, doc }) {
  const pins = h('section', { class: 'sg-pins', hidden: true });
  const projects = h('div', { class: 'sg-projects' });
  const list = h('div', { class: 'sg-list' }, pins, projects);
  const control = (name, ico, onClick, keys) => h('button', {
    type: 'button', class: 'sg-tool', title: name, 'aria-label': name, 'aria-keyshortcuts': keys, onClick,
  }, ico);
  let query = '', cursor = 0, searching = false, filter = 'active', visible = [];
  let history = [], loadingHistory = false;
  const trigger = control('Filter by status', icon('filter', { size: 17 }), () => toggleMenu(menu.hidden));
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  const options = filters.map((value) => h('button', {
    type: 'button', role: 'menuitemradio', tabindex: '-1', dataset: { value },
    onClick: () => chooseFilter(value),
  }, titleCase(value)));
  const menu = h('div', { class: 'sg-menu', role: 'menu', 'aria-label': 'Goal status', hidden: true }, options);
  const picker = h('div', { class: 'sg-filter',
    onFocusOut: (e) => { if (!picker.contains(e.relatedTarget)) toggleMenu(false); },
    onKeyDown: (e) => {
      if (menu.hidden && !['ArrowDown', 'ArrowUp'].includes(e.key)) return;
      const i = options.indexOf(e.target);
      if (e.key === 'Escape') toggleMenu(false, true);
      else if (menu.hidden) toggleMenu(true);
      else if (e.key === 'Home') options[0].focus();
      else if (e.key === 'End') options.at(-1).focus();
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        options[(i + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length].focus();
      } else return;
      e.preventDefault();
      e.stopPropagation();
    },
  }, trigger, menu);
  const reset = h('button', { type: 'button', class: 'sg-reset', hidden: true,
    title: 'Show active goals', onClick: () => chooseFilter('active') });

  function toggleMenu(open, returnFocus = false) {
    menu.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
    if (open) options[filters.indexOf(filter)].focus();
    else if (returnFocus) trigger.focus();
  }
  async function chooseFilter(value) {
    filter = value;
    cursor = pins.scrollTop = projects.scrollTop = 0;
    toggleMenu(false, true);
    const load = includesHistory(value) && !loadingHistory;
    if (load) loadingHistory = true;
    draw();
    if (!load) return;
    try {
      history = (await actions.loadGoalHistory()).filter((goal) => isClosed(goal.status));
    } catch {
      actions.toast('Could not load older goals. Showing recent history.');
    } finally {
      loadingHistory = false;
      draw();
    }
  }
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
      control('New goal (Ctrl K)', svgIcon('plus', 17), () => actions.openOmnibar({ type: 'goal' }), 'Control+K'), picker),
    reset, searchRow, list,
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
    const { st, K } = last;
    // The live snapshot wins over archived rows, especially if a goal has reopened.
    let source = st;
    if (includesHistory(filter) && history.length) {
      const goals = new Map(history.map((goal) => [goal.id, goal]));
      for (const goal of st.goals ?? []) goals.set(goal.id, goal);
      source = { ...st, goals: [...goals.values()] };
    }
    const shown = filterGroups(projectGroups(source, filter), query, st.sessions ?? []);
    const loading = includesHistory(filter) && loadingHistory;
    const next = JSON.stringify([st.selectedGoalId, st.collapsed, query, filter, loading, shown.map((p) =>
      [p.name, p.rows.map(({ goal, state, pinned, live }) => [goal.id, goal.project, goal.title, goal.shortTitle, goal.status, goal.sessions, state, pinned, live])])]);
    if (palette === K && signature === next) return;
    signature = next;
    palette = K;
    const label = titleCase(filter);
    trigger.title = 'Filter goal status · ' + label;
    trigger.setAttribute('aria-label', trigger.title);
    options.forEach((el) => el.setAttribute('aria-checked', String(el.dataset.value === filter)));
    reset.hidden = filter === 'active';
    reset.replaceChildren(h('span', null, label), svgIcon('close', 12));
    count.textContent = String(shown.reduce((n, p) => n + p.rows.length, 0)).padStart(2, '0');
    const active = list.contains(doc.activeElement) ? doc.activeElement.dataset.key : null;
    const changed = previousId !== st.selectedGoalId;
    previousId = st.selectedGoalId;
    const row = ({ goal, state, pinned, live }) => {
      const selected = goal.id === st.selectedGoalId;
      const label = goalStateLabel(goal, state) + (live && state !== 'running' ? ' · Session running' : '');
      const pin = (pinned ? 'Unpin ' : 'Pin ') + goalTitle(goal);
      return h('div', { class: ['sg-row', selected && 'is-selected', live && 'is-running'], dataset: { state } },
        state === 'running' ? h('span', { class: 'sg-sweep', 'aria-hidden': 'true' }) : null,
        h('button', { type: 'button', class: 'sg-link', dataset: { key: 'goal-' + goal.id },
          'aria-current': selected ? 'page' : null, 'aria-label': goalTitle(goal) + ', ' + label,
          title: ['#' + goal.id, goal.project, goal.title, label].filter(Boolean).join(' · '), onClick: () => { closeSearch(); act('go:' + goal.id); } },
          h('span', { class: 'sg-marker', 'aria-hidden': 'true', style: { color: K.stateColor(state) } }),
          h('span', { class: 'sg-name' }, goalTitle(goal))),
        h('button', { type: 'button', class: 'sg-pin', dataset: { key: 'pin-' + goal.id },
          title: pin, 'aria-label': pin, 'aria-pressed': String(pinned),
          onClick: () => void actions.goalAction('pin', goal) }, svgIcon('pin', 14)));
    };
    const scroll = projects.scrollTop, pinScroll = pins.scrollTop;
    const pinned = shown[0]?.pinned ? shown[0].rows : [];
    visible = [...pinned];
    pins.hidden = !pinned.length;
    pins.replaceChildren(h('header', { class: 'sg-group' }, h('span', null, 'Pinned'),
      h('small', null, String(pinned.length).padStart(2, '0'))), ...pinned.map(row));
    projects.replaceChildren(...shown.filter((p) => !p.pinned).map(({ name, rows }) => {
      const key = 'study-project:' + name;
      // A filter shows every match, even inside a collapsed project.
      const closed = !query && st.collapsed?.includes(key);
      if (!closed) visible.push(...rows);
      const selected = rows.some((r) => r.goal.id === st.selectedGoalId);
      return h('section', { class: 'sg-project' },
        h('button', { type: 'button', class: ['sg-group', selected && 'current'], title: name,
          dataset: { key }, 'aria-expanded': String(!closed), onClick: () => actions.toggleCollapsed(key) },
          svgIcon('chevron', 13), h('span', null, name), h('small', null, String(rows.length).padStart(2, '0'))),
        closed ? null : rows.map(row));
    }));
    syncMotion(list);
    pins.scrollTop = pinScroll;
    projects.scrollTop = scroll;
    cursor = Math.min(cursor, Math.max(0, visible.length - 1));
    if (loading) projects.appendChild(h('p', { class: 'sg-empty', role: 'status' }, 'Loading history…'));
    else if (!shown.length) projects.appendChild(h('p', { class: 'sg-empty' },
      query ? 'No goal matches “' + query.trim() + '”' : filter === 'all' ? 'No goals yet' : 'No goals under ' + label));
    const focus = active && [...list.querySelectorAll('button')].find((el) => el.dataset.key === active);
    if (focus) focus.focus({ preventScroll: true });
    if (changed || active?.startsWith('pin-')) {
      (changed ? list.querySelector('[aria-current], .sg-group.current[aria-expanded="false"]') : focus)
        ?.scrollIntoView?.({ block: 'nearest' });
    }
    highlight();
  }

  function render(st, K, view = {}) {
    drawTools({ st, ...view });
    last = { st, K };
    draw();
  }
  const toggleSearch = () => (searching && doc.activeElement === input ? (closeSearch(), input.blur?.()) : openSearch());
  return { root, render, openSearch, toggleSearch, closeSearch, get visible() { return visible; } };
}
