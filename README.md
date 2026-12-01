# relie-core

Relie's brain as a dependency-free Node CLI (`node:sqlite`, Node >= 22.5). It shares `relie.db` with the desktop app.

- Layout mirrors `relie/server/src`: `src/domain`, `src/infra/db`, `src/app`, `src/api/cli`.
- Never changes the DB layout: the desktop owns migrations. Refuses to write when `PRAGMA user_version` is newer than `SUPPORTED_SCHEMA` (1).
- Opens the DB with `busy_timeout = 5000`.
- Tests: `node --test` (each test builds an in-memory DB from `test/fixtures/schema.mjs`).

Spec: `relie-workspace/library/Relie/research/2026-12-01-relie-lite-and-cli-spec.md`.

## Cockpit

Run the interactive terminal cockpit or print a single frame:

```sh
relie cockpit
relie cockpit --snapshot [--tab sessions|goals]
```

### Keys

- `↑` / `↓` (or `j` / `k`): move selection cursor
- `Tab`: switch between the `sessions` and `goals` tabs
- `Enter` (Sessions tab): resume the selected session in this terminal
- `Enter` / `n` (Goals tab): open the selected goal / start a new session for it (goals that need you are listed first)
- `?`: all shortcuts
- `q` / `Ctrl+C`: quit

### Resume behaviour

Pressing `Enter` on a session in the cockpit (or running `relie resume <id>`) spawns the underlying CLI directly in the current terminal (`stdio: 'inherit'`, `shell: false`, `cwd` set to the workspace):

- `claude` sessions with a `cli_id` run `claude --resume <cliId>` with `--add-dir <dir>` for each directory in `dirs`.
- `agy` sessions with a `cli_id` run `agy --conversation <cliId>`.
- Sessions without a `cli_id` or using other engines cannot be resumed and show a status message instead.

When the resumed CLI exits, the cockpit reloads state from `relie.db` and returns control to the TUI.

### Setup (`npm link` or PowerShell profile function)

Link the `relie` binary globally from the `relie-core` directory:

```sh
npm link
```

Or add a function to your PowerShell `$PROFILE` without a global link:

```powershell
function relie { node --no-warnings "C:\path\to\relie-core\bin\relie.mjs" @args }
```

Set `RELIE_WORKSPACE` (or pass `--workspace <path>` / `--db <path>`) so `relie` can locate `relie.db`.

