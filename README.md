# Relie Core

Relie Core is a local workspace for AI coding agents. Its web app, **Study**, groups chats, parallel tasks, and reviews by goal. See what’s running, what’s blocked, and who needs your input without checking every terminal tab.

![Study map connecting the main session for mobile offline mode to a parallel batch and a four-step release workflow](docs/images/study.png)

## What you can do

- **Delegate work.** Assign research, planning, coding, and review to separate sessions. Follow each conversation and inspect its outputs from the same goal.
- **Manage usage.** Pick an engine, model, and effort level or let [adaptive routing](docs/adaptive-brain.md) weigh remaining quota, budgets, and past results. See why Relie made each choice.
- **Run parallel batches.** Split tasks across isolated Git worktrees, order them in waves, retry failures, and review the combined changes.
- **Review and ship.** Answer questions, approve tool requests, and comment on diffs and diagrams. Merge locally or use an authenticated `gh` CLI to open one pull request or a stack.
- **Automate workflows.** Schedule recurring jobs or let Autopilot run reusable loops with approval checkpoints. Try the [Jira ticket to GitHub PR loop](docs/loops/README.md).
- **Build project memory.** Save notes and playbook rules, refine loops through retrospectives, and review rules that Relie’s Brain suggests from past corrections.
- **Use voice on Windows.** [Relie Island](web/island/README.md) can transcribe commands with a Groq or DeepSeek key. A Groq key also enables desktop controls.

## Get started

Study requires **Node.js 22.13 or newer** and runs without a package install or build step. To run agents, install and sign in to **Claude Code**, **Codex**, or **Antigravity**. For **DeepSeek** or custom endpoints, see [provider setup](docs/cli.md).

Start Study from the repository root.

```sh
node bin/relie-web.mjs
```

1. Follow the private link next to **Open**. If no workspace is found, setup helps you create or open one and choose a default agent.
2. Press **Ctrl+K**, describe your goal, choose a project and agent, then press **Enter**.
3. Follow progress on the **Map**, open **Chat** to reply, or inspect tasks in **Batch**. Use **Ctrl+P** to find existing work and **Ctrl+J** for a quick chat.

Press **Ctrl+C** to stop the server. Restart with `--setup` to reopen setup or `--workspace "/path/to/workspace"` to use an existing [Relie Desktop](https://github.com/jamp-scp28/relie) workspace. Desktop can stay closed.

<details>
<summary>See the goal composer and a running batch</summary>

Choose a model, effort level, or loop before starting a goal.

![New goal composer with a draft request for weekly workspace reports and selectors for the engine, model, effort, and loop](docs/images/composer.png)

In **Batch**, the offline banner and sync logic run in parallel. End-to-end tests wait for both to finish.

![Offline mode batch with two completed tasks, two running tasks, and end-to-end tests queued for the third wave](docs/images/batch.png)

All screenshots use fictional projects and sessions.

</details>

## CLI and development

The [automation CLI](docs/cli.md) works with the same local SQLite workspace.

```sh
node bin/relie.mjs goal list --json
node bin/relie.mjs sessions --json
node bin/relie.mjs board --json
```

<details>
<summary>Upgrading from Classic or the terminal UI</summary>

Use `relie-web` in place of `relie-ui`, `relie cockpit`, or `relie chat`. Study ignores saved Classic layouts. The JSON commands above replace `relie cockpit --snapshot`.

</details>

Run `npm test` from the repository root.

[MIT License](LICENSE) · © 2026 Jorge Molano
