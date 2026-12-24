# Architecture — Startup & Onboarding

This document describes the actual startup paths, workspace discovery, database opening, web server/Study boot, and agent command resolution implemented in `relie-core`.

## Entry Points

| Binary | Entrypoint | Primary Flow |
| :--- | :--- | :--- |
| `relie-web` | [bin/relie-web.mjs](bin/relie-web.mjs) `main` | Resolves DB/workspace, web config, DB handle, Desktop/standalone API, optional worker host, HTTP/SSE server, and prints the login URL. |
| `relie` | [bin/relie.mjs](bin/relie.mjs) → [src/api/cli/index.mjs](src/api/cli/index.mjs) `runCli` | Parses global/config flags (`detectConfigCommand` / `parseCliArgs`), resolves DB/workspace, opens SQLite, dispatches command. |
| `relie-ui` *(deprecated)* | [bin/relie-ui.mjs](bin/relie-ui.mjs) `main` | Validates `--tab` (`goals`, `sessions`, `config`, `files`), resolves DB/workspace, opens SQLite, optionally installs `ui/` Ink deps (`ensureUiDependencies`), starts `hostWorker`, and launches `runInkCockpit` ([ui/index.mjs](ui/index.mjs)) or zero-dep `runCockpit` ([src/app/cockpit.mjs](src/app/cockpit.mjs)). |

## Workspace Discovery & Onboarding State

### Workspace Resolution (`findWorkspace`)

[src/api/cli/args.mjs](src/api/cli/args.mjs) `resolveDbPath({ db, workspace, env, cwd })` resolves the SQLite path in this order:

1. `--db <path>` → `resolve(cwd, db)`
2. `--workspace <path>` → `dbPath(resolve(cwd, workspace))`
3. [src/domain/paths.mjs](src/domain/paths.mjs) `findWorkspace({ env, cwd, homeDir, onboardingFile })`:
   1. `env.RELIE_WORKSPACE` (resolved against `cwd`)
   2. Walk up from `cwd` (`findWorkspaceInCwd`) looking for `relie.db`
   3. Saved onboarding workspace in `<home>/.relie-core/onboarding.json` (when `version === 1`, `completedAt` is non-empty, and the saved directory exists with `relie.db`)
   4. Legacy Desktop location `<home>/source/relie-workspace` if it exists on disk
   5. Otherwise returns `null`

If `findWorkspace` returns `null`, `resolveDbPath` throws `CliError` before `bin/relie-web.mjs`, `bin/relie.mjs`, or `bin/relie-ui.mjs` can open SQLite or start HTTP.

### Onboarding Persistence & Setup Status

[src/infra/onboarding.mjs](src/infra/onboarding.mjs) manages first-run detection and persisted setup state in `<home>/.relie-core/onboarding.json` (overridable via `file`, `homeDir`, `env.RELIE_ONBOARDING_PATH`, `env.USERPROFILE`, or `env.HOME`):

- `ONBOARDING_VERSION = 1`
- `readOnboarding(opts)` reads and normalizes `{ version, completedAt, workspace, ... }`, returning `null` if missing or invalid JSON.
- `saveOnboarding(data, opts)` validates `version`, `completedAt`, and `workspace`, writes to a same-directory temporary file with mode `0o600`, and atomically replaces `onboarding.json` via `renameSync`.
- `getSetupStatus(opts)` evaluates `needsSetup`, `ready`, `reason`, overrides (`--db`, `--workspace`, `RELIE_WORKSPACE`, `cwd` containing `relie.db`, or manual `reopen` / `setup` / `RELIE_SETUP`), legacy workspace detection (`<home>/source/relie-workspace/relie.db` when no completed v1 onboarding exists), version mismatches, and stale/missing workspace paths.

## `relie-web` Startup Sequence

1. **CLI & Workspace (`bin/relie-web.mjs`)**:
   - Parses `-w/--workspace`, `--db`, `-p/--port`, `-t/--token`, `--new-token`, `-h/--help`.
   - Calls `resolveDbPath(...)` and derives `workspace` (`values.workspace` resolved against `cwd`, or `dirname(dbPath)`).
2. **Access Config (`web/server/access.mjs`)**:
   - `resolveWebConfig` reads `<workspace>/.relie-core/web.json` (`readWebAccess`) and applies overrides (`--port` / `RELIE_WEB_PORT`, `--token` / `RELIE_WEB_TOKEN`, `--new-token`, or `DEFAULT_WEB_PORT = 4317`).
3. **Database Open (`src/infra/db/mod.mjs`)**:
   - `openDb(dbPath, { readonly: false })` opens `node:sqlite` `DatabaseSync`, sets `PRAGMA busy_timeout = 5000` and `PRAGMA foreign_keys = ON`, and checks `PRAGMA user_version <= SUPPORTED_SCHEMA` (`1`, throwing `SchemaTooNewError` otherwise).
   - **Important:** `openDb` does **not** create tables on an empty file; Relie Desktop owns schema migrations, and [test/fixtures/schema.mjs](test/fixtures/schema.mjs) exports the reference `SCHEMA_SQL`, `SCHEMA_VERSION`, and `createFixture()`.
4. **API & Worker Wiring**:
   - [src/infra/standalone-api.mjs](src/infra/standalone-api.mjs) `connectApi({ db, workspace })` checks `<workspace>/secrets/api.json` via `createApi({ workspace }).reachable()` ([src/infra/api.mjs](src/infra/api.mjs)). If Desktop is reachable, it wraps the HTTP client with `withStandaloneFallback`; otherwise it creates `createStandaloneApi`.
   - [src/app/worker-host.mjs](src/app/worker-host.mjs) `hostWorker({ db, workspace })` checks `<workspace>/settings.json` (`readWorkspaceSettings(workspace).autoWorker === true`) and, if enabled, runs `runWorker` in-process logging to `<workspace>/.relie-core/worker.log`.
5. **HTTP & SSE Server (`web/server/index.mjs`, `web/server/http.mjs`)**:
   - `startWithFallback` calls `runWeb`, retrying on port `0` if `EADDRINUSE` occurs on an implicit port.
   - `runWeb` mounts `createRoutes` ([web/server/routes.mjs](web/server/routes.mjs)), `createGoalRoutes` ([web/server/goal-routes.mjs](web/server/goal-routes.mjs)), `createConfigRoutes` ([web/server/config-routes.mjs](web/server/config-routes.mjs)), `/api/snapshot`, and `/api/tree/:id`, then starts `startWebServer` on `127.0.0.1` with static serving from `web/public`, host/origin checks, token/cookie auth (`relie_token`), and a `1500ms` snapshot broadcaster over `/api/events`.
   - Persists resolved `{ port, token }` to `<workspace>/.relie-core/web.json` (`writeWebAccess`) when non-overridden.
6. **Study Frontend (`web/public/index.html`, `web/public/main.mjs`)**:
   - `index.html` loads vendored React/ReactDOM/ReactFlow UMD scripts and `./main.mjs`.
   - `main.mjs` calls `createApp({ root: document.getElementById('app'), defaultLayout: 'study' })`, connects SSE `/api/events`, fetches `/api/snapshot`, and mounts `createStudyCockpit` ([web/public/components/study/cockpit.mjs](web/public/components/study/cockpit.mjs)).

## Agent Binary & Transport Resolution

[src/infra/runner.mjs](src/infra/runner.mjs) `buildRunnerCommand(engine, opts)` resolves agent execution without spawning a shell:

- **ACP transport** (`opts.transport === 'acp'` and `engine !== 'codex'`): `buildAcpCommand` uses `RELIE_AGY_BIN` or `'agy'` (`['acp', ...]`) for Antigravity, and `resolveClaudeAcpEntry` (or `ensureClaudeAcpInstalled` / `'claude-agent-acp'`) for Claude/DeepSeek.
- **Claude Code** (`claude`): invokes `'claude'` with `buildClaudeArgs` (`-p --output-format stream-json --input-format stream-json ...`).
- **Antigravity** (`agy`): invokes `opts?.env?.RELIE_AGY_BIN || 'agy'` with `buildAgyArgs`.
- **Codex** (`codex`): invokes [src/infra/codex-config.mjs](src/infra/codex-config.mjs) `resolveCodexBin(opts?.env)` (checking `RELIE_CODEX_BIN`, `CODEX_CLI_PATH`, `PATH`, `$CODEX_HOME/config.toml`, `WindowsApps`, `$CODEX_HOME/.sandbox-bin`, falling back to `'codex'`) with `buildCodexArgs`.
