# Study-only cleanup

Implemented against main at `2f77204`. Study now opens for both fresh browsers and profiles that previously selected Classic. The web server and automation CLI remain separate launchers.

## What changed

- Moved configuration mutations and batch launch requests into `src/app/config-actions.mjs` and `src/app/batch-launch.mjs`. The worker and web server use the same batch request builder.
- Moved shared view helpers and outputs into `web/public/components/study/`. Removed the Classic shell, layout preference, switch, shortcut, React Flow assets, and unused terminal interfaces.
- Preserved the pin and seen stores, child process environment handling, worker hosting, engine resume, and JSON commands. The [README](../../README.md) covers upgrading from terminal commands.
- Captured the map, composer, and batch views in Chrome using fictional data. The batch image shows task progress during execution.

## Verification

- 97 focused tests passed across Study navigation, chat, approvals, CLI, configuration, batch gating, and HTTP integration.
- The full suite reported 1,159 passes and 10 failures. The same 10 cases failed in a separate baseline checkout with the existing runner, Codex configuration and turn-note edits. They cover CLI goal and retro behavior (2), EDR checks (3), Brain configuration (1), loop routes (1), and worker behavior (3).
- A separate smoke test launched `bin/relie-web.mjs` against a temporary SQLite workspace, followed its sign-in link in Chrome, opened the composer, and checked the page width at 390 pixels. The automated CLI returned the sample goal after web startup. Running the read-only goal list first against the bare test schema produced a database write error.
- The browser screenshots use synthetic API responses. The smoke test used a real local server. Neither launched paid agent sessions or changed a live workspace.
