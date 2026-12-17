import { h, mount } from '../../lib/h.mjs';
import { isClosed, projectOptions } from '../../lib/goals.mjs';
import { icon, projectIconFor } from '../../lib/sidebar-icons.mjs';
import { goalTitle } from './shared.mjs';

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

function createDeck(dock) {
  // Keep the search input mounted through snapshot updates, including IME composition.
  let data, signature, cursor = -1, mode = 'Active';
  const results = h('div', { class: 'goal-groups' });
  const count = h('small', { 'aria-live': 'polite' });
  const search = h('input', {
    type: 'search', placeholder: 'Search goals or projects', 'aria-label': 'Search goals or projects',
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
    onBlur: () => { cursor = -1; highlight(); },
  });
  const project = h('select', { 'aria-label': 'Filter goals by project', onChange: () => {
    data.ctx.store.setState(p => ({ filters: { ...p.filters, project: project.value } }));
    data.ctx.savePrefs();
  }});
  const filters = modes.map(name => h('button', { onClick: () => setMode(name) }, name, h('small')));
  function setMode(name) {
    mode = name;
    cursor = -1;
    draw(true);
  }
  const tools = h('div', { class: 'deck-tools' },
    h('button', { title: 'Goals and sessions', onClick: () => data.ctx.store.setState(p => ({ leftOpen: !p.leftOpen })) }, 'Goals', count),
    h('label', { class: 'deck-search' }, icon('search'), search, h('kbd', null, 'F')),
    h('div', { class: 'deck-filters' }, filters),
    h('label', { class: 'project-filter' }, project),
    h('button', { class: 'deck-new', title: 'New goal (Ctrl+K)', onClick: () => data.ctx.openOmnibar() }, icon('plus'), 'New goal'));
  mount(dock, h('div', { class: 'missions' }, results, tools));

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

  function group(type, heading, rows) {
    if (!rows.length) return null;
    return h('section', { class: type },
      h('div', { class: 'deck-heading' }, heading, h('small', null, rows.length)),
      h('div', { class: 'goal-items' }, rows.map(card)));
  }

  function draw(reset = false) {
    const words = search.value.trim().toLowerCase().split(/\s+/);
    const inScope = data.rows.filter(r => (data.project === 'all' || (r.g.project || '(none)') === data.project)
      && words.every(word => r.text.includes(word)));
    const visible = inScope.filter(r => r.modes.includes(mode));
    const pinned = visible.filter(r => r.pinned);
    const others = visible.filter(r => !r.pinned);
    dock.goalOrder = [...pinned, ...others].map(r => r.g);
    count.textContent = String(visible.length);
    filters.forEach((el, i) => {
      el.setAttribute('aria-pressed', String(modes[i] === mode));
      el.querySelector('small').textContent = String(inScope.filter(r => r.modes.includes(modes[i])).length);
    });
    const next = JSON.stringify([data.selected?.id, visible.map(({ g, pinned, tone, label }) =>
      [g.id, g.project, g.title, g.shortTitle, g.liveSessions, pinned, tone, label])]);
    if (reset || next !== signature) {
      signature = next;
      const pinnedTop = results.querySelector('.deck-pins .goal-items')?.scrollTop || 0;
      const top = results.querySelector('.deck-rest .goal-items')?.scrollTop || 0;
      const a = group('deck-pins', 'Pinned', pinned);
      const b = group('deck-rest', pinned.length ? 'Other goals' : 'Goals', others);
      results.replaceChildren(...[a, b, !visible.length ? h('div', { class: 'deck-empty' }, 'No matching goals',
        h('button', { onClick: () => {
          search.value = '';
          setMode('Active');
          data.ctx.store.setState(p => ({ filters: { ...p.filters, project: 'all' } }));
          data.ctx.savePrefs();
        } }, 'Clear filters')) : null].filter(Boolean));
      if (!reset && a) a.querySelector('.goal-items').scrollTop = pinnedTop;
      if (!reset && b) b.querySelector('.goal-items').scrollTop = top;
      if (cursor >= visible.length) cursor = visible.length - 1;
      highlight();
    }
  }

  return {
    focus() { search.focus(); search.select?.(); },
    cycle() { setMode(modes[(modes.indexOf(mode) + 1) % modes.length]); },
    update(st, ctx, goals, selected, approvals) {
      const projects = projectOptions(goals);
      const value = projects.includes(st.filters.project) ? st.filters.project : 'all';
      if (data?.projects.join('\n') !== projects.join('\n')) {
        project.replaceChildren(...projects.map(name => h('option', { value: name }, name === 'all' ? 'All projects' : name === '(none)' ? 'Unassigned' : name)));
      }
      project.value = value;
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
      if (changed) results.querySelector('.current')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    },
  };
}

export function renderSelector(st, ctx, goals, selected, approvals) {
  const dock = ctx.regions.dock;
  dock.deck ??= createDeck(dock);
  dock.deck.update(st, ctx, goals, selected, approvals);
}
