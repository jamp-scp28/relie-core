# Agent Rules (relie-core)

- **Max 5-minute test timeout:** Always run `node --test` with `--test-timeout=300000` (5 minutes max; already configured in `npm test`) so no hung test can stall a session indefinitely.
- **Clean up web and SQLite handles in `finally`** so polling timers and database handles close even when assertions fail.
