# Relie Core

Run AI coding sessions from a local web workspace. **Study** puts the main conversation, parallel tasks, and decisions waiting for you on one map.

![Study map showing a dashboard release, three side sessions and a five-step loop](docs/images/study.png)

## Open Study

You need **Node.js 22.13 or newer**. On a fresh machine without a workspace (or when `--setup` / `RELIE_SETUP=1` is passed), `relie-web` starts an authenticated two-screen setup wizard before opening SQLite or starting the worker—letting you create a Desktop-compatible `relie.db` or open an existing workspace, probe `claude` / `codex` / `agy` readiness, and pick a default Study agent. The chosen workspace is saved in `~/.relie-core/onboarding.json` and `defaultAgent` in `<workspace>/settings.json`; you can reopen setup anytime from **Config → Settings → Reopen setup** or `--setup`.

From the repository root, run:

```sh
node bin/relie-web.mjs
```

You can also point directly to an existing workspace (including a [Relie Desktop](https://github.com/jamp-scp28/relie) workspace; Desktop can stay closed while the standalone runner handles sessions):

```sh
node bin/relie-web.mjs --workspace "/path/to/workspace"
```

Open the private sign-in link printed next to **Open**. Keep the process running while you work. Press **Ctrl+C** to stop it. The web app needs no build or package installation.

## Start a goal

Press **Ctrl+K** and describe what you want to finish. Choose a project, an engine, and optionally a loop. Press **Enter** to start. For local engines such as Claude Code, Codex, or Antigravity, install and sign in to the engine first.

![Study composer with a draft goal for weekly reports](docs/images/composer.png)

## Follow the work

- **Map** shows how sessions and batches connect. Press **j** or **k** to move through the sidebar, or **Ctrl+P** to search.
- **Chat** opens a conversation where you can answer questions and review tool requests.
- **Batch** groups work by wave. Select a task to inspect its status or open the batch panel for review.

![Study Batch view showing dashboard tasks and their execution status](docs/images/batch.png)

The screenshots use fictional projects and sessions.

## Automation and upgrades

Study is the only interactive Relie Core interface. Saved Classic layout preferences are ignored. Use `relie-web` in place of `relie-ui`, `relie cockpit`, or `relie chat`.

Scripts that used `relie cockpit --snapshot` should request the data they need with `relie sessions --json`, `relie goal list --json`, or `relie board --json`. These commands return structured data instead of a rendered terminal frame.

See the [CLI and configuration guide](docs/cli.md) for provider setup, commands, and troubleshooting, or try the [ticket-to-production loop](docs/loops/README.md).

## Development

Run `npm test` from the repository root. The server lives in `web/server/`, the Study views in `web/public/components/study/`, and the shared application logic in `src/app/`.

[GPL-3.0-or-later](LICENSE) · © 2026 Jorge Molano
