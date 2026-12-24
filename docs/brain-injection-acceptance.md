# Batch 96 Brain injection acceptance

Baseline main at 34e5527. The audit found commits for tasks 1–3 only. The last replies for tasks 4–6 were individual quota alerts despite an idle provider exit. The integration patch completes those tasks and treats that specific provider alert as failure.

## Observations

- [R1] The original audit prompt in test/brain-injection-acceptance.test.mjs competes with eight reasoning rules in a temporary SQLite fixture. Both built-in Git checks appear with their titles in the outgoing note. The test uses stable check IDs instead of production database row numbers. A one-token budget records both omitted check IDs and reasons in brain_turn_deliveries.omitted_checks_json.
- [R2] The 20-turn test checks every outgoing note. Checks and the always rule appear on 1, 5, 7 (correction), 10, 15 and 20. Retired, inbox and explicitly hidden checks stay absent. The separate 12-turn test covers coordinator scope, loop step transitions, pasted data and empty selections.
- [R3] A failed first send leaves zero injections. A retry records both checks against its own user turn. Duplicate callbacks count once. The runner tests exercise actual local subprocess pipes, simulated engine traffic, queued turns, failed spawns and failed writes. The delivery boundary is a successful transport handoff. It cannot prove inference, compliance or retention after compaction. Historical null turn IDs remain unchanged. External pre-prompt hooks without a Relie transport callback retain legacy accounting.
- [R4] test/batch-brain.test.mjs observes the goal rule and force-push check in worker, resolver, corrective and review notes and joins them to user turn IDs. It also reproduces the quota alert with a successful process exit and expects a blocked batch.
- [R5] Run node --test --test-timeout=300000 test/brain*.test.mjs test/*batch*.test.mjs and node --test --test-timeout=300000 test/runner-delivery.test.mjs. The repository has no separate root build script.
- [R6] Claude hook subprocesses receive synthetic tool requests for Bash and PowerShell and return allow or deny decisions. Antigravity hook tests also use synthetic calls. Claude CLI and ACP registration and Codex stdin delivery are covered independently. No live provider was used. Codex pre-tool enforcement remains unconfirmed. No Git enforcement test executes the prohibited command.

## Repository checks

The full run uses npm test -- --test-concurrency=4. Nine failures also reproduce with main modules loaded from Git. They affect CLI facts and retro, two shell-name guard assertions, two web route fixtures, worker pacing and two goal loop tests. The audit leaves these separate baseline issues unchanged. A higher-concurrency run also hit a transient Windows worktree cleanup lock, which did not reproduce in the focused run.

## Follow-up to review 11

The original task sessions for T4, T5 and T6 stopped at quota. Commit f9097ce completed these tasks in the integration worktree. Evaluate the combined diff from main, including the recovery changes. The original worker summaries describe the failed attempts.

- T4 has delivery assertions in brain-metrics.test.mjs and brain-injection-acceptance.test.mjs. The older origin fixture now acknowledges transport handoff.
- T5 now runs a standalone worker scenario and links the corrective worker to the persisted fix task by session ID. The test checks every outgoing agent note and its injection records. Prior-wave findings remain in the handoff note. Matching uses the assigned task to avoid treating pasted findings as user intent.
- T6 exercises the CLI hook adapters in local subprocesses. The Codex shell probe allows a status request and denies a reordered force flag. Claude exercises Bash and PowerShell. The ten audit records cover five allowed and five blocked evaluations across engines. No real command is executed by these probes. Automatic Codex hook installation and live enforcement are outside the approved implementation scope and remain unverified.
