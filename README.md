# relie-core

**Relie's brain as a dependency-free Node.js CLI and terminal cockpit.** Manage Claude Code and Antigravity (`agy`) sessions, goals, proposals, live chats, and parallel batches from any terminal—using the exact same `relie.db` as [Relie Desktop](https://github.com/jamp-scp28/relie), or completely standalone.

![Node.js: >=22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933.svg)
![Dependencies: 0](https://img.shields.io/badge/Dependencies-0-blue.svg)
![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)

---

## Why `relie-core`?

[Relie Desktop](https://github.com/jamp-scp28/relie) is a native Windows application (Rust + GPUI) with an Ops Radar, Omnibar, tray Island, and local GPU voice. However, there are many environments where installing or running a `.exe` / desktop installer isn't permitted or practical:

- **Locked-down corporate workstations** where endpoint policies block unsigned executables or `.msi`/`.exe` installers.
- **Remote & headless environments** such as SSH sessions, jump boxes, devcontainers, WSL, or CI/build servers where only a terminal and Node.js are available.
- **Terminal-first workflows** where you want keyboard-driven mission control directly inside your shell or multiplexer without leaving the terminal.

`relie-core` solves this by packaging Relie's core orchestration—goals, sessions, live chat, message queuing, briefs, proposals, and parallel batches—into a **zero-dependency Node.js CLI** (`node:sqlite`, `node:util`, `node:test`). Clone the repository and run it with `node`; there is no build step, no native binary, and no `npm install` required.

---

## How it relates to Relie Desktop

`relie-core` and **Relie Desktop** share the same SQLite database (`relie.db`) and domain model:

- **Shared `relie.db`:** Both tools read and write the same workspace database (opened with `busy_timeout = 5000`). Relie Desktop owns schema migrations; `relie-core` never alters the schema and refuses to write if `PRAGMA user_version` is newer than its `SUPPORTED_SCHEMA` (`1`).
- **Desktop-connected or standalone:** When the Relie Desktop server is running, mutations (starting batches, approving steps, sending chat turns) can route through its local HTTP API. When the desktop app is **not** installed or running, `relie-core` automatically falls back to its built-in standalone engine (`standalone-api.mjs` + `runner.mjs`), spawning `claude` / `agy` directly and updating `relie.db` itself.
- **Standalone grants, approvals & turn context:** In standalone mode, `createSession`, `startForGoal`, and `sendMessage` automatically resolve `@mentions`, plain-text link names, project-linked repositories (`project_items`), and `ref:<Project>` into `sessions.dirs` (`--add-dir`), persist them on the session, and append the approved-folders, project, brief, and `/skill` note to headless `claude -p` turns (with `--permission-mode acceptEdits`, `--input-format stream-json`, and `--permission-prompt-tool stdio` by default). Interactive `can_use_tool` permission requests and `AskUserQuestion` prompts are surfaced as pending approvals (persisted under `<workspace>/.relie-core/approvals/`) so you can allow once, allow for the session (`Shift+A`), or deny directly from Cockpit or Chat.

| Capability | Relie Desktop | `relie-core` |
| :--- | :--- | :--- |
| **Distribution** | Windows `.exe` / `.msi` installer | Clone & run with Node.js `>= 22.13` (0 deps) |
| **Environments** | Windows 10/11 desktop | Any terminal (Windows, macOS, Linux, SSH, containers) |
| **UI** | Native GPUI windows (Ops Radar, Omnibar, Console, Island) | Interactive terminal Cockpit (`relie cockpit`) & Chat TUI |
| **Goals, Sessions & Briefs** | Full support (`relie.db`) | Full support (shared `relie.db`) |
| **Live Chat, Queue & Approvals** | Console & Island | Terminal Chat (`Enter` / `relie chat <id>`) with `/queue`, `/stop`, `/approvals` (`Ctrl+A`) and standalone tool approvals |
| **Parallel Batches** | Worktrees, preflight security/codemap, Decision Packets | Batch inspection & orchestration (`relie batch ...`) |
| **CLI Resume** | Integrated | Direct handoff (`claude --resume`, `agy --conversation`) |
| **Local GPU Voice, Tray & Hotkeys** | Built-in (Parakeet STT, Kokoro TTS, `Ctrl+Alt+K/S`) | Not included (terminal-only) |

---

## Features

- **Zero-install, zero-dependency:** Uses Node.js built-ins (`node:sqlite`, `node:util` `parseArgs`, `node:test`). Nothing to compile or install.
- **Interactive Terminal Cockpit (`relie cockpit`):**
  - **Goals tab** (default): Goals grouped by category and project; goals waiting on you are marked `!` and listed first.
  - **Sessions tab:** Project-grouped sessions with live status markers—cyan `●` running, green `●` finished since you last opened it, `○` seen—plus collapsed-project unread counts (`N new`). Seen state is stored in `~/.relie-core/cockpit-seen.json`.
  - **Config tab (`3`):** Manage linked repositories, projects, notes, and reminders directly from the cockpit.
  - **Files tab (`4`):** Browse workspace and linked repository trees (`links.path`), preview files, fuzzy-find (`/`), content-search (`?`), open files in `$VISUAL`/`$EDITOR` (`e`), or launch a new session prefilled with the selected path (`n`).
  - **Filtering & grouping:** Filter live with `/` (matches title, project, `#goal`, engine, status), cycle goal filters (`F`: `all` → `goals` → `no-goal`), or group sessions by goal (`b`).
  - **Desk notifications:** While the cockpit is open, it rings the terminal (OSC 9 + BEL) when a session finishes or fails, an approval starts waiting, or a batch stops running; events in the same tick are folded into one. Windows Terminal turns the bell into a sound and/or taskbar flash (profile → Advanced → *Bell notification style*); WezTerm, iTerm2, Ghostty and others show a desktop notification. Keeps firing while a chat or resumed CLI is on screen. Set `RELIE_NOTIFY=off` to disable.
  - **New session composer (`n`):** Pick engine (`Ctrl+E`), model (`Ctrl+O`), project (`Ctrl+P`), or toggle `goal:` mode (`Ctrl+G`), with `/` skill and `@` repo/plugin/project completions.
- **Live Chat Window (`relie chat <id>` or `Enter` in Cockpit):**
  - Stream live agent transcripts and send follow-up turns without leaving the cockpit (or open in a dedicated window with `w`).
  - Queue upcoming prompts while a turn is running (`/queue <prompt>`, `/queue rm <index>`).
  - Control the session inline with `/stop`, `/close`, `/goal <id>`, and `/approvals` (`Ctrl+A`; `a`/`y` allow once, `A`/`Shift+A` allow for session, `d`/`n` deny).
  - Multi-line input wrapping and clipboard image paste (`Alt+V` / `Ctrl+V`).
- **Direct CLI Resume (`relie resume <id>`, `R`, `W`):**
  - Spawns the underlying CLI directly (`stdio: 'inherit'`, `shell: false`, `cwd` set to the workspace):
    - `claude` sessions with a `cli_id` run `claude --resume <cliId>` with `--add-dir <dir>` for each granted directory.
    - `agy` sessions with a `cli_id` run `agy --conversation <cliId>`.
  - When the resumed CLI exits, the cockpit reloads `relie.db` and returns control to the TUI.
- **Goals, Proposals & Briefs:**
  - Create and transition goals (`goal add`, `goal status`, `goal note`), review open proposals and parked items (`board`, `decide`, `step approve|dismiss`), and print compact project briefs (`relie brief`) built directly from `relie.db`.
- **Parallel Batches:**
  - List, inspect, start, merge, cancel, resolve, review, and trigger fix waves for parallel worktree batches (`relie batch ...`).
- **Unattended Worker & Scheduled Jobs (`relie worker`, `relie job`):**
  - Run `relie worker` (or `relie worker --once` for a single tick) to process one session at a time across autopilot goals (capped at 10 steps per goal per run) and due scheduled jobs. Holds `<workspace>/.relie-core/worker.lock` (reclaimed when stale after 90s) and stops cleanly on `Ctrl+C`.
  - **Auto worker (`autoWorker: true`, off by default):** new goals get autopilot on, and the open cockpit (`relie cockpit` or `relie-ui`) runs the worker loop inside its own process, logging to `<workspace>/.relie-core/worker.log`. No background worker process is launched; quitting the cockpit stops the worker and its agents. Goals added from the plain CLI wait for a cockpit or `relie worker`. Changing the setting takes effect the next time the cockpit starts.
  - **Approvals:** Unattended worker turns only run on `claude` sessions and auto-allow routine read-only/check commands (`git status/diff/log/show`, `npm test/build/lint`, `cargo test/build/check`, `node --test`); non-routine tool requests wait for approval or deny on timeout. Scheduled jobs created via `relie job add` start unapproved and must be explicitly approved with `relie job approve <id|name>` in an interactive TTY (typing `yes`) before the worker runs them.
  - **Desktop deferral:** On each tick, the worker checks whether Relie Desktop's local API is `reachable()`; when Desktop is running, the worker skips the tick so Desktop remains the sole orchestrator.
- **Automation-friendly:**
  - `--json` output across CLI commands and `relie cockpit --snapshot` for single-frame rendering in scripts and tests.

---

## Two terminal UIs

| Command | What it is | Code |
| :--- | :--- | :--- |
| `node bin/relie-ui.mjs cockpit` | Richer UI built on [Ink](https://github.com/vadimdemedes/ink). Installs its `ui/` dependencies on first run (`--no-install` skips it); if that fails, opens the cockpit below. | `bin/relie-ui.mjs`, `ui/` |
| `relie cockpit` | Zero-dependency UI. The features and shortcuts in this README describe this one. | `src/app/` |

---

## Requirements

- **Node.js `>= 22.13`** (required for built-in `node:sqlite`).
- **`claude` and/or `agy` CLI** installed on `PATH` if you plan to run, chat with, or resume agent sessions.
- A **Relie workspace** containing `relie.db` (created by Relie Desktop or initialized in your workspace).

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
3. `RELIE_WORKSPACE` environment variable, or auto-discovery from the current directory.

---

## CLI Reference

```text
Usage: relie <command> [options]
```

| Command | Description |
| :--- | :--- |
| `ls` | Show category → project → session tree |
| `sessions [--open\|--closed] [-q <text>]` | List sessions |
| `session <id>` | Show session details and turns |
| `cockpit [--snapshot] [--tab <goals\|sessions>]` | Open the interactive terminal cockpit (or print one frame) |
| `chat <id>` | Open the live chat window for a session |
| `resume <id>` | Resume a `claude` or `agy` session directly in this terminal |
| `goal list` | List goals and groups |
| `goal show <id>` | Show goal details and recent events |
| `goal add <title> [--project <name>]` | Create a new goal |
| `goal status <id> <to> [--reason <txt>]` | Transition goal status |
| `goal note <id> <text>` | Add a note event to a goal |
| `board` | Show open proposals and parked items |
| `decide <id> accept\|decline\|park` | Act on a proposal |
| `step approve\|dismiss <id>` | Approve or dismiss a step proposal |
| `batch list [--goal <id>]` | List parallel batches |
| `batch show <id>` | Show batch details, tasks, and reviews |
| `batch start --goal <id> [--concurrency <n>] [--engine <claude\|agy>] [--model <id>] [--auto] [--pr]` | Start a batch from a goal's step proposals (`--pr`: land as a GitHub PR instead of merging) |
| `batch finish <id> merge\|pr` | Choose how a batch lands: merge into base, or push its branch and open a PR with `gh` |
| `batch merge\|pr\|cancel\|resolve <id>` | Merge, open a PR for, cancel, or resolve a batch |
| `batch review <id> [--profile <name>]` | Start a review on a batch |
| `batch fix <id> [--review <id>]` | Spawn a fix wave for a batch |
| `job list\|add\|approve\|pause\|resume\|rm` | Manage scheduled background jobs (`add` uses `--every <min> --prompt <text>`, `approve` requires TTY) |
| `worker [--once]` | Run unattended autopilot goals and approved scheduled jobs (`Ctrl+C` stops cleanly) |
| `brief [--project <p>] [--goal <id>] [--only <list>] [--since <days>] [--all] [--tldr]` | Print the agent brief |

**Global options:** `--json`, `--db <path>`, `--workspace <path>`, `-h` / `--help`.

---

## Cockpit & Chat Shortcuts

Press `?` inside `relie cockpit` at any time for the full shortcut reference.

| Context | Keys | Action |
| :--- | :--- | :--- |
| **Anywhere** | `Tab` / `1` / `2` | Switch between Goals and Sessions tabs |
| | `n` | Open new-session composer (`Ctrl+E` engine, `Ctrl+O` model, `Ctrl+P` project, `Ctrl+G` goal mode) |
| | `A` | Open pending approvals overlay |
| | `?` / `q` / `Ctrl+C` | Toggle help / quit |
| **Goals** | `↑` `↓` / `k` `j` | Move selection (`!` = needs you) |
| | `d` `f` / `[` `]` | Jump to previous / next project |
| | `Enter` / `→` | Open goal |
| **Sessions** | `↑` `↓` / `k` `j` / `PgUp` `PgDn` | Move selection / page |
| | `Enter` / `w` | Open live chat here / in its own window |
| | `→` / `v` | View transcript (expands collapsed project) |
| | `R` / `W` | Resume raw CLI (`claude`/`agy`) here / in its own window |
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

## Architecture & Tests

The codebase mirrors `relie/server/src` in Relie Desktop:

```text
relie-core/
├── bin/
│   └── relie.mjs              CLI entry point
├── src/
│   ├── domain/                Pure rules (goals, batches, paths)
│   ├── infra/
│   │   ├── db/                SQLite adapters (mod, goals, sessions, batches, board, projects)
│   │   ├── api.mjs            Relie Desktop HTTP API client
│   │   ├── standalone-api.mjs Standalone fallback engine when Desktop isn't running
│   │   └── runner.mjs         Direct CLI process spawner (claude / agy)
│   ├── app/                   Use cases & TUIs (cockpit, chat, compose, brief, resume, views/)
│   └── api/cli/               Argument parsing, command dispatch, and formatting
└── test/                      Unit & integration tests using in-memory SQLite fixtures
```

Run the test suite (no external dependencies required):

```sh
npm test
```

---

## License

`relie-core` is free software: you can redistribute it and/or modify it under the terms of the **GNU General Public License v3.0 or later**. See [`LICENSE`](LICENSE).

In short, you can use, study, change, and share it. If you distribute a modified version, you must share its source under the same license.

© 2026 Jorge Molano
