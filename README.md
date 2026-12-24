# relie-core

**Relie's brain as a dependency-free Node.js CLI and local web UI.** Manage Claude Code, Antigravity (`agy`), OpenAI Codex / ChatGPT (`codex`), and DeepSeek sessions, goals, loops, proposals, live chats, and parallel batches from any terminal or browser—using the exact same `relie.db` as [Relie Desktop](https://github.com/jamp-scp28/relie), or completely standalone.

> [!WARNING]
> **Deprecated: the terminal UIs.** Both terminal UIs (`relie cockpit` and `relie-ui`, the Ink version) are deprecated and receive no new features; they will be removed in a future release. Use **`relie-web`** for the interactive UI and the plain `relie <command>` CLI for scripting. The CLI itself is **not** deprecated. See [Terminal UIs (deprecated)](#terminal-uis-deprecated).

![Node.js: >=22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933.svg)
![Dependencies: 0](https://img.shields.io/badge/Dependencies-0-blue.svg)
![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)

---

## Why `relie-core`?

[Relie Desktop](https://github.com/jamp-scp28/relie) is a native Windows application (Rust + GPUI) with an Ops Radar, Omnibar, tray Island, and local GPU voice. However, there are many environments where installing or running a `.exe` / desktop installer isn't permitted or practical:

- **Locked-down corporate workstations** where endpoint policies block unsigned executables or `.msi`/`.exe` installers.
- **Remote & headless environments** such as SSH sessions, jump boxes, devcontainers, WSL, or CI/build servers where only a terminal and Node.js are available.
- **Terminal-first workflows** where you want keyboard-driven mission control directly inside your shell or multiplexer without leaving the terminal.

`relie-core` solves this by packaging Relie's core orchestration—goals, sessions, live chat, message queuing, briefs, proposals, and parallel batches—into a **zero-dependency Node.js CLI** (`node:sqlite`, `node:util`, `node:test`). Clone the repository and run it with `node`; there is no build step and no native binary. The core needs no `npm install`; the optional Ink UI (`ui/`) and ACP runtime (`acp/`) install their own dependencies on first use (set `RELIE_NO_AUTO_INSTALL=1` to prevent that).

---

## How it relates to Relie Desktop

`relie-core` and **Relie Desktop** share the same SQLite database (`relie.db`) and domain model:

- **Shared `relie.db`:** Both tools read and write the same workspace database (opened with `busy_timeout = 5000`). Relie Desktop owns schema migrations; `relie-core` never alters the schema and refuses to write if `PRAGMA user_version` is newer than its `SUPPORTED_SCHEMA` (`1`).
- **Desktop-connected or standalone:** When the Relie Desktop server is running, mutations (starting batches, approving steps, sending chat turns) can route through its local HTTP API. When the desktop app is **not** installed or running, `relie-core` automatically falls back to its built-in standalone engine (`standalone-api.mjs` + `runner.mjs`), spawning `claude` / `agy` / `codex` directly (or talking to DeepSeek / ACP agents) and updating `relie.db` itself.
- **Standalone grants, approvals & turn context:** In standalone mode, `createSession`, `startForGoal`, and `sendMessage` automatically resolve `@mentions`, plain-text link names, project-linked repositories (`project_items`), and `ref:<Project>` into `sessions.dirs` (`--add-dir`), persist them on the session, and append the approved-folders, project, brief, and `/skill` note to headless `claude -p` turns (with `--permission-mode acceptEdits`, `--input-format stream-json`, and `--permission-prompt-tool stdio` by default). Interactive `can_use_tool` permission requests and `AskUserQuestion` prompts are surfaced as pending approvals (persisted under `<workspace>/.relie-core/approvals/`) so you can allow once, allow for the session (`Shift+A`), or deny directly from Cockpit or Chat.

| Capability | Relie Desktop | `relie-core` |
| :--- | :--- | :--- |
| **Distribution** | Windows `.exe` / `.msi` installer | Clone & run with Node.js `>= 22.13` (0 deps) |
| **Environments** | Windows 10/11 desktop | Any terminal (Windows, macOS, Linux, SSH, containers) |
| **UI** | Native GPUI windows (Ops Radar, Omnibar, Console, Island) | Local web UI / PWA (`relie-web`); terminal Cockpit & Chat TUI are deprecated |
| **Goals, Sessions & Briefs** | Full support (`relie.db`) | Full support (shared `relie.db`) |
| **Live Chat, Queue & Approvals** | Console & Island | Terminal Chat (`Enter` / `relie chat <id>`) with `/queue`, `/stop`, `/approvals` (`Ctrl+A`) and standalone tool approvals |
| **Parallel Batches** | Worktrees, preflight security/codemap, Decision Packets | Batch orchestration with auto, PR and stacked-PR landing (`relie batch ...`) |
| **Loops, Retros & Playbook** | Full support | Loop templates, cycles, retros and playbook rules (`relie loop`, `retro`, `playbook`) |
| **CLI Resume** | Integrated | Direct handoff (`claude --resume`, `agy --conversation`, `codex resume`) |
| **Local GPU Voice, Tray & Hotkeys** | Built-in (Parakeet STT, Kokoro TTS, `Ctrl+Alt+K/S`) | Not included (terminal-only) |

---

## Features

- **Zero-install core:** Uses Node.js built-ins (`node:sqlite`, `node:util` `parseArgs`, `node:test`). Nothing to compile or install.
- **Local web UI (`relie-web`):** Serves the Relie UI (tree, flow canvas, omnibar, chat, batch, config and retro modals, loop panel, approvals) on `http://127.0.0.1`, installable as a PWA. See [Web UI](#web-ui-relie-web).
- **Multiple engines:** `claude`, `agy`, `codex` (OpenAI Codex / ChatGPT CLI, auto-discovered from `PATH`, `~/.codex/config.toml`, or WindowsApps MSIX, with live ChatGPT models read from `~/.codex/models_cache.json` and workspace `.mcp.json` injection) and `deepseek` (DeepSeek or any OpenAI-compatible endpoint via the bundled ACP server). A quota-aware router (`src/infra/quota-router.mjs`) picks an engine and model per role (plan, review, heavy, search) from `usage_limits`, falling back to another engine when a pool is exhausted. Optional ACP transport for Claude/AGY (`acpMode`, `relie acp install`).
- **Loops, retros & playbook:** Loop templates with steps, review cycles (capped rounds, exit conditions), hard stops and pause review (`relie loop ...`, `relie goal pause|resume|step|wait|rounds`); retrospectives with evidence and auto-apply (`relie retro ...`); playbook rules and pitfalls (`relie playbook ...`, alias `postmortem`). A ready-made `ticket-to-prod` loop lives in [`docs/loops/`](docs/loops/README.md).
- **Plugins:** `plugins/github-pr` (`pr-watch`) and `plugins/jira` (`jira-watch`) emit goal signals the loops read to advance a goal (PR merged/approved/checks passed; Jira status and replies). Jira credentials are read from `<workspace>/secrets/plugins/jira-api.json`.
- **Delegation:** `relie delegate [--role search|plan|execute] [--goal <id>] "<question>"` lets an agent hand a sub-question to another session (depth limit 1).
- **Workspace config from the CLI:** `link`, `project`, `note`, `reminder`, `memory` and `settings` commands manage everything the Config tab does.
- **Interactive Terminal Cockpit (`relie cockpit`, deprecated):**
  - **Goals tab** (default): Goals grouped by category and project; goals waiting on you are marked `!` and listed first.
  - **Sessions tab:** Project-grouped sessions with live status markers—cyan `●` running, green `●` finished since you last opened it, `○` seen—plus collapsed-project unread counts (`N new`). Seen state is stored in `~/.relie-core/cockpit-seen.json`.
  - **Config tab (`3`):** Manage linked repositories, projects, notes, and reminders directly from the cockpit.
  - **Command palette (`Ctrl+K`):** Jump to a goal, chat, tab or action; `.` jumps to the next item needing you and `y` quick-approves.
  - **Files tab (`4`):** Browse workspace and linked repository trees (`links.path`), preview files, fuzzy-find (`/`), content-search (`?`), open files in `$VISUAL`/`$EDITOR` (`e`), or launch a new session prefilled with the selected path (`n`).
  - **Filtering & grouping:** Filter live with `/` (matches title, project, `#goal`, engine, status), cycle goal filters (`F`: `all` → `goals` → `no-goal`), or group sessions by goal (`b`).
  - **Desk notifications:** While the cockpit is open, it rings the terminal (OSC 9 + BEL) when a session finishes or fails, an approval starts waiting, or a batch stops running; events in the same tick are folded into one. Windows Terminal turns the bell into a sound and/or taskbar flash (profile → Advanced → *Bell notification style*); WezTerm, iTerm2, Ghostty and others show a desktop notification. Keeps firing while a chat or resumed CLI is on screen. Set `RELIE_NOTIFY=off` to disable.
  - **New session composer (`n`):** Pick engine (`Ctrl+E`), model (`Ctrl+O`), project (`Ctrl+P`), or toggle `goal:` mode (`Ctrl+G`), with `/` skill and `@` repo/plugin/project completions.
- **Live Chat Window (`relie chat <id>` or `Enter` in Cockpit):**
  - Stream live agent transcripts and send follow-up turns without leaving the cockpit (or open in a dedicated window with `w`).
  - Queue upcoming prompts while a turn is running (`/queue <prompt>`, `/queue rm <index>`).
  - Control the session inline with `/stop`, `/close`, `/goal <id>`, and `/approvals` (`Ctrl+A`; `a`/`y` allow once, `A`/`Shift+A` allow for session, `d`/`n` deny).
  - Multi-line input wrapping and clipboard image paste (`Alt+V` / `Ctrl+V`).
- **Direct CLI Resume (`relie resume <id>`, `R`, `W`; cockpit shortcuts deprecated, command supported):**
  - Spawns the underlying CLI directly (`stdio: 'inherit'`, `shell: false`, `cwd` set to the workspace):
    - `claude` sessions with a `cli_id` run `claude --resume <cliId>` with `--add-dir <dir>` for each granted directory.
    - `agy` sessions with a `cli_id` run `agy --conversation <cliId>`.
    - `codex` sessions with a `cli_id` run `codex resume <cliId>` with `--add-dir <dir>` for each granted directory.
  - When the resumed CLI exits, the cockpit reloads `relie.db` and returns control to the TUI.
- **Goals, Proposals & Briefs:**
  - Create and transition goals (`goal add`, `goal status`, `goal note`, `goal pause|resume|step|facts|wait|rounds|rules`), track goal PRs (`goal prs`, `goal pr add|supersede`), review open proposals and parked items (`board`, `decide`, `step approve|dismiss`), and print compact project briefs (`relie brief`) built directly from `relie.db`.
- **Parallel Batches:**
  - List, inspect, start, merge, cancel, resolve, retry, review, and trigger fix waves for parallel worktree batches (`relie batch ...`).
  - Choose how a batch lands with `batch finish <id> merge|pr|stack` (merge into base, one GitHub PR, or stacked PRs per wave; `batch restack` updates them), switch a batch between manual and auto (`batch auto <id> on|off`), and relaunch failed tasks on another engine (`batch retry --engine`).
- **Unattended Worker & Scheduled Jobs (`relie worker`, `relie job`):**
  - Run `relie worker` (or `relie worker --once` for a single tick) to process one session at a time across autopilot goals (capped at 10 steps per goal per run) and due scheduled jobs. Holds `<workspace>/.relie-core/worker.lock` (reclaimed when stale after 90s) and stops cleanly on `Ctrl+C`.
  - **Auto worker (`autoWorker: true`, off by default):** new goals get autopilot on, and the open cockpit (`relie cockpit` or `relie-ui`) runs the worker loop inside its own process, logging to `<workspace>/.relie-core/worker.log`. No background worker process is launched; quitting the cockpit stops the worker and its agents. Goals added from the plain CLI wait for a cockpit or `relie worker`. Changing the setting takes effect the next time the cockpit starts.
  - **Approvals:** Unattended worker turns only run on `claude` sessions and auto-allow routine read-only/check commands (`git status/diff/log/show`, `npm test/build/lint`, `cargo test/build/check`, `node --test`); non-routine tool requests wait for approval or deny on timeout. Scheduled jobs created via `relie job add` start unapproved and must be explicitly approved with `relie job approve <id|name>` in an interactive TTY (typing `yes`) before the worker runs them.
  - **Desktop deferral:** On each tick, the worker checks whether Relie Desktop's local API is `reachable()`; when Desktop is running, the worker skips the tick so Desktop remains the sole orchestrator.
- **Automation-friendly:**
  - `--json` output across CLI commands and `relie cockpit --snapshot` for single-frame rendering in scripts and tests.

---

## Web UI (`relie-web`)

```sh
node bin/relie-web.mjs            # prints an App URL and a sign-in link
```

Serves the Relie UI on `127.0.0.1` and prints a sign-in link. On a fresh machine without a workspace (or when `--setup` / `RELIE_SETUP=1` is passed), `relie-web` starts the authenticated setup wizard before opening SQLite or starting the worker—letting you create a Desktop-compatible `relie.db` or open an existing workspace, probe `claude` / `codex` / `agy` readiness, and pick a default Study agent. The chosen workspace is saved in `~/.relie-core/onboarding.json` and `defaultAgent` in `<workspace>/settings.json`; you can reopen setup anytime from **Config → Settings → Reopen setup** or `--setup`. The port and auth token are saved in `<workspace>/.relie-core/web.json` so an installed PWA stays synced across restarts. `relie-web` also hosts the unattended worker.

| Option | Description |
| :--- | :--- |
| `-w, --workspace <path>` / `--db <path>` | Workspace directory / path to `relie.db` |
| `-p, --port <n>` | Port (default: saved port or `4317`; `0` for random; falls back to a random port if busy) |
| `-t, --token <token>` | Use a specific auth token for this run |
| `--new-token` | Rotate and save a new persistent token |
| `--setup` | Open workspace and agent setup before starting Study |

`RELIE_WEB_PORT`, `RELIE_WEB_TOKEN`, `RELIE_SETUP`, and `RELIE_ONBOARDING_PATH` configure the port, token, setup reopening, and onboarding state file from the environment.

---

## Terminal UIs (deprecated)

> [!WARNING]
> Both terminal UIs are **deprecated**: no new features, bug fixes only, and removal is planned. Prefer `relie-web`. The non-interactive `relie <command>` CLI is unaffected.

| Command | What it is | Code |
| :--- | :--- | :--- |
| `node bin/relie-ui.mjs cockpit` | Richer UI built on [Ink](https://github.com/vadimdemedes/ink). Installs its `ui/` dependencies on first run (`--no-install` or `RELIE_NO_AUTO_INSTALL=1` skips it); if that fails, opens the cockpit below. Accepts `-w`, `--db`, `--tab goals\|sessions\|config\|files`. | `bin/relie-ui.mjs`, `ui/` |
| `relie cockpit` | Zero-dependency UI. The terminal shortcuts in this README describe this one. | `src/app/` |

See [`docs/ux/`](docs/ux/README.md) for a UX audit of both.

---

## Requirements

- **Node.js `>= 22.13`** (required for built-in `node:sqlite`).
- **`claude`, `agy`, and/or `codex` CLI** installed if you plan to run, chat with, or resume agent sessions.
- A **Relie workspace** containing `relie.db` (created by Relie Desktop, `relie-web` first-run setup, or initialized in your workspace).
- Optional: `gh` for PR landing (`batch pr`/`stack`) and the `github-pr` plugin; `RELIE_AGY_BIN` / `RELIE_CODEX_BIN` override the `agy` / `codex` binaries.

---

## Quick Start

Clone the repository anywhere (no `npm install` needed):

```sh
git clone https://github.com/jamp-scp28/relie-core.git
cd relie-core
```

Run directly with Node, link globally, or add a shell function:

```sh
# Run directly
node --no-warnings bin/relie.mjs --help

# Or link `relie` globally from the relie-core directory
npm link
relie cockpit
```

On Windows PowerShell, if global `npm link` isn't permitted, add a function to your `$PROFILE`:

```powershell
function relie { node --no-warnings "C:\path\to\relie-core\bin\relie.mjs" @args }
```

### Pointing to your workspace

`relie` locates `relie.db` using (in order):

1. `--db <path>` (explicit path to `relie.db`)
2. `--workspace <path>` (path to a workspace folder containing `relie.db`)
3. `RELIE_WORKSPACE` environment variable, or auto-discovery from the current directory (`relie.db`)
4. Saved onboarding workspace in `~/.relie-core/onboarding.json`, or legacy `<home>/source/relie-workspace`

---

## CLI Reference

```text
Usage: relie <command> [options]
```

Run `relie --help` for the full, current list. Highlights:

| Command | Description |
| :--- | :--- |
| `ls` | Show category → project → session tree |
| `sessions [--open\|--closed] [-q <text>]` | List sessions |
| `session <id> [--full]` | Show session details and turns |
| `chat <id>` / `resume <id>` | Live chat window (deprecated TUI) / resume a `claude`, `agy`, or `codex` session directly |
| `cockpit [--snapshot] [--tab <goals\|sessions\|config\|files>]` | Terminal cockpit (deprecated), or print one frame |
| `goal list\|show\|add\|status\|note` | List, inspect, create, transition and annotate goals |
| `goal pause\|resume\|step\|wait\|rules <id>` | Control a goal's loop / autopilot |
| `goal facts\|rounds\|prs <id>`, `goal pr add\|supersede <id>` | Goal facts, review rounds and tracked PRs |
| `board`, `decide <id> accept\|decline\|park`, `step approve\|dismiss <id>` | Proposals and parked items |
| `batch list\|show` | List / inspect parallel batches |
| `batch start --goal <id> [--plan <file>] [--branch <name>] [--concurrency <n>] [--engine <claude\|agy\|codex\|deepseek>] [--model <id>] [--auto] [--pr]` | Start a batch from a goal's batch plan |
| `batch auto <id> on\|off` | Switch a batch between auto and manual |
| `batch finish <id> merge\|pr\|stack`, `batch restack <id>` | Choose how a batch lands; update stacked PRs |
| `batch merge\|pr\|cancel <id>` | Merge, open a PR for, or cancel a batch |
| `batch resolve\|retry\|fix <id> [--engine <e>] [--model <id>]` | Resolver, failed-task retry (`--tasks`), or fix wave (`--review`) |
| `batch review <id> [--profile <name>]` | Start a review on a batch |
| `loop list\|show\|add\|edit\|rm\|attach\|retro\|retro-apply\|revisions\|restore` | Loop templates and their revisions |
| `retro list\|show\|evidence\|goal\|run\|collect\|apply\|issues\|auto-applies` | Retrospectives |
| `playbook list\|add\|edit\|retire`, `postmortem ...` | Playbook rules and pitfalls |
| `job list\|add\|approve\|pause\|resume\|rm\|archive` | Scheduled jobs (`add` uses `--every <min> --prompt <text>`, `approve` requires a TTY) |
| `worker [--once]` | Run unattended autopilot goals and approved jobs |
| `delegate [--role <search\|plan\|execute>] [--goal <id>] "<q>"` | Delegate a question to another session |
| `acp install` | Install the optional ACP runtime in `acp/` |
| `link`, `project`, `note`, `reminder`, `memory` | Workspace configuration (`list\|add\|set\|rm`, ...) |
| `settings show\|set` | Permission modes, models, `autoWorker`, `acpMode`, stacked-PR options |
| `brief [--project <p>] [--goal <id>] [--only <list>] [--since <days>] [--all] [--tldr]` | Print the agent brief |

**Global options:** `--json`, `--db <path>`, `--workspace <path>`, `-h` / `--help`.

---

## Cockpit & Chat Shortcuts (deprecated)

Press `?` inside `relie cockpit` at any time for the full shortcut reference.

| Context | Keys | Action |
| :--- | :--- | :--- |
| **Anywhere** | `Tab` / `1`–`4` | Switch between Goals, Sessions, Config and Files tabs |
| | `Ctrl+K` | Command palette |
| | `n` | Open new-session composer (`Ctrl+E` engine, `Ctrl+O` model, `Ctrl+P` project, `Ctrl+G` goal mode) |
| | `A` | Open pending approvals overlay |
| | `?` / `q` / `Ctrl+C` | Toggle help / quit |
| **Goals** | `↑` `↓` / `k` `j` | Move selection (`!` = needs you) |
| | `d` `f` / `[` `]` | Jump to previous / next project |
| | `Enter` / `→` | Open goal |
| **Sessions** | `↑` `↓` / `k` `j` / `PgUp` `PgDn` | Move selection / page |
| | `Enter` / `w` | Open live chat here / in its own window |
| | `→` / `v` | View transcript (expands collapsed project) |
| | `R` / `W` | Resume raw CLI (`claude`/`agy`/`codex`) here / in its own window |
| | `/` / `Esc` | Filter sessions / clear filter (or return to Goals) |
| | `F` / `b` | Cycle goal filter (`all` → `goals` → `no-goal`) / group by goal |
| | `←` / `z` / `Z` | Fold goal's older chats or collapse project / collapse all |
| | `x` / `X` | Stop session / close session (`y/N` confirm) |
| | `c` / `e` | Toggle closed sessions / empty projects |
| **Chat** | `Enter` | Send prompt |
| | `Alt+V` / `Ctrl+V` | Paste clipboard image |
| | `/queue`, `/stop`, `/close`, `/goal`, `/approvals` (`Ctrl+A`) | Inline session controls / toggle approvals |
| **Approvals** | `↑` `↓` | Select pending approval |
| | `a` / `y` / `Enter` | Allow tool once |
| | `A` (`Shift+A`) | Allow tool for the rest of the session |
| | `d` / `n` / `r` | Deny / deny with reply message |
| | `Ctrl+A` / `Esc` | Return to chat / close approvals |

---

## Environment variables

| Variable | Purpose |
| :--- | :--- |
| `RELIE_WORKSPACE` | Workspace folder containing `relie.db` |
| `RELIE_NOTIFY=off` | Disable cockpit terminal notifications |
| `RELIE_NO_AUTO_INSTALL=1` | Never auto-install `ui/` or `acp/` dependencies |
| `RELIE_WEB_PORT`, `RELIE_WEB_TOKEN` | Port and auth token for `relie-web` |
| `RELIE_SETUP` | Force `relie-web` to open onboarding setup (`1`/`true`/`yes`) |
| `RELIE_ONBOARDING_PATH` | Override `~/.relie-core/onboarding.json` location |
| `RELIE_AGY_BIN` | Path of the `agy` binary |
| `RELIE_CODEX_BIN` | Path of the `codex` binary (auto-discovered from `PATH`, `~/.codex/config.toml`, or WindowsApps MSIX if unset) |
| `RELIE_ACP=1`, `RELIE_CLAUDE_ACP_ENTRY` | Force the ACP transport / point to a custom Claude ACP entry |
| `RELIE_APPROVAL_TIMEOUT_MS` | How long a standalone tool approval waits before denying |

---

## Architecture & Tests

The codebase mirrors `relie/server/src` in Relie Desktop:

```text
relie-core/
├── bin/
│   ├── relie.mjs              CLI entry point
│   ├── relie-web.mjs          Local web UI server
│   └── relie-ui.mjs           Ink terminal UI launcher (deprecated)
├── src/
│   ├── domain/                Pure rules (goals, batches, loops, retros, playbook, grants, paths)
│   ├── infra/
│   │   ├── db/                SQLite adapters (goals, sessions, batches, loops, retros, playbook, memories, bootstrap, schema, ...)
│   │   ├── api.mjs            Relie Desktop HTTP API client
│   │   ├── standalone-api.mjs Standalone fallback engine when Desktop isn't running
│   │   ├── runner.mjs         Direct CLI process spawner (claude / agy / codex / ACP)
│   │   ├── agent-readiness.mjs Bounded non-interactive readiness probes for claude / codex / agy
│   │   ├── onboarding.mjs     First-run onboarding state persistence and setup status detection
│   │   ├── codex-config.mjs   Codex CLI discovery, models_cache.json reader, and MCP config translation
│   │   ├── quota-router.mjs   Quota-aware engine/model router
│   │   └── deepseek-acp.mjs   Zero-dependency ACP server for DeepSeek / OpenAI-compatible APIs
│   ├── app/                   Use cases & terminal UIs (cockpit, chat, worker, brief, resume, views/)
│   └── api/cli/               Argument parsing, command dispatch, and formatting
├── web/                       Web UI (server/ and public/)
├── ui/                        Ink UI (deprecated; deps install on first run)
├── acp/                       Optional ACP runtime (deps install on first use)
├── plugins/                   github-pr and jira goal-signal plugins
├── docs/                      Loop templates, UX audit, porting notes
└── test/                      Unit & integration tests using in-memory SQLite fixtures
```

Run the test suite (no external dependencies required):

```sh
npm test
```

Contributor rules (see `AGENTS.md`): tests run with `--test-timeout=300000`; tests that render Ink components or open SQLite must clean up (`unmount()` / `db.close()`) in a `finally`; strip ANSI escapes before asserting on TUI output.

---

## License

`relie-core` is free software: you can redistribute it and/or modify it under the terms of the **GNU General Public License v3.0 or later**. See [`LICENSE`](LICENSE).

In short, you can use, study, change, and share it. If you distribute a modified version, you must share its source under the same license.

© 2026 Jorge Molano
