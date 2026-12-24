import { h } from '../../lib/h.mjs';
import { elapsedLabel, isRunning, sessionDisplayTitle, statusLabel } from '../../lib/goals.mjs';
import { itemState } from '../../lib/study-model.mjs';

export const sessionFilters = ['active', 'all', 'running', 'review', 'idle', 'error', 'closed'];
const timestamp = (value) => Date.parse(value) || 0;

/** Keep history separate from the live snapshot used by the map. */
export function sessionList(st, index, { filter, query, noGoal, jobs }) {
  const sessions = new Map(index.map((s) => [s.id, s]));
  for (const s of st.sessions ?? []) sessions.set(s.id, { ...sessions.get(s.id), ...s });
  const goals = new Map((st.goals ?? []).map((g) => [g.id, g]));
  const pending = new Set((st.approvals ?? []).map((a) => a.sessionId));
  const q = query.trim().toLowerCase();
  const rows = [];
  for (const s of sessions.values()) {
    if ((noGoal && s.goalId != null) || (jobs && s.origin !== 'job')) continue;
    const closed = s.status === 'closed';
    const state = !closed && pending.has(s.id) ? 'review' : itemState(s.status);
    const live = isRunning(s.status);
    const matches = { active: !closed, all: true, running: live, review: state === 'review',
      idle: s.status === 'idle', error: state === 'blocked', closed };
    if (!matches[filter]) continue;
    const goal = goals.get(s.goalId);
    const project = s.project || goal?.project;
    const link = s.goalId == null ? 'No goal' : '#' + s.goalId;
    const label = state === 'review' ? 'Review' : statusLabel(s.status);
    if (q && ![s.id, s.shortTitle, s.title, s.firstPrompt, project, link, goal?.title, goal?.shortTitle,
      s.origin, s.model, s.engine, label].join(' ').toLowerCase().includes(q)) continue;
    const time = timestamp(s.updatedAt) || timestamp(s.createdAt);
    rows.push({ session: s, state, live, label, link, project, time, title: sessionDisplayTitle(s, { goal }) });
  }
  return rows.sort((a, b) => b.time - a.time || timestamp(b.session.createdAt) - timestamp(a.session.createdAt)
    || String(a.session.id).localeCompare(String(b.session.id)));
}

export function sessionRow({ session: s, title, label, state, live, link, project, time }, selected, K, onClick) {
  const source = s.origin === 'job' ? 'Job' : s.origin === 'delegate' ? 'Delegate' : '';
  const routeText = [s.engine, s.model].filter(Boolean).join(':');
  const effortText = s.effort ? String(s.effort) : '';
  const roleText = s.role && s.role !== 'session' ? String(s.role) : '';
  const adaptiveBadge = [roleText, routeText, effortText].filter(Boolean).join(' · ');
  const context = [source, link, project].filter(Boolean).join(' · ');
  const age = time ? elapsedLabel(time).replace(/^\d+s$/, 'now') : '';
  const tooltip = [title, label, adaptiveBadge, context, time && new Date(time).toLocaleString(), s.id].filter(Boolean).join(' · ');
  const hasParent = Boolean(s.parentId);
  return h('div', {
    class: ['sg-row', 'sg-session', selected && 'is-selected', live && 'is-running', hasParent && 'is-child'],
    dataset: {
      state,
      ...(s.engine ? { engine: s.engine } : {}),
      ...(s.effort ? { effort: s.effort } : {}),
      ...(hasParent ? { parentId: s.parentId } : {}),
    },
  },
    h('button', { type: 'button', class: 'sg-link', dataset: { key: 'session-' + s.id },
      'aria-current': selected ? 'page' : null,
      'aria-label': [title, label, adaptiveBadge, context, age].filter(Boolean).join(', '),
      title: tooltip, onClick },
      h('span', { class: 'sg-marker', 'aria-hidden': 'true', style: { color: K.stateColor(state) } }),
      h('span', { class: 'sg-name' }, title),
      adaptiveBadge ? h('span', { class: 'sg-adaptive-badge' }, adaptiveBadge) : null,
      h('span', { class: 'sg-meta' }, h('span', null, label), h('span', null, context), h('time', null, age))));
}
