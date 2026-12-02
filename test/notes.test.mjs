import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { listNotes, addNote, updateNote, deleteNote } from '../src/infra/db/notes.mjs';

function createTestDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

describe('notes db', () => {
  let db;

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    db.close();
  });

  it('lists empty array when no notes exist', () => {
    assert.deepStrictEqual(listNotes(db), []);
  });

  it('adds, trims, lists newest edit first with camelCase rows, updates, and deletes', () => {
    const n1 = addNote(db, '  wifi: hunter2  ', '2026-01-01T00:00:00Z');
    const n2 = addNote(db, 'call the bank', '2026-01-02T00:00:00Z');

    assert.equal(typeof n1, 'number');
    assert.equal(typeof n2, 'number');
    assert.deepStrictEqual(listNotes(db), [
      { id: n2, text: 'call the bank', updatedAt: '2026-01-02T00:00:00Z' },
      { id: n1, text: 'wifi: hunter2', updatedAt: '2026-01-01T00:00:00Z' },
    ]);

    assert.equal(updateNote(db, n1, '  wifi: hunter3\n', '2026-01-03T00:00:00Z'), true);
    assert.deepStrictEqual(listNotes(db), [
      { id: n1, text: 'wifi: hunter3', updatedAt: '2026-01-03T00:00:00Z' },
      { id: n2, text: 'call the bank', updatedAt: '2026-01-02T00:00:00Z' },
    ]);

    assert.equal(deleteNote(db, n2), true);
    assert.equal(deleteNote(db, n2), false);
    assert.equal(updateNote(db, n2, 'x', '2026-01-04T00:00:00Z'), false);
    assert.deepStrictEqual(listNotes(db), [
      { id: n1, text: 'wifi: hunter3', updatedAt: '2026-01-03T00:00:00Z' },
    ]);
  });

  it('breaks updatedAt ties by id descending', () => {
    const ts = '2026-01-01T12:00:00Z';
    const id1 = addNote(db, 'first', ts);
    const id2 = addNote(db, 'second', ts);

    assert.deepStrictEqual(listNotes(db), [
      { id: id2, text: 'second', updatedAt: ts },
      { id: id1, text: 'first', updatedAt: ts },
    ]);
  });

  it('rejects empty or whitespace-only text on addNote and updateNote', () => {
    const id = addNote(db, 'keep me', '2026-01-01T00:00:00Z');

    for (const invalid of ['', '   ', '\n\t  ', null, undefined, 123]) {
      assert.throws(() => addNote(db, invalid, '2026-01-02T00:00:00Z'), /A note needs some text/);
      assert.throws(() => updateNote(db, id, invalid, '2026-01-02T00:00:00Z'), /A note needs some text/);
    }

    assert.deepStrictEqual(listNotes(db), [
      { id, text: 'keep me', updatedAt: '2026-01-01T00:00:00Z' },
    ]);
  });
});
