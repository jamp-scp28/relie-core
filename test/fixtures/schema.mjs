// Re-exports Desktop schema constants from src/infra/db/schema.mjs for tests.
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL, SCHEMA_VERSION } from '../../src/infra/db/schema.mjs';

export { SCHEMA_SQL, SCHEMA_VERSION };

/** In-memory DB with the desktop's exact layout. */
export function createFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return db;
}
