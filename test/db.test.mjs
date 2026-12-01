import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFixture, SCHEMA_SQL } from './fixtures/schema.mjs';
import { openDb, SUPPORTED_SCHEMA, SchemaTooNewError, getDataVersion } from '../src/infra/db/mod.mjs';
import { findWorkspace, dbPath } from '../src/domain/paths.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'relie-core-db-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('DB foundation', () => {
  it('createFixture creates a schema v1 in-memory database', () => {
    const db = createFixture();
    try {
      const { user_version } = db.prepare('PRAGMA user_version').get();
      assert.equal(user_version, SUPPORTED_SCHEMA);
      const row = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
        .get();
      assert.equal(row?.name, 'sessions');
    } finally {
      db.close();
    }
  });

  it('openDb configures busy_timeout=5000 and foreign_keys=ON', () => {
    withTempDir((dir) => {
      const file = dbPath(dir);
      const db = openDb(file);
      try {
        db.exec(SCHEMA_SQL);
        db.exec(`PRAGMA user_version = ${SUPPORTED_SCHEMA}`);
        const { timeout } = db.prepare('PRAGMA busy_timeout').get();
        const { foreign_keys } = db.prepare('PRAGMA foreign_keys').get();
        assert.equal(timeout, 5000);
        assert.equal(foreign_keys, 1);
      } finally {
        db.close();
      }
    });
  });

  it('openDb throws SchemaTooNewError on writable open when user_version > SUPPORTED_SCHEMA', () => {
    withTempDir((dir) => {
      const file = dbPath(dir);
      const seed = openDb(file);
      seed.exec(SCHEMA_SQL);
      seed.exec(`PRAGMA user_version = ${SUPPORTED_SCHEMA + 1}`);
      seed.close();

      assert.throws(
        () => openDb(file),
        (err) =>
          err instanceof SchemaTooNewError &&
          err.name === 'SchemaTooNewError' &&
          err.userVersion === SUPPORTED_SCHEMA + 1 &&
          err.supportedSchema === SUPPORTED_SCHEMA,
      );
    });
  });

  it('openDb allows readonly open when user_version > SUPPORTED_SCHEMA', () => {
    withTempDir((dir) => {
      const file = dbPath(dir);
      const seed = openDb(file);
      seed.exec(SCHEMA_SQL);
      seed.exec(`PRAGMA user_version = ${SUPPORTED_SCHEMA + 1}`);
      seed.close();

      const ro = openDb(file, { readonly: true });
      try {
        const { user_version } = ro.prepare('PRAGMA user_version').get();
        const { timeout } = ro.prepare('PRAGMA busy_timeout').get();
        assert.equal(user_version, SUPPORTED_SCHEMA + 1);
        assert.equal(timeout, 5000);
        assert.throws(() => ro.exec("INSERT INTO notes (text, created_at, updated_at) VALUES ('x', 't', 't')"));
      } finally {
        ro.close();
      }
    });
  });

  it('getDataVersion returns integer and increments when another connection commits', () => {
    withTempDir((dir) => {
      const file = dbPath(dir);
      const reader = openDb(file);
      const writer = openDb(file);
      try {
        writer.exec(SCHEMA_SQL);
        writer.exec(`PRAGMA user_version = ${SUPPORTED_SCHEMA}`);
        const v1 = getDataVersion(reader);
        assert.equal(Number.isInteger(v1), true);

        writer.exec("INSERT INTO notes (text, created_at, updated_at) VALUES ('hi', 't', 't')");
        const v2 = getDataVersion(reader);
        assert.equal(v2 > v1, true);
      } finally {
        writer.close();
        reader.close();
      }
    });
  });
});

describe('paths', () => {
  it('dbPath joins workspace with relie.db', () => {
    assert.equal(dbPath('/tmp/ws'), join('/tmp/ws', 'relie.db'));
  });

  it('findWorkspace prefers RELIE_WORKSPACE', () => {
    withTempDir((dir) => {
      const explicit = join(dir, 'custom-ws');
      const found = findWorkspace({
        env: { RELIE_WORKSPACE: explicit },
        cwd: dir,
      });
      assert.equal(found, explicit);
    });
  });

  it('findWorkspace walks up from cwd looking for relie.db', () => {
    withTempDir((dir) => {
      const ws = join(dir, 'ws');
      const nested = join(ws, 'a', 'b', 'c');
      mkdirSync(nested, { recursive: true });
      writeFileSync(dbPath(ws), '');

      const found = findWorkspace({ env: {}, cwd: nested });
      assert.equal(found, ws);
    });
  });

  it('findWorkspace falls back to USERPROFILE/source/relie-workspace', () => {
    withTempDir((dir) => {
      const home = join(dir, 'home');
      const fallback = join(home, 'source', 'relie-workspace');
      const emptyCwd = join(dir, 'other');
      mkdirSync(fallback, { recursive: true });
      mkdirSync(emptyCwd, { recursive: true });

      const found = findWorkspace({ env: { USERPROFILE: home }, cwd: emptyCwd });
      assert.equal(found, fallback);
    });
  });

  it('findWorkspace returns null when no workspace is found', () => {
    withTempDir((dir) => {
      const emptyCwd = join(dir, 'empty');
      mkdirSync(emptyCwd, { recursive: true });

      const found = findWorkspace({ env: {}, cwd: emptyCwd });
      assert.equal(found, null);
    });
  });
});
