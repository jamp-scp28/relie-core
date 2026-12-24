import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createFixture, SCHEMA_SQL as FIXTURE_SQL, SCHEMA_VERSION as FIXTURE_VERSION } from './fixtures/schema.mjs';
import { dbPath, findWorkspace } from '../src/domain/paths.mjs';
import {
  IncompatibleSchemaError,
  initializeWorkspace,
  validateWorkspaceSchema,
} from '../src/infra/db/bootstrap.mjs';
import { openDb, SchemaTooNewError, SUPPORTED_SCHEMA } from '../src/infra/db/mod.mjs';
import { SCHEMA_SQL, SCHEMA_VERSION } from '../src/infra/db/schema.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { createSession, getSession } from '../src/infra/db/sessions.mjs';
import { ensureBrainSchema } from '../src/infra/db/brain.mjs';
import { ensureMemoriesSchema, upsertMemory, listMemories } from '../src/infra/db/memories.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'relie-workspace-bootstrap-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function listSchemaObjects(db) {
  return db
    .prepare(
      "SELECT name, type, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    )
    .all();
}

function snapshotTableInfo(db, tableNames) {
  const result = {};
  for (const name of tableNames) {
    const quoted = `"${name.replace(/"/g, '""')}"`;
    result[name] = db.prepare(`PRAGMA table_info(${quoted})`).all().map((col) => ({
      name: col.name,
      type: col.type,
      notnull: col.notnull,
      dflt_value: col.dflt_value,
      pk: col.pk,
    }));
  }
  return result;
}

describe('schema promotion', () => {
  it('re-exports identical SCHEMA_SQL and SCHEMA_VERSION from test/fixtures/schema.mjs', () => {
    assert.equal(SCHEMA_VERSION, SUPPORTED_SCHEMA);
    assert.equal(FIXTURE_VERSION, SCHEMA_VERSION);
    assert.equal(FIXTURE_SQL, SCHEMA_SQL);
  });
});

describe('initializeWorkspace', () => {
  it('creates a new workspace directory and Desktop-compatible relie.db with full schema parity', () => {
    withTempDir((dir) => {
      const ws = join(dir, 'nested', 'new-workspace');
      const result = initializeWorkspace(ws);

      assert.equal(result.workspace, ws);
      assert.equal(result.dbPath, dbPath(ws));
      assert.equal(result.schemaVersion, SCHEMA_VERSION);
      assert.equal(result.created, true);
      assert.equal(existsSync(result.dbPath), true);

      // findWorkspace discovers the initialized workspace from a nested directory.
      const subDir = join(ws, 'repo', 'src');
      mkdirSync(subDir, { recursive: true });
      assert.equal(findWorkspace({ env: {}, cwd: subDir }), ws);

      const fixture = createFixture();
      const db = openDb(result.dbPath, { readonly: false });
      try {
        assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
        assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
        assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);

        const fixtureObjects = listSchemaObjects(fixture);
        const actualObjects = listSchemaObjects(db);
        assert.deepEqual(actualObjects, fixtureObjects);

        const tableNames = fixtureObjects
          .filter((obj) => obj.type === 'table')
          .map((obj) => obj.name);
        assert.deepEqual(
          snapshotTableInfo(db, tableNames),
          snapshotTableInfo(fixture, tableNames),
        );

        // Verify the bootstrapped DB supports real Desktop + relie-core operations.
        const goalId = addGoal(db, { title: 'Bootstrap test goal', project: 'relie-core' });
        createSession(db, {
          id: 'sess-bootstrap-1',
          title: 'First session',
          engine: 'claude',
          project: 'relie-core',
          goalId,
        });
        ensureBrainSchema(db);
        ensureMemoriesSchema(db);
        upsertMemory(db, { key: 'stack', content: 'node:sqlite', project: 'relie-core' });

        assert.equal(getSession(db, 'sess-bootstrap-1')?.title, 'First session');
        assert.equal(listMemories(db, { project: 'relie-core' }).length, 1);
      } finally {
        db.close();
        fixture.close();
      }
    });
  });

  it('initializes inside an already-existing empty directory and an empty 0-byte relie.db', () => {
    withTempDir((dir) => {
      const ws = join(dir, 'existing-empty-dir');
      mkdirSync(ws, { recursive: true });
      writeFileSync(dbPath(ws), '');

      const result = initializeWorkspace(ws);
      assert.equal(result.created, true);

      const db = openDb(result.dbPath, { readonly: true });
      try {
        assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
        validateWorkspaceSchema(db, result.dbPath);
      } finally {
        db.close();
      }
    });
  });

  it('initializes transactionally and cleans up a newly created file when rolled back', () => {
    withTempDir((dir) => {
      const ws = join(dir, 'tx-rollback-new');
      let tablesInsideTx = 0;

      assert.throws(
        () =>
          initializeWorkspace(ws, {
            onBeforeCommit(db) {
              tablesInsideTx = db
                .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
                .get().n;
              throw new Error('simulated failure before commit');
            },
          }),
        /simulated failure before commit/,
      );

      assert.equal(tablesInsideTx, 1);
      assert.equal(existsSync(dbPath(ws)), false);
    });
  });

  it('rolls back cleanly without leaving partial tables when an empty file already existed', () => {
    withTempDir((dir) => {
      const ws = join(dir, 'tx-rollback-existing-empty');
      mkdirSync(ws, { recursive: true });
      const file = dbPath(ws);
      writeFileSync(file, '');

      assert.throws(
        () =>
          initializeWorkspace(ws, {
            onBeforeCommit() {
              throw new Error('abort commit');
            },
          }),
        /abort commit/,
      );

      assert.equal(existsSync(file), true);
      const db = openDb(file, { readonly: true });
      try {
        assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0);
        const objects = db
          .prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
          .all();
        assert.deepEqual(objects, []);
      } finally {
        db.close();
      }
    });
  });

  it('supports repeat initialization and preserves existing data and relie-core extensions', () => {
    withTempDir((dir) => {
      const ws = join(dir, 'repeat-ws');
      const first = initializeWorkspace(ws);
      assert.equal(first.created, true);

      const seedDb = openDb(first.dbPath, { readonly: false });
      let goalId;
      try {
        goalId = addGoal(seedDb, {
          title: 'Existing Goal',
          project: 'alpha',
          rules: 'keep existing data',
        });
        createSession(seedDb, {
          id: 'sess-keep-1',
          title: 'Keep Me',
          engine: 'codex',
          project: 'alpha',
          goalId,
          effort: 'high',
        });
        seedDb
          .prepare("INSERT INTO notes (text, created_at, updated_at) VALUES (?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')")
          .run('important workspace note');
        ensureBrainSchema(seedDb);
        seedDb
          .prepare(
            `INSERT INTO brain_items (kind, title, body, status, created_at, updated_at)
             VALUES ('rule', 'Keep brain item', 'Never overwrite', 'approved', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
          )
          .run();
      } finally {
        seedDb.close();
      }

      const second = initializeWorkspace(ws);
      const third = initializeWorkspace(ws);
      assert.equal(second.created, false);
      assert.equal(third.created, false);
      assert.equal(third.schemaVersion, SCHEMA_VERSION);

      const verifyDb = openDb(third.dbPath, { readonly: true });
      try {
        assert.equal(verifyDb.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
        const session = getSession(verifyDb, 'sess-keep-1');
        assert.equal(session?.title, 'Keep Me');
        assert.equal(session?.effort, 'high');
        assert.equal(session?.goalId, goalId);

        const goalRow = verifyDb.prepare('SELECT title, rules FROM goals WHERE id = ?').get(goalId);
        assert.equal(goalRow?.title, 'Existing Goal');
        assert.equal(goalRow?.rules, 'keep existing data');

        const noteRow = verifyDb.prepare('SELECT text FROM notes').get();
        assert.equal(noteRow?.text, 'important workspace note');

        const brainRow = verifyDb.prepare('SELECT title, body FROM brain_items').get();
        assert.equal(brainRow?.title, 'Keep brain item');
        assert.equal(brainRow?.body, 'Never overwrite');
      } finally {
        verifyDb.close();
      }
    });
  });

  it('rejects corrupt non-SQLite files without overwriting them', () => {
    withTempDir((dir) => {
      const ws = join(dir, 'corrupt-ws');
      mkdirSync(ws, { recursive: true });
      const file = dbPath(ws);
      const rawContent = 'this is definitely not a sqlite database';
      writeFileSync(file, rawContent, 'utf8');

      assert.throws(
        () => initializeWorkspace(ws),
        (err) => err instanceof IncompatibleSchemaError && err.name === 'IncompatibleSchemaError',
      );
      assert.equal(readFileSync(file, 'utf8'), rawContent);
    });
  });

  it('rejects databases with PRAGMA user_version newer than supported without modifying data', () => {
    withTempDir((dir) => {
      const ws = join(dir, 'too-new-ws');
      mkdirSync(ws, { recursive: true });
      const file = dbPath(ws);
      const seed = new DatabaseSync(file);
      try {
        seed.exec(SCHEMA_SQL);
        seed.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
        seed.exec("INSERT INTO notes (text, created_at, updated_at) VALUES ('future note', 't', 't')");
      } finally {
        seed.close();
      }

      assert.throws(
        () => initializeWorkspace(ws),
        (err) =>
          err instanceof SchemaTooNewError &&
          err.userVersion === SCHEMA_VERSION + 1 &&
          err.supportedSchema === SCHEMA_VERSION,
      );

      const check = openDb(file, { readonly: true });
      try {
        assert.equal(check.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION + 1);
        assert.equal(check.prepare('SELECT text FROM notes').get()?.text, 'future note');
      } finally {
        check.close();
      }
    });
  });

  it('rejects unversioned SQLite databases containing unrelated tables without overwriting data', () => {
    withTempDir((dir) => {
      const ws = join(dir, 'foreign-sqlite-ws');
      mkdirSync(ws, { recursive: true });
      const file = dbPath(ws);
      const seed = new DatabaseSync(file);
      try {
        seed.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
        seed.exec("INSERT INTO users (name) VALUES ('alice')");
      } finally {
        seed.close();
      }

      assert.throws(
        () => initializeWorkspace(ws),
        (err) => err instanceof IncompatibleSchemaError && err.userVersion === 0,
      );

      const check = new DatabaseSync(file, { readOnly: true });
      try {
        assert.equal(check.prepare('SELECT name FROM users').get()?.name, 'alice');
        const sessionsTable = check
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
          .get();
        assert.equal(sessionsTable, undefined);
      } finally {
        check.close();
      }
    });
  });

  it('rejects version 1 databases that are empty or missing required tables or columns', () => {
    withTempDir((dir) => {
      // 1. user_version = 1 with 0 tables
      const emptyV1 = join(dir, 'empty-v1');
      mkdirSync(emptyV1, { recursive: true });
      const d1 = new DatabaseSync(dbPath(emptyV1));
      try {
        d1.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      } finally {
        d1.close();
      }
      assert.throws(
        () => initializeWorkspace(emptyV1),
        (err) => err instanceof IncompatibleSchemaError && err.missingTables.length > 0,
      );

      // 2. Partial schema (only sessions and notes)
      const partialWs = join(dir, 'partial-v1');
      mkdirSync(partialWs, { recursive: true });
      const d2 = new DatabaseSync(dbPath(partialWs));
      try {
        d2.exec(
          'CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, engine TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);',
        );
        d2.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        d2.exec(
          "INSERT INTO sessions (id, title, engine, status, created_at, updated_at) VALUES ('s1', 'Keep', 'claude', 'idle', 't', 't')",
        );
      } finally {
        d2.close();
      }
      assert.throws(
        () => initializeWorkspace(partialWs),
        (err) =>
          err instanceof IncompatibleSchemaError &&
          err.missingTables.includes('goals') &&
          err.missingColumns.includes('sessions.dirs'),
      );
      const d2Check = new DatabaseSync(dbPath(partialWs), { readOnly: true });
      try {
        assert.equal(d2Check.prepare('SELECT title FROM sessions WHERE id = ?').get('s1')?.title, 'Keep');
      } finally {
        d2Check.close();
      }

      // 3. All tables exist, except sessions is missing a required column
      const missingColWs = join(dir, 'missing-col-v1');
      mkdirSync(missingColWs, { recursive: true });
      const d3 = new DatabaseSync(dbPath(missingColWs));
      try {
        d3.exec(SCHEMA_SQL);
        d3.exec('DROP TABLE sessions');
        d3.exec(
          'CREATE TABLE sessions (id TEXT PRIMARY KEY, engine TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)',
        );
        d3.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      } finally {
        d3.close();
      }
      assert.throws(
        () => initializeWorkspace(missingColWs),
        (err) =>
          err instanceof IncompatibleSchemaError &&
          err.missingColumns.includes('sessions.title') &&
          err.missingColumns.includes('sessions.model'),
      );
    });
  });

  it('rejects negative schema versions and invalid filesystem targets', () => {
    withTempDir((dir) => {
      const negWs = join(dir, 'neg-version');
      mkdirSync(negWs, { recursive: true });
      const d = new DatabaseSync(dbPath(negWs));
      try {
        d.exec('PRAGMA user_version = -1');
      } finally {
        d.close();
      }
      assert.throws(
        () => initializeWorkspace(negWs),
        (err) => err instanceof IncompatibleSchemaError,
      );

      assert.throws(() => initializeWorkspace(''), /Workspace path is required/);
      assert.throws(() => initializeWorkspace(null), /Workspace path is required/);

      const fileAsWs = join(dir, 'not-a-dir');
      writeFileSync(fileAsWs, 'hello');
      assert.throws(() => initializeWorkspace(fileAsWs), /not a directory/);

      const dirAsDbWs = join(dir, 'dir-as-db');
      mkdirSync(dbPath(dirAsDbWs), { recursive: true });
      assert.throws(() => initializeWorkspace(dirAsDbWs), /is a directory/);
    });
  });
});
