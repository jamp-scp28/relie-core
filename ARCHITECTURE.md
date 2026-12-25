# Architecture — Startup & Onboarding

This document describes the actual startup paths, workspace discovery, database opening, web server/Study boot, and agent command resolution implemented in `relie-core`.

## Entry Points

| Binary | Entrypoint | Primary Flow |
| :--- | :--- | :--- |
| `relie-web` | [bin/relie-web.mjs](bin/relie-web.mjs) `main` | Evaluates `getSetupStatus`, resolves web access config, starts the authenticated HTTP/SSE server via `runWeb` → `startSetupServer` before opening SQLite when setup is required, and activates `openDb`, `connectApi`, `hostWorker`, and Study routes once a valid workspace is active (immediately or on `/api/setup/complete`). |
| `relie` | [bin/relie.mjs](bin/relie.mjs) → [src/api/cli/index.mjs](src/api/cli/index.mjs) `runCli` | Parses global/config flags (`detectConfigCommand` / `parseCliArgs`), resolves DB/workspace, opens SQLite, dispatches command. |
| `relie-ui` *(deprecated)* | [bin/relie-ui.mjs](bin/relie-ui.mjs) `main` | Validates `--tab` (`goals`, `sessions`, `config`, `files`), resolves DB/workspace, opens SQLite, optionally installs `ui/` Ink deps (`ensureUiDependencies`), starts `hostWorker`, and launches `runInkCockpit` ([ui/index.mjs](ui/index.mjs)) or zero-dep `runCockpit` ([src/app/cockpit.mjs](src/app/cockpit.mjs)). |

## Workspace Discovery & Onboarding State

### Workspace Resolution (`findWorkspace`)

[src/api/cli/args.mjs](src/api/cli/args.mjs) `resolveDbPath({ db, workspace, env, cwd })` resolves the SQLite path in this order:

1. `--db <path>` → `resolve(cwd, db)`
2. `--workspace <path>` → `dbPath(resolve(cwd, workspace))`
3. [src/domain/paths.mjs](src/domain/paths.mjs) `findWorkspace({ env, cwd, homeDir, onboardingFile })`:
   1. `env.RELIE_WORKSPACE` (resolved against `cwd`)
   2. Walk up from `cwd` (`findWorkspaceInCwd`) looking for `relie.db`
   3. Saved onboarding workspace in `<home>/.relie-core/onboarding.json` (when `version === 1`, `completedAt` is non-empty, and the saved directory exists with `relie.db`)
   4. Legacy Desktop location `<home>/source/relie-workspace` if it exists on disk
   5. Otherwise returns `null`

If `findWorkspace` returns `null`, `resolveDbPath` throws `CliError` for [bin/relie.mjs](bin/relie.mjs) (except `relie settings`, which falls back to `cwd`) and [bin/relie-ui.mjs](bin/relie-ui.mjs). By contrast, [bin/relie-web.mjs](bin/relie-web.mjs) does **not** call `resolveDbPath` or throw when no workspace exists; it delegates to `getSetupStatus` and starts the authenticated pre-database setup server so users can create or choose a workspace in Study.

### Onboarding Persistence & Setup Status

[src/infra/onboarding.mjs](src/infra/onboarding.mjs) manages first-run detection and persisted setup state in `<home>/.relie-core/onboarding.json` (overridable via `file`, `homeDir`, `env.RELIE_ONBOARDING_PATH`, `env.USERPROFILE`, or `env.HOME`):

- `ONBOARDING_VERSION = 1`
- `readOnboarding(opts)` reads and normalizes `{ version, completedAt, workspace, ... }`, returning `null` if missing or invalid JSON.
- `saveOnboarding(data, opts)` validates `version`, `completedAt`, and `workspace`, writes to a same-directory temporary file with mode `0o600`, and atomically replaces `onboarding.json` via `renameSync`.
- `getSetupStatus(opts)` evaluates `needsSetup`, `ready`, `reason`, overrides (`--db`, `--workspace`, `RELIE_WORKSPACE`, `cwd` containing `relie.db`, or manual `reopen` / `setup` / `RELIE_SETUP`), legacy workspace detection (`<home>/source/relie-workspace/relie.db` when no completed v1 onboarding exists), version mismatches, and stale/missing workspace paths.

## `relie-web` Startup Sequence

1. **CLI & Setup Status (`bin/relie-web.mjs`, `src/infra/onboarding.mjs`)**:
   - Parses `-w/--workspace`, `--db`, `-p/--port`, `-t/--token`, `--new-token`, `--setup`, `-h/--help`.
   - Calls `getSetupStatus({ env, cwd, homeDir, file, workspace, db, setup })` without calling `resolveDbPath`.
2. **Access Config (`web/server/access.mjs`)**:
   - `resolveWebConfig` reads `<workspace>/.relie-core/web.json` (`readWebAccess`) when `setupStatus.workspaceValid` is true and applies overrides (`--port` / `RELIE_WEB_PORT`, `--token` / `RELIE_WEB_TOKEN`, `--new-token`, or `DEFAULT_WEB_PORT = 4317`).
3. **Conditional Pre-DB vs. Active Runtime (`bin/relie-web.mjs`, `web/server/index.mjs`, `web/server/setup.mjs`)**:
   - **When `setupStatus.needsSetup` is `false`:** `bin/relie-web.mjs` opens SQLite via `openDb` ([src/infra/db/mod.mjs](src/infra/db/mod.mjs) — `PRAGMA busy_timeout = 5000`, `PRAGMA foreign_keys = ON`, `PRAGMA user_version <= SUPPORTED_SCHEMA`), connects Desktop/standalone API via `connectApi` ([src/infra/standalone-api.mjs](src/infra/standalone-api.mjs)), and starts `hostWorker` ([src/app/worker-host.mjs](src/app/worker-host.mjs)) if `autoWorker === true`.
   - **When `setupStatus.needsSetup` is `true`:** `runtime.db` remains `null` and neither `connectApi` nor `hostWorker` runs until setup completes.
   - `startWithFallback` calls `runWeb` ([web/server/index.mjs](web/server/index.mjs)), which always boots via `startSetupServer` ([web/server/setup.mjs](web/server/setup.mjs)) → `startWebServer` ([web/server/http.mjs](web/server/http.mjs)) on `127.0.0.1` with static serving from `web/public`, host/origin checks, token/cookie auth (`relie_token`), and authenticated `/api/setup/{status,workspace,agents,complete}`.
   - While no DB runtime is attached, non-setup `/api/*` endpoints (including `/api/snapshot`) return HTTP `503` (`needsSetup: true`).
4. **Setup Completion, Bootstrap & Study Activation (`src/infra/db/bootstrap.mjs`, `src/infra/agent-readiness.mjs`)**:
   - `POST /api/setup/workspace` validates the path (`validateWorkspacePath`) and calls `initializeWorkspace` (`openDb` + `SCHEMA_SQL` from [src/infra/db/schema.mjs](src/infra/db/schema.mjs) transactionally without overwriting existing data; [test/fixtures/schema.mjs](test/fixtures/schema.mjs) re-exports the same schema).
   - `GET`/`POST /api/setup/agents` runs `checkAgentReadiness` (`claude`, `codex`, `agy`) with bounded non-shell probes and redacted output.
   - `POST /api/setup/complete` runs `initializeWorkspace`, saves `~/.relie-core/onboarding.json` (`saveOnboarding`), and invokes `onComplete` to open `relie.db`, connect `api`, start `hostWorker`, persist `<workspace>/.relie-core/web.json` (`writeWebAccess`), attach Study routes (`createRoutes`, `createGoalRoutes`, `createConfigRoutes`, `/api/snapshot`, `/api/tree/:id`), and start the `1500ms` SSE broadcaster on `/api/events`.
5. **Study Frontend (`web/public/index.html`, `web/public/main.mjs`, `web/public/components/onboarding.mjs`)**:
   - `index.html` loads `study.css`, `onboarding.css`, vendored React/ReactDOM/ReactFlow UMD scripts, and `./main.mjs`.
   - `main.mjs` `createApp` queries `/api/setup/status` (forwarding `?reopen` / `?setup` query params). When `needsSetup` is true, it mounts `createOnboarding` before connecting `/api/events` or fetching `/api/snapshot`; once setup completes (or if reopened setup is dismissed when a runtime is already initialized), it applies `defaultAgent` and boots Study (`createStudyCockpit`, [web/public/components/study/cockpit.mjs](web/public/components/study/cockpit.mjs)).

## Agent Binary & Transport Resolution

[src/infra/runner.mjs](src/infra/runner.mjs) `buildRunnerCommand(engine, opts)` resolves agent execution without spawning a shell:

- **ACP transport** (`opts.transport === 'acp'` and `engine !== 'codex'`): `buildAcpCommand` uses `RELIE_AGY_BIN` or `'agy'` (`['acp', ...]`) for Antigravity, and `resolveClaudeAcpEntry` (or `ensureClaudeAcpInstalled` / `'claude-agent-acp'`) for Claude/DeepSeek.
- **Claude Code** (`claude`): invokes `'claude'` with `buildClaudeArgs` (`-p --output-format stream-json --input-format stream-json ...`).
- **Antigravity** (`agy`): invokes `opts?.env?.RELIE_AGY_BIN || 'agy'` with `buildAgyArgs`.
- **Codex** (`codex`): invokes [src/infra/codex-config.mjs](src/infra/codex-config.mjs) `resolveCodexBin(opts?.env)` (checking `RELIE_CODEX_BIN`, `CODEX_CLI_PATH`, `PATH`, `$CODEX_HOME/config.toml`, `WindowsApps`, `$CODEX_HOME/.sandbox-bin`, falling back to `'codex'`) with `buildCodexArgs`.

## Loop questions and review v1

The loop worker detects `<loop-questions>` with [parseLoopQuestions](src/domain/loop-questions.mjs).
[readGoalPause](src/app/loop-pause.mjs) reads the latest assistant turn, and
`answerGoalPause` uses `formatQuestionAnswers` for the plain-text reply. Legacy questions
retain string options, generated IDs when missing and the existing Other behavior.
Typed questions may also supply `kind`, `impact`, `target_id`, `requires_consent` and
`default`. Invalid suggestions and defaults are dropped without losing the pause.

### Review boundary

[parseReview](src/domain/review.mjs) reads the latest `<review>…</review>` JSON block,
optionally fenced inside the tags. Missing, malformed, incomplete or unsupported
reviews return `null` so callers can preserve the original Markdown. The pure
`validateReview(review)` and `validateReviewDelta(review, delta)` functions return
their checked input or throw `TypeError`. They perform no I/O.

```json
{
  "v": 1, "id": "retry_review", "rev": 2, "provenance": "worker.mjs:40",
  "thesis": "Add idempotency keys before enabling retries.",
  "blocks": [{"kind":"diff","target_id":"write","before":"save()","after":"save(key)"}],
  "risks": [{"target_id":"duplicate","severity":"high","text":"A write could run twice."}],
  "disclosures": [{"target_id":"trace","title":"Trace","summary":"Inspect the duplicate request."}],
  "questions": [{"id":"mode","target_id":"write","kind":"single_choice","text":"Which strategy?",
    "options":["keys","disable"],"recommended":"keys","impact":"Changes how writes recover."}]
}
```

- Keep the artifact ID stable and increment the positive revision on edits. Use
  unique explicit `target_id` values across blocks, addressable children, risks and
  disclosures. Questions and notes reference these IDs. Positions never identify targets.
- The serialized artifact fits in 16,384 UTF-16 code units. The thesis uses at most
  three lines and 480 units. Include one or two blocks. A `comparison` has criteria
  and options with `id`, `label` and aligned `values` (strings or addressable
  `{target_id,value}` cells). A `flow` has labeled nodes with target IDs and optional
  `{from,to}` edges referencing those IDs. A `diff` has before/after strings.
  `metrics` takes up to six label/value items and `bullets` up to four string items.
- Render high, critical and consent risks in the visible response. Disclosures carry
  only an ID, title and one-line summary. The caller requests evidence on expansion,
  scoped to the session, turn, artifact revision and target. Inspection can attach
  `{target_id,text}` notes to the same targets.
- Up to three questions have unique IDs and explain their impact. Values for
  `single_choice`, `multi_choice`, `confirm` and `short_text` are an option string,
  a nonempty array of distinct options, a boolean and up to 500 units of text,
  respectively. Choices with `allowOther: true` also accept `{"other":"…"}` as a reply.

### Submission

Validate against the current server-side review before forwarding a minimal delta.

```json
{"artifact_id":"retry_review","rev":2,"answers":{"mode":"disable"},
 "notes":[{"target_id":"duplicate","text":"Check billing too."}],"override":"Keep compatibility."}
```

With `accept_defaults: true`, omitted answers use `default` then `recommended`.
Consent questions and consent risks require explicit answers. A negative answer
remains negative. Review replies never grant tool permissions. The caller owns
session and turn checks, replay protection, caching and delivery. The domain
validator checks IDs and revision but keeps no submission history.

## Adaptive Brain Architecture (`[R1]`)

The Adaptive Brain learns routing preferences (`engine:model:effort`) from historical task outcomes while keeping existing startup, onboarding, and `brain_turn_metrics` consumers backward-compatible.

| Layer | File | Responsibility |
| :--- | :--- | :--- |
| Storage | [src/infra/db/brain.mjs](src/infra/db/brain.mjs) | Non-destructively extends `brain_turn_metrics` with attempt outcome fields (`task_id`, `attempt_id`, `role`, `difficulty`, `engine`, `model`, `effort`, `pool`, `provider_account`, `outcome`, `accepted`, `duration_ms`, `retry_count`, `cost_usd`, `input_tokens`, `output_tokens`, `evidence_json`, `route_key`, `decision_id`) and adds `brain_routing_decisions`. Supports idempotent outcome attribution by `attempt_id` (`recordAttemptOutcome`) and deterministic history queries (`listAttemptHistory`). |
| Domain | [src/domain/brain/adaptive.mjs](src/domain/brain/adaptive.mjs) | Pure, zero-I/O engine for task `classifyTask` (`role`, `difficulty`), Beta-Binomial posterior acceptance scoring (`computeBetaPosterior`), efficiency/latency/retry normalization (`scoreCandidateRoute`), budget constraint filtering, cold-start defaults, manual overrides, opt-out (`enabled: false`), decision explanations (`formatDecisionExplanation`), and chronological no-leakage replay (`replayAdaptiveRouting`). |
| Application | [src/app/adaptive-brain.mjs](src/app/adaptive-brain.mjs) | Persists configurable policy in `brain_meta` (`adaptive_policy_json`), records attempts (`recordAttempt`), attributes review outcomes (`attributeOutcome`), selects and logs decisions (`chooseRoute`), explains stored decisions (`explainDecision`), and replays decisions over SQLite history (`replayDecisions`). |

### Data Flow & Guarantees

1. **Cold start & opt-out:** When no historical attempts exist for a `(role, difficulty)` cohort (or when `policy.enabled === false`), routing deterministically falls back to `DEFAULT_COLD_START_ROUTING`. Manual overrides bypass learning and are tagged with `overrideApplied: true`.
2. **Outcome attribution:** Unresolved attempts (`accepted === null`, e.g. `pending`, `cancelled`, `interrupted`, `retry`) are excluded from Beta posterior acceptance counts so only verified accept/reject/fail/timeout evidence shifts routing.
3. **Explainable replay:** Every persisted decision in `brain_routing_decisions` records candidate breakdowns, weights, budget constraints, and `statsScope` (`role_difficulty`, `role`, `cold_start`, `override`, or `disabled`). `replayAdaptiveRouting` orders history chronologically and filters strictly before each task timestamp/index to prevent future leakage.

## Suggestion outcomes

The pure classifier in [src/domain/brain/suggestions.mjs](src/domain/brain/suggestions.mjs) evaluates how users respond to review question cards that carry a `recommended` answer, with zero I/O and zero external dependencies (reusing `tokenizeText`, `extractUserIntent`, and `detectCorrectionSignal` from [src/domain/brain/nlp.mjs](src/domain/brain/nlp.mjs)).

| Function | Purpose |
| :--- | :--- |
| `classifyCardSubmission(review, delta)` | Returns one outcome per recommended question covered by the card submission delta: `accepted` (`accept_defaults` or an explicit answer matching `recommended`, with order-independent comparison for `multi_choice` and exact boolean matching for `confirm`) or `other_choice` (any differing or `{ other }` answer). Unanswered questions without `accept_defaults` and questions without `recommended` are omitted. |
| `classifySuggestionResponse({ message, review })` | Classifies a free-chat message that bypasses an unanswered review card into `{ outcome, option, followedRecommended, reasons }`, where `outcome` is `answered_in_chat`, `redirect`, `changed_mind` (neutral), or `unclear` (neutral). Strips `[image: ...]` markers and non-prose payloads via `extractUserIntent` before matching. |
| `computeFollowRate(rows)` | Computes `{ rate, followed, shown, neutral, eligible, counts }` using `(accepted + answered_in_chat) / (shown - neutral)` where `neutral = changed_mind + unclear` and `rate` is `null` when `eligible === 0`. Manual relabels (`manual_outcome` / `manualOutcome`) override the rule-assigned `outcome`. |

### Outcome semantics & classification order

1. **`changed_mind` (neutral):** Explicit topic abandonment (`never mind`, `forget it`, `park this`, `no need`) or status-quo cues (`keep improving what we already have`, `stick with what we have`) take precedence over stray option mentions or rejection openers like `nah`. Soft deferrals (`fine for now`, `maybe later`) also yield `changed_mind` unless paired with an explicit alternative proposal or option selection.
2. **`answered_in_chat` (eligible, followed):** Matches affirmative acceptance of the recommended option, confirm replies, explicit option indices/ordinals, exact/bounded option labels, and distinctive un-negated lemma overlap (skipping open-ended alternative questions and negated tokens).
3. **`redirect` (eligible, not followed):** Captures alternative proposals (`what about`, `instead of`, `before committing`), new directions, `detectCorrectionSignal` steering pushback, or substantive unmatched questions/negated bypasses.
4. **`unclear` (neutral):** Fail-safe for empty/payload-only inputs, missing review questions, clarification questions, non-committal replies, and low-signal messages.

