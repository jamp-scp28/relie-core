# Automation and configuration

Run commands from the repository root using `node bin/relie.mjs`. The examples below use the shorter `relie` command available after `npm link`. `relie` locates `relie.db` via `--db <path>`, `--workspace <path>`, `RELIE_WORKSPACE`, walking up from the current directory, saved onboarding in `~/.relie-core/onboarding.json`, or legacy `<home>/source/relie-workspace`. Pass `--setup` to `node bin/relie-web.mjs` to reopen Study onboarding.

For agent sessions, install and authenticate the corresponding engine. Use `RELIE_CODEX_BIN` or `RELIE_AGY_BIN` if automatic discovery fails. For DeepSeek or a custom endpoint, configure the provider in Study and run `relie acp install` for the optional transport. PR workflows also need an authenticated `gh`.

## CLI Reference

```text
Usage: relie <command> [options]
```

Run `relie --help` for the full command list.

| Command | Description |
| :--- | :--- |
| `ls` | Show category → project → session tree |
| `sessions [--open\|--closed] [-q <text>]` | List sessions |
| `resume <id>` | Hand a session back to its engine |
| `session <id> [--full]` | Show session details and turns |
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
| `settings show\|set` | Permission modes, models, `autoWorker`, `acpMode`, `reviewCards` (`always` / `auto` / `off`), stacked-PR options |
| `brief [--project <p>] [--goal <id>] [--only <list>] [--since <days>] [--all] [--tldr]` | Print the agent brief |

**Global options:** `--json`, `--db <path>`, `--workspace <path>`, `-h` / `--help`.

## Environment variables

| Variable | Purpose |
| :--- | :--- |
| `RELIE_WORKSPACE` | Workspace folder containing `relie.db` |
| `RELIE_NO_AUTO_INSTALL=1` | Never auto-install `acp/` dependencies |
| `RELIE_WEB_PORT`, `RELIE_WEB_TOKEN` | Port and auth token for `relie-web` |
| `RELIE_SETUP` | Force `relie-web` to open onboarding setup (`1`/`true`/`yes`) |
| `RELIE_ONBOARDING_PATH` | Override `~/.relie-core/onboarding.json` location |
| `RELIE_AGY_BIN` | Path of the `agy` binary |
| `RELIE_CODEX_BIN` | Path of the `codex` binary (auto-discovered from `PATH`, `~/.codex/config.toml`, or WindowsApps MSIX if unset) |
| `RELIE_ACP=1`, `RELIE_CLAUDE_ACP_ENTRY` | Force the ACP transport / point to a custom Claude ACP entry |
| `RELIE_APPROVAL_TIMEOUT_MS` | How long a standalone tool approval waits before denying |

## Troubleshooting

- If no workspace is found, check that the folder contains an initialized `relie.db`. Use `--db <path>` to select the file directly.
- If the browser cannot sign in, reopen the link printed by the running server. Use `--new-token` to rotate it.
- If the default port is occupied, pass `--port 0` to pick an available port for this run.
