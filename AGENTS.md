# Agent Rules (relie-core)

- **Max 5-minute test timeout:** Always run `node --test` with `--test-timeout=300000` (5 minutes max; already configured in `npm test`) so no hung test can stall a session indefinitely.
- **Clean up Ink & SQLite handles in `finally`:** Any test rendering an Ink component (especially views with polling `setInterval` timers like `BatchView` or `CockpitApp`) or opening SQLite must wrap assertions in `try { ... } finally { instance?.unmount(); db.close(); }` so assertion failures cannot leak open timers and hang the test runner.
- **Strip ANSI before matching TUI text:** Strip ANSI escape sequences (`str.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')`) before asserting formatted Ink/ANSI output.
