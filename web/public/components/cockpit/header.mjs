import { renderSelector } from './selector.mjs';
import { goalTitle } from './shared.mjs';

export function renderHeader(st, ctx) {
  const { doc } = ctx;

  const goals = st.goals.filter(g => g.kind !== 'group');
  const selected = goals.find(g => g.id === st.selectedGoalId);
  const waiting = new Set(st.approvals.map(a => a.sessionId));
  const approvalGoals = new Set(st.sessions.filter(s => waiting.has(s.id)).map(s => s.goalId));
  const count = st.approvals.length;
  if (doc) doc.title = (count ? '(' + count + ') ' : '') + 'Relie' + (selected ? ' — #' + selected.id + ' ' + goalTitle(selected) : '');
  renderSelector(st, ctx, goals, selected, approvalGoals);
}
