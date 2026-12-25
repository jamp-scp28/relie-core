/**
 * HTTP routes and data loader for workspace configuration (links, projects, notes,
 * reminders, settings, loops, playbook, memories, read-only batch plans, and jobs).
 *
 * Delegates configuration changes
 * to `src/app/config-actions.mjs` and `src/infra/db/*`.
 */
import { listBatchPlans } from '../../src/app/batch-draft.mjs';
import { redistill, runAutoDistill } from '../../src/app/brain.mjs';

/**
 * Goals worth re-learning from: the ones with recent sessions, newest first, with how many
 * correction cases they already have. Fail-open (empty) on minimal DBs.
 */
function listBrainGoalOptions(db, limit = 15) {
  try {
    return db
      .prepare(
        `SELECT g.id, g.title,
                (SELECT COUNT(*) FROM brain_cases c WHERE c.goal_id = g.id AND c.status != 'dismissed') AS cases,
                MAX(s.updated_at) AS lastActivity
           FROM goals g JOIN sessions s ON s.goal_id = g.id
          GROUP BY g.id
          ORDER BY lastActivity DESC
          LIMIT ?1`,
      )
      .all(limit)
      .map((r) => ({ id: Number(r.id), title: String(r.title ?? ''), cases: Number(r.cases ?? 0) }));
  } catch {
    return [];
  }
}
import {
  addBrainItem,
  approveBrainItem,
  deleteBrainCase,
  deleteBrainItem,
  ensureBrainSchema,
  exportBrain,
  getBrainEffectivenessMetrics,
  getBrainItem,
  getTurnMetricsSummary,
  importBrain,
  listBrainCases,
  listBrainItems,
  retireBrainItem,
  updateBrainCaseStatus,
  updateBrainItem,
} from '../../src/infra/db/brain.mjs';
import { getJob, listJobs } from '../../src/infra/db/jobs.mjs';
import { ensureLoopsSchema, listLoopTemplates } from '../../src/infra/db/loops.mjs';
import { ensureMemoriesSchema } from '../../src/infra/db/memories.mjs';
import { listNotes } from '../../src/infra/db/notes.mjs';
import {
  ensurePlaybookSchema,
  listEntries,
  migratePostmortemsToPlaybook,
} from '../../src/infra/db/playbook.mjs';
import { listProjectMeta } from '../../src/infra/db/projects.mjs';
import { listTasks, updateTask } from '../../src/infra/db/tasks.mjs';
import { buildSettingsItems } from '../../src/infra/settings.mjs';
import { deleteItem, retireItem, saveItem } from '../../src/app/config-actions.mjs';

export const CONFIG_SECTIONS = Object.freeze([
  'links',
  'projects',
  'notes',
  'reminders',
  'settings',
  'loops',
  'playbook',
  'brain',
  'memories',
  'plans',
  'jobs',
]);

const VALID_SECTIONS = new Set(CONFIG_SECTIONS);
const NUMERIC_ID_SECTIONS = new Set([
  'notes',
  'reminders',
  'loops',
  'playbook',
  'brain',
  'memories',
  'jobs',
]);

const SINGULAR_NAMES = Object.freeze({
  links: 'link',
  projects: 'project',
  notes: 'note',
  reminders: 'reminder',
  settings: 'setting',
  loops: 'loop',
  playbook: 'playbook',
  brain: 'brain item',
  memories: 'memory',
  plans: 'plan',
  jobs: 'job',
});

const PLAYBOOK_RETIRE_RE = /^\/api\/config\/playbook\/([^/]+)\/retire$/;
const REMINDER_TOGGLE_RE = /^\/api\/config\/reminders\/([^/]+)\/toggle$/;
const BRAIN_ITEM_APPROVE_RE = /^\/api\/config\/brain\/items\/([^/]+)\/approve$/;
const BRAIN_ITEM_RETIRE_RE = /^\/api\/config\/brain\/items\/([^/]+)\/retire$/;
const BRAIN_ITEM_DELETE_RE = /^\/api\/config\/brain\/items\/([^/]+)$/;
const BRAIN_CASE_DISMISS_RE = /^\/api\/config\/brain\/cases\/([^/]+)\/dismiss$/;
const BRAIN_CASE_DELETE_RE = /^\/api\/config\/brain\/cases\/([^/]+)$/;
const SECTION_RE = /^\/api\/config\/([^/]+)$/;
const ITEM_RE = /^\/api\/config\/([^/]+)\/([^/]+)$/;

function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
  return true;
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw httpError(400, 'Invalid URI encoding');
  }
}

function parsePositiveInt(raw, label) {
  const str = String(raw ?? '').trim();
  if (!/^\d+$/.test(str)) {
    throw httpError(400, `Invalid ${label} id: ${raw}`);
  }
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw httpError(400, `Invalid ${label} id: ${raw}`);
  }
  return num;
}

function normalizeBodyObject(body) {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Request body must be a JSON object');
  }
  return body;
}

function formatReminder(task) {
  return {
    ...task,
    schedule: [task.due, task.dueTime].filter(Boolean).join(' '),
    enabled: !task.doneAt,
  };
}

function loadLinks(db) {
  if (!db) return [];
  const linkRows = safe(
    () => db.prepare('SELECT name, path FROM links ORDER BY name COLLATE NOCASE').all(),
    [],
  );
  const itemRows = safe(
    () => db.prepare("SELECT ref, project FROM project_items WHERE kind = 'link'").all(),
    [],
  );
  const linkProjects = new Map(itemRows.map((r) => [String(r.ref).toLowerCase(), r.project]));
  return linkRows.map((r) => {
    const project = linkProjects.get(String(r.name).toLowerCase()) ?? null;
    return { name: r.name, path: r.path, project, mapped: Boolean(project) };
  });
}

function loadAllMemories(db) {
  if (!db) return [];
  const queryWithRepo = () =>
    db
      .prepare(
        'SELECT id, key, content, kind, project, repo, source_session, created_at, updated_at FROM memories ORDER BY updated_at DESC, id DESC',
      )
      .all()
      .map((row) => ({
        id: Number(row.id),
        key: row.key,
        content: row.content,
        kind: row.kind,
        project: row.project ?? null,
        repo: row.repo ?? null,
        sourceSession: row.source_session ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));

  return safe(
    () => {
      ensureMemoriesSchema(db);
      return queryWithRepo();
    },
    safe(
      queryWithRepo,
      safe(
        () =>
          db
            .prepare(
              'SELECT id, key, content, kind, project, source_session, created_at, updated_at FROM memories ORDER BY updated_at DESC, id DESC',
            )
            .all()
            .map((row) => ({
              id: Number(row.id),
              key: row.key,
              content: row.content,
              kind: row.kind,
              project: row.project ?? null,
              repo: null,
              sourceSession: row.source_session ?? null,
              createdAt: row.created_at,
              updatedAt: row.updated_at,
            })),
        [],
      ),
    ),
  );
}

/**
 * Loads all config sections from SQLite and workspace settings.
 *
 * @param {import('node:sqlite').DatabaseSync | null | undefined} db
 * @param {string | null | undefined} workspace
 */
export function loadConfigData(db, workspace) {
  const links = loadLinks(db);
  const projects = db ? safe(() => listProjectMeta(db), []) : [];
  const notes = db ? safe(() => listNotes(db), []) : [];
  const tasks = db
    ? safe(() => listTasks(db, { includeArchived: false, includeDone: true }), [])
    : [];
  const reminders = tasks.map(formatReminder);
  const settings = safe(() => buildSettingsItems(workspace), []);
  const loops = db
    ? safe(
        () => {
          ensureLoopsSchema(db);
          return listLoopTemplates(db);
        },
        safe(() => listLoopTemplates(db), []),
      )
    : [];
  const playbook = db
    ? safe(
        () => {
          ensurePlaybookSchema(db);
          migratePostmortemsToPlaybook(db);
          return listEntries(db);
        },
        safe(() => listEntries(db), []),
      )
    : [];
  const brain = db
    ? safe(
        () => {
          ensureBrainSchema(db);
          return listBrainItems(db, { includeRetired: true, limit: 200 });
        },
        [],
      )
    : [];
  const memories = loadAllMemories(db);
  const plans = db ? safe(() => listBatchPlans(db), []) : [];
  const jobs = db ? safe(() => listJobs(db), []) : [];

  return { links, projects, notes, reminders, settings, loops, playbook, brain, memories, plans, jobs };
}

function findLink(db, name) {
  const target = String(name ?? '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();
  return loadLinks(db).find((item) => String(item.name).toLowerCase() === target) ?? null;
}

function findProject(db, name) {
  const target = String(name ?? '').trim().toLowerCase();
  return listProjectMeta(db).find((item) => String(item.name).toLowerCase() === target) ?? null;
}

function findReminder(db, id) {
  const task = listTasks(db, { includeArchived: true, includeDone: true }).find((t) => t.id === id);
  return task ? formatReminder(task) : null;
}

function findMemory(db, id) {
  ensureMemoriesSchema(db);
  const row = db
    .prepare(
      'SELECT id, key, content, kind, project, repo, source_session, created_at, updated_at FROM memories WHERE id = ?1',
    )
    .get(Number(id));
  if (!row) return null;
  return {
    id: Number(row.id),
    key: row.key,
    content: row.content,
    kind: row.kind,
    project: row.project ?? null,
    repo: row.repo ?? null,
    sourceSession: row.source_session ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function findSetting(workspace, key) {
  return buildSettingsItems(workspace).find((item) => item.key === key) ?? null;
}

function classifyErrorStatus(err) {
  if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600) {
    return err.status;
  }
  if (err instanceof URIError) return 400;
  const msg = String(err?.message ?? err ?? '');
  if (/read-only|edit-only/i.test(msg)) return 405;
  if (/not found|Unknown config section|Unknown setting key/i.test(msg)) return 404;
  if (/already exists|still attached|UNIQUE constraint failed|FOREIGN KEY constraint failed/i.test(msg)) {
    return 409;
  }
  if (/Database is required/i.test(msg)) return 503;
  if (
    /cannot be empty|is required|needs some text|Invalid |must be |Missing value|Workspace path is required|not allowed here/i.test(
      msg,
    )
  ) {
    return 400;
  }
  return 500;
}

function assertValidSection(section) {
  if (!VALID_SECTIONS.has(section)) {
    throw httpError(404, `Unknown config section: ${section}`);
  }
}

function resolveSavedItem(section, result, { db, workspace, settingKey }) {
  switch (section) {
    case 'links': {
      const name = result?.data?.name;
      return (name ? findLink(db, name) : null) ?? result?.data ?? result;
    }
    case 'projects': {
      const name = result?.data?.newName ?? result?.data?.name;
      return (name ? findProject(db, name) : null) ?? result?.data ?? result;
    }
    case 'notes':
      return result?.data ?? result;
    case 'reminders': {
      const id = result?.id;
      return (id != null ? findReminder(db, Number(id)) : null) ?? result;
    }
    case 'settings':
      return findSetting(workspace, settingKey) ?? result?.data ?? result;
    default:
      return result;
  }
}

function resolveExistingForPatch(section, rawId, { db, workspace }) {
  if (section === 'plans') {
    throw httpError(405, 'Plans are read-only');
  }
  if (section === 'settings') {
    const setting = findSetting(workspace, rawId);
    if (!setting) {
      throw httpError(404, `Unknown setting key: ${rawId}`);
    }
    return setting;
  }
  if (section === 'links' || section === 'projects') {
    return { name: rawId };
  }

  const numId = parsePositiveInt(rawId, SINGULAR_NAMES[section] ?? section);
  if (!db) {
    throw httpError(503, 'Database is required');
  }
  if (section === 'reminders') {
    const existing = findReminder(db, numId);
    if (!existing) {
      throw httpError(404, `Reminder #${numId} not found`);
    }
    return existing;
  }
  if (section === 'memories') {
    const existing = findMemory(db, numId);
    if (!existing) {
      throw httpError(404, `Memory #${numId} not found`);
    }
    return existing;
  }
  if (section === 'jobs') {
    const existing = getJob(db, numId);
    if (!existing) {
      throw httpError(404, `Job #${numId} not found`);
    }
    return existing;
  }
  return { id: numId };
}

function resolveTargetForDelete(section, rawId) {
  if (section === 'settings') {
    throw httpError(405, 'Settings are edit-only and cannot be deleted');
  }
  if (section === 'plans') {
    throw httpError(405, 'Plans are read-only and cannot be deleted');
  }
  if (NUMERIC_ID_SECTIONS.has(section)) {
    const numId = parsePositiveInt(rawId, SINGULAR_NAMES[section] ?? section);
    return { target: { id: numId }, deletedId: numId };
  }
  return { target: { name: rawId }, deletedId: rawId };
}

/**
 * Creates a relie-web route handler for `/api/config*` endpoints.
 * Returns a handler `({ method, pathname, url, body, res }) => result | true | false`.
 *
 * @param {{ db?: import('node:sqlite').DatabaseSync | null, workspace?: string | null }} [opts]
 */
export function createConfigRoutes({ db, workspace, runModel = null } = {}) {
  const ctx = { db, workspace };

  return async ({ method, pathname, url, body, res } = {}) => {
    const path =
      pathname ??
      (typeof url === 'string' ? new URL(url, 'http://localhost').pathname : (url?.pathname ?? ''));
    if (path !== '/api/config' && !path.startsWith('/api/config/')) {
      return false;
    }

    const verb = String(method || 'GET').toUpperCase();

    try {
      // GET /api/config
      if (verb === 'GET' && path === '/api/config') {
        return loadConfigData(db, workspace);
      }

      const buildBrainOverview = () => {
        ensureBrainSchema(db);
        const items = listBrainItems(db, { includeRetired: true, limit: 200 });
        const cases = listBrainCases(db, { status: 'inbox', limit: 100 });
        const metrics = getTurnMetricsSummary(db, 100);
        const effectiveness = getBrainEffectivenessMetrics(db, 10);
        const stats = {
          approved: items.filter((i) => i.status === 'approved').length,
          inbox: items.filter((i) => i.status === 'inbox').length,
          retired: items.filter((i) => i.status === 'retired').length,
          pendingCases: cases.length,
          turns: metrics.turns ?? 0,
          avgTokensPerTurn: Math.round(metrics.avgTotalTokens ?? 0),
          avgBrainItemsPerTurn: Number((metrics.avgBrainItems ?? 0).toFixed(2)),
          correctionsPerSession: effectiveness.correctionsPerSession,
          totalSessions: effectiveness.totalSessions,
          itemStats: effectiveness.itemStats,
        };
        return { items, cases, stats, goals: listBrainGoalOptions(db) };
      };

      // GET /api/config/brain
      if (verb === 'GET' && path === '/api/config/brain') {
        if (!db) throw httpError(503, 'Database is required');
        return buildBrainOverview();
      }

      // POST /api/config/brain/distill
      if (verb === 'POST' && path === '/api/config/brain/distill') {
        if (!db) throw httpError(503, 'Database is required');
        ensureBrainSchema(db);
        const values = normalizeBodyObject(body);
        const engine = String(values.engine ?? 'claude').trim() || 'claude';
        const autoApprove = values.autoApprove === true;
        const limit = Number.isInteger(Number(values.limit)) && Number(values.limit) > 0
          ? Number(values.limit)
          : 20;
        const goalId = values.goalId == null || values.goalId === '' ? null : parsePositiveInt(String(values.goalId), 'goal');
        const opts = {
          engine,
          autoApprove,
          cwd: workspace || process.cwd(),
          ...(typeof runModel === 'function' ? { runModel } : {}),
        };
        // Same endpoint, optional scope: with a goal it re-learns that goal (rescan + reopen + dedup);
        // without one it distills the inbox as before.
        const result = goalId != null
          ? await redistill(db, { ...opts, goalId })
          : await runAutoDistill(db, { ...opts, limit });
        return { ok: true, result, ...buildBrainOverview() };
      }

      // POST /api/config/brain/export
      if (verb === 'POST' && path === '/api/config/brain/export') {
        if (!db) throw httpError(503, 'Database is required');
        const values = normalizeBodyObject(body);
        const rawScope =
          values.scope == null || values.scope === '' ? 'global' : String(values.scope).trim().toLowerCase();
        if (rawScope !== 'global' && rawScope !== 'all') {
          throw httpError(400, `Invalid export scope: ${values.scope}`);
        }
        const payload = exportBrain(db, { scope: rawScope });
        return { ok: true, payload, count: payload.entries.length };
      }

      // POST /api/config/brain/import
      if (verb === 'POST' && path === '/api/config/brain/import') {
        if (!db) throw httpError(503, 'Database is required');
        const values = normalizeBodyObject(body);
        if (values.payload == null) {
          throw httpError(400, 'Invalid brain export payload: payload is required');
        }
        const dryRun = values.dryRun === true;
        let result;
        try {
          result = importBrain(db, values.payload, { dryRun });
        } catch (err) {
          if (
            err instanceof SyntaxError ||
            /Invalid brain export payload|Unsupported brain export schemaVersion/i.test(String(err?.message ?? ''))
          ) {
            throw httpError(400, err.message);
          }
          throw err;
        }
        return dryRun ? { ok: true, ...result } : { ok: true, ...result, ...buildBrainOverview() };
      }

      // POST /api/config/brain/items/:id/approve
      let bm = BRAIN_ITEM_APPROVE_RE.exec(path);
      if (bm && verb === 'POST') {
        if (!db) throw httpError(503, 'Database is required');
        const numId = parsePositiveInt(decodeSegment(bm[1]), 'brain item');
        const values = normalizeBodyObject(body);
        const item = approveBrainItem(db, numId, { revive: Boolean(values.revive) });
        if (!item) throw httpError(404, `Brain item #${numId} not found`);
        return { ok: true, item };
      }

      // POST /api/config/brain/items/:id/retire
      bm = BRAIN_ITEM_RETIRE_RE.exec(path);
      if (bm && verb === 'POST') {
        if (!db) throw httpError(503, 'Database is required');
        const numId = parsePositiveInt(decodeSegment(bm[1]), 'brain item');
        const values = normalizeBodyObject(body);
        const item = retireBrainItem(db, numId, values.reason ?? null);
        if (!item) throw httpError(404, `Brain item #${numId} not found`);
        return { ok: true, item };
      }

      // DELETE /api/config/brain/items/:id
      bm = BRAIN_ITEM_DELETE_RE.exec(path);
      if (bm && verb === 'DELETE') {
        if (!db) throw httpError(503, 'Database is required');
        const numId = parsePositiveInt(decodeSegment(bm[1]), 'brain item');
        const deleted = deleteBrainItem(db, numId);
        if (!deleted) throw httpError(404, `Brain item #${numId} not found`);
        return { ok: true, id: numId };
      }

      // POST /api/config/brain/cases/:id/dismiss
      bm = BRAIN_CASE_DISMISS_RE.exec(path);
      if (bm && verb === 'POST') {
        if (!db) throw httpError(503, 'Database is required');
        const numId = parsePositiveInt(decodeSegment(bm[1]), 'brain case');
        const ok = updateBrainCaseStatus(db, numId, 'dismissed');
        if (!ok) throw httpError(404, `Brain case #${numId} not found`);
        return { ok: true, id: numId };
      }

      // DELETE /api/config/brain/cases/:id
      bm = BRAIN_CASE_DELETE_RE.exec(path);
      if (bm && verb === 'DELETE') {
        if (!db) throw httpError(503, 'Database is required');
        const numId = parsePositiveInt(decodeSegment(bm[1]), 'brain case');
        const deleted = deleteBrainCase(db, numId);
        if (!deleted) throw httpError(404, `Brain case #${numId} not found`);
        return { ok: true, id: numId };
      }

      // POST /api/config/playbook/:id/retire
      let m = PLAYBOOK_RETIRE_RE.exec(path);
      if (m && verb === 'POST') {
        const numId = parsePositiveInt(decodeSegment(m[1]), 'playbook');
        const values = normalizeBodyObject(body);
        const item = retireItem(ctx, 'playbook', { id: numId }, values);
        return { ok: true, item };
      }

      // POST /api/config/reminders/:id/toggle
      m = REMINDER_TOGGLE_RE.exec(path);
      if (m && verb === 'POST') {
        const numId = parsePositiveInt(decodeSegment(m[1]), 'reminder');
        if (!db) {
          throw httpError(503, 'Database is required');
        }
        const existing = findReminder(db, numId);
        if (!existing) {
          throw httpError(404, `Reminder #${numId} not found`);
        }
        const nextDone = existing.doneAt == null;
        const ok = updateTask(db, numId, { done: nextDone });
        if (!ok) {
          throw httpError(404, `Reminder #${numId} not found`);
        }
        const item = findReminder(db, numId);
        return { ok: true, item, done: nextDone, enabled: !nextDone };
      }

      // POST /api/config/:section
      m = SECTION_RE.exec(path);
      if (m && verb === 'POST') {
        const section = decodeSegment(m[1]);
        assertValidSection(section);
        const values = normalizeBodyObject(body);
        if (section === 'brain') {
          if (!db) throw httpError(503, 'Database is required');
          const item = addBrainItem(db, values);
          return { ok: true, item };
        }
        const result = saveItem(ctx, section, null, values);
        const item = resolveSavedItem(section, result, { db, workspace });
        return { ok: true, item };
      }

      // PATCH / DELETE /api/config/:section/:id
      m = ITEM_RE.exec(path);
      if (m && (verb === 'PATCH' || verb === 'DELETE')) {
        const section = decodeSegment(m[1]);
        const rawId = decodeSegment(m[2]);
        assertValidSection(section);

        if (section === 'brain') {
          if (!db) throw httpError(503, 'Database is required');
          const numId = parsePositiveInt(rawId, 'brain item');
          if (verb === 'PATCH') {
            const existing = getBrainItem(db, numId);
            if (!existing) throw httpError(404, `Brain item #${numId} not found`);
            const values = normalizeBodyObject(body);
            const item = updateBrainItem(db, numId, values);
            return { ok: true, item };
          }
          const deleted = deleteBrainItem(db, numId);
          if (!deleted) throw httpError(404, `Brain item #${numId} not found`);
          return { ok: true, id: numId };
        }

        if (verb === 'PATCH') {
          const values = normalizeBodyObject(body);
          const existing = resolveExistingForPatch(section, rawId, { db, workspace });
          const result = saveItem(ctx, section, existing, values);
          const item = resolveSavedItem(section, result, {
            db,
            workspace,
            settingKey: section === 'settings' ? existing.key : undefined,
          });
          return { ok: true, item };
        }

        const { target, deletedId } = resolveTargetForDelete(section, rawId);
        deleteItem(ctx, section, target);
        return { ok: true, id: deletedId };
      }

      return false;
    } catch (err) {
      const status = classifyErrorStatus(err);
      return sendJson(res, status, { error: err?.message ?? String(err) });
    }
  };
}
