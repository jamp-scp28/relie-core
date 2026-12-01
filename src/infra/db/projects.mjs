import { SESSION_COLS, mapSession } from './sessions.mjs';

/**
 * Projects, metadata, activity, and project items. Ported from relie/server/src/infra/db/sessions.rs.
 */

function parseTools(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Lists all active (non-deleted) project names across sessions, project_items, and projects. */
export function listProjects(db) {
  return db
    .prepare(
      `SELECT name FROM (
         SELECT project AS name FROM sessions WHERE project IS NOT NULL AND project != ''
         UNION SELECT project AS name FROM project_items
         UNION SELECT name FROM projects WHERE deleted = 0
       )
       WHERE name COLLATE NOCASE NOT IN (SELECT name FROM projects WHERE deleted != 0)
       ORDER BY 1`
    )
    .all()
    .map((r) => r.name);
}

/** Lists metadata for all non-deleted projects. */
export function listProjectMeta(db) {
  return db
    .prepare(
      'SELECT name, category, archived != 0 AS archived, tools, updated_at FROM projects WHERE deleted = 0 ORDER BY name COLLATE NOCASE'
    )
    .all()
    .map((r) => ({
      name: r.name,
      category: r.category,
      archived: Boolean(r.archived),
      tools: parseTools(r.tools),
      updatedAt: r.updated_at ?? '',
    }));
}

/** Returns a map of lowercase project name -> latest ISO-8601 activity timestamp. */
export function projectActivity(db) {
  const out = {};
  const sessionRows = db
    .prepare(
      "SELECT lower(project) AS proj, MAX(updated_at) AS ts FROM sessions WHERE project IS NOT NULL AND project != '' GROUP BY lower(project)"
    )
    .all();
  for (const { proj, ts } of sessionRows) {
    if (ts) out[proj] = ts;
  }

  const metaRows = db
    .prepare("SELECT lower(name) AS proj, updated_at AS ts FROM projects WHERE updated_at IS NOT NULL AND updated_at != ''")
    .all();
  for (const { proj, ts } of metaRows) {
    if (!out[proj] || ts > out[proj]) {
      out[proj] = ts;
    }
  }
  return out;
}

/**
 * Groups active projects by category with their open (or all, if `includeClosed`) sessions.
 * Returns [{ category, projects: [{ name, archived, sessions }] }].
 * Empty category shows as 'Uncategorized'.
 */
export function projectTree(db, { includeClosed = false } = {}) {
  const names = listProjects(db);
  const metaList = listProjectMeta(db);
  const metaByKey = new Map(metaList.map((m) => [m.name.toLowerCase(), m]));

  // Deduplicate project names case-insensitively, preferring canonical casing from projects table.
  const canonicalByKey = new Map();
  for (const name of names) {
    const key = name.toLowerCase();
    if (!canonicalByKey.has(key)) {
      canonicalByKey.set(key, metaByKey.get(key)?.name ?? name);
    }
  }

  const statusFilter = includeClosed ? '' : "status != 'closed' AND ";
  const openSessions = db
    .prepare(
      `SELECT ${SESSION_COLS} FROM sessions s
       WHERE ${statusFilter}project IS NOT NULL AND project != ''
       ORDER BY updated_at DESC, created_at DESC`
    )
    .all()
    .map(mapSession);

  const sessionsByKey = new Map();
  for (const s of openSessions) {
    const key = s.project.toLowerCase();
    if (!sessionsByKey.has(key)) sessionsByKey.set(key, []);
    sessionsByKey.get(key).push(s);
  }

  const byCategory = new Map();
  for (const [key, name] of canonicalByKey) {
    const meta = metaByKey.get(key);
    const category = meta?.category?.trim() ? meta.category.trim() : 'Uncategorized';
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category).push({
      name,
      archived: Boolean(meta?.archived),
      sessions: sessionsByKey.get(key) ?? [],
    });
  }

  const categories = [...byCategory.keys()].sort((a, b) => {
    if (a === 'Uncategorized') return 1;
    if (b === 'Uncategorized') return -1;
    return a.localeCompare(b);
  });

  return categories.map((category) => ({
    category,
    projects: byCategory.get(category).sort((a, b) => a.name.localeCompare(b.name)),
  }));
}

/** Returns [{ kind, ref }] for everything filed under `project` (case-insensitive). */
export function projectItemsOf(db, project) {
  return db
    .prepare('SELECT kind, ref FROM project_items WHERE project = ?1 COLLATE NOCASE ORDER BY kind, ref')
    .all(project)
    .map((r) => ({ kind: r.kind, ref: r.ref }));
}

/** Files an item under `project`, or removes it when `project` is null/empty. */
export function tagProjectItem(db, { kind, ref, project }) {
  if (project != null && project !== '') {
    if (kind !== 'project') {
      db.prepare('DELETE FROM project_items WHERE kind = ?1 AND ref = ?2').run(kind, ref);
    }
    db.prepare('INSERT OR REPLACE INTO project_items (kind, ref, project) VALUES (?1, ?2, ?3)').run(
      kind,
      ref,
      project
    );
  } else {
    db.prepare('DELETE FROM project_items WHERE kind = ?1 AND ref = ?2').run(kind, ref);
  }
}

/** Sessions not filed under any project (newest first); the cockpit lists them under "General". */
export function unfiledSessions(db, { includeClosed = false } = {}) {
  const statusFilter = includeClosed ? '' : "status != 'closed' AND ";
  return db
    .prepare(
      `SELECT ${SESSION_COLS} FROM sessions s
       WHERE ${statusFilter}(project IS NULL OR project = '')
       ORDER BY updated_at DESC, created_at DESC`
    )
    .all()
    .map(mapSession);
}
