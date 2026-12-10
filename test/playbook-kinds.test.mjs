import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
import { PLAYBOOK_KINDS as DOMAIN_KINDS } from '../src/domain/playbook.mjs';
import {
  PLAYBOOK_KINDS,
  addEntry,
  ensurePlaybookSchema,
  getEntry,
  listEntries,
} from '../src/infra/db/playbook.mjs';

describe('playbook kinds', () => {
  it('the DB accepts every domain kind, including standing decisions and references', () => {
    assert.deepEqual([...PLAYBOOK_KINDS], [...DOMAIN_KINDS]);
    const db = createFixture();
    try {
      ensurePlaybookSchema(db);
      for (const kind of DOMAIN_KINDS) {
        const entry = addEntry(db, { loopId: 1, kind, title: `a ${kind}` });
        assert.equal(getEntry(db, entry.id).kind, kind);
      }
    } finally {
      db.close();
    }
  });

  it('rebuilds a table created with the old rule/pitfall CHECK, keeping rows and ids', () => {
    const db = createFixture();
    try {
      db.exec(`
        CREATE TABLE playbook_entries (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          goal_id INTEGER, loop_id INTEGER, project TEXT, repo TEXT, step_key TEXT,
          kind TEXT NOT NULL DEFAULT 'rule' CHECK (kind IN ('rule', 'pitfall')),
          title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
          source_retro_id INTEGER, source_postmortem_id INTEGER,
          retired_at TEXT, retired_reason TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE INDEX playbook_entries_goal ON playbook_entries(goal_id);
        INSERT INTO playbook_entries (id, loop_id, kind, title, created_at, updated_at)
          VALUES (7, 2, 'pitfall', 'old entry', '2026-12-01', '2026-12-01');
      `);
      ensurePlaybookSchema(db);
      ensurePlaybookSchema(db);
      assert.equal(getEntry(db, 7).title, 'old entry');
      const added = addEntry(db, { loopId: 2, kind: 'decision', title: 'pick the default yourself' });
      assert.equal(added.kind, 'decision');
      assert.equal(listEntries(db, { loopId: 2 }).length, 2);
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'playbook_entries%'").all().map((r) => r.name);
      assert.ok(tables.includes('playbook_entries_goal'), 'indexes are recreated');
      assert.ok(!tables.includes('playbook_entries_legacy'));
    } finally {
      db.close();
    }
  });
});
