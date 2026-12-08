/**
 * Pure session/batch execution tree builder and SQLite loader.
 * Combines `sessions.parent_id`, `batches.source_session_id`, and `batch_tasks.session_id`
 * into a unified `{ trunk, branches }` tree.
 */

import { SESSION_COLS, getSession, mapSession } from '../../src/infra/db/sessions.mjs';
import { getBatch } from '../../src/infra/db/batches.mjs';

const RUNNING_STATUSES = new Set(['running', 'working', 'queued', 'waiting']);
const DONE_STATUSES = new Set(['done', 'completed', 'finished', 'idle', 'closed', 'merged', 'pr_open']);
const FAILED_STATUSES = new Set(['failed', 'error', 'blocked', 'conflict']);
const PRUNED_STATUSES = new Set(['pruned', 'cancelled', 'canceled', 'skipped']);

/**
 * Normalizes a session or batch task status into `'running' | 'done' | 'failed' | 'pruned'`.
 */
function normalizeBranchStatus(rawStatus, batchStatus = null) {
  const s = String(rawStatus ?? '').trim().toLowerCase();
  if (PRUNED_STATUSES.has(s)) return 'pruned';
  if (FAILED_STATUSES.has(s)) return 'failed';
  if (DONE_STATUSES.has(s)) return 'done';
  if (s === 'queued' && String(batchStatus ?? '').trim().toLowerCase() === 'cancelled') {
    return 'pruned';
  }
  if (RUNNING_STATUSES.has(s)) return 'running';
  return 'running';
}

function sessionLabel(session) {
  return session.shortTitle || session.short_title || session.title || session.id;
}

function taskLabel(task) {
  return task.title || task.shortTitle || (task.id != null ? `Task #${task.id}` : 'Task');
}

function buildSessionNode(session, children) {
  const status = normalizeBranchStatus(session.status);
  const startedAt = session.startedAt ?? session.createdAt ?? session.created_at ?? null;
  const endedAt =
    status === 'running'
      ? null
      : (session.endedAt ?? session.updatedAt ?? session.updated_at ?? null);

  return {
    id: session.id,
    kind: 'session',
    sessionId: session.id,
    label: sessionLabel(session),
    status,
    startedAt,
    endedAt,
    returned: {
      summary: session.summary ?? session.last ?? null,
      branch: session.branch ?? session.branchName ?? null,
      engine: session.engine ?? null,
      model: session.model ?? null,
    },
    children,
  };
}

function buildTaskNode(task, batch, linkedSession, children) {
  const status = normalizeBranchStatus(task.status, batch?.status);
  const sessionId = task.sessionId ?? task.session_id ?? null;
  const startedAt =
    task.startedAt ??
    linkedSession?.createdAt ??
    linkedSession?.created_at ??
    task.createdAt ??
    task.created_at ??
    null;
  const endedAt =
    status === 'running'
      ? null
      : (task.endedAt ??
          linkedSession?.updatedAt ??
          linkedSession?.updated_at ??
          task.updatedAt ??
          task.updated_at ??
          null);
  const branchName = task.branchName ?? task.branch_name ?? task.branch ?? null;

  return {
    id: `task-${task.id}`,
    kind: 'task',
    sessionId,
    label: taskLabel(task),
    status,
    startedAt,
    endedAt,
    returned: {
      summary: task.summary ?? linkedSession?.last ?? task.error ?? null,
      branch: branchName ? String(branchName) : null,
      engine: task.engine ?? linkedSession?.engine ?? null,
      model: task.model ?? linkedSession?.model ?? null,
    },
    children,
  };
}

/**
 * Purely builds `{ trunk: { id, title, status }, branches: [...] }` from preloaded
 * `{ trunk, sessions, batches }` records. Returns `null` if `trunk` is missing.
 */
export function buildTree({ trunk, sessions = [], batches = [] } = {}) {
  if (!trunk) return null;

  const sessionById = new Map();
  const childrenByParentId = new Map();

  for (const s of sessions) {
    if (!s?.id) continue;
    sessionById.set(s.id, s);
    const parentId = s.parentId ?? s.parent_id ?? null;
    if (parentId) {
      let list = childrenByParentId.get(parentId);
      if (!list) {
        list = [];
        childrenByParentId.set(parentId, list);
      }
      list.push(s);
    }
  }
  if (!sessionById.has(trunk.id)) {
    sessionById.set(trunk.id, trunk);
  }

  const batchesBySourceId = new Map();
  const taskSessionIds = new Set();

  for (const b of batches) {
    if (!b) continue;
    const sourceId = b.sourceSessionId ?? b.source_session_id ?? null;
    if (sourceId) {
      let list = batchesBySourceId.get(sourceId);
      if (!list) {
        list = [];
        batchesBySourceId.set(sourceId, list);
      }
      list.push(b);
    }
    for (const t of b.tasks ?? []) {
      const sid = t?.sessionId ?? t?.session_id ?? null;
      if (sid) taskSessionIds.add(sid);
    }
  }

  function buildBranches(parentSessionId, visited) {
    const out = [];

    const childSessions = childrenByParentId.get(parentSessionId) ?? [];
    for (const child of childSessions) {
      if (taskSessionIds.has(child.id) || visited.has(child.id)) continue;
      visited.add(child.id);
      const grandChildren = buildBranches(child.id, visited);
      out.push(buildSessionNode(child, grandChildren));
    }

    const childBatches = batchesBySourceId.get(parentSessionId) ?? [];
    for (const batch of childBatches) {
      for (const task of batch.tasks ?? []) {
        const sid = task.sessionId ?? task.session_id ?? null;
        const linkedSession = sid ? sessionById.get(sid) ?? null : null;
        let grandChildren = [];
        if (sid && !visited.has(sid)) {
          visited.add(sid);
          grandChildren = buildBranches(sid, visited);
        }
        out.push(buildTaskNode(task, batch, linkedSession, grandChildren));
      }
    }

    return out;
  }

  const visited = new Set([trunk.id]);
  return {
    trunk: {
      id: trunk.id,
      title: sessionLabel(trunk),
      status: trunk.status ?? 'idle',
    },
    branches: buildBranches(trunk.id, visited),
  };
}

/**
 * Loads the trunk session and all descendant sessions/batches from SQLite,
 * then builds the execution tree. Returns `null` if `sessionId` does not exist.
 */
export function loadTree(db, sessionId) {
  if (!db || !sessionId) return null;
  const trunk = getSession(db, sessionId);
  if (!trunk) return null;

  const seenSessionIds = new Set([trunk.id]);
  const seenBatchIds = new Set();
  const sessions = [];
  const batches = [];
  const queue = [trunk.id];

  while (queue.length > 0) {
    const parentIds = queue.splice(0);
    const placeholders = parentIds.map(() => '?').join(', ');

    const childRows = db
      .prepare(
        `SELECT ${SESSION_COLS}
         FROM sessions s
         WHERE parent_id IN (${placeholders})
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...parentIds);

    for (const row of childRows) {
      const mapped = mapSession(row);
      if (!seenSessionIds.has(mapped.id)) {
        seenSessionIds.add(mapped.id);
        sessions.push(mapped);
        queue.push(mapped.id);
      }
    }

    const batchRows = db
      .prepare(
        `SELECT id
         FROM batches
         WHERE source_session_id IN (${placeholders})
         ORDER BY id ASC`,
      )
      .all(...parentIds);

    for (const { id: batchId } of batchRows) {
      if (seenBatchIds.has(batchId)) continue;
      seenBatchIds.add(batchId);
      const batch = getBatch(db, batchId);
      if (!batch) continue;

      const taskTimestamps = new Map(
        db
          .prepare('SELECT id, created_at, updated_at FROM batch_tasks WHERE batch_id = ?')
          .all(batchId)
          .map((r) => [r.id, r]),
      );

      for (const task of batch.tasks ?? []) {
        const ts = taskTimestamps.get(task.id);
        if (ts) {
          task.createdAt = ts.created_at;
          task.updatedAt = ts.updated_at;
        }
        if (task.sessionId && !seenSessionIds.has(task.sessionId)) {
          const taskSession = getSession(db, task.sessionId);
          if (taskSession) {
            seenSessionIds.add(taskSession.id);
            sessions.push(taskSession);
            queue.push(taskSession.id);
          }
        }
      }

      batches.push(batch);
    }
  }

  return buildTree({ trunk, sessions, batches });
}
