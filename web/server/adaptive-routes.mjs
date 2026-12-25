/**
 * HTTP routes for Adaptive Brain observability and control:
 * - GET    /api/adaptive/overview
 * - GET    /api/adaptive/policy
 * - PATCH  /api/adaptive/policy
 * - GET    /api/adaptive/usage
 * - POST   /api/adaptive/cooldowns/clear
 * - GET    /api/adaptive/decisions
 * - GET    /api/adaptive/decisions/:id
 * - GET    /api/adaptive/agents
 * - POST   /api/adaptive/agents/:id/cancel
 * - POST   /api/adaptive/agents/:id/effort
 * - POST   /api/adaptive/agents/:id/reassign
 * - GET    /api/adaptive/checkpoints
 * - POST   /api/adaptive/checkpoints/:id/reconcile
 * - POST   /api/adaptive/suggestions/:id/relabel
 */
import { refreshProviderUsage } from '../../src/infra/provider-usage.mjs';
import {
  explainDecision,
  getAdaptivePolicy,
  getAdaptiveStats,
  setAdaptivePolicy,
} from '../../src/app/adaptive-brain.mjs';
import { reconcileAction } from '../../src/app/recovery.mjs';
import { normalizeEngineId } from '../../src/domain/engines.mjs';
import { allowedEffortsForEngine } from '../../src/domain/execution-policy.mjs';
import {
  listRoutingDecisions,
} from '../../src/infra/db/brain.mjs';
import {
  listDueCheckpoints,
} from '../../src/infra/db/checkpoints.mjs';
import { listSessions } from '../../src/infra/db/sessions.mjs';
import {
  listSuggestionOutcomes,
  relabelSuggestionOutcome,
  suggestionStats,
  SUGGESTION_OUTCOMES,
} from '../../src/infra/db/suggestions.mjs';
import {
  getReadinessMap,
  listPersistedCooldowns,
  listUsageWindows,
} from '../../src/infra/db/usage.mjs';
import {
  clearCooldowns,
  DEFAULT_RESERVE_THRESHOLD,
  STALE_QUOTA_MS,
} from '../../src/infra/quota-router.mjs';
import {
  readAdaptiveSettings,
  readBudgetSettings,
  readDelegationSettings,
} from '../../src/infra/settings.mjs';

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function requireDb(db) {
  if (!db) throw httpError(503, 'Database is required');
}

function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function normalizeBody(body) {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Request body must be a JSON object');
  }
  return body;
}

function parsePositiveInt(raw, label) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw httpError(400, `Invalid ${label}: ${raw}`);
  }
  return num;
}

function tableExists(db, name) {
  if (!db) return false;
  return safe(
    () =>
      Boolean(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1")
          .get(name),
      ),
    false,
  );
}

function readUsagePayload(db, { nowMs = Date.now() } = {}) {
  const nowSec = Math.floor(nowMs / 1000);
  const windows = safe(() => listUsageWindows(db), []);
  const subscriptionWindows = windows.filter((w) => w.scope !== 'context');
  const contextWindows = windows.filter((w) => w.scope === 'context');
  const cooldowns = safe(() => listPersistedCooldowns(db, { nowMs }), []);
  const readiness = safe(() => getReadinessMap(db), {});

  const annotated = (list) =>
    list.map((w) => ({
      engine: w.engine,
      accountId: w.accountId || 'default',
      pool: w.pool || 'default',
      metadata: { displayName: typeof w.metadata?.displayName === 'string' ? w.metadata.displayName : null },
      window: w.win || 'default',
      scope: w.scope || 'subscription',
      remaining: w.remaining,
      used: w.used,
      limitValue: w.limitValue,
      status: w.status,
      resetsAt: w.resetsAt,
      models: w.models ?? [],
      source: w.source || 'local',
      updatedAt: w.updatedAt,
      stale: w.resetsAt && w.resetsAt <= nowSec ? true : w.updatedAt ? (nowSec - w.updatedAt) * 1000 > STALE_QUOTA_MS : true,
      belowReserve:
        typeof w.remaining === 'number' && Number.isFinite(w.remaining)
          ? w.remaining <= DEFAULT_RESERVE_THRESHOLD
          : false,
    }));

  return {
    nowSec,
    reserveThreshold: DEFAULT_RESERVE_THRESHOLD,
    staleQuotaMs: STALE_QUOTA_MS,
    subscription: annotated(subscriptionWindows),
    context: annotated(contextWindows),
    cooldowns,
    readiness,
  };
}

function buildSessionAgentTree(db, { limit = 150 } = {}) {
  const rows = safe(() => listSessions(db, { open: false, limit }), []);
  const nodesById = new Map();
  for (const s of rows) {
    nodesById.set(s.id, {
      id: s.id,
      parentId: s.parentId ?? null,
      sessionId: s.id,
      title: s.shortTitle || s.title || s.id,
      role: s.role ?? (s.origin === 'delegate' ? 'worker' : 'session'),
      engine: s.engine ?? null,
      model: s.model ?? null,
      effort: s.effort ?? null,
      status: s.status ?? 'unknown',
      origin: s.origin ?? null,
      goalId: s.goalId ?? null,
      children: [],
      source: 'session',
    });
  }
  const roots = [];
  for (const node of nodesById.values()) {
    if (node.parentId && nodesById.has(node.parentId)) {
      nodesById.get(node.parentId).children.push(node);
    } else {
      roots.push(node);
    }
  }
  return {
    roots,
    total: nodesById.size,
  };
}

function readAgentsPayload(db, supervisor = null) {
  if (supervisor && typeof supervisor.getTree === 'function') {
    const tree = safe(() => supervisor.getTree(), []);
    const all = safe(() => (typeof supervisor.listAgents === 'function' ? supervisor.listAgents() : []), []);
    const limits = safe(() => supervisor.limits ?? (typeof supervisor.getMetrics === 'function' ? supervisor.getMetrics()?.limits : null), null);
    return {
      source: 'supervisor',
      roots: Array.isArray(tree) ? tree : [],
      total: Array.isArray(all) ? all.length : (Array.isArray(tree) ? tree.length : 0),
      limits,
    };
  }
  const sessionTree = buildSessionAgentTree(db);
  return {
    source: 'sessions',
    roots: sessionTree.roots,
    total: sessionTree.total,
    limits: null,
  };
}

function readCheckpointsPayload(db, { limit = 50, nowMs = Date.now() } = {}) {
  if (!tableExists(db, 'task_checkpoints')) {
    return { checkpoints: [], dueCount: 0 };
  }
  const due = safe(() => listDueCheckpoints(db, { nowMs, limit }), []);
  const dueIds = new Set(due.map((c) => c.id));
  const rows = safe(
    () =>
      db
        .prepare(
          `SELECT id, batch_id, task_id, session_id, status, reason, attempt_id, fence_token,
                  claimed_by, lease_expires_at, reset_at, worktree_path, branch_name, git_head,
                  dirty_paths_json, actions_json, checks_json, route_json, summary, error,
                  created_at, updated_at
           FROM task_checkpoints
           ORDER BY updated_at DESC, id DESC
           LIMIT ?1`,
        )
        .all(limit),
    [],
  );

  const checkpoints = rows.map((r) => {
    const actions = safe(() => JSON.parse(r.actions_json || '[]'), []);
    const route = safe(() => JSON.parse(r.route_json || 'null'), null);
    const dirtyPaths = safe(() => JSON.parse(r.dirty_paths_json || '[]'), []);
    const uncertainActions = Array.isArray(actions)
      ? actions.filter((a) => a?.state === 'uncertain' || a?.status === 'uncertain')
      : [];
    return {
      id: Number(r.id),
      batchId: Number(r.batch_id),
      taskId: Number(r.task_id),
      sessionId: r.session_id ?? null,
      status: r.status,
      reason: r.reason ?? '',
      fenceToken: Number(r.fence_token ?? 0),
      claimedBy: r.claimed_by ?? null,
      resetAt: r.reset_at != null ? Number(r.reset_at) : null,
      due: dueIds.has(Number(r.id)),
      worktreePath: r.worktree_path ?? '',
      branchName: r.branch_name ?? '',
      gitHead: r.git_head ?? '',
      dirtyCount: Array.isArray(dirtyPaths) ? dirtyPaths.length : 0,
      uncertainCount: uncertainActions.length,
      uncertainActions,
      route,
      summary: r.summary ?? '',
      error: r.error ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });

  return { checkpoints, dueCount: due.length };
}

const VALID_SUGGESTION_RELABELS = new Set(SUGGESTION_OUTCOMES);

function readSuggestionsPayload(db, { limit = 20 } = {}) {
  return {
    stats: safe(() => suggestionStats(db), null),
    outcomes: safe(() => listSuggestionOutcomes(db, { limit }), []),
  };
}

function sanitizeLimitsSettings(workspace) {
  const adaptive = safe(() => readAdaptiveSettings(workspace), null);
  const budget = safe(() => readBudgetSettings(workspace), null);
  const delegation = safe(() => readDelegationSettings(workspace), null);
  return {
    adaptive,
    budget,
    delegation,
    reserveThreshold: DEFAULT_RESERVE_THRESHOLD,
    staleQuotaMs: STALE_QUOTA_MS,
  };
}

/**
 * Lightweight adaptive summary for inclusion in `/api/snapshot`.
 */
export function readAdaptiveSummary(db, supervisor = null) {
  if (!db) return null;
  const policy = safe(() => getAdaptivePolicy(db), { enabled: false });
  const cooldowns = safe(() => listPersistedCooldowns(db, { nowMs: Date.now() }), []);
  const waitingCheckpoints = tableExists(db, 'task_checkpoints')
    ? safe(
        () =>
          db
            .prepare("SELECT COUNT(*) AS n FROM task_checkpoints WHERE status IN ('saved', 'waiting_reset', 'reconciling')")
            .get()?.n ?? 0,
        0,
      )
    : 0;
  const activeAgents =
    supervisor && typeof supervisor.listAgents === 'function'
      ? safe(
          () =>
            supervisor
              .listAgents()
              .filter((a) => ['queued', 'running', 'waiting'].includes(a.status)).length,
          0,
        )
      : 0;
  return {
    remaining: readUsagePayload(db).subscription.reduce((out, w) => {
      if (!w.stale && Number.isFinite(w.remaining)) out[w.engine] = Math.min(out[w.engine] ?? 1, w.remaining);
      return out;
    }, {}),
    enabled: Boolean(policy?.enabled),
    policyVersion: policy?.policyVersion ?? 'v1',
    activeCooldowns: cooldowns.length,
    waitingCheckpoints: Number(waitingCheckpoints) || 0,
    activeAgents,
    suggestionStats: safe(() => suggestionStats(db), null),
  };
}

function validatePolicyPatch(body) {
  const patch = {};
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') {
      throw httpError(400, 'policy.enabled must be a boolean');
    }
    patch.enabled = body.enabled;
  }
  if (body.strictBudget !== undefined) {
    if (typeof body.strictBudget !== 'boolean') {
      throw httpError(400, 'policy.strictBudget must be a boolean');
    }
    patch.strictBudget = body.strictBudget;
  }
  if (body.weights !== undefined) {
    if (!body.weights || typeof body.weights !== 'object' || Array.isArray(body.weights)) {
      throw httpError(400, 'policy.weights must be an object');
    }
    patch.weights = body.weights;
  }
  if (body.prior !== undefined) {
    if (!body.prior || typeof body.prior !== 'object' || Array.isArray(body.prior)) {
      throw httpError(400, 'policy.prior must be an object');
    }
    patch.prior = body.prior;
  }
  if (body.budget !== undefined) {
    if (!body.budget || typeof body.budget !== 'object' || Array.isArray(body.budget)) {
      throw httpError(400, 'policy.budget must be an object');
    }
    patch.budget = body.budget;
  }
  if (body.halfLifeMs !== undefined) {
    if (body.halfLifeMs !== null && (typeof body.halfLifeMs !== 'number' || !Number.isFinite(body.halfLifeMs) || body.halfLifeMs <= 0)) {
      throw httpError(400, 'policy.halfLifeMs must be a positive number or null');
    }
    patch.halfLifeMs = body.halfLifeMs;
  }
  if (body.policyVersion !== undefined) {
    patch.policyVersion = String(body.policyVersion).trim();
  }
  return patch;
}

export const ADAPTIVE_ROUTES = [
  ['POST', '/api/adaptive/usage/refresh', async ({ db, workspace }) => {
    requireDb(db);
    await refreshProviderUsage(db, workspace);
    return readUsagePayload(db);
  }],
  [
    'GET',
    '/api/adaptive/overview',
    ({ db, workspace, supervisor, url }) => {
      requireDb(db);
      const role = url?.searchParams?.get('role') || null;
      const difficulty = url?.searchParams?.get('difficulty') || null;
      const stats = getAdaptiveStats(db, { role, difficulty });
      const decisions = (stats.recentDecisions ?? []).map((d) => ({
        ...d,
        summary: d.explanation?.summary ?? d.reason ?? '',
      }));
      return {
        policy: stats.policy,
        totalAttempts: stats.totalAttempts,
        routes: stats.routes,
        decisions,
        quota: readUsagePayload(db),
        agents: readAgentsPayload(db, supervisor),
        checkpoints: readCheckpointsPayload(db),
        suggestions: readSuggestionsPayload(db, { limit: 20 }),
        limits: sanitizeLimitsSettings(workspace),
      };
    },
  ],
  [
    'GET',
    '/api/adaptive/policy',
    ({ db }) => {
      requireDb(db);
      return { policy: getAdaptivePolicy(db) };
    },
  ],
  [
    'PATCH',
    '/api/adaptive/policy',
    ({ db, body }) => {
      requireDb(db);
      const payload = normalizeBody(body);
      const patch = validatePolicyPatch(payload);
      const policy = setAdaptivePolicy(db, patch);
      return { ok: true, policy };
    },
  ],
  [
    'GET',
    '/api/adaptive/usage',
    ({ db }) => {
      requireDb(db);
      return readUsagePayload(db);
    },
  ],
  [
    'POST',
    '/api/adaptive/cooldowns/clear',
    ({ db, body }) => {
      requireDb(db);
      const payload = normalizeBody(body);
      clearCooldowns({
        db,
        engine: payload.engine || null,
        accountId: payload.accountId || null,
        pool: payload.pool || null,
      });
      return { ok: true, cooldowns: safe(() => listPersistedCooldowns(db, { nowMs: Date.now() }), []) };
    },
  ],
  [
    'GET',
    '/api/adaptive/decisions',
    ({ db, url }) => {
      requireDb(db);
      const role = url?.searchParams?.get('role') || null;
      const difficulty = url?.searchParams?.get('difficulty') || null;
      const rawLimit = Number(url?.searchParams?.get('limit'));
      const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 30;
      const decisions = safe(() => listRoutingDecisions(db, { role, difficulty, limit }), []);
      return {
        decisions: decisions.map((d) => ({
          ...d,
          summary: d.explanation?.summary ?? d.reason ?? '',
        })),
      };
    },
  ],
  [
    'GET',
    /^\/api\/adaptive\/decisions\/([^/]+)$/,
    ({ db }, [id]) => {
      requireDb(db);
      const detail = explainDecision(db, id);
      if (!detail) throw httpError(404, `Decision ${id} not found`);
      return detail;
    },
  ],
  [
    'GET',
    '/api/adaptive/agents',
    ({ db, supervisor }) => {
      requireDb(db);
      return readAgentsPayload(db, supervisor);
    },
  ],
  [
    'POST',
    /^\/api\/adaptive\/agents\/([^/]+)\/cancel$/,
    async ({ api, supervisor, body }, [id]) => {
      const payload = normalizeBody(body);
      const reason = typeof payload.reason === 'string' && payload.reason.trim()
        ? payload.reason.trim()
        : 'cancelled from Study dashboard';
      if (supervisor && typeof supervisor.stopAgent === 'function') {
        const hasAgent = typeof supervisor.getAgent === 'function' ? Boolean(supervisor.getAgent(id)) : true;
        if (hasAgent) {
          const result = await supervisor.stopAgent(id, { reason, stoppedBy: 'study-dashboard' });
          return { ok: true, source: 'supervisor', result };
        }
      }
      if (api && typeof api.stopSession === 'function') {
        const result = await api.stopSession(id);
        return { ok: true, source: 'session', result };
      }
      throw httpError(404, `Agent or session ${id} not found`);
    },
  ],
  [
    'POST',
    /^\/api\/adaptive\/agents\/([^/]+)\/effort$/,
    ({ supervisor, body }, [id]) => {
      const payload = normalizeBody(body);
      const effort = typeof payload.effort === 'string' ? payload.effort.trim().toLowerCase() : '';
      if (!effort) throw httpError(400, 'effort is required');
      const engine = payload.engine ? normalizeEngineId(payload.engine) : null;
      if (engine) {
        const allowed = allowedEffortsForEngine(engine);
        if (!allowed.includes(effort)) {
          throw httpError(400, `Effort "${effort}" is not supported for engine "${engine}" (allowed: ${allowed.join(', ')})`);
        }
      }
      if (supervisor && typeof supervisor.scheduleNextTurnEffort === 'function') {
        const hasAgent = typeof supervisor.getAgent === 'function' ? Boolean(supervisor.getAgent(id)) : true;
        if (hasAgent) {
          const nextTurn = supervisor.scheduleNextTurnEffort(id, {
            effort,
            ...(payload.model ? { model: String(payload.model).trim() } : {}),
            reason: typeof payload.reason === 'string' ? payload.reason : 'study-dashboard',
          });
          return { ok: true, source: 'supervisor', nextTurn, agent: supervisor.getAgent(id) };
        }
      }
      throw httpError(404, `Managed agent ${id} not found`);
    },
  ],
  [
    'POST',
    /^\/api\/adaptive\/agents\/([^/]+)\/reassign$/,
    ({ supervisor, body }, [id]) => {
      const payload = normalizeBody(body);
      const engine = payload.engine ? normalizeEngineId(payload.engine) : null;
      const model = typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : null;
      const effort = typeof payload.effort === 'string' && payload.effort.trim()
        ? payload.effort.trim().toLowerCase()
        : null;
      if (!engine && !model && !effort) {
        throw httpError(400, 'At least one of engine, model, or effort is required');
      }
      if (engine && effort) {
        const allowed = allowedEffortsForEngine(engine);
        if (!allowed.includes(effort)) {
          throw httpError(400, `Effort "${effort}" is not supported for engine "${engine}" (allowed: ${allowed.join(', ')})`);
        }
      }
      if (supervisor && typeof supervisor.scheduleNextTurnEffort === 'function') {
        const hasAgent = typeof supervisor.getAgent === 'function' ? Boolean(supervisor.getAgent(id)) : true;
        if (hasAgent) {
          const nextTurn = supervisor.scheduleNextTurnEffort(id, {
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            reason: typeof payload.reason === 'string' ? payload.reason : 'study-reassign',
          });
          return { ok: true, source: 'supervisor', nextTurn, agent: supervisor.getAgent(id) };
        }
      }
      throw httpError(404, `Managed agent ${id} not found`);
    },
  ],
  [
    'GET',
    '/api/adaptive/checkpoints',
    ({ db, url }) => {
      requireDb(db);
      const rawLimit = Number(url?.searchParams?.get('limit'));
      const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 50;
      return readCheckpointsPayload(db, { limit });
    },
  ],
  [
    'POST',
    /^\/api\/adaptive\/checkpoints\/([^/]+)\/reconcile$/,
    ({ db, body }, [id]) => {
      requireDb(db);
      const checkpointId = parsePositiveInt(id, 'checkpoint');
      const payload = normalizeBody(body);
      if (!payload.actionId || !payload.decision) {
        throw httpError(400, 'actionId and decision are required');
      }
      const result = reconcileAction(db, checkpointId, {
        actionId: String(payload.actionId),
        decision: String(payload.decision),
        note: typeof payload.note === 'string' ? payload.note : '',
        evidence: payload.evidence ?? null,
      });
      return { ok: true, ...result };
    },
  ],
  [
    'POST',
    /^\/api\/adaptive\/suggestions\/([^/]+)\/relabel$/,
    ({ db, body }, [id]) => {
      requireDb(db);
      const outcomeId = parsePositiveInt(id, 'suggestion outcome');
      const payload = normalizeBody(body);
      if (!Object.prototype.hasOwnProperty.call(payload, 'relabel')) {
        throw httpError(400, 'relabel is required');
      }
      let nextRelabel = null;
      if (payload.relabel !== null) {
        if (typeof payload.relabel !== 'string') {
          throw httpError(
            400,
            `Invalid relabel: expected null or one of ${SUGGESTION_OUTCOMES.join(', ')}`,
          );
        }
        const trimmed = payload.relabel.trim().toLowerCase();
        if (trimmed) {
          if (!VALID_SUGGESTION_RELABELS.has(trimmed)) {
            throw httpError(
              400,
              `Invalid relabel "${payload.relabel}": expected one of ${SUGGESTION_OUTCOMES.join(', ')}`,
            );
          }
          nextRelabel = trimmed;
        }
      }
      if (!tableExists(db, 'brain_suggestion_outcomes')) {
        throw httpError(404, `Suggestion outcome ${outcomeId} not found`);
      }
      const updated = relabelSuggestionOutcome(db, outcomeId, nextRelabel);
      if (!updated) {
        throw httpError(404, `Suggestion outcome ${outcomeId} not found`);
      }
      return {
        ok: true,
        outcome: updated,
        stats: suggestionStats(db),
      };
    },
  ],
];
