/**
 * Autonomous nested agent supervisor (`src/app/agent-supervisor.mjs`).
 *
 * Enforces configurable nesting depth, concurrency, per-parent child limits,
 * permission non-escalation, spending/token budgets, duplicate-launch prevention,
 * cascading cancellation, bounded context checkpoints, and next-turn effort receipts.
 */
import { randomUUID } from 'node:crypto';
import { boundHistory, DEFAULT_HISTORY_LIMITS } from '../domain/recovery.mjs';
import { checkpointTask } from './recovery.mjs';

export const DEFAULT_SUPERVISOR_LIMITS = Object.freeze({
  maxDepth: 2,
  maxConcurrency: 4,
  maxChildrenPerParent: 8,
  maxTotalCostUsd: null,
  maxTotalTokens: null,
});

const PERMISSION_RANKS = Object.freeze({
  plan: 0,
  'read-only': 0,
  readonly: 0,
  default: 1,
  ask: 1,
  acceptEdits: 2,
  'accept-edits': 2,
  auto: 2,
  bypassPermissions: 3,
  bypass: 3,
  'dangerously-skip-permissions': 3,
});

const ACTIVE_STATUSES = new Set(['queued', 'running', 'waiting']);

function normalizePermissionRank(mode) {
  if (typeof mode !== 'string' || !mode.trim()) return PERMISSION_RANKS.default;
  const key = mode.trim();
  if (Object.prototype.hasOwnProperty.call(PERMISSION_RANKS, key)) {
    return PERMISSION_RANKS[key];
  }
  const lower = key.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(PERMISSION_RANKS, lower)) {
    return PERMISSION_RANKS[lower];
  }
  return PERMISSION_RANKS.default;
}

function normalizeTextKey(text) {
  return String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function buildDedupeKey({
  parentId = null,
  role = 'worker',
  taskKey = null,
  prompt = '',
  model = null,
  effort = null,
} = {}) {
  const base = taskKey ? normalizeTextKey(taskKey) : normalizeTextKey(prompt);
  return [
    parentId ?? 'root',
    normalizeTextKey(role || 'worker'),
    base,
    model ? normalizeTextKey(model) : '',
    effort ? normalizeTextKey(effort) : '',
  ].join('|');
}

function normalizeStringSet(list) {
  if (!Array.isArray(list)) return null;
  const items = list.map((item) => String(item ?? '').trim()).filter(Boolean);
  return items.length > 0 ? new Set(items) : null;
}

function isDirWithin(childDir, parentDir) {
  const c = String(childDir ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const p = String(parentDir ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!c || !p) return false;
  return c === p || c.startsWith(`${p}/`);
}

function cloneReceipt(r) {
  if (!r) return null;
  return {
    ...r,
    requested: r.requested ? { ...r.requested } : null,
    effective: r.effective ? { ...r.effective } : null,
    warnings: Array.isArray(r.warnings) ? [...r.warnings] : [],
  };
}

function cloneAgent(agent) {
  if (!agent) return null;
  return {
    id: agent.id,
    parentId: agent.parentId,
    rootId: agent.rootId,
    sessionId: agent.sessionId,
    role: agent.role,
    title: agent.title,
    depth: agent.depth,
    engine: agent.engine,
    model: agent.model,
    effort: agent.effort,
    permissionMode: agent.permissionMode,
    allowedTools: agent.allowedTools ? [...agent.allowedTools] : null,
    dirs: agent.dirs ? [...agent.dirs] : null,
    status: agent.status,
    dedupeKey: agent.dedupeKey,
    budget: { ...agent.budget },
    usage: { ...agent.usage },
    children: [...agent.children],
    checkpoints: agent.checkpoints.map((cp) => ({
      ...cp,
      history: cp.history ? [...cp.history] : [],
    })),
    pendingNextTurn: agent.pendingNextTurn ? { ...agent.pendingNextTurn } : null,
    effortReceipts: agent.effortReceipts.map(cloneReceipt),
    result: agent.result ?? null,
    error: agent.error ?? null,
    stoppedBy: agent.stoppedBy ?? null,
    stopReason: agent.stopReason ?? null,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    completedAt: agent.completedAt ?? null,
  };
}

/**
 * Creates an in-memory agent supervisor (optionally backed by SQLite checkpointing
 * when `db` is provided).
 */
export function createAgentSupervisor({
  limits = {},
  db = null,
  onStop = null,
  historyLimits = DEFAULT_HISTORY_LIMITS,
  now = () => new Date().toISOString(),
} = {}) {
  const effectiveLimits = {
    maxDepth:
      typeof limits.maxDepth === 'number' && Number.isFinite(limits.maxDepth) && limits.maxDepth >= 0
        ? Math.floor(limits.maxDepth)
        : DEFAULT_SUPERVISOR_LIMITS.maxDepth,
    maxConcurrency:
      typeof limits.maxConcurrency === 'number' && Number.isFinite(limits.maxConcurrency) && limits.maxConcurrency >= 1
        ? Math.floor(limits.maxConcurrency)
        : DEFAULT_SUPERVISOR_LIMITS.maxConcurrency,
    maxChildrenPerParent:
      typeof limits.maxChildrenPerParent === 'number' && Number.isFinite(limits.maxChildrenPerParent) && limits.maxChildrenPerParent >= 1
        ? Math.floor(limits.maxChildrenPerParent)
        : DEFAULT_SUPERVISOR_LIMITS.maxChildrenPerParent,
    maxTotalCostUsd:
      typeof limits.maxTotalCostUsd === 'number' && Number.isFinite(limits.maxTotalCostUsd) && limits.maxTotalCostUsd >= 0
        ? limits.maxTotalCostUsd
        : DEFAULT_SUPERVISOR_LIMITS.maxTotalCostUsd,
    maxTotalTokens:
      typeof limits.maxTotalTokens === 'number' && Number.isFinite(limits.maxTotalTokens) && limits.maxTotalTokens >= 0
        ? Math.floor(limits.maxTotalTokens)
        : DEFAULT_SUPERVISOR_LIMITS.maxTotalTokens,
  };

  /** @type {Map<string, object>} */
  const agents = new Map();
  /** @type {Map<string, string>} */
  const activeByDedupeKey = new Map();

  function countActive() {
    let count = 0;
    for (const agent of agents.values()) {
      if (ACTIVE_STATUSES.has(agent.status)) count += 1;
    }
    return count;
  }

  function sumSubtreeUsage(rootId) {
    let inputTokens = 0;
    let outputTokens = 0;
    let costUsd = 0;
    for (const agent of agents.values()) {
      if (agent.rootId === rootId || agent.id === rootId) {
        inputTokens += agent.usage.inputTokens;
        outputTokens += agent.usage.outputTokens;
        costUsd += agent.usage.costUsd;
      }
    }
    return {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      costUsd,
    };
  }

  function sumGlobalUsage() {
    let inputTokens = 0;
    let outputTokens = 0;
    let costUsd = 0;
    for (const agent of agents.values()) {
      inputTokens += agent.usage.inputTokens;
      outputTokens += agent.usage.outputTokens;
      costUsd += agent.usage.costUsd;
    }
    return {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      costUsd,
    };
  }

  function assertPermissionBoundary(parent, childPermissionMode, childAllowedTools, childDirs) {
    const parentRank = normalizePermissionRank(parent.permissionMode);
    const childRank = normalizePermissionRank(childPermissionMode);
    if (childRank > parentRank) {
      const err = new Error(
        `Permission escalation blocked: child mode "${childPermissionMode}" exceeds parent "${parent.permissionMode}"`,
      );
      err.code = 'PERMISSION_ESCALATION';
      throw err;
    }
    if (parent.allowedTools && parent.allowedTools.length > 0) {
      if (!childAllowedTools || childAllowedTools.length === 0) {
        const err = new Error('Permission escalation blocked: child must stay within parent allowedTools');
        err.code = 'PERMISSION_ESCALATION';
        throw err;
      }
      const parentSet = new Set(parent.allowedTools);
      for (const tool of childAllowedTools) {
        if (!parentSet.has(tool)) {
          const err = new Error(`Permission escalation blocked: tool "${tool}" is not allowed by parent`);
          err.code = 'PERMISSION_ESCALATION';
          throw err;
        }
      }
    }
    if (parent.dirs && parent.dirs.length > 0 && Array.isArray(childDirs) && childDirs.length > 0) {
      for (const dir of childDirs) {
        if (!parent.dirs.some((pDir) => isDirWithin(dir, pDir))) {
          const err = new Error(`Permission escalation blocked: dir "${dir}" is outside parent scope`);
          err.code = 'PERMISSION_ESCALATION';
          throw err;
        }
      }
    }
  }

  function assertBudgetAvailable(parent, estimatedCostUsd = 0, estimatedTokens = 0) {
    const global = sumGlobalUsage();
    if (
      effectiveLimits.maxTotalCostUsd !== null &&
      global.costUsd + estimatedCostUsd > effectiveLimits.maxTotalCostUsd
    ) {
      const err = new Error(
        `Supervisor cost budget exceeded (${(global.costUsd + estimatedCostUsd).toFixed(4)} > ${effectiveLimits.maxTotalCostUsd})`,
      );
      err.code = 'BUDGET_EXCEEDED';
      throw err;
    }
    if (
      effectiveLimits.maxTotalTokens !== null &&
      global.totalTokens + estimatedTokens > effectiveLimits.maxTotalTokens
    ) {
      const err = new Error(
        `Supervisor token budget exceeded (${global.totalTokens + estimatedTokens} > ${effectiveLimits.maxTotalTokens})`,
      );
      err.code = 'BUDGET_EXCEEDED';
      throw err;
    }
    if (parent) {
      const subtree = sumSubtreeUsage(parent.rootId);
      const root = agents.get(parent.rootId) ?? parent;
      if (
        root.budget.maxCostUsd !== null &&
        subtree.costUsd + estimatedCostUsd > root.budget.maxCostUsd
      ) {
        const err = new Error(
          `Agent tree cost budget exceeded (${(subtree.costUsd + estimatedCostUsd).toFixed(4)} > ${root.budget.maxCostUsd})`,
        );
        err.code = 'BUDGET_EXCEEDED';
        throw err;
      }
      if (
        root.budget.maxTokens !== null &&
        subtree.totalTokens + estimatedTokens > root.budget.maxTokens
      ) {
        const err = new Error(
          `Agent tree token budget exceeded (${subtree.totalTokens + estimatedTokens} > ${root.budget.maxTokens})`,
        );
        err.code = 'BUDGET_EXCEEDED';
        throw err;
      }
    }
  }

  function releaseDedupe(agent) {
    if (agent && activeByDedupeKey.get(agent.dedupeKey) === agent.id) {
      activeByDedupeKey.delete(agent.dedupeKey);
    }
  }

  function registerAgent({
    id = null,
    parentId = null,
    sessionId = null,
    role = 'worker',
    title = '',
    taskKey = null,
    prompt = '',
    engine = 'claude',
    model = null,
    effort = null,
    permissionMode = null,
    allowedTools = null,
    dirs = null,
    budget = {},
    estimatedCostUsd = 0,
    estimatedTokens = 0,
    dedupe = true,
  } = {}) {
    const parent = parentId ? agents.get(parentId) : null;
    if (parentId && !parent) {
      const err = new Error(`Parent agent not found: ${parentId}`);
      err.code = 'PARENT_NOT_FOUND';
      throw err;
    }

    const effectivePermissionMode = permissionMode ?? parent?.permissionMode ?? 'default';
    const allowedToolSet = normalizeStringSet(allowedTools);
    const effectiveAllowedTools = allowedToolSet
      ? [...allowedToolSet]
      : parent?.allowedTools
        ? [...parent.allowedTools]
        : null;
    const effectiveDirs = Array.isArray(dirs)
      ? dirs.map((d) => String(d).trim()).filter(Boolean)
      : parent?.dirs
        ? [...parent.dirs]
        : null;

    const dedupeKey = buildDedupeKey({ parentId, role, taskKey, prompt, model, effort });
    if (dedupe && activeByDedupeKey.has(dedupeKey)) {
      const existing = agents.get(activeByDedupeKey.get(dedupeKey));
      if (existing && ACTIVE_STATUSES.has(existing.status)) {
        return { agent: cloneAgent(existing), duplicate: true, launched: false };
      }
    }

    const depth = parent ? parent.depth + 1 : 0;
    if (depth > effectiveLimits.maxDepth) {
      const err = new Error(`Nesting depth limit exceeded (${depth} > ${effectiveLimits.maxDepth})`);
      err.code = 'MAX_DEPTH_EXCEEDED';
      throw err;
    }

    if (parent && parent.children.length >= effectiveLimits.maxChildrenPerParent) {
      const err = new Error(
        `Children limit exceeded for parent ${parent.id} (${parent.children.length} >= ${effectiveLimits.maxChildrenPerParent})`,
      );
      err.code = 'MAX_CHILDREN_EXCEEDED';
      throw err;
    }

    if (countActive() >= effectiveLimits.maxConcurrency) {
      const err = new Error(`Concurrency limit reached (${effectiveLimits.maxConcurrency})`);
      err.code = 'MAX_CONCURRENCY_EXCEEDED';
      throw err;
    }

    if (parent) {
      assertPermissionBoundary(parent, effectivePermissionMode, effectiveAllowedTools, effectiveDirs);
    }

    assertBudgetAvailable(parent, estimatedCostUsd, estimatedTokens);

    const agentId = id || `agt_${randomUUID().slice(0, 12)}`;
    if (agents.has(agentId)) {
      return { agent: cloneAgent(agents.get(agentId)), duplicate: true, launched: false };
    }

    const ts = now();
    const record = {
      id: agentId,
      parentId: parent ? parent.id : null,
      rootId: parent ? parent.rootId : agentId,
      sessionId: sessionId ?? null,
      role: String(role || 'worker'),
      title: String(title || prompt || role || agentId).slice(0, 120),
      depth,
      engine: engine ? String(engine) : null,
      model: model ? String(model) : null,
      effort: effort ? String(effort) : null,
      permissionMode: effectivePermissionMode,
      allowedTools: effectiveAllowedTools,
      dirs: effectiveDirs,
      status: 'running',
      dedupeKey,
      budget: {
        maxCostUsd:
          typeof budget.maxCostUsd === 'number' && Number.isFinite(budget.maxCostUsd) && budget.maxCostUsd >= 0
            ? budget.maxCostUsd
            : null,
        maxTokens:
          typeof budget.maxTokens === 'number' && Number.isFinite(budget.maxTokens) && budget.maxTokens >= 0
            ? Math.floor(budget.maxTokens)
            : null,
      },
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
      },
      children: [],
      checkpoints: [],
      pendingNextTurn: null,
      effortReceipts: [],
      result: null,
      error: null,
      stoppedBy: null,
      stopReason: null,
      createdAt: ts,
      updatedAt: ts,
      completedAt: null,
    };

    agents.set(agentId, record);
    activeByDedupeKey.set(dedupeKey, agentId);
    if (parent) {
      parent.children.push(agentId);
      parent.updatedAt = ts;
    }
    return { agent: cloneAgent(record), duplicate: false, launched: true };
  }

  function requireAgent(agentId) {
    const agent = agents.get(agentId);
    if (!agent) {
      const err = new Error(`Agent not found: ${agentId}`);
      err.code = 'AGENT_NOT_FOUND';
      throw err;
    }
    return agent;
  }

  function recordUsage(agentId, { inputTokens = 0, outputTokens = 0, costUsd = 0 } = {}) {
    const agent = requireAgent(agentId);
    const inTok = Number.isFinite(Number(inputTokens)) && Number(inputTokens) > 0 ? Math.floor(Number(inputTokens)) : 0;
    const outTok = Number.isFinite(Number(outputTokens)) && Number(outputTokens) > 0 ? Math.floor(Number(outputTokens)) : 0;
    const cost = Number.isFinite(Number(costUsd)) && Number(costUsd) > 0 ? Number(costUsd) : 0;

    agent.usage.inputTokens += inTok;
    agent.usage.outputTokens += outTok;
    agent.usage.totalTokens = agent.usage.inputTokens + agent.usage.outputTokens;
    agent.usage.costUsd += cost;
    agent.updatedAt = now();

    const exceeded = [];
    const root = agents.get(agent.rootId) ?? agent;
    const subtree = sumSubtreeUsage(agent.rootId);
    const global = sumGlobalUsage();

    if (agent.budget.maxCostUsd !== null && agent.usage.costUsd > agent.budget.maxCostUsd) {
      exceeded.push('agent_cost');
    }
    if (agent.budget.maxTokens !== null && agent.usage.totalTokens > agent.budget.maxTokens) {
      exceeded.push('agent_tokens');
    }
    if (root.budget.maxCostUsd !== null && subtree.costUsd > root.budget.maxCostUsd) {
      exceeded.push('tree_cost');
    }
    if (root.budget.maxTokens !== null && subtree.totalTokens > root.budget.maxTokens) {
      exceeded.push('tree_tokens');
    }
    if (effectiveLimits.maxTotalCostUsd !== null && global.costUsd > effectiveLimits.maxTotalCostUsd) {
      exceeded.push('global_cost');
    }
    if (effectiveLimits.maxTotalTokens !== null && global.totalTokens > effectiveLimits.maxTotalTokens) {
      exceeded.push('global_tokens');
    }

    return {
      agent: cloneAgent(agent),
      subtreeUsage: subtree,
      globalUsage: global,
      budgetExceeded: exceeded.length > 0,
      exceeded,
    };
  }

  function completeAgent(agentId, result = null) {
    const agent = requireAgent(agentId);
    if (agent.status === 'cancelled') {
      return cloneAgent(agent);
    }
    const ts = now();
    agent.status = 'completed';
    agent.result = result;
    agent.updatedAt = ts;
    agent.completedAt = ts;
    releaseDedupe(agent);
    return cloneAgent(agent);
  }

  function failAgent(agentId, error = null) {
    const agent = requireAgent(agentId);
    if (agent.status === 'cancelled') {
      return cloneAgent(agent);
    }
    const ts = now();
    agent.status = 'failed';
    agent.error = error instanceof Error ? error.message : error ? String(error) : 'failed';
    agent.updatedAt = ts;
    agent.completedAt = ts;
    releaseDedupe(agent);
    return cloneAgent(agent);
  }

  /**
   * Cancels the target agent and all descendants recursively (cascading stop).
   */
  function stopAgent(agentId, { reason = 'cancelled', stoppedBy = agentId, onStop: localOnStop = null } = {}) {
    const root = requireAgent(agentId);
    const stoppedIds = [];
    const ts = now();

    const visit = (nodeId) => {
      const node = agents.get(nodeId);
      if (!node) return;
      for (const childId of node.children) {
        visit(childId);
      }
      if (ACTIVE_STATUSES.has(node.status)) {
        node.status = 'cancelled';
        node.stoppedBy = stoppedBy;
        node.stopReason = reason;
        node.updatedAt = ts;
        node.completedAt = ts;
        releaseDedupe(node);
        stoppedIds.push(node.id);
        const cb = typeof localOnStop === 'function' ? localOnStop : onStop;
        if (typeof cb === 'function') {
          try {
            cb(cloneAgent(node), { reason, stoppedBy });
          } catch {
            // Best-effort cancellation callback.
          }
        }
      }
    };

    visit(root.id);
    return { stoppedIds, count: stoppedIds.length, rootId: root.id };
  }

  /**
   * Records a bounded context checkpoint for an agent (and optionally persists
   * via `src/app/recovery.mjs` when `db`, `batchId`, and `taskId` are supplied).
   */
  function checkpointAgent(
    agentId,
    {
      summary = '',
      history = [],
      actions = [],
      checks = [],
      gitState = {},
      reason = 'checkpoint',
      batchId = null,
      taskId = null,
      limits: cpLimits = historyLimits,
    } = {},
  ) {
    const agent = requireAgent(agentId);
    const bounded = boundHistory(history, cpLimits);
    const ts = now();
    const entry = {
      id: `cp_${randomUUID().slice(0, 12)}`,
      agentId: agent.id,
      reason,
      summary: String(summary ?? ''),
      history: bounded.entries,
      historyTruncated: bounded.truncated,
      historyDroppedCount: bounded.droppedCount,
      historyTotalChars: bounded.totalChars,
      actionsCount: Array.isArray(actions) ? actions.length : 0,
      checksCount: Array.isArray(checks) ? checks.length : 0,
      persistedCheckpointId: null,
      createdAt: ts,
    };

    if (db && batchId != null && taskId != null) {
      const saved = checkpointTask(db, {
        batchId,
        taskId,
        sessionId: agent.sessionId,
        reason,
        summary,
        history: bounded.entries,
        actions,
        checks,
        gitState,
        route: { engine: agent.engine, model: agent.model },
      });
      entry.persistedCheckpointId = saved.checkpoint?.id ?? null;
    }

    agent.checkpoints.push(entry);
    agent.updatedAt = ts;
    return { ...entry, history: [...entry.history] };
  }

  /**
   * Schedules an effort/model change to be applied strictly at the next safe turn boundary.
   */
  function scheduleNextTurnEffort(agentId, { effort = undefined, model = undefined, reason = '' } = {}) {
    const agent = requireAgent(agentId);
    const ts = now();
    agent.pendingNextTurn = {
      effort: effort !== undefined ? effort : agent.effort,
      model: model !== undefined ? model : agent.model,
      reason: String(reason ?? ''),
      scheduledAt: ts,
    };
    agent.updatedAt = ts;
    return { ...agent.pendingNextTurn };
  }

  /**
   * Consumes any queued next-turn effort/model change and records a requested-vs-effective receipt.
   */
  function consumeNextTurnEffort(
    agentId,
    {
      effectiveEffort = undefined,
      effectiveModel = undefined,
      applied = true,
      warnings = [],
      boundary = 'next_turn',
    } = {},
  ) {
    const agent = requireAgent(agentId);
    const pending = agent.pendingNextTurn;
    const requested = {
      effort: pending ? pending.effort : agent.effort,
      model: pending ? pending.model : agent.model,
      reason: pending ? pending.reason : '',
    };
    const effective = {
      effort: effectiveEffort !== undefined ? effectiveEffort : requested.effort,
      model: effectiveModel !== undefined ? effectiveModel : requested.model,
    };
    const changed = Boolean(
      pending && (pending.effort !== agent.effort || pending.model !== agent.model),
    );
    const receipt = {
      id: `rcp_${randomUUID().slice(0, 12)}`,
      agentId: agent.id,
      boundary,
      requested,
      effective,
      applied: Boolean(applied),
      changed,
      warnings: Array.isArray(warnings) ? [...warnings] : [],
      recordedAt: now(),
    };
    if (applied) {
      agent.effort = effective.effort ?? agent.effort;
      agent.model = effective.model ?? agent.model;
    }
    agent.pendingNextTurn = null;
    agent.effortReceipts.push(receipt);
    agent.updatedAt = receipt.recordedAt;
    return cloneReceipt(receipt);
  }

  function getAgent(agentId) {
    const agent = agents.get(agentId);
    return agent ? cloneAgent(agent) : null;
  }

  function listAgents({ rootId = null, parentId = undefined, status = null, role = null } = {}) {
    const out = [];
    for (const agent of agents.values()) {
      if (rootId && agent.rootId !== rootId) continue;
      if (parentId !== undefined && agent.parentId !== parentId) continue;
      if (status && agent.status !== status) continue;
      if (role && agent.role !== role) continue;
      out.push(cloneAgent(agent));
    }
    return out;
  }

  function buildTreeNode(agentId) {
    const agent = agents.get(agentId);
    if (!agent) return null;
    return {
      ...cloneAgent(agent),
      children: agent.children.map((cid) => buildTreeNode(cid)).filter(Boolean),
    };
  }

  function getTree(rootId = null) {
    if (rootId) {
      const node = buildTreeNode(rootId);
      return node ? [node] : [];
    }
    const roots = [];
    for (const agent of agents.values()) {
      if (!agent.parentId) roots.push(buildTreeNode(agent.id));
    }
    return roots.filter(Boolean);
  }

  function getMetrics() {
    const global = sumGlobalUsage();
    return {
      totalAgents: agents.size,
      activeAgents: countActive(),
      limits: { ...effectiveLimits },
      usage: global,
    };
  }

  return {
    registerAgent,
    recordUsage,
    completeAgent,
    failAgent,
    stopAgent,
    checkpointAgent,
    scheduleNextTurnEffort,
    consumeNextTurnEffort,
    getAgent,
    listAgents,
    getTree,
    getMetrics,
    limits: { ...effectiveLimits },
  };
}
