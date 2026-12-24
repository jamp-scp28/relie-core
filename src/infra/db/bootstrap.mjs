import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dbPath } from '../../domain/paths.mjs';
import { openDb, SchemaTooNewError } from './mod.mjs';
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.mjs';

const TABLE_DECL_RE =
  /CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/gi;

let cachedExpectedSchema = null;

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function getExpectedSchema() {
  if (cachedExpectedSchema) return cachedExpectedSchema;
  const expected = new Map();
  const ref = new DatabaseSync(':memory:');
  try {
    ref.exec(SCHEMA_SQL);
    for (const match of SCHEMA_SQL.matchAll(TABLE_DECL_RE)) {
      const tableName = match[1] ?? match[2];
      const cols = ref.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all();
      expected.set(
        tableName,
        cols.map((col) => col.name),
      );
    }
  } finally {
    ref.close();
  }
  cachedExpectedSchema = expected;
  return expected;
}

function isCorruptSqliteError(err) {
  if (!err) return false;
  if (err.errcode === 26 || err.errcode === 11) return true;
  const msg = String(err.message ?? '');
  return /file is not a database|database disk image is malformed|not a database/i.test(msg);
}

function readDbState(db) {
  const versionRow = db.prepare('PRAGMA user_version').get();
  const userVersion = versionRow?.user_version ?? 0;
  const objects = db
    .prepare("SELECT name, type FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
    .all();
  return { userVersion, objects };
}

/**
 * Thrown when an existing `relie.db` file is corrupt, unversioned with foreign tables,
 * or missing required Relie Desktop tables/columns.
 */
export class IncompatibleSchemaError extends Error {
  constructor(
    message,
    { dbPath: file = null, userVersion = null, missingTables = [], missingColumns = [], cause } = {},
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'IncompatibleSchemaError';
    this.dbPath = file;
    this.userVersion = userVersion;
    this.missingTables = missingTables;
    this.missingColumns = missingColumns;
  }
}

/**
 * Validates that an already-open SQLite database matches the Desktop v1 layout.
 * Extra tables and extra columns (such as `relie-core` extensions) are permitted.
 */
export function validateWorkspaceSchema(db, file = null) {
  const { userVersion, objects } = readDbState(db);

  if (userVersion > SCHEMA_VERSION) {
    throw new SchemaTooNewError(userVersion, SCHEMA_VERSION);
  }
  if (userVersion !== SCHEMA_VERSION) {
    throw new IncompatibleSchemaError(
      `Incompatible Relie database schema version ${userVersion} (expected ${SCHEMA_VERSION})`,
      { dbPath: file, userVersion },
    );
  }

  const tablesByLower = new Map();
  for (const obj of objects) {
    if (obj.type === 'table') {
      tablesByLower.set(obj.name.toLowerCase(), obj.name);
    }
  }

  const expected = getExpectedSchema();
  const missingTables = [];
  const missingColumns = [];

  for (const [tableName, requiredCols] of expected) {
    const actualTableName = tablesByLower.get(tableName.toLowerCase());
    if (!actualTableName) {
      missingTables.push(tableName);
      continue;
    }
    const existingCols = new Set(
      db
        .prepare(`PRAGMA table_info(${quoteIdent(actualTableName)})`)
        .all()
        .map((c) => c.name.toLowerCase()),
    );
    for (const col of requiredCols) {
      if (!existingCols.has(col.toLowerCase())) {
        missingColumns.push(`${tableName}.${col}`);
      }
    }
  }

  if (missingTables.length > 0 || missingColumns.length > 0) {
    const parts = [];
    if (missingTables.length > 0) {
      parts.push(`missing tables: ${missingTables.join(', ')}`);
    }
    if (missingColumns.length > 0) {
      parts.push(`missing columns: ${missingColumns.join(', ')}`);
    }
    throw new IncompatibleSchemaError(
      `Incompatible Relie database schema (${parts.join('; ')})`,
      { dbPath: file, userVersion, missingTables, missingColumns },
    );
  }
}

/**
 * Ensures `<workspace>/relie.db` exists and matches the Desktop-compatible schema.
 * - New or empty (`user_version = 0` with no objects) databases are initialized transactionally.
 * - Existing databases are validated without overwriting data; incompatible schemas are rejected.
 */
export function initializeWorkspace(workspacePath, options = {}) {
  const rawPath =
    typeof workspacePath === 'string'
      ? workspacePath
      : workspacePath && typeof workspacePath === 'object'
        ? workspacePath.workspace
        : null;
  const opts =
    typeof workspacePath === 'string'
      ? (options ?? {})
      : workspacePath && typeof workspacePath === 'object'
        ? workspacePath
        : (options ?? {});

  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('Workspace path is required');
  }

  const workspace = resolve(rawPath.trim());
  if (existsSync(workspace) && !statSync(workspace).isDirectory()) {
    throw new Error(`Workspace path exists and is not a directory: ${workspace}`);
  }

  const file = dbPath(workspace);
  if (existsSync(file) && statSync(file).isDirectory()) {
    throw new Error(`Database path exists and is a directory: ${file}`);
  }

  const existedBefore = existsSync(file);
  if (!existsSync(workspace)) {
    mkdirSync(workspace, { recursive: true });
  }

  let db;
  try {
    db = openDb(file, { readonly: false });
  } catch (err) {
    if (err instanceof SchemaTooNewError) {
      throw err;
    }
    if (isCorruptSqliteError(err)) {
      throw new IncompatibleSchemaError(
        `Incompatible or corrupt SQLite database at "${file}": ${err.message}`,
        { dbPath: file, cause: err },
      );
    }
    throw err;
  }

  let initializedOk = false;
  try {
    let state;
    try {
      state = readDbState(db);
    } catch (err) {
      if (isCorruptSqliteError(err)) {
        throw new IncompatibleSchemaError(
          `Incompatible or corrupt SQLite database at "${file}": ${err.message}`,
          { dbPath: file, cause: err },
        );
      }
      throw err;
    }

    let created = false;
    if (state.userVersion === 0 && state.objects.length === 0) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const locked = readDbState(db);
        if (locked.userVersion === 0 && locked.objects.length === 0) {
          db.exec(SCHEMA_SQL);
          db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
          if (typeof opts.onBeforeCommit === 'function') {
            opts.onBeforeCommit(db);
          }
          db.exec('COMMIT');
          created = true;
        } else {
          db.exec('ROLLBACK');
          validateWorkspaceSchema(db, file);
        }
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure if transaction is already inactive.
        }
        throw err;
      }
    } else {
      validateWorkspaceSchema(db, file);
    }

    initializedOk = true;
    return {
      workspace,
      dbPath: file,
      schemaVersion: SCHEMA_VERSION,
      created,
    };
  } finally {
    db.close();
    if (!initializedOk && !existedBefore) {
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        try {
          rmSync(`${file}${suffix}`, { force: true });
        } catch {
          // Ignore cleanup errors.
        }
      }
    }
  }
}
