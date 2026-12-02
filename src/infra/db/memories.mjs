/**
 * Memories: persistent key/value knowledge scoped by repo, project, or global.
 */

const MEMORY_COLUMNS =
  'id, key, content, kind, project, repo, source_session, created_at, updated_at';

/**
 * Map a raw SQLite memory row to the camelCase API object.
 * @param {Record<string, unknown>} row
 */
function memoryFromRow(row) {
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

/**
 * Normalize an optional scope string (trim; empty/nullish becomes null).
 * @param {string | null | undefined} value
 * @returns {string | null}
 */
function normalizeOptional(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Validate and trim a required string field.
 * @param {string} value
 * @param {string} label
 * @returns {string}
 */
function requireNonEmpty(value, label) {
  if (typeof value !== 'string') {
    throw new Error(`Memory ${label} is required`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Memory ${label} is required`);
  }
  return trimmed;
}

/**
 * Ensure the `memories` table has the `repo` column and the scoped unique index
 * `(COALESCE(project, ''), COALESCE(repo, ''), key COLLATE NOCASE)`,
 * without modifying `PRAGMA user_version` (keeping `user_version = 1`).
 * Idempotent: safe to call repeatedly on fresh or existing databases.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureMemoriesSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL,
      content TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'memory',
      project TEXT,
      repo TEXT,
      source_session TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const columns = db.prepare('PRAGMA table_info(memories)').all();
  const hasRepo = columns.some((col) => col.name === 'repo');
  if (!hasRepo) {
    db.exec('ALTER TABLE memories ADD COLUMN repo TEXT');
  }

  const existingIndex = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'memories_scope_key'",
    )
    .get();

  if (existingIndex && !/COALESCE\s*\(\s*repo\s*,/i.test(existingIndex.sql ?? '')) {
    db.exec('DROP INDEX memories_scope_key');
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS memories_project_updated
      ON memories(project, updated_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS memories_scope_key
      ON memories(COALESCE(project, ''), COALESCE(repo, ''), key COLLATE NOCASE);
  `);
}

/**
 * Insert or update a memory keyed by `(project, repo, key COLLATE NOCASE)`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   key: string,
 *   content: string,
 *   kind?: string,
 *   project?: string | null,
 *   repo?: string | null,
 *   sourceSession?: string | null,
 *   now?: string,
 * }} input
 */
export function upsertMemory(
  db,
  {
    key,
    content,
    kind = 'memory',
    project = null,
    repo = null,
    sourceSession = null,
    now = new Date().toISOString(),
  },
) {
  const cleanKey = requireNonEmpty(key, 'key');
  const cleanContent = requireNonEmpty(content, 'content');
  const cleanKind = normalizeOptional(kind) ?? 'memory';
  const cleanProject = normalizeOptional(project);
  const cleanRepo = normalizeOptional(repo);
  const cleanSession = normalizeOptional(sourceSession);

  const row = db
    .prepare(
      `INSERT INTO memories (key, content, kind, project, repo, source_session, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
       ON CONFLICT(COALESCE(project, ''), COALESCE(repo, ''), key COLLATE NOCASE)
       DO UPDATE SET
         key = excluded.key,
         content = excluded.content,
         kind = excluded.kind,
         source_session = COALESCE(excluded.source_session, memories.source_session),
         updated_at = excluded.updated_at
       RETURNING ${MEMORY_COLUMNS}`,
    )
    .get(cleanKey, cleanContent, cleanKind, cleanProject, cleanRepo, cleanSession, now);

  return memoryFromRow(row);
}

/**
 * Delete a memory by numeric `id` or by `{ key, project, repo }` scope.
 * Returns true if a row was deleted.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | { key: string, project?: string | null, repo?: string | null }} target
 * @returns {boolean}
 */
export function deleteMemory(db, target) {
  if (typeof target === 'number') {
    const info = db.prepare('DELETE FROM memories WHERE id = ?1').run(target);
    return info.changes === 1;
  }

  if (target && typeof target === 'object') {
    const cleanKey = requireNonEmpty(target.key, 'key');
    const cleanProject = normalizeOptional(target.project);
    const cleanRepo = normalizeOptional(target.repo);
    const info = db
      .prepare(
        `DELETE FROM memories
         WHERE COALESCE(project, '') = COALESCE(?1, '')
           AND COALESCE(repo, '') = COALESCE(?2, '')
           AND key = ?3 COLLATE NOCASE`,
      )
      .run(cleanProject, cleanRepo, cleanKey);
    return info.changes > 0;
  }

  throw new Error('deleteMemory requires a numeric id or a { key, project, repo } object');
}

/**
 * List memories visible to the given `{ project, repos }` context.
 * Ordering: repo matches first, then project matches, then global; newest updated first within each tier.
 * Memories belonging to other repos or other projects are excluded.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ project?: string | null, repos?: string[] }} [scope]
 */
export function listMemories(db, { project = null, repos = [] } = {}) {
  const cleanProject = normalizeOptional(project);
  const cleanRepos = Array.from(
    new Set(
      (Array.isArray(repos) ? repos : [repos])
        .map(normalizeOptional)
        .filter((r) => r !== null),
    ),
  );

  const params = [];
  let projectParam = null;
  if (cleanProject !== null) {
    params.push(cleanProject);
    projectParam = `?${params.length}`;
  }

  const repoPlaceholders = cleanRepos.map((repo) => {
    params.push(repo);
    return `?${params.length}`;
  });

  const projectMatchSql =
    projectParam !== null
      ? `(project IS NULL OR project = ${projectParam} COLLATE NOCASE)`
      : 'project IS NULL';

  const hasRepos = repoPlaceholders.length > 0;
  const repoMatchSql = hasRepos
    ? `(repo IN (${repoPlaceholders.join(', ')}) AND ${projectMatchSql})`
    : '0';

  const projectOnlySql =
    projectParam !== null
      ? `(repo IS NULL AND project = ${projectParam} COLLATE NOCASE)`
      : '0';

  const globalSql = '(repo IS NULL AND project IS NULL)';

  const sql = `
    SELECT ${MEMORY_COLUMNS},
      CASE
        WHEN ${repoMatchSql} THEN 0
        WHEN ${projectOnlySql} THEN 1
        ELSE 2
      END AS scope_rank
    FROM memories
    WHERE ${repoMatchSql}
       OR ${projectOnlySql}
       OR ${globalSql}
    ORDER BY scope_rank ASC, updated_at DESC, id DESC
  `;

  return db
    .prepare(sql)
    .all(...params)
    .map(memoryFromRow);
}

/**
 * Format a list of memories into a prompt-ready block bounded by `maxChars`.
 * @param {Array<{ key: string, content: string, kind?: string, project?: string | null, repo?: string | null }>} memories
 * @param {number} [maxChars=2400]
 * @returns {string}
 */
export function formatMemoriesBlock(memories, maxChars = 2400) {
  if (!Array.isArray(memories) || memories.length === 0 || maxChars <= 0) {
    return '';
  }

  const header = '## Memories';
  if (maxChars <= header.length) {
    return '';
  }

  const lines = [header];
  let totalLength = header.length;

  for (const memory of memories) {
    const scope = memory.repo
      ? `repo:${memory.repo}`
      : memory.project
        ? `project:${memory.project}`
        : 'global';
    const kindTag = memory.kind && memory.kind !== 'memory' ? ` [${memory.kind}]` : '';
    const line = `- (${scope})${kindTag} ${memory.key}: ${String(memory.content).trim()}`;

    const additionLength = 1 + line.length; // '\n' + line
    if (totalLength + additionLength <= maxChars) {
      lines.push(line);
      totalLength += additionLength;
    } else {
      if (lines.length === 1) {
        const available = maxChars - totalLength - 1;
        if (available > 3) {
          lines.push(`${line.slice(0, available - 3)}...`);
        } else {
          return '';
        }
      }
      break;
    }
  }

  return lines.length > 1 ? lines.join('\n') : '';
}
