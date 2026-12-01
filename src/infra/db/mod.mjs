import { DatabaseSync } from 'node:sqlite';

export const SUPPORTED_SCHEMA = 1;

/**
 * Thrown when opening a database for writing whose `PRAGMA user_version`
 * is newer than `SUPPORTED_SCHEMA`.
 */
export class SchemaTooNewError extends Error {
  constructor(userVersion, supportedSchema = SUPPORTED_SCHEMA) {
    super(
      `Database schema version ${userVersion} is newer than supported version ${supportedSchema}`,
    );
    this.name = 'SchemaTooNewError';
    this.userVersion = userVersion;
    this.supportedSchema = supportedSchema;
  }
}

/**
 * Open a SQLite database with `busy_timeout = 5000` and `foreign_keys = ON`.
 * Checks `PRAGMA user_version`: if it exceeds `SUPPORTED_SCHEMA`, a writable
 * open throws `SchemaTooNewError` (readonly opens are still allowed).
 */
export function openDb(path, { readonly = false } = {}) {
  const db = new DatabaseSync(path, { readOnly: Boolean(readonly) });
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    const row = db.prepare('PRAGMA user_version').get();
    const version = row?.user_version ?? 0;
    if (!readonly && version > SUPPORTED_SCHEMA) {
      throw new SchemaTooNewError(version, SUPPORTED_SCHEMA);
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/**
 * Returns SQLite's `PRAGMA data_version` counter for change detection across connections.
 */
export function getDataVersion(db) {
  const row = db.prepare('PRAGMA data_version').get();
  return row?.data_version ?? 0;
}
