/**
 * Interactive Adaptive Brain & Resource Dashboard component for relie-web (Study).
 *
 * Pure browser-safe ESM: no Node built-ins.
 * Displays:
 *  - Resource consumption (subscription vs context quotas separately, pools, accounts, cooldowns, readiness)
 *  - Adaptive learning policy & budget controls (enable/disable, strictBudget, maxCostUsd, maxTokens, route posteriors)
 *  - Suggestion outcome follow rate and one-click manual relabels
 *  - Routing decision explanations
 *  - Agent hierarchy tree with next-turn effort, manual reassignment, and cascading cancel
 *  - Recovery checkpoints & uncertain-action indicators
 */
import { h } from '../lib/h.mjs';
import { openModal } from './modal.mjs';

function pct(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return `${Math.round(val * 100)}%`;
}

function fmtUsd(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return `$${val.toFixed(4)}`;
}

function fmtMs(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  if (val < 1000) return `${Math.round(val)}ms`;
  return `${(val / 1000).toFixed(1)}s`;
}

function fmtTime(epochOrIso) {
  if (!epochOrIso) return '—';
  const ms = typeof epochOrIso === 'number'
    ? (epochOrIso < 1e12 ? epochOrIso * 1000 : epochOrIso)
    : Date.parse(String(epochOrIso));
  if (!Number.isFinite(ms)) return String(epochOrIso);
  return new Date(ms).toLocaleString();
}

function renderQuotaSection(quota, { onClearCooldown }) {
  const sub = Array.isArray(quota?.subscription) ? quota.subscription : [];
  const ctx = Array.isArray(quota?.context) ? quota.context : [];
  const cooldowns = Array.isArray(quota?.cooldowns) ? quota.cooldowns : [];
  const readiness = quota?.readiness && typeof quota.readiness === 'object' ? Object.values(quota.readiness) : [];
  const reservePct = typeof quota?.reserveThreshold === 'number' ? Math.round(quota.reserveThreshold * 100) : 5;
  const staleMin = typeof quota?.staleQuotaMs === 'number' ? Math.round(quota.staleQuotaMs / 60000) : 30;

  const renderWindowTable = (title, rows, scopeClass) =>
    h('div', { class: ['ad-subsection', scopeClass] },
      h('h4', { class: 'ad-subtitle' }, title),
      rows.length === 0
        ? h('p', { class: 'ad-empty' }, `No ${title.toLowerCase()} recorded.`)
        : h('table', { class: 'ad-table' },
            h('thead', null,
              h('tr', null,
                h('th', null, 'Engine'),
                h('th', null, 'Account'),
                h('th', null, 'Pool'),
                h('th', null, 'Window'),
                h('th', null, 'Remaining'),
                h('th', null, 'Status'),
                h('th', null, 'Freshness'))),
            h('tbody', null,
              ...rows.map((w) =>
                h('tr', { class: [w.belowReserve && 'is-low', w.stale && 'is-stale'] },
                  h('td', null, w.engine),
                  h('td', null, w.accountId || 'default'),
                  h('td', null, w.metadata?.displayName || w.pool || 'default'),
                  h('td', null, w.window || 'default'),
                  h('td', null, w.stale || !Number.isFinite(w.remaining) ? '—' : pct(w.remaining)),
                  h('td', null, h('span', { class: ['ad-badge', `ad-status-${w.status}`] }, w.stale ? 'unknown' : w.status || 'unknown')),
                  h('td', null, w.stale ? 'Stale' : w.resetsAt ? 'Resets ' + new Date(w.resetsAt * 1000).toLocaleString() : 'Fresh'))))));

  return h('section', { class: 'ad-panel', dataset: { section: 'quota' } },
    h('div', { class: 'ad-panel-head' },
      h('h3', null, 'Provider usage'),
      h('span', { class: 'ad-meta' }, `Reserve: ${reservePct}% · Freshness: ${staleMin}m`)),
    renderWindowTable('Subscription Quotas', sub, 'ad-scope-subscription'),
    renderWindowTable('Context Windows', ctx, 'ad-scope-context'),
    h('div', { class: 'ad-subsection' },
      h('h4', { class: 'ad-subtitle' }, `Active Cooldowns (${cooldowns.length})`),
      cooldowns.length === 0
        ? h('p', { class: 'ad-empty' }, 'No active cooldowns.')
        : h('div', { class: 'ad-cooldown-list' },
            ...cooldowns.map((cd) =>
              h('div', { class: 'ad-cooldown-row', dataset: { key: cd.key } },
                h('span', null, `${cd.engine}${cd.accountId ? '@' + cd.accountId : ''}${cd.pool ? ':' + cd.pool : ''} — ${cd.reason} (until ${fmtTime(cd.untilMs)})`),
                h('button', {
                  type: 'button',
                  class: 'btn btn-small',
                  onClick: () => onClearCooldown?.(cd),
                }, 'Clear'))))),
    readiness.length > 0
      ? h('div', { class: 'ad-subsection' },
          h('h4', { class: 'ad-subtitle' }, 'Provider Readiness'),
          h('div', { class: 'ad-readiness-list' },
            ...readiness.map((r) =>
              h('span', { class: ['ad-badge', r.ready ? 'ad-status-ok' : 'ad-status-exhausted'] },
                `${r.engine}: ${r.status}`))))
      : null);
}

function renderPolicySection(policy, routes, totalAttempts, { onSavePolicy, busy }) {
  const enabled = Boolean(policy?.enabled);
  const budget = policy?.budget ?? {};
  const maxCostInput = h('input', {
    type: 'number',
    step: '0.01',
    min: '0',
    class: 'ad-input',
    name: 'maxCostUsd',
    placeholder: 'unlimited',
    value: budget.maxCostUsd != null ? String(budget.maxCostUsd) : '',
  });
  const maxTokensInput = h('input', {
    type: 'number',
    step: '100',
    min: '0',
    class: 'ad-input',
    name: 'maxTokens',
    placeholder: 'unlimited',
    value: budget.maxTokens != null ? String(budget.maxTokens) : '',
  });

  const parseOptNum = (raw) => {
    const clean = String(raw ?? '').trim();
    if (!clean) return null;
    const n = Number(clean);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };

  return h('section', { class: 'ad-panel', dataset: { section: 'learning' } },
    h('div', { class: 'ad-panel-head' },
      h('h3', null, 'Adaptive Brain & Policy'),
      h('span', { class: ['ad-badge', enabled ? 'ad-status-ok' : 'ad-status-unknown'] },
        enabled ? `Enabled (${policy?.policyVersion || 'v1'})` : 'Disabled')),
    h('div', { class: 'ad-controls-row' },
      h('button', {
        type: 'button',
        class: ['btn', 'btn-small', enabled ? 'btn-danger' : 'btn-primary'],
        disabled: busy,
        dataset: { action: 'toggle-adaptive' },
        onClick: () => onSavePolicy?.({ enabled: !enabled }),
      }, enabled ? 'Disable Adaptive Routing' : 'Enable Adaptive Routing'),
      h('label', { class: 'ad-field' },
        h('span', null, 'Max Cost ($)'),
        maxCostInput),
      h('label', { class: 'ad-field' },
        h('span', null, 'Max Tokens'),
        maxTokensInput),
      h('button', {
        type: 'button',
        class: 'btn btn-small',
        disabled: busy,
        dataset: { action: 'save-budget' },
        onClick: () => onSavePolicy?.({
          budget: {
            maxCostUsd: parseOptNum(maxCostInput.value),
            maxTokens: parseOptNum(maxTokensInput.value),
          },
        }),
      }, 'Save Budget')),
    h('div', { class: 'ad-subsection' },
      h('h4', { class: 'ad-subtitle' }, `Learned Routes (${totalAttempts ?? 0} attempts)`),
      !Array.isArray(routes) || routes.length === 0
        ? h('p', { class: 'ad-empty' }, 'No historical route attempts recorded yet (cold-start defaults active).')
        : h('table', { class: 'ad-table' },
            h('thead', null,
              h('tr', null,
                h('th', null, 'Route'),
                h('th', null, 'Posterior'),
                h('th', null, 'Accepted'),
                h('th', null, 'Rejected'),
                h('th', null, 'Avg Duration'),
                h('th', null, 'Avg Cost'))),
            h('tbody', null,
              ...routes.map((r) =>
                h('tr', null,
                  h('td', null, r.routeKey || `${r.engine}:${r.model}:${r.effort || 'default'}`),
                  h('td', null, pct(r.posterior?.mean)),
                  h('td', null, String(r.acceptedCount ?? r.accepted ?? 0)),
                  h('td', null, String(r.rejectedCount ?? r.rejected ?? 0)),
                  h('td', null, fmtMs(r.avgDurationMs)),
                  h('td', null, fmtUsd(r.avgCostUsd))))))));
}

const RELABEL_CHOICES = Object.freeze([
  { value: 'accepted', label: 'Accepted' },
  { value: 'redirect', label: 'Redirect' },
  { value: 'changed_mind', label: 'Changed mind' },
]);

function renderSuggestionsSection(suggestions, { onRelabel, busy } = {}) {
  const stats = suggestions?.stats ?? null;
  const outcomes = Array.isArray(suggestions?.outcomes) ? suggestions.outcomes.slice(0, 20) : [];
  const followRateText = stats ? pct(stats.followRate) : '—';
  const followed = stats?.followed ?? 0;
  const eligible = stats?.eligible ?? 0;
  const neutral = stats?.neutral ?? 0;
  const shown = stats?.shown ?? outcomes.length;
  const metaParts = [`Follow rate: ${followRateText}`];
  if (stats) {
    metaParts.push(`${followed}/${eligible} eligible`);
    if (neutral > 0) metaParts.push(`${neutral} neutral`);
    metaParts.push(`${shown} shown`);
  }

  return h('section', { class: 'ad-panel', dataset: { section: 'suggestions' } },
    h('div', { class: 'ad-panel-head' },
      h('h3', null, 'Suggestions'),
      h('span', { class: 'ad-meta', dataset: { role: 'suggestion-follow-rate' } }, metaParts.join(' · '))),
    stats
      ? h('div', { class: 'ad-suggestion-stats' },
          h('div', { class: 'ad-suggestion-rate' },
            h('span', { class: 'ad-meta' }, 'Follow rate'),
            h('strong', null, followRateText)),
          h('span', { class: 'ad-badge ad-status-accepted' }, `accepted: ${stats.accepted ?? 0}`),
          h('span', { class: 'ad-badge ad-status-answered_in_chat' }, `chat: ${stats.answeredInChat ?? 0}`),
          h('span', { class: 'ad-badge ad-status-other_choice' }, `other: ${stats.otherChoice ?? 0}`),
          h('span', { class: 'ad-badge ad-status-redirect' }, `redirect: ${stats.redirect ?? 0}`),
          h('span', { class: 'ad-badge ad-status-changed_mind' }, `changed_mind: ${stats.changedMind ?? 0}`),
          h('span', { class: 'ad-badge ad-status-unclear' }, `unclear: ${stats.unclear ?? 0}`),
          stats.relabeled > 0
            ? h('span', { class: 'ad-meta' }, `${stats.relabeled} relabeled`)
            : null)
      : null,
    outcomes.length === 0
      ? h('p', { class: 'ad-empty' }, 'No suggestion outcomes recorded yet.')
      : h('table', { class: 'ad-table ad-suggestions-table' },
          h('thead', null,
            h('tr', null,
              h('th', null, 'Session / Goal'),
              h('th', null, 'Review'),
              h('th', null, 'Outcome'),
              h('th', null, 'Relabel'),
              h('th', null, 'Time'))),
          h('tbody', null,
            ...outcomes.map((row) => {
              const effective = row.effectiveOutcome || row.relabel || row.outcome || 'unclear';
              const isRelabeled = row.relabel !== null && row.relabel !== undefined && row.relabel !== '';
              return h('tr', { dataset: { outcomeId: String(row.id) } },
                h('td', null, row.goalId != null ? `${row.sessionId} · #${row.goalId}` : String(row.sessionId || '—')),
                h('td', { title: row.option || undefined }, `${row.artifactId || '—'} r${row.rev ?? '—'}`),
                h('td', null,
                  h('span', { class: ['ad-badge', `ad-status-${effective}`], dataset: { role: 'effective-outcome' } }, effective),
                  isRelabeled && row.outcome && row.outcome !== effective
                    ? h('span', { class: 'ad-meta ad-relabel-origin' }, ` (was ${row.outcome})`)
                    : null),
                h('td', null,
                  h('div', { class: 'ad-relabel-actions' },
                    ...RELABEL_CHOICES.map((choice) => {
                      const active = row.relabel === choice.value;
                      return h('button', {
                        type: 'button',
                        class: ['btn', 'btn-small', 'ad-relabel-btn', active && 'is-active'],
                        disabled: busy || active,
                        'aria-pressed': active ? 'true' : 'false',
                        'aria-label': `Relabel outcome ${row.id} as ${choice.value}`,
                        dataset: {
                          action: 'relabel-suggestion',
                          outcomeId: String(row.id),
                          relabel: choice.value,
                        },
                        onClick: () => onRelabel?.(row, choice.value),
                      }, choice.label);
                    }))),
                h('td', null, fmtTime(row.createdAt)));
            }))));
}

function renderDecisionsSection(decisions) {
  const list = Array.isArray(decisions) ? decisions : [];
  return h('section', { class: 'ad-panel', dataset: { section: 'decisions' } },
    h('div', { class: 'ad-panel-head' },
      h('h3', null, 'Decision Explanations'),
      h('span', { class: 'ad-meta' }, `${list.length} recent`)),
    list.length === 0
      ? h('p', { class: 'ad-empty' }, 'No routing decisions logged yet.')
      : h('div', { class: 'ad-decisions-list' },
          ...list.slice(0, 15).map((d) =>
            h('article', { class: 'ad-decision-card', dataset: { decisionId: d.decisionId || '' } },
              h('div', { class: 'ad-decision-head' },
                h('strong', null, d.selected ? `${d.selected.engine}:${d.selected.model}:${d.selected.effort || 'default'}` : 'none'),
                h('span', { class: 'ad-badge' }, d.statsScope || (d.adaptiveEnabled ? 'learned' : 'disabled'))),
              h('p', { class: 'ad-decision-meta' }, `${d.role || 'general'} · ${d.difficulty || 'medium'} · ${fmtTime(d.createdAt)}`),
              h('p', { class: 'ad-decision-summary' }, d.summary || d.explanation?.summary || d.reason || 'No explanation recorded.')))));
}

function renderAgentNode(node, depth, handlers) {
  const id = node.id || node.sessionId;
  const isSupervisor = handlers.source === 'supervisor';
  const effortSelect = h('select', { class: 'ad-select', 'aria-label': `Next-turn effort for ${id}` },
    ...['low', 'medium', 'high', 'xhigh'].map((lvl) =>
      h('option', { value: lvl, selected: node.effort === lvl }, lvl)));
  const active = ['queued', 'running', 'waiting'].includes(node.status);
  const children = Array.isArray(node.children) ? node.children : [];

  return h('li', { class: 'ad-agent-node', dataset: { agentId: id, depth: String(depth), status: node.status || 'unknown' } },
    h('div', { class: 'ad-agent-row' },
      h('div', { class: 'ad-agent-info' },
        h('strong', null, node.title || node.role || id),
        h('span', { class: 'ad-badge' }, node.role || 'worker'),
        h('span', { class: ['ad-badge', `ad-status-${node.status}`] }, node.status || 'unknown'),
        h('span', { class: 'ad-meta' }, [node.engine, node.model, node.effort].filter(Boolean).join(':') || 'default')),
      h('div', { class: 'ad-agent-actions' },
        isSupervisor && active ? effortSelect : null,
        isSupervisor && active
          ? h('button', {
              type: 'button',
              class: 'btn btn-small',
              dataset: { action: 'set-effort' },
              onClick: () => handlers.onSetEffort?.(node, effortSelect.value),
            }, 'Set Effort')
          : null,
        active
          ? h('button', {
              type: 'button',
              class: 'btn btn-small btn-danger',
              dataset: { action: 'cancel-agent' },
              onClick: () => handlers.onCancelAgent?.(node),
            }, 'Cancel')
          : null)),
    children.length > 0
      ? h('ul', { class: 'ad-agent-tree' }, ...children.map((child) => renderAgentNode(child, depth + 1, handlers)))
      : null);
}

function renderAgentsSection(agents, handlers) {
  const roots = Array.isArray(agents?.roots) ? agents.roots : [];
  const limits = agents?.limits ?? null;
  return h('section', { class: 'ad-panel', dataset: { section: 'agents' } },
    h('div', { class: 'ad-panel-head' },
      h('h3', null, 'Agent Hierarchy'),
      h('span', { class: 'ad-meta' },
        `${agents?.total ?? roots.length} nodes (${agents?.source || 'sessions'})` +
        (limits ? ` · maxDepth=${limits.maxDepth} · maxConcurrency=${limits.maxConcurrency}` : ''))),
    roots.length === 0
      ? h('p', { class: 'ad-empty' }, 'No active or recent agents.')
      : h('ul', { class: 'ad-agent-tree' },
          ...roots.map((node) => renderAgentNode(node, 0, { ...handlers, source: agents?.source || 'sessions' }))));
}

function renderCheckpointsSection(checkpointsData) {
  const list = Array.isArray(checkpointsData?.checkpoints) ? checkpointsData.checkpoints : [];
  return h('section', { class: 'ad-panel', dataset: { section: 'checkpoints' } },
    h('div', { class: 'ad-panel-head' },
      h('h3', null, 'Recovery Checkpoints'),
      h('span', { class: 'ad-meta' }, `${list.length} total · ${checkpointsData?.dueCount ?? 0} due`)),
    list.length === 0
      ? h('p', { class: 'ad-empty' }, 'No recovery checkpoints recorded.')
      : h('table', { class: 'ad-table' },
          h('thead', null,
            h('tr', null,
              h('th', null, 'ID'),
              h('th', null, 'Batch / Task'),
              h('th', null, 'Status'),
              h('th', null, 'Branch'),
              h('th', null, 'Fence'),
              h('th', null, 'Uncertain'))),
          h('tbody', null,
            ...list.slice(0, 20).map((cp) =>
              h('tr', null,
                h('td', null, `#${cp.id}`),
                h('td', null, `${cp.batchId}/${cp.taskId}`),
                h('td', null, h('span', { class: 'ad-badge' }, cp.status)),
                h('td', null, cp.branchName || '—'),
                h('td', null, String(cp.fenceToken ?? 0)),
                h('td', null, cp.uncertainCount > 0 ? String(cp.uncertainCount) : '0'))))));
}

/**
 * Opens the Adaptive Brain & Resource Dashboard inside a modal or Study sheet.
 */
export function openAdaptiveDashboard({
  fetchJson,
  call,
  doc = globalThis.document,
  openModal: openModalImpl = openModal,
  onMutate = null,
  onClose = null,
} = {}) {
  let overview = null;
  let error = null;
  let busy = false;
  let closed = false;

  const modal = openModalImpl({
    category: 'ADAPTIVE BRAIN',
    title: 'Usage and limits',
    subtitle: 'Remaining capacity by provider and account',
    doc,
    onClose: () => {
      closed = true;
      onClose?.();
    },
  });
  modal.dialog?.classList?.add?.('adaptive-dashboard-modal');

  const request = (path, body = undefined, method = 'GET') => {
    if (method === 'GET' && typeof fetchJson === 'function') return fetchJson(path);
    if (typeof call === 'function') return call(path, body, method);
    if (typeof fetchJson === 'function') {
      return fetchJson(path, {
        method,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    }
    throw new Error('HTTP client unavailable');
  };

  let advanced = false;
  const render = () => {
    if (closed) return;
    if (!overview && !error) {
      modal.setBody(h('p', { class: 'ad-empty' }, 'Loading adaptive dashboard…'));
      return;
    }
    const children = [];
    if (error) {
      children.push(h('div', { class: 'ad-error', role: 'alert' }, error));
    }
    children.push(
      h('div', { class: 'ad-toolbar' },
        h('button', {
          type: 'button',
          class: 'btn btn-small',
          disabled: busy,
          dataset: { action: 'refresh' },
          onClick: () => void load(true),
        }, busy ? 'Refreshing…' : 'Refresh')),
    );
    if (overview) {
      children.push(
        renderQuotaSection(overview.quota, {
          onClearCooldown: async (cd) => {
            await mutate('/api/adaptive/cooldowns/clear', {
              engine: cd.engine,
              accountId: cd.accountId,
              pool: cd.pool,
            }, 'POST');
          },
        }),
        h('details', {class:'ad-advanced', open:advanced, onToggle: e=>{advanced=e.target.open;}},
          h('summary', null, 'Routing, agents and recovery'),
        renderPolicySection(overview.policy, overview.routes, overview.totalAttempts, {
          busy,
          onSavePolicy: async (patch) => {
            await mutate('/api/adaptive/policy', patch, 'PATCH');
          },
        }),
        renderSuggestionsSection(overview.suggestions, {
          busy,
          onRelabel: async (row, relabel) => {
            await mutate(`/api/adaptive/suggestions/${encodeURIComponent(row.id)}/relabel`, {
              relabel,
            }, 'POST');
          },
        }),
        renderDecisionsSection(overview.decisions),
        renderAgentsSection(overview.agents, {
          onSetEffort: async (node, effort) => {
            await mutate(`/api/adaptive/agents/${encodeURIComponent(node.id)}/effort`, {
              effort,
              engine: node.engine || undefined,
            }, 'POST');
          },
          onCancelAgent: async (node) => {
            await mutate(`/api/adaptive/agents/${encodeURIComponent(node.id)}/cancel`, {
              reason: 'cancelled from adaptive dashboard',
            }, 'POST');
          },
        }),
        renderCheckpointsSection(overview.checkpoints)),
      );
    }
    modal.setBody(h('div', { class: 'adaptive-dashboard' }, ...children));
  };

  const load = async (refresh = false) => {
    busy = true;
    error = null;
    render();
    try {
      if (refresh) {
        await request('/api/adaptive/usage/refresh', {}, 'POST');
        await onMutate?.();
      }
      overview = await request('/api/adaptive/overview');
    } catch (err) {
      error = err?.message ?? String(err);
    } finally {
      busy = false;
      render();
    }
  };

  const mutate = async (path, body, method) => {
    busy = true;
    error = null;
    render();
    try {
      await request(path, body, method);
      await onMutate?.();
      overview = await request('/api/adaptive/overview');
    } catch (err) {
      error = err?.message ?? String(err);
    } finally {
      busy = false;
      render();
    }
  };

  render();
  void load();

  return {
    ...modal,
    refresh: () => load(),
    getOverview: () => overview,
  };
}
