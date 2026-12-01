# relie-core

Relie's brain as a dependency-free Node CLI (`node:sqlite`, Node >= 22.5). It shares `relie.db` with the desktop app.

- Layout mirrors `relie/server/src`: `src/domain`, `src/infra/db`, `src/app`, `src/api/cli`.
- Never changes the DB layout: the desktop owns migrations. Refuses to write when `PRAGMA user_version` is newer than `SUPPORTED_SCHEMA` (1).
- Opens the DB with `busy_timeout = 5000`.
- Tests: `node --test` (each test builds an in-memory DB from `test/fixtures/schema.mjs`).

Spec: `relie-workspace/library/Relie/research/2026-12-01-relie-lite-and-cli-spec.md`.
