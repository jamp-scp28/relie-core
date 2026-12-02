/**
 * Priorities: tasks, imported deadlines, reminders.
 * Ported from relie/server/src/infra/db/tasks.rs.
 */

const TASK_COLUMNS =
  'id, title, due, priority, done_at, session_id, created_at, due_time, project, archived, goal_id';

/**
 * Map a raw SQLite task row to the camelCase API object.
 * @param {Record<string, unknown>} row
 */
function taskFromRow(row) {
  return {
    id: Number(row.id),
    title: row.title,
    due: row.due ?? null,
    priority: Number(row.priority),
    doneAt: row.done_at ?? null,
    sessionId: row.session_id ?? null,
    createdAt: row.created_at,
    dueTime: row.due_time ?? null,
    project: row.project ?? null,
    archived: Boolean(row.archived),
    goal: row.goal_id != null ? Number(row.goal_id) : null,
  };
}

/**
 * Check whether a project is archived (returns false if projects table is absent or project unknown).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string | null | undefined} project
 * @returns {boolean}
 */
function isProjectArchived(db, project) {
  if (!project) return false;
  try {
    const row = db
      .prepare('SELECT archived != 0 AS arch FROM projects WHERE name = ?1 COLLATE NOCASE')
      .get(project);
    return Boolean(row?.arch);
  } catch {
    return false;
  }
}

/**
 * Find or create the project's open `Loose` group when the `goals` table exists.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string | null} project
 * @param {string} now
 * @returns {number | null}
 */
function resolveLooseGroup(db, project, now) {
  try {
    const existing = db
      .prepare(
        `SELECT id FROM goals
         WHERE kind = 'group' AND title = 'Loose' COLLATE NOCASE
           AND (project IS ?1 OR project = ?1 COLLATE NOCASE)
           AND status NOT IN ('done', 'dropped')
         ORDER BY id LIMIT 1`,
      )
      .get(project);
    if (existing) return Number(existing.id);

    const info = db
      .prepare(
        "INSERT INTO goals (project, kind, title, status, created_at) VALUES (?1, 'group', 'Loose', 'open', ?2)",
      )
      .run(project, now);
    const id = Number(info.lastInsertRowid);
    try {
      db.prepare(
        "INSERT INTO goal_events (goal_id, at, kind, session_id, data) VALUES (?1, ?2, 'created', NULL, 'group: Loose')",
      ).run(id, now);
    } catch {
      // goal_events table may not exist in minimal schemas
    }
    return id;
  } catch {
    return null;
  }
}

/**
 * List tasks ordered by id.
 * When `includeArchived` is false, archived tasks are excluded.
 * When `includeDone` is false, completed tasks (`done_at IS NOT NULL`) are excluded.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ includeArchived?: boolean, includeDone?: boolean }} [options]
 */
export function listTasks(db, { includeArchived = false, includeDone = true } = {}) {
  const conditions = [];
  if (!includeArchived) conditions.push('archived = 0');
  if (!includeDone) conditions.push('done_at IS NULL');
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return db
    .prepare(`SELECT ${TASK_COLUMNS} FROM tasks ${whereClause} ORDER BY id`)
    .all()
    .map(taskFromRow);
}

/**
 * Add a task and return its new row id.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   title: string,
 *   due?: string | null,
 *   dueTime?: string | null,
 *   priority?: number,
 *   project?: string | null,
 *   now?: string,
 * }} input
 * @returns {number}
 */
export function addTask(
  db,
  {
    title,
    due = null,
    dueTime = null,
    priority = 2,
    project = null,
    now = new Date().toISOString(),
  },
) {
  const archived = isProjectArchived(db, project) ? 1 : 0;
  const goalId = resolveLooseGroup(db, project, now);
  const info = db
    .prepare(
      `INSERT INTO tasks (title, due, due_time, priority, project, archived, created_at, goal_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    )
    .run(title, due, dueTime, priority, project, archived, now, goalId);
  return Number(info.lastInsertRowid);
}

/**
 * Partial update from a JSON patch: title, due / dueTime (null clears), priority, done (bool),
 * sessionId, project, archived. Moving the date or time clears `reminded_at` to re-arm the reminder.
 * Returns false when the task does not exist.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {{
 *   title?: string,
 *   due?: string | null,
 *   dueTime?: string | null,
 *   priority?: number,
 *   done?: boolean,
 *   sessionId?: string | null,
 *   project?: string | null,
 *   archived?: boolean,
 * }} patch
 * @param {string} [now]
 * @returns {boolean}
 */
export function updateTask(db, id, patch, now = new Date().toISOString()) {
  const setCol = (col, value) => {
    db.prepare(`UPDATE tasks SET ${col} = ?2 WHERE id = ?1`).run(id, value);
  };

  if (typeof patch.title === 'string') {
    setCol('title', patch.title);
  }
  if (patch.due !== undefined) {
    setCol('due', patch.due ?? null);
  }
  if (patch.dueTime !== undefined) {
    setCol('due_time', patch.dueTime ?? null);
  }
  if (patch.due !== undefined || patch.dueTime !== undefined) {
    setCol('reminded_at', null);
  }
  if (typeof patch.priority === 'number') {
    setCol('priority', patch.priority);
  }
  if (typeof patch.done === 'boolean') {
    setCol('done_at', patch.done ? now : null);
  }
  if (patch.sessionId !== undefined) {
    const sid = patch.sessionId ?? null;
    setCol('session_id', sid);
    if (typeof sid === 'string') {
      try {
        const sess = db.prepare('SELECT project FROM sessions WHERE id = ?1').get(sid);
        if (sess?.project) {
          db.prepare(
            "UPDATE tasks SET project = ?2 WHERE id = ?1 AND (project IS NULL OR project = '')",
          ).run(id, sess.project);
        }
      } catch {
        // sessions table may not exist in standalone unit tests
      }
    }
  }
  if (patch.project !== undefined) {
    setCol('project', patch.project ?? null);
  }
  if (typeof patch.archived === 'boolean') {
    setCol('archived', patch.archived ? 1 : 0);
  }

  const row = db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE id = ?1').get(id);
  return Number(row?.count) === 1;
}

/**
 * Delete a task by id. Returns false when there is no such task.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @returns {boolean}
 */
export function deleteTask(db, id) {
  const info = db.prepare('DELETE FROM tasks WHERE id = ?1').run(id);
  return info.changes === 1;
}

/**
 * Pending tasks whose date+time has arrived and haven't been reminded yet; marks them reminded.
 * `nowLocal` is "YYYY-MM-DD HH:MM" in local time.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} nowLocal
 */
export function takeDueReminders(db, nowLocal) {
  const due = db
    .prepare(
      `SELECT ${TASK_COLUMNS} FROM tasks
       WHERE done_at IS NULL AND reminded_at IS NULL AND archived = 0
         AND due IS NOT NULL AND due_time IS NOT NULL
         AND due || ' ' || due_time <= ?1
       ORDER BY id`,
    )
    .all(nowLocal)
    .map(taskFromRow);

  const markReminded = db.prepare('UPDATE tasks SET reminded_at = ?2 WHERE id = ?1');
  for (const task of due) {
    markReminded.run(task.id, nowLocal);
  }
  return due;
}
