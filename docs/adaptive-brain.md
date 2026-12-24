# Adaptive Brain & Execution Policies

This document defines the runtime policies enforced across the Adaptive Brain (`[R1]`), resource intelligence (`[R2]`), dynamic execution controls (`[R3]`), autonomous delegation (`[R4]`), continuous execution/recovery (`[R5]`), and observability/control surfaces (`[R6]`).

## 1. Adaptive Brain Learning Policy (`[R1]`)

- **Modules:** `src/domain/brain/adaptive.mjs`, `src/app/adaptive-brain.mjs`, `src/infra/db/brain.mjs`
- **Route key:** `engine:model:effort` (grouped by `(role, difficulty)` cohort, falling back to `role` and then cold-start defaults).
- **Scoring:** Beta-Binomial posterior acceptance rate combined with normalized efficiency, latency, and retry metrics under configurable `weights` and `prior`.
- **Outcome attribution:** Attempts are persisted with distinct `attempt_id` keys. Only verified terminal outcomes (`accepted: true|false`) contribute to Beta posterior counts; unresolved attempts (`accepted: null`, such as `pending`, `cancelled`, `interrupted`, `retry`) are excluded.
- **Cold starts & disabled mode:** When no historical attempts match a cohort or when `policy.enabled === false`, routing deterministically falls back to `DEFAULT_COLD_START_ROUTING` (or `selectRouteForTask` in the scheduler). No adaptive override is applied when disabled.
- **Manual overrides & budgets:** Explicit `override`, `enginePin`, `modelPin`, or `allowFallback: false` constraints take precedence over learned preferences. Configurable budgets (`maxCostUsd`, `maxTokens`, `maxDurationMs`, `maxRetries`) filter candidate routes according to `strictBudget`.
- **Explainable replay:** Every persisted decision in `brain_routing_decisions` stores `statsScope`, candidate breakdowns, weights, and budget constraints. Chronological replay filters strictly before each task timestamp/index to prevent future data leakage.
- **Persistence:** Policy state is stored in `brain_meta` (`adaptive_policy_json`).

## 2. Resource Intelligence Policy (`[R2]`)

- **Modules:** `src/infra/usage-monitor.mjs`, `src/infra/quota-router.mjs`, `src/infra/db/usage.mjs`
- **Defaults:**
  - **Reserve threshold:** `0.05` (5% remaining minimum before treating a quota window as below reserve).
  - **Freshness window:** `1_800_000 ms` (30 minutes) before quota data is considered stale.
- **Separate scopes:** Subscription quotas (`scope: 'subscription'`) and context windows (`scope: 'context'`) are stored and evaluated independently so a tight context window never masquerades as an exhausted subscription quota.
- **Account & model pools:** Quota windows and cooldowns are keyed by `(engine, account_id, pool, win, scope)`. Model membership determines pool matching regardless of row order (e.g., exhausted Gemini + full Claude evaluates identically in both orders).
- **Persistent cooldowns:** Rate-limit and credit-exhaustion cooldowns persist in `usage_cooldowns` across restarts and can be cleared manually via CLI or Study (`POST /api/adaptive/cooldowns/clear`).
- **Exhaustion guarantee:** When all eligible routes are exhausted, below reserve, or cooling down, the router returns `launchWorker: false` (`waiting: true`) with the earliest `nextResetAt`, launching zero workers.

## 3. Dynamic Execution Controls & Receipts (`[R3]`)

- **Modules:** `src/domain/execution-policy.mjs`, `src/app/adaptive-scheduler.mjs`, `src/app/agent-supervisor.mjs`
- **Preservation:** Optional `role`, `difficulty`, `effort`, `enginePin`, `modelPin`, `allowFallback`, `limits`, and `budget` fields propagate through batch planning, DB storage, and worker launch without breaking legacy tasks.
- **Capability validation:** Requested reasoning efforts are validated against `allowedEffortsForEngine(engine)` before launching or scheduling next-turn updates.
- **Effort escalation:** On non-fatal task failure, `escalateEffort(currentEffort, engine)` steps up one supported level along `['low', 'medium', 'high', 'xhigh', 'max']` bounded by engine capability.
- **Requested vs. effective receipts:** Next-turn option changes record receipts capturing both requested and effective `(engine, model, effort)` values plus any fallback warnings.

## 4. Autonomous Delegation Policy (`[R4]`)

- **Module:** `src/app/agent-supervisor.mjs`
- **Default limits (`DEFAULT_SUPERVISOR_LIMITS`):**
  - `maxDepth: 2`
  - `maxConcurrency: 4`
  - `maxChildrenPerParent: 8`
  - `maxTotalCostUsd: null` (configurable spending cap)
  - `maxTotalTokens: null` (configurable token cap)
- **Permission non-escalation:** Child agents cannot exceed their parent's permission mode rank, `allowedTools` set, or directory scope (`dirs`).
- **Deduplication:** Active launches are deduplicated by `(parentId, role, taskKey|prompt, model, effort)`.
- **Cascading cancellation:** Stopping/cancelling a parent agent cascades cancellation to all active descendants and releases their deduplication keys.

## 5. Continuous Execution & Recovery Policy (`[R5]`)

- **Modules:** `src/domain/recovery.mjs`, `src/infra/db/checkpoints.mjs`, `src/app/recovery.mjs`
- **Durable checkpoints:** Captures Git worktree state (`worktreePath`, `branch`, `head`, `baseHead`, `dirtyPaths`), completed/pending actions, verification checks, active route, reset timer, and bounded history (`boundHistory`).
- **Restart-safe fenced claims:** Continuation claims execute inside `BEGIN IMMEDIATE` transactions, issuing an incrementing `fenceToken` and `attemptId` with a lease (`DEFAULT_LEASE_MS`). Expired leases can be reclaimed automatically.
- **Stale completion rejection:** Completions carrying a mismatched `attemptId` or stale `fenceToken` are rejected so late workers cannot overwrite newer state.
- **Uncertain external actions:** Actions marked `uncertain` block blind automatic replay in `processDueResets` until explicitly reconciled via `reconcileAction` or `POST /api/adaptive/checkpoints/:id/reconcile`.
- **Automatic reset scheduling:** Quota/cooldown exhaustion schedules a `resetAt` timestamp; once elapsed, due checkpoints become claimable again.

## 6. Observability, Study Controls & Credential Boundaries (`[R6]`)

- **Web API (`web/server/adaptive-routes.mjs`):**
  - `GET /api/adaptive/overview` — unified dashboard snapshot (policy, posteriors, decisions, quota, agents, checkpoints, limits).
  - `GET/PATCH /api/adaptive/policy` — inspect and update learning enablement, weights, priors, and budgets.
  - `GET /api/adaptive/usage` — separate subscription/context windows, cooldowns, and readiness.
  - `POST /api/adaptive/cooldowns/clear` — clear persisted cooldowns.
  - `GET /api/adaptive/decisions` & `GET /api/adaptive/decisions/:id` — inspect decision explanations.
  - `GET /api/adaptive/agents` — view supervisor or session agent hierarchy.
  - `POST /api/adaptive/agents/:id/cancel` — cancel agent and descendants (or stop session).
  - `POST /api/adaptive/agents/:id/effort` — schedule next-turn effort update (validated per engine).
  - `POST /api/adaptive/agents/:id/reassign` — manually reassign model/effort for next turn.
  - `GET /api/adaptive/checkpoints` & `POST /api/adaptive/checkpoints/:id/reconcile` — inspect recovery state and reconcile uncertain actions.
- **Study UI:** Accessible from the left-rail `Adaptive Brain dashboard` button (`web/public/components/adaptive-dashboard.mjs`), with inline adaptive route/effort/role badges in `sessionRow` (`web/public/components/study/sessions.mjs`).
- **Snapshot summary:** `/api/snapshot` includes a lightweight `adaptive` summary (`enabled`, `policyVersion`, `activeCooldowns`, `waitingCheckpoints`, `activeAgents`).
- **Credential boundaries:** Providers remain optional. Adaptive API routes and dashboard responses never return provider API keys, auth tokens, or encrypted secrets stored under `<workspace>/secrets/`.
