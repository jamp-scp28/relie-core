import { h, mount } from '../../lib/h.mjs';
import { isClosed, projectOptions } from '../../lib/goals.mjs';
import { icon, projectIconFor } from '../../lib/sidebar-icons.mjs';
import { goalTitle, svgIcon } from './shared.mjs';

const modes = ['Active', 'Needs you', 'Pinned', 'Closed', 'All'];

function describe(g, approvals) {
  if (isClosed(g.status)) return ['muted', g.status];
  if (g.status === 'blocked' || g.gates) return ['danger', 'Blocked'];
  if (approvals.has(g.id)) return ['apricot', 'Approval'];
  if (g.openProposals || (Array.isArray(g.batchPlans) ? g.batchPlans.length : g.batchPlans)) return ['apricot', 'Review'];
  if (g.status === 'waiting' || g.status === 'paused') return ['violet', g.status];
  if (g.liveSessions > 0 || g.status === 'running') return ['emerald', 'Running'];
  if (g.status === 'working' || g.status === 'active') return ['azure-text', 'Active'];
  return ['muted', g.status || 'Open'];
}

function createDeck(dock, goalTools) {
  // Keep the search input mounted through snapshot updates, including IME composition.
  let data, signature, cursor = -1, mode = 'Active';
  const results = h('div', { class: 'goal-groups' });
  const rowToggle = h('button', { class: 'row-toggle', onClick: () => {
    setCompact(!dock.classList.contains('compact'));
    revealSelection();
  } }, icon('chevron', { size: 15 }));
  function setCompact(compact) {
    dock.classList.toggle('compact', compact);
    rowToggle.title = compact ? 'Show two rows of goals' : 'Collapse goals to one row';
    rowToggle.setAttribute('aria-label', rowToggle.title);
    rowToggle.setAttribute('aria-expanded', String(!compact));
  }
  setCompact(true);
  const search = h('input', {
    class: 'deck-search', type: 'search', tabindex: -1, placeholder: 'Search goals or projects', title: 'Search goals or projects (F)', 'aria-label': 'Search goals or projects',
    onInput: () => { cursor = search.value.trim() ? 0 : -1; draw(true); },
    onKeydown: e => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        search.value = '';
        cursor = -1;
        search.blur();
        draw(true);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const goal = dock.goalOrder[Math.max(0, cursor)];
        if (goal) {
          search.blur();
          cursor = -1;
          data.ctx.selectGoal(goal.id);
          draw();
        }
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        cursor = Math.max(0, Math.min(dock.goalOrder.length - 1, cursor + (e.key === 'ArrowDown' ? 1 : -1)));
        highlight();
      }
    },
    onFocus: () => {
      search.style.top = Math.max(0, searchButton.getBoundingClientRect().top - goalTools.getBoundingClientRect().top) + 'px';
      searchButton.setAttribute('aria-expanded', 'true');
    },
    onBlur: () => {
      searchButton.setAttribute('aria-expanded', 'false');
      cursor = -1;
      highlight();
    },
  });
  const project = h('select', { 'aria-label': 'Filter goals by project', onChange: () => {
    data.ctx.store.setState(p => ({ filters: { ...p.filters, project: project.value } }));
    data.ctx.savePrefs();
  }});
  const modeIcons = ['target', 'review', 'star', 'closed', 'layers'];
  const filters = modes.map((name, i) => h('button', { 'aria-label': name, onClick: () => setMode(name) },
    name === 'Pinned' ? icon('star', { size: 17 }) : svgIcon(modeIcons[i], 17)));
  function setMode(name) {
    mode = name;
    cursor = -1;
    draw(true);
  }
  const connection = h('span', { class: 'deck-connection', role: 'status' });
  const error = h('button', { class: 'error-note', title: 'Dismiss error', onClick: () => data.ctx.store.setState({ error: null }) });
  const theme = h('button', { 'aria-label': 'Toggle theme', onClick: () => {
    data.ctx.store.setState(p => ({ theme: p.theme === 'navy' ? 'beige' : 'navy' }));
    data.ctx.savePrefs();
  } });
  const actions = h('div', { class: 'deck-actions' },
    h('button', { 'data-action': 'study-layout', 'aria-keyshortcuts': 'Control+Shift+L', 'aria-label': 'Switch to the new layout (Ctrl+Shift+L)',
      onClick: () => data.ctx.setLayout?.('study') }, icon('spark', { size: 19 })),
    h('button', { 'aria-keyshortcuts': 'Control+P', 'aria-label': 'Search workspace', onClick: () => data.ctx.openPalette() }, icon('list', { size: 19 })),
    theme,
    h('button', { 'data-action': 'open-config', 'aria-keyshortcuts': 'Control+,', 'aria-label': 'Workspace configuration',
      onClick: () => data.ctx.openConfigModalFor() }, icon('sliders', { size: 19 })),
    h('button', { class: 'beacon', 'aria-label': 'Relie · New session',
      onClick: () => data.ctx.openOmnibar({ type: 'session', goalId: data.selected?.id }) },
      h('img', { src: './icons/app-badge.svg', alt: '', width: 32, height: 32, draggable: false })));
  const workspace = h('button', { 'aria-keyshortcuts': 'Control+B',
    onClick: () => data.ctx.store.setState(p => ({ leftOpen: !p.leftOpen })) },
    connection, icon('layout', { size: 18 }));
  const searchButton = h('button', { class: 'goal-search-trigger', 'aria-label': 'Search goals or projects', 'aria-keyshortcuts': 'F', 'aria-expanded': 'false',
    onClick: () => { search.focus(); search.select?.(); } }, svgIcon('search', 18));
  const tools = h('div', { class: 'deck-tools' },
    h('div', { class: 'deck-controls' },
      workspace,
      searchButton,
      h('div', { class: 'deck-filters' }, filters),
      h('label', { class: 'project-filter' }, icon('folder', { size: 18 }), project),
      h('button', { class: 'deck-new', 'aria-label': 'New goal', onClick: () => data.ctx.openOmnibar({ type: 'goal' }) }, icon('plus', { size: 20 }))),
    actions);
  // Render outside the scrolling rail so long labels are never clipped.
  const tooltip = h('div', { class: 'tool-hint', hidden: true, 'aria-hidden': 'true' });
  let anchor;
  const dismiss = () => {
    anchor?.classList.remove('hint-anchor');
    anchor = null;
    tooltip.hidden = true;
  };
  function showHint(control) {
    if (control === searchButton && search.matches(':focus')) return;
    dismiss();
    anchor = control;
    anchor.classList.add('hint-anchor');
    const key = control.getAttribute('aria-keyshortcuts');
    tooltip.textContent = control.getAttribute('aria-label');
    if (key) tooltip.appendChild(h('kbd', null, key.replace('Control+', 'Ctrl+')));
    const rect = control.getBoundingClientRect();
    tooltip.style.top = (rect.top + rect.height / 2 - goalTools.getBoundingClientRect().top) + 'px';
    tooltip.hidden = false;
  }
  tools.querySelectorAll('button, select').forEach(control => {
    control.addEventListener('mouseenter', () => showHint(control));
    control.addEventListener('mouseleave', dismiss);
    control.addEventListener('focus', () => {
      if (control.matches(':focus-visible')) showHint(control);
    });
    control.addEventListener('blur', dismiss);
    control.addEventListener('pointerdown', dismiss);
    control.addEventListener('click', dismiss);
    control.addEventListener('keydown', dismiss);
  });
  tools.addEventListener('scroll', dismiss);
  search.addEventListener('focus', dismiss);
  mount(goalTools, tools);
  goalTools.appendChild(tooltip);
  goalTools.appendChild(search);
  mount(dock, h('div', { class: 'missions' }, results, error));

  function highlight() {
    const cards = results.querySelectorAll('.mission');
    cards.forEach((card, i) => card.classList.toggle('candidate', i === cursor));
    cards[cursor]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  function card({ g, pinned, tone, label, live }) {
    const p = projectIconFor(g.project);
    const current = g.id === data.selected?.id;
    const title = '#' + g.id + ' ' + (g.title || goalTitle(g)) + ' · ' + label + (live ? ' · ' + g.liveSessions + ' running' : '');
    const pinTitle = (pinned ? 'Unpin ' : 'Pin ') + goalTitle(g);
    return h('article', { class: ['mission', 'tone-' + tone, current && 'current'], dataset: { goalId: g.id, status: label.toLowerCase() } },
      h('button', { class: 'target', title, 'aria-current': String(current), onClick: () => data.ctx.selectGoal(g.id) },
        h('span', { class: 'origin' }, h('span', { class: ['project-icon', 'tone-' + p.tone] }, icon(p.icon, { size: 14 })),
          h('strong', { title: g.project || 'Unassigned' }, g.project || 'Unassigned')),
        h('span', { class: 'mission-title' }, goalTitle(g)),
        h('span', { class: 'mission-state' },
          live && label !== 'Running' ? h('span', { class: 'also-running', 'aria-label': 'Running', role: 'img' }) : null,
          label)),
      h('button', { class: 'pin-goal', title: pinTitle, 'aria-label': pinTitle, 'aria-pressed': String(pinned),
        onClick: () => data.ctx.goalAction('pin', data.goals.find(item => item.id === g.id)) }, icon('star', { size: 14 })));
  }

  // The number of columns changes with the available width, even without new data.
  function syncScroll(list) {
    const controls = list.previousElementSibling?.querySelector?.('.deck-scroll');
    if (!controls) return;
    const limit = list.scrollHeight - list.clientHeight;
    controls.hidden = limit <= 1;
    controls.firstElementChild.disabled = list.scrollTop <= 1;
    controls.lastElementChild.disabled = list.scrollTop >= limit - 1;
  }
  function revealSelection() {
    const target = results.querySelector(cursor >= 0 ? '.candidate' : '.current');
    target?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }
  // Layout can settle after the first snapshot, or reflow into fewer columns.
  if (typeof ResizeObserver === 'function') new ResizeObserver(revealSelection).observe(results);
  const observer = typeof ResizeObserver === 'function'
    ? new ResizeObserver(entries => entries.forEach(entry => syncScroll(entry.target)))
    : null;

  function group(type, heading, rows) {
    if (!rows.length) return null;
    const list = h('div', { class: 'goal-items', role: 'group', 'aria-label': heading,
      onScroll: e => syncScroll(e.currentTarget) }, rows.map(card));
    const arrow = (label, direction) => h('button', {
      title: label, 'aria-label': label + ' · ' + heading,
      onClick: () => {
        const row = list.firstElementChild.offsetHeight + parseFloat(getComputedStyle(list).rowGap);
        list.scrollBy({ top: direction * row, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
      },
    }, icon('chevron', { size: 16 }));
    return h('section', { class: type },
      h('div', { class: 'deck-heading' }, heading, h('small', null, rows.length),
        h('div', { class: 'deck-scroll', hidden: true }, arrow('Previous row', -1), arrow('Next row', 1))),
      list);
  }

  function draw(reset = false) {
    const words = search.value.trim().toLowerCase().split(/\s+/);
    const inScope = data.rows.filter(r => (data.project === 'all' || (r.g.project || '(none)') === data.project)
      && words.every(word => r.text.includes(word)));
    const visible = inScope.filter(r => r.modes.includes(mode));
    const pinned = visible.filter(r => r.pinned);
    const others = visible.filter(r => !r.pinned);
    dock.goalOrder = [...pinned, ...others].map(r => r.g);
    workspace.setAttribute('aria-label', 'Projects and sessions · ' + visible.length + ' goals');
    searchButton.classList.toggle('filtered', Boolean(search.value.trim()));
    searchButton.setAttribute('aria-label', search.value ? 'Filter · ' + search.value : 'Search goals or projects');
    filters.forEach((el, i) => {
      el.setAttribute('aria-pressed', String(modes[i] === mode));
      const count = inScope.filter(r => r.modes.includes(modes[i])).length;
      el.setAttribute('aria-label', modes[i] + ' · ' + count);
    });
    const next = JSON.stringify([data.selected?.id, visible.map(({ g, pinned, tone, label }) =>
      [g.id, g.project, g.title, g.shortTitle, g.liveSessions, pinned, tone, label])]);
    if (reset || next !== signature) {
      signature = next;
      const pinnedTop = results.querySelector('.deck-pins .goal-items')?.scrollTop || 0;
      const top = results.querySelector('.deck-rest .goal-items')?.scrollTop || 0;
      const a = group('deck-pins', 'Pinned', pinned);
      const b = group('deck-rest', pinned.length ? 'Other goals' : 'Goals', others);
      observer?.disconnect();
      results.replaceChildren(...[a, b, !visible.length ? h('div', { class: 'deck-empty' }, 'No matching goals',
        h('button', { onClick: () => {
          search.value = '';
          setMode('Active');
          data.ctx.store.setState(p => ({ filters: { ...p.filters, project: 'all' } }));
          data.ctx.savePrefs();
        } }, 'Clear filters')) : null].filter(Boolean));
      (b || a)?.querySelector('.deck-heading').appendChild(rowToggle);
      if (!reset && a) a.querySelector('.goal-items').scrollTop = pinnedTop;
      if (!reset && b) b.querySelector('.goal-items').scrollTop = top;
      results.querySelectorAll('.goal-items').forEach(list => {
        observer?.observe(list);
        if (list.clientHeight) syncScroll(list);
      });
      if (cursor >= visible.length) cursor = visible.length - 1;
      highlight();
    }
  }

  return {
    focus() { search.focus(); search.select?.(); },
    cycle() { setMode(modes[(modes.indexOf(mode) + 1) % modes.length]); },
    update(st, ctx, goals, selected, approvals) {
      workspace.setAttribute('aria-expanded', String(st.leftOpen));
      connection.dataset.state = st.connected ? 'online' : 'offline';
      connection.setAttribute('aria-label', (st.connected ? 'Live' : 'Offline') + ' · ' + (st.sessions ?? []).length + ' sessions');
      error.hidden = !st.error;
      error.textContent = st.error ? String(st.error).slice(0, 100) + ' ×' : '';
      if (theme.dataset.current !== st.theme) {
        theme.dataset.current = st.theme;
        theme.replaceChildren(svgIcon(st.theme === 'navy' ? 'sun' : 'moon', 17));
      }
      const projects = projectOptions(goals);
      const value = projects.includes(st.filters.project) ? st.filters.project : 'all';
      if (data?.projects.join('\n') !== projects.join('\n')) {
        project.replaceChildren(...projects.map(name => h('option', { value: name }, name === 'all' ? 'All projects' : name === '(none)' ? 'Unassigned' : name)));
      }
      project.value = value;
      project.setAttribute('aria-label', 'Filter by project · ' + (value === 'all' ? 'All projects' : value));
      project.parentNode.classList.toggle('filtered', value !== 'all');
      const pins = new Set(st.pins.map(Number));
      const rows = goals.map(g => {
        const [tone, label] = describe(g, approvals);
        const pinned = pins.has(Number(g.id));
        const active = !isClosed(g.status);
        const modes = ['All', active ? 'Active' : 'Closed'];
        if (active && pinned) modes.push('Pinned');
        if (tone === 'danger' || tone === 'apricot') modes.push('Needs you');
        const live = active && g.liveSessions > 0;
        const text = [live ? 'running' : '', g.title, g.shortTitle, g.project, '#' + g.id, label, g.status].join(' ').toLowerCase();
        return { g, pinned, tone, label, live, modes, text };
      });
      const changed = data?.selected?.id !== selected?.id;
      const reset = data?.project !== value;
      data = { ctx, goals, selected, projects, project: value, rows };
      draw(reset);
      if (changed) revealSelection();
    },
  };
}

export function renderSelector(st, ctx, goals, selected, approvals) {
  const dock = ctx.regions.dock;
  // The tools rail is optional (embedders and tests may only provide the dock).
  dock.deck ??= createDeck(dock, ctx.regions.goalTools ?? h('nav', { class: 'goal-tools-slot' }));
  dock.deck.update(st, ctx, goals, selected, approvals);
}
