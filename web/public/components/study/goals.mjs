import { h } from '../../lib/h.mjs';
import { icon } from '../../lib/sidebar-icons.mjs';
import { filterGoals, GOAL_STATUS_FILTERS, isClosed } from '../../lib/goals.mjs';
import { goalTitle, svgIcon } from './shared.mjs';
import { goalState, goalStateLabel, hasLiveSession } from '../../lib/study-model.mjs';
import { syncMotion } from './svg.mjs';
import { reveal } from '../../lib/motion.mjs';
import { sessionFilters, sessionList, sessionRow } from './sessions.mjs';

const liveFilters = ['running', 'blocked', 'review', 'paused'];
const goalFilters = [...new Set(['active', 'all', ...liveFilters, ...GOAL_STATUS_FILTERS])];
const pageSize = 80;
const includesHistory = (filter) => filter === 'all' || filter === 'closed' || isClosed(filter);
const titleCase = (s) => s[0].toUpperCase() + s.slice(1);
const toMs = (v) => {
  const t = typeof v === 'number' ? v : Date.parse(String(v ?? ''));
  return Number.isFinite(t) ? t : 0;
};

// Filter before separating pins. Sort strictly by last active / last modified / last active session.
export function projectGroups(st, status = 'active') {
  const pins = new Map((st.pins ?? []).map((id, i) => [Number(id), i]));
  const pinned = [];
  const projects = new Map();
  const byState = liveFilters.includes(status);
  const context = { detail: st.goalDetail, sessions: st.sessions, approvals: st.approvals };
  const sessionLast = new Map();
  for (const s of st.sessions ?? []) {
    if (s?.goalId == null) continue;
    const gid = Number(s.goalId);
    const t = Math.max(toMs(s.updatedAt), toMs(s.lastTurnAt), toMs(s.createdAt));
    if (t > (sessionLast.get(gid) ?? 0)) sessionLast.set(gid, t);
  }
  const recencyOf = (goal) => Math.max(
    toMs(goal?.lastActiveAt),
    toMs(goal?.updatedAt),
    toMs(goal?.lastEventAt),
    toMs(goal?.closedAt),
    toMs(goal?.createdAt),
    sessionLast.get(Number(goal?.id)) ?? 0,
  );
  for (const goal of filterGoals(st.goals, { status: byState ? 'active' : status })) {
    const state = goalState(goal, { ...context, resuming: Boolean(st.resuming?.[goal.id]) });
    const live = state === 'running' || (state !== 'queued' && hasLiveSession(goal, context));
    if (byState && (status === 'running' ? !live : state !== status)) continue;
    const recency = recencyOf(goal);
    const rank = pins.get(Number(goal.id));
    if (rank != null) {
      pinned.push({ goal, state, live, recency, rank, pinned: true });
      continue;
    }
    const name = goal.project || 'No project';
    if (!projects.has(name)) projects.set(name, { name, rows: [] });
    projects.get(name).rows.push({ goal, state, live, recency, pinned: false });
  }
  const byRecency = (a, b) => (b.recency - a.recency) || (Number(b.goal.id) - Number(a.goal.id));
  const groups = [...projects.values()];
  for (const p of groups) p.rows.sort(byRecency);
  groups.sort((a, b) => ((b.rows[0]?.recency ?? 0) - (a.rows[0]?.recency ?? 0)) || a.name.localeCompare(b.name));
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
 * Left panel of the study layout: goals by project or sessions by recency, search, and the
 * workspace controls (connection, compact loop, theme, configuration).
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
  let mode, options, limit = pageSize, noGoal = false, jobs = false;
  let index = [], indexKey, request = 0, loadingIndex = false, failed = false;
  const savedFilters = { goals: 'active', sessions: 'active' };
  const isSessions = () => mode === 'sessions';
  const modes = ['goals', 'sessions'].map((value) => h('button', {
    type: 'button', dataset: { mode: value }, onClick: () => actions.setLeftMode(value),
  }, titleCase(value)));
  const standalone = h('button', { type: 'button', title: 'Only sessions without a goal',
    onClick: () => { noGoal = !noGoal; resetList(); draw(); } }, 'No goal');
  const job = h('button', { type: 'button', title: 'Only sessions started by scheduled jobs',
    onClick: () => { jobs = !jobs; resetList(); draw(); } }, 'Jobs');
  const sources = h('div', { class: 'sg-sources', role: 'group', 'aria-label': 'Session filters' }, standalone, job);
  const trigger = control('Filter by status', icon('filter', { size: 17 }), () => toggleMenu(menu.hidden));
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  const option = (value) => h('button', {
    type: 'button', role: 'menuitemradio', tabindex: '-1', dataset: { value },
    onClick: () => chooseFilter(value),
  }, titleCase(value));
  const menu = h('div', { class: 'sg-menu', role: 'menu', hidden: true });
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
    if (open) options.find((el) => el.dataset.value === filter).focus();
    else if (returnFocus) trigger.focus();
  }
  function resetList() {
    cursor = pins.scrollTop = projects.scrollTop = 0;
    limit = pageSize;
  }
  async function chooseFilter(value) {
    filter = savedFilters[mode] = value;
    resetList();
    toggleMenu(false, true);
    const load = !isSessions() && includesHistory(value) && !loadingHistory;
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
    onInput: (e) => { query = e.target.value; resetList(); draw(); },
    onKeyDown: (e) => onSearchKey(e),
  });
  const searchRow = h('div', { class: 'sg-search-row', hidden: true }, input);
  const count = h('span', { class: 'sg-count' });
  const status = h('span', { class: 'sg-status', role: 'status' });
  const compactBtn = control('Compact loop line', svgIcon('loop', 17), () => actions.toggleCompact());
  const adaptiveBtn = control('Adaptive Brain dashboard', svgIcon('pulse', 17), () => actions.openAdaptiveDashboard?.());
  adaptiveBtn.dataset.key = 'adaptive-dashboard';
  const themeBtn = control('Dark theme', svgIcon('moon', 17), () => actions.toggleTheme());
  const toggles = h('div', { class: 'sg-tools' }, adaptiveBtn, compactBtn, themeBtn,
    control('Workspace configuration (Ctrl+,)', icon('sliders', { size: 17 }), () => actions.openConfigModalFor(), 'Control+,'));
  const caption = h('span');
  const find = control('Find', svgIcon('search', 17), openSearch, 'Control+P');
  const add = control('New', svgIcon('plus', 17), () => actions.openOmnibar({ type: isSessions() ? 'chat' : 'goal' }));
  const quota = h('button', { type: 'button', class: 'sg-quota', title: 'Lowest remaining quota per provider · Open usage details',
    onClick: () => actions.openAdaptiveDashboard?.() });
  const root = h('nav', { class: 'study-goals', 'aria-label': 'Goals and sessions' },
    h('div', { class: 'study-views sg-switch', role: 'group', 'aria-label': 'Browse' }, modes),
    h('div', { class: 'sg-head' }, h('span', { class: 'sg-title' }, caption, count), find, add, picker),
    quota, sources, reset, searchRow, list,
    h('div', { class: 'sg-foot' }, status, toggles));
  let previousId, palette, signature, last;

  function changeMode(value) {
    if (mode) reveal(list, { x: value === 'sessions' ? 6 : -6, duration: 180 });
    mode = value;
    filter = savedFilters[mode];
    toggleMenu(false);
    resetList();
    searching = false;
    query = input.value = '';
    searchRow.hidden = true;
    const sessions = isSessions();
    sources.hidden = !sessions;
    options = (sessions ? sessionFilters : goalFilters).map(option);
    menu.replaceChildren(...options);
    menu.setAttribute('aria-label', sessions ? 'Session status' : 'Goal status');
    modes.forEach((el) => {
      const on = el.dataset.mode === mode;
      el.classList.toggle('on', on);
      el.setAttribute('aria-pressed', String(on));
    });
    find.title = sessions ? 'Find a session (Ctrl P)' : 'Find a goal (Ctrl P)';
    add.title = sessions ? 'New session without a goal' : 'New goal (Ctrl K)';
    for (const el of [find, add]) el.setAttribute('aria-label', el.title);
    input.placeholder = sessions ? 'Filter sessions' : 'Filter goals or sessions';
    input.setAttribute('aria-label', sessions ? 'Filter sessions' : 'Filter goals');
    reset.title = 'Show active ' + mode;
    previousId = indexKey = undefined;
    request++;
  }

  // Refetch on entry or a change in membership (including closure), never on streaming text.
  async function loadIndex() {
    const id = ++request;
    loadingIndex = true;
    failed = false;
    try {
      const rows = await actions.loadSessionIndex();
      if (!Array.isArray(rows)) throw new Error('Session history unavailable');
      if (id === request) index = rows;
    } catch {
      if (id === request) failed = true;
    } finally {
      if (id === request) { loadingIndex = false; draw(); }
    }
  }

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
      rows[cursor]?.click();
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
    const readings = Object.entries(st.adaptive?.remaining ?? {});
    quota.textContent = readings.length ? readings.map(([name, value]) =>
      name + ' ' + Math.round(value * 100) + '%').join(' · ') + ' left' : 'Quota unavailable';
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

  function drawGoals() {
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
    const next = JSON.stringify([mode, st.collapsed, query, filter, loading, shown.map((p) =>
      [p.name, p.rows.map(({ goal, state, pinned, live }) => [goal.id, goal.project, goal.title, goal.shortTitle, goal.status, goal.sessions, state, pinned, live])])]);
    const groups = shown.filter((p) => !p.pinned);
    if (!beginDraw(next, shown.reduce((n, p) => n + p.rows.length, 0))) {
      if (previousId !== st.selectedGoalId) {
        // A collapsed project can be current even though its goal has no mounted row.
        projects.querySelectorAll('.sg-group').forEach((el, i) => {
          el.classList.toggle('current', groups[i].rows.some((r) => r.goal.id === st.selectedGoalId));
        });
      }
      return;
    }
    const label = titleCase(filter);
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
    const pinned = shown[0]?.pinned ? shown[0].rows : [];
    visible = [...pinned];
    pins.hidden = !pinned.length;
    pins.replaceChildren(h('header', { class: 'sg-group' }, h('span', null, 'Pinned'),
      h('small', null, String(pinned.length).padStart(2, '0'))), ...pinned.map(row));
    projects.replaceChildren(...groups.map(({ name, rows }) => {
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
    if (loading) projects.appendChild(h('p', { class: 'sg-empty', role: 'status' }, 'Loading history…'));
    else if (!shown.length) projects.appendChild(h('p', { class: 'sg-empty' },
      query ? 'No goal matches “' + query.trim() + '”' : filter === 'all' ? 'No goals yet' : 'No goals under ' + label));
    return true;
  }

  function beginDraw(next, total) {
    if (palette === last.K && signature === next) return false;
    signature = next;
    palette = last.K;
    const label = titleCase(filter);
    trigger.title = 'Filter ' + (isSessions() ? 'session' : 'goal') + ' status · ' + label;
    trigger.setAttribute('aria-label', trigger.title);
    options.forEach((el) => el.setAttribute('aria-checked', String(el.dataset.value === filter)));
    reset.hidden = filter === 'active';
    reset.replaceChildren(h('span', null, label), svgIcon('close', 12));
    caption.textContent = filter === 'active' ? 'Active' : 'Shown';
    count.textContent = String(total).padStart(2, '0');
    return true;
  }

  function openRow(row) {
    if (!row) return;
    closeSearch();
    if (row.session) act('open:' + row.session.id, row.session);
    else act('go:' + row.goal.id);
  }

  function drawSessions(selected) {
    const { st, K } = last;
    const rows = sessionList(st, index, { filter, query, noGoal, jobs });
    // Searching can open a session far below the first page. Keep that selection reachable.
    if (selected && selected !== previousId) {
      const position = rows.findIndex((row) => row.session.id === selected);
      if (position >= limit) limit = (Math.floor(position / pageSize) + 1) * pageSize;
    }
    const page = rows.slice(0, limit);
    const next = JSON.stringify([mode, query, filter, noGoal, jobs, loadingIndex, failed,
      rows.length, Math.floor(Date.now() / 30000), page.map(({ session: s, title, label, project, live, time }) =>
        [s.id, s.goalId, s.origin, title, label, project, live, time])]);
    if (!beginDraw(next, rows.length)) return;
    visible = page;
    standalone.setAttribute('aria-pressed', String(noGoal));
    job.setAttribute('aria-pressed', String(jobs));
    pins.hidden = true;
    pins.replaceChildren();
    projects.replaceChildren(...page.map((row) => sessionRow(row, selected === row.session.id, K, () => openRow(row))));
    if (rows.length > limit) projects.appendChild(h('button', { type: 'button', class: 'sg-more',
      onClick: () => { limit += pageSize; draw(); } }, 'Show more · ' + (rows.length - limit)));
    if (failed) projects.insertBefore(h('button', { type: 'button', class: 'sg-more',
      onClick: () => { void loadIndex(); draw(); } }, 'History unavailable · Retry'), projects.firstChild);
    else if (!rows.length) projects.appendChild(h('p', { class: 'sg-empty', role: 'status' },
      loadingIndex ? 'Loading sessions…' : query ? 'No session matches “' + query.trim() + '”' : 'No matching sessions'));
    return true;
  }

  function draw() {
    const { st } = last;
    const selected = isSessions() ? (st.study?.view === 'chat' ? st.study.chatId : null) : st.selectedGoalId;
    const active = list.contains(doc.activeElement) ? doc.activeElement.dataset.key : null;
    const scroll = projects.scrollTop, pinScroll = pins.scrollTop;
    const rebuilt = isSessions() ? drawSessions(selected) : drawGoals();
    const changed = previousId !== selected;
    previousId = selected;
    if (!rebuilt) {
      if (!changed) return;
      // Keep the focused button, running indicators and scroll position across selections.
      const key = (isSessions() ? 'session-' : 'goal-') + selected;
      for (const link of list.querySelectorAll('.sg-link')) {
        const current = selected != null && link.dataset.key === key;
        if (current === (link.getAttribute('aria-current') === 'page')) continue;
        link.closest('.sg-row').classList.toggle('is-selected', current);
        if (current) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      }
      list.querySelector('[aria-current], .sg-group.current[aria-expanded="false"]')?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    syncMotion(list);
    pins.scrollTop = pinScroll;
    projects.scrollTop = scroll;
    cursor = Math.min(cursor, Math.max(0, visible.length - 1));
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
    const value = st.leftMode === 'sessions' ? 'sessions' : 'goals';
    if (value !== mode) changeMode(value);
    if (isSessions()) {
      const key = JSON.stringify((st.sessions ?? []).map((s) => s.id).sort());
      if (indexKey !== key) {
        indexKey = key;
        void loadIndex();
      }
    }
    draw();
  }
  const toggleSearch = () => (searching && doc.activeElement === input ? (closeSearch(), input.blur?.()) : openSearch());
  return { root, render, openSearch, toggleSearch, closeSearch, openRow, get visible() { return visible; } };
}
