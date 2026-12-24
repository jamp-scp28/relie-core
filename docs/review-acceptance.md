# Review & Shared Question Acceptance (`[R1–R8]`)

Branch: `feature/relie-core-brain-updates-4-t8` (integrated base `c9dbc6e`, Batch 99 Waves 1–2).

## Verification Summary

| Check | Mode | Result | Notes |
| --- | --- | --- | --- |
| `node --test --test-timeout=300000 test/review-flow.test.mjs` | Automated (real SQLite + `createRoutes` + `createReviewActions` + `createStandaloneApi` + `runWeb` HTTP; simulated DOM shim for modal interaction) | **9 / 9 passed** (695 ms) | Exercises `openChatModal`, `openPauseReviewModal`, `renderPauseQuestions`, `createRoutes`, `runWeb`, `createStandaloneApi`, `formatSession`, `buildTurnNote`, replay, malformed streams, and permissions. |
| Live Study App — Desktop (`1440×900`, headless Chromium `139.0.7258.5`) | Live HTTP (`runWeb` + `web/public/index.html` + `web/public/main.mjs`) | **Partial — wiring gaps observed** | Zero `pageerror` / console errors, zero horizontal overflow (`1440px`). Inline review artifact, inspector, notes, Escape focus restore, consent gating, and `AskUserQuestion` vs `Bash` separation work live; Study (`main.mjs`) does **not** wire `loadReviewDetail` or `onSubmitReview` to `POST /api/sessions/:id/review` (see Gaps G1–G2). |
| Live Study App — Narrow (`390×844`, headless Chromium `139.0.7258.5`) | Live HTTP (`runWeb` + `web/public/main.mjs`) | **Partial — layout defects observed** | Zero document horizontal overflow (`390px`), comparison table scrolls inside `.review-scroll` (`312px` in `182px`), cards collapse to 1 column (`214.28px`). Visual inspection caught `.review-risk strong` vertical letter wrapping (`HI / G / H`) and narrow Pause Review header overlap (see Gaps G7–G9). |
| Live Chromium Component + Route Harness (`1280×800` & `390×844`) | Live HTTP (`runWeb` + real `/components/chat-modal.mjs` wired directly to `POST /api/sessions/:id/review`) | **Passed (with `<review-reply>` display defect)** | Real `<details>` click fires `POST /api/sessions/sess-rev2/review` (`action: "expand"`) once lazily, caches on collapse/reopen (0 extra requests), XSS script stays escaped (`window.__xss === false`), `Accept defaults & continue` submits `POST /api/sessions/sess-rev2/review` (`action: "submit"` -> `"Sent"`), replay returns `409`. Visual inspection caught raw `<review-reply>` underscore mangling in user bubbles (see Gap G10). |

## Actual vs Simulated Evidence

### Actual (Real Execution)
- **SQLite + domain validation (`src/domain/review.mjs`, `src/domain/loop-questions.mjs`, `src/infra/db/*`):** Real in-memory SQLite fixture (`test/fixtures/schema.mjs`) with real session, turn, goal, and loop tables.
- **HTTP routing & review action controller (`web/server/routes.mjs`, `src/app/review-actions.mjs`, `web/server/index.mjs`):** Real `createRoutes` and real `runWeb` localhost HTTP server verifying `401` auth enforcement, `POST /api/sessions/:id/review` (`expand` and `submit`), concurrent `expand` deduplication, server-side caching (`cached: true`), `404` unknown target, `409` stale revision / stale turn / duplicate submission / moved-on conversation, `400` missing risk consent or non-`AskUserQuestion` `approval_id`, and `501` when `api.reviewAction` is absent.
- **Real browser rendering & interaction (Chromium `139.0.7258.5`):** Real CSS cascade (`app.css`, `modal.css`, `pause-review.css` importing `question-input.css` and `review-artifact.css`, `study.css`), real `<details>` toggle events, real keyboard `Escape` focus return, real `fetch()` network traces, and visual screenshot inspection at `1440×900`, `1280×800`, and `390×844`.
- **CLI / terminal formatter (`src/api/cli/format.mjs`):** Real `formatSession(..., { full: false | true })` and `formatQuestionAnswers(...)` outputs verified directly.

### Simulated
- **Agent / model responses & runner delivery:** No live LLM provider (Claude / Codex / Antigravity) was invoked. Assistant turns (`RESEARCH_REVIEW_REV1`, `CODING_REVIEW_REV2`, `NO_QUESTIONS_REVIEW`, `LOOP_ASSISTANT_TURN`, `MALFORMED_STREAM_TURNS`, `PLAIN_MARKDOWN_AND_BATCH_TURN`) and `generateDetail` evidence payloads are realistic fixtures in `test/fixtures/review-flow.mjs`.
- **Node test DOM (`test/review-flow.test.mjs`):** `openChatModal` and `openPauseReviewModal` tests in Node use `createReviewDomShim()` (no layout engine); real browser layout, CSS container/media queries, and real `fetch()` behavior were verified separately in Chromium above.
- **Real approval file store / CLI runner execution:** `answerApproval` in `test/fixtures/review-flow.mjs` is an in-memory spy; no shell command (`Bash` approval) was executed.

## Requirement Status (`[R1–R8]`)

| Req | Status | Observed Evidence |
| --- | --- | --- |
| **[R1]** Shared quick-input in chat & loop | **Partial** | `createQuestionState` and `renderQuestionInput` are shared across `pause-review.mjs`, `chat-modal.mjs`, and `approval-card.mjs` (`AskUserQuestion`). However, `web/public/main.mjs` does not wire `onSubmitReview`/`loadReviewDetail` (G1–G2) and `src/infra/standalone-api.mjs` does not pass `includeChatReview: true` (G4). |
| **[R2]** Question types, recommendations, impacts, custom answers | **Pass (component)** | Verified `single_choice`, `multi_choice`, `confirm`, `short_text`, `Suggested` badges, `Impact:` lines, custom `Other` answers, keyboard navigation, and explicit consent gating in both `openChatModal` and `openPauseReviewModal`. |
| **[R3]** `Accept defaults & continue` | **Partial** | Present and consent-gated in `chat-modal.mjs` (`buildReviewQuestions`). **Missing** in `openPauseReviewModal` / `renderPauseQuestions` (G5). |
| **[R4]** Compact interactive research & coding responses | **Pass (component/domain)** | Verified provenance, <=3-line thesis, 1–2 visual blocks (`comparison`, `flow`, `diff`, `metrics`, `bullets`), always-visible critical/high risks and consent badges, and `rev 2` superseding `rev 1` (`.is-stale`). |
| **[R5]** Genuinely lazy evidence, contextual inspection, anchored notes | **Partial** | Works end-to-end when `loadReviewDetail` is wired to `createReviewActions({ generateDetail })` (0 loads before open, 1 load on first expand, cached on reopen, XSS-safe, retryable, notes anchored by `target_id`). **Broken in live Study / standalone runtime** due to G1, G3, G6, and G7. |
| **[R6]** Minimal JSON replies, replay protection, permission separation | **Partial** | `createReviewActions` + `validateReviewDelta` enforce minimal deltas, `<review-reply>` wrapping, duplicate/stale `409`, consent preservation (`false` stays `false`), and `AskUserQuestion`-only `approval_id` routing. `AskUserQuestion` and `Bash` cards stay separate in `openChatModal` and live Study. Bypassed for chat reviews in live Study due to G2, and displayed with mangled Markdown underscores (G10). |
| **[R7]** Preserve loops, ordinary Markdown, streaming, permissions, batch planning | **Pass (with minor streaming/CLI notes)** | Verified ordinary Markdown, code-fenced/inline `<review>` examples, `<next-steps>` / `<wave-plan>` preservation (`extractWavePlan`), malformed stream code-fence fallback, `Bash` permission card isolation, and CLI `formatSession` / `formatQuestionAnswers` terminal fallback. Live streaming `partialText` hides unclosed `<review>` safely without showing `"Preparing review…"` (G11). |
| **[R8]** Automated tests, terminal fallback & live desktop/narrow browser checks | **Pass (gaps explicitly reported)** | `test/review-flow.test.mjs` (9/9) + live Chromium desktop (`1440×900`) and narrow (`390×844`) walkthroughs completed and recorded here. |

## Explicit Gaps & Defects Found

### Functional / Integration Gaps

- **G1 — Live Study chat (`web/public/main.mjs`) does not wire `loadReviewDetail`:**
  In `mountSessionChat` (`web/public/main.mjs:409-455`), `openChatModal` is called without `loadReviewDetail`. In live Chromium (`1440×900`), clicking a collapsed `<details>` disclosure in `#s=sess-review-1` sent **0** requests to `/api/sessions/sess-review-1/review` and immediately rendered `"Evidence unavailable. Retry"`.
- **G2 — Live Study chat (`web/public/main.mjs`) does not wire `onSubmitReview`:**
  Because `mountSessionChat` omits `onSubmitReview`, clicking `"Accept defaults & continue"` in live Study fell back to `onSend` (`POST /api/sessions/sess-review-1/messages` with raw JSON prompt) instead of `POST /api/sessions/sess-review-1/review` (`{ action: "submit", ... }`). This bypasses server-side `validateReviewDelta`, `<review-reply>` framing, and `409` stale/duplicate replay protection in the live app.
- **G3 — Standalone runtime (`src/infra/standalone-api.mjs`) provides no `generateDetail` for lazy disclosures:**
  `reviewAction` (`src/infra/standalone-api.mjs:1592-1600`) constructs `createReviewActions` without `generateDetail`. Because `validateReview` (`src/domain/review.mjs:169`) restricts disclosures to `['target_id', 'title', 'summary']` (no inline detail), `POST /api/sessions/:id/review` with `{ action: "expand" }` works only for targets carrying inline `detail`/`evidence`/`assumption` (`source: "inline"`) and returns HTTP `404` (`No evidence available for <target_id>`) for every lazy disclosure (verified in `test/review-flow.test.mjs`).
- **G4 — Standalone runtime (`src/infra/standalone-api.mjs`) never enables `CHAT_REVIEW_RULE`:**
  `buildTurnNoteImpl` (`src/infra/standalone-api.mjs:932-944`) does not pass `includeChatReview: true`, so live chat turns never receive the optional v1 review prompt instruction unless injected by another caller.
- **G5 — Pause Review modal (`web/public/components/pause-review.mjs`) lacks `Accept defaults & continue`:**
  Live Chromium inspection of `#s=sess-loop-1` -> Pause Review confirmed `hasAcceptDefaultsBtn: false`. Legacy untyped questions preselect their recommendation, while typed questions (`multi_choice`, `short_text`, etc.) have no bulk accept-defaults button.
- **G6 — Loop pause read path (`src/app/loop-pause.mjs` + `web/public/main.mjs`) does not load `review` artifacts or `loadDetail`:**
  `readGoalPause` (`src/app/loop-pause.mjs:110-202`) parses `<loop-questions>` but never calls `parseReview` or returns `review` in the `/api/goals/:id/pause` response, and `openPauseReviewModalFor` (`web/public/main.mjs:940-995`) does not pass `loadDetail` to `openPauseReviewModal`.
- **G7 — Notes-only reviews (`questions: []`) have no Submit button in `openChatModal`:**
  `buildReviewQuestions` (`web/public/components/chat-modal.mjs:172-173`) returns `null` when `artifact.questions` is empty, even though `validateReviewDelta` and `POST /api/sessions/:id/review` accept notes-only deltas (verified in `test/review-flow.test.mjs`).

### Visual / Display Defects Observed in Live Chromium

- **G8 — Phantom empty bar in Pause Review modal when `pause.review` is absent:**
  In `web/public/components/pause-review.mjs:237,521`, `artifactSig` initializes to `null`. When `hasReview` is `false`, `nextArtifactSig` is also `null`, so `if (nextArtifactSig !== artifactSig)` is skipped on initial render and `artifactSection.hidden` remains `false`. Observed live in both `1440×900` and `390×844` screenshots as an empty dark pill bar beneath the pause reason banner.
- **G9 — Narrow-viewport (`390×844`) layout defects:**
  1. `.review-risk strong` inherits `overflow-wrap: anywhere` without `flex-shrink: 0` / `white-space: nowrap`, wrapping `"HIGH"` into vertical letters (`HI / G / H`) in Study's narrow chat column (`~213px`).
  2. In Study's `390×844` Pause Review sheet, the header kicker (`LOOP CHECKPOINT • STEP 2/3`) overlaps the `Open session` button.
- **G10 — Submitted `<review-reply>` JSON is rendered as mangled Markdown in chat user bubbles:**
  `<review-reply>` is not handled or hidden by `web/public/lib/markdown.mjs` (`HIDDEN_TAG_NAMES`), so submitted review replies render raw `<review-reply>{...}</review-reply>` text where JSON underscores (`artifact_id`, `retry_policy`, `key_header`, `accept_defaults`) are converted into `<em>` italics (`artifactid`, `retrypolicy`).
- **G11 — Streaming `partialText` indicator gap:**
  Unclosed `<review>` tags inside `activity.partialText` are safely stripped from Markdown (no raw JSON leak), but unlike finalized unclosed turns (`buildTurnBubble`), `liveTurnsEl` does not render `<p class="chat-review-pending">Preparing review…</p>` while streaming.

### Unverified Cases

- **Live LLM compliance:** No live Claude / Codex / Antigravity session was run to measure how reliably models emit valid v1 `<review>` JSON or respond to `<review-reply>` deltas.
- **Terminal Ink TUI (`relie-ui`):** `ARCHITECTURE.md` references `bin/relie-ui.mjs` / `src/app/cockpit.mjs` / `ui/index.mjs`, none of which exist in this worktree (`bin/` contains only `relie.mjs` and `relie-web.mjs`). Terminal fallback was therefore verified on the actual CLI (`src/api/cli/format.mjs` `formatSession` and `formatQuestionAnswers`), not a deprecated Ink TUI.
- **Multi-window / real SSE concurrent user races:** Replay protection was verified via concurrent `Promise.all` requests and sequential HTTP replays on one `runWeb` server instance, not across multiple server restarts (note `createReviewActions` holds its `submitted` and `evidence` maps in process memory).

## Post-merge resolution (2026-12-24, on `main` after batch #99)

Batch #99 merged with G1–G11 still open: the fix task (#587) died on a Codex usage limit, and the resolvers only checked for new test failures. All gaps are now fixed on `main`:

| Gap | Fix |
| --- | --- |
| G1/G2 | `web/public/main.mjs` `mountSessionChat` passes `loadReviewDetail` (`POST /api/sessions/:id/review` `expand`) and `onSubmitReview` (`submit`), so validation, `<review-reply>` framing and `409` replay protection apply in Study. |
| G3 | `createReviewActions` passes `turnText` to `generateDetail`. `standalone-api` uses the new `detailFromTurn`, which expands a disclosure into the best-matching paragraphs of the agent's own reply (falling back to the target summary). No extra model call. `CHAT_REVIEW_RULE` tells agents to keep disclosure evidence in their prose. |
| G4 | `standalone-api` passes `includeChatReview` for human sessions (origin `user`/unset). Batch, job and retro workers don't get it. |
| G5 | Pause Review has "Accept defaults & resume": it fills only safe defaults via `applyDefault()`, never overwrites edits, and stays disabled until consent questions are answered explicitly. |
| G6 | `readGoalPause` returns `review` (via `parseReview`), and `main.mjs` passes `loadDetail` to `openPauseReviewModal` (scoped to the pause session). |
| G7 | Reviews with notes but no questions render "Send notes" (no accept-defaults button). |
| G8 | `artifactSig` starts as `undefined`, so the first render hides the empty artifact section. |
| G9 | `.review-risk strong` no longer wraps one letter per line. Below 480px the Pause Review header text shrinks and "Open session" collapses to its icon (the label stays as an accessible name). |
| G10 | `<review-reply>` is a hidden tag in Markdown. User bubbles (chat and Pause Review follow-up) show `summarizeReviewReply`, e.g. `Review reply · r2 · mode: keys · accepted defaults · 1 note`. |
| G11 | Live streaming bubbles show "Preparing review…" while a `<review>` is unclosed. |

Tests changed: `review-flow` (asserts the fixed behavior instead of the gaps, including the server-returned pause review), `review-actions` (`detailFromTurn`, standalone lazy expand), `web-pause-review` (G5, G8), `web-review-stream` (G10), `standalone-api` (G4).

Also fixed: the batch-plan prompt (`turn-note.mjs` `batchMapRule`) no longer tells agents to run `codemap.ps1` in PowerShell (EDR first). `edr-guard` allows only `src/domain/brain/gates.mjs`, which classifies agent tool names for brain checks and spawns nothing.

Not covered here: no live Chromium re-run of the Study app. The `main.mjs` wiring is checked by syntax check and import, plus the component/route tests above.

## Sectioned streaming replies (`reviewCards: always`, 2026-12-24)

With `reviewCards: always`, chat agents no longer write prose plus a trailing `<review>` JSON block. They narrate briefly between tool calls (the live activity log, unchanged). Their final message is one `<reply sections="...">` block that declares its section plan first, then writes each section as its own tag.

- **Format and parser:** `web/public/lib/reply-sections.mjs` is pure ESM, shared by the browser, `src/domain/review.mjs` (`parseReview` → `parseReplyReview`), `review-actions` and the CLI. Kinds: `tldr` (required), at most 2 of `bullets` / `flow` / `comparison` / `metrics` / `diff`, plus `risks`, `details`, `questions`. Bodies use line syntax so they stream: `- item`, `A -label-> B`, markdown tables, `label: value`, `high: text (consent)`, `## Title :: summary`. Questions are JSON.
- **Live view:** `web/public/components/reply-progress.mjs`. Planned sections show as queued slots immediately. The active one streams with a cursor, or shows "Preparing <section>…" while its body isn't readable yet (questions JSON). Finished sections render with the same visuals as review cards. Unplanned sections never appear.
- **Finished reply:** converted to a v1 review (`replyToReview`), so questions, notes, "Accept defaults", lazy evidence (`<details>` body via `replyDetailBody`), stale/duplicate protection and `<review-reply>` framing reuse the existing pipeline.
- **Fallbacks:**
  - Non-streaming engines (codex) show "Preparing response…" until the turn lands.
  - A reply cut off mid-stream shows the sections that arrived and a "cut off" note.
  - A reply with no TL;DR renders as readable plain text.
  - The CLI prints labeled sections.
- **Unchanged:**
  - `auto` keeps the optional `<review>` rule.
  - The loop coordinator keeps `<review>` for Pause Review.
  - Required `<next-steps>` / `<wave-plan>` blocks go after `</reply>`.

Tests: `test/reply-sections.test.mjs` covers parsers, progressive states, conversion and validation, evidence, submissions, CLI, the prompt, and the chat window (live slots, preparing, finished card, cut-off, non-streaming placeholder). Not verified: live model compliance with the format per engine, and a real-browser visual pass.
