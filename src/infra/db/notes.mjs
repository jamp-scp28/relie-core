/**
 * Notes: the floating notepad. Plain text; the first line reads as its title.
 * Ported from relie/server/src/infra/db/notes.rs and app/notes.rs.
 */

/**
 * Validate and trim note text.
 * @param {string} text
 * @returns {string}
 */
function cleanText(text) {
  if (typeof text !== 'string') {
    throw new Error('A note needs some text');
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('A note needs some text');
  }
  return trimmed;
}

/**
 * List notes, newest edit first.
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {Array<{ id: number, text: string, updatedAt: string }>}
 */
export function listNotes(db) {
  return db
    .prepare('SELECT id, text, updated_at AS updatedAt FROM notes ORDER BY updated_at DESC, id DESC')
    .all()
    .map((row) => ({
      id: Number(row.id),
      text: row.text,
      updatedAt: row.updatedAt,
    }));
}

/**
 * Add a note and return its new row id.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} text
 * @param {string} [now]
 * @returns {number}
 */
export function addNote(db, text, now = new Date().toISOString()) {
  const cleaned = cleanText(text);
  const info = db
    .prepare('INSERT INTO notes (text, created_at, updated_at) VALUES (?1, ?2, ?2)')
    .run(cleaned, now);
  return Number(info.lastInsertRowid);
}

/**
 * Update an existing note. Returns false when there is no such note.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {string} text
 * @param {string} [now]
 * @returns {boolean}
 */
export function updateNote(db, id, text, now = new Date().toISOString()) {
  const cleaned = cleanText(text);
  const info = db
    .prepare('UPDATE notes SET text = ?2, updated_at = ?3 WHERE id = ?1')
    .run(id, cleaned, now);
  return info.changes === 1;
}

/**
 * Delete a note by id. Returns false when there is no such note.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @returns {boolean}
 */
export function deleteNote(db, id) {
  const info = db.prepare('DELETE FROM notes WHERE id = ?1').run(id);
  return info.changes === 1;
}
