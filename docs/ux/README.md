# UX Audit Synthesis (`docs/ux/`)

This document synthesizes the UX heuristic, layout, parity, and onboarding evaluations for Relie's two terminal UIs:
- **Zero-Dep Cockpit (`src/app/`)** — evaluated in [zero-dep-cockpit.md](./zero-dep-cockpit.md) and [parity-onboarding.md](./parity-onboarding.md)
- **Optional Ink UI (`ui/`)** — evaluated in [ink-goals-batch.md](./ink-goals-batch.md) and [parity-onboarding.md](./parity-onboarding.md)

> [!NOTE]
> `docs/ux/ink-shell-views.md` was not present in `docs/ux/`, so Ink shell coverage (`ui/index.mjs`, `ui/views/sessions.mjs`, `ui/views/config.mjs`, `ui/views/files.mjs`, `ui/views/approvals.mjs`) is drawn from [parity-onboarding.md](./parity-onboarding.md) and direct code inspection rather than a standalone Ink shell heuristic audit.
>
> **Verification:** Every Severity 3–4 finding across the three existing reports was re-checked against the current codebase in `src/app/`, `ui/`, and `bin/relie-ui.mjs`; all were confirmed present.

---

## 1. Scorecard per UI

Severity scale: **4** = Blocker / Silent failure / Data-loss risk · **3** = Major UX friction / Broken workflow · **2** = Moderate · **1** = Minor.

| Dimension | Zero-Dep Cockpit (`src/app/`) | Ink UI (`ui/`) | Notes |
| :--- | :--- | :--- | :--- |
| **CLI Entry & Onboarding** | **Strong** — Works out of the box with zero dependencies; `--tab sessions` and `--snapshot` work. | **Degraded** — `--tab sessions` silently falls back to `goals` (`bin/relie-ui.mjs:16` vs `ui/index.mjs:22`); offline/read-only `ui/` prints raw `npm` errors before falling back. | `bin/relie-ui.mjs`, `ui/index.mjs` |
| **80×24 Narrow Terminals** | **Poor** — `renderTabs` (126 chars), tab footers (106–190 chars), Composer (105 chars), Approvals, Goal Detail (hardcoded 90/95-char limits), Batch, Explorer, and Chat suggestions/footer overflow or clip. | **Poor (`goals`/`batch`)** — `GoalsView` `compact` (`height < 17`) fails to trigger at 24 rows, clipping `OPEN GATES`, `SESSIONS`, and `TASKS`; `Batches` header bleeds; `BatchListPane` wraps; footers truncate. | `src/app/cockpit.mjs`, `ui/views/goals.mjs`, `ui/views/batch.mjs` |
| **120×40 Standard Terminals** | **Fair** — Most views fit, but `renderTabs` (126 chars), Sessions footer (190 chars), and Chat footer (~185 chars) still overflow/truncate. | **Good** — `GoalsView` and `BatchView` are legible, though `GoalsView` action footer still truncates `L:loop`, `S:session`, `v:chat`. | `src/app/cockpit.mjs`, `src/app/chat.mjs`, `ui/views/goals.mjs` |
| **Keyboard Ergonomics & Conflicts** | **Poor** — Global `n`, `A`, `Tab`, `1-4`, and `q` in `cockpit.mjs` shadow sub-view bindings (`goalsKey` `newForGoal`, `config.mjs` `add_each`/`1-5`/`Tab`, `explorer.mjs` `Tab`/`q`); locked search hijacks `n`/`N` while typing. | **Fair** — Context-overloaded `n`/`v`/`e` in `GoalsView`; no `?` help or `Ctrl+K` palette; `SessionsView` lacks filtering/lifecycle keys. | `src/app/cockpit.mjs`, `src/app/chat.mjs`, `ui/views/goals.mjs` |
| **Discoverability & Help** | **Fair** — Has `?` help and `Ctrl+K` palette, but `HELP` is stale/unscrolled, populated `renderGoalsView` has no view-level hints, `r reply` hides that it denies, and Goal Detail gate/step `>` cursors have no move key. | **Fair** — Missing `?` help overlay and `Ctrl+K` palette; truncated footers hide key actions; `StatusLegend` uses wrong `idle` glyph and reuses `●` for unseen + working. | `src/app/views/approvals.mjs`, `src/app/views/goal.mjs`, `ui/views/goals.mjs` |
| **Destructive Action Safety** | **Critical Gap** — `M` (merge) and `x` (cancel) in `BatchView` execute immediately on a single keypress with zero confirmation. | **Gap in Goals** — `BatchView` confirms `M`/`x`, but `GoalsView` `d` (done) and `x` (drop) execute immediately with no confirmation or undo. | `src/app/cockpit.mjs:1978-1995`, `ui/views/goals.mjs:2017-2020` |
| **Empty, Error & Offline States** | **Fair** — No persistent `[offline]` badge, `refreshRemote` swallows API errors, and `n` opens Composer before blocking launch. | **Mixed** — `BatchView` hides `task.error` until focusing `tasks` + `e`; `ApprovalsView` works offline on disk. | `src/app/cockpit.mjs`, `ui/views/batch.mjs` |
| **Workflow Completeness** | **Richer Shell/Chat/Sessions/Files** — Multi-root Explorer, Sessions filtering/grouping/resume/window, Chat overlays (`Ctrl+F/O/A/R/Y`), Batch preflight/reviews/`v` transcript, Inbox `.`/`y`. **Missing:** 4 Config sections (`loops`, `postmortems`, `memories`, `plans`), global `B` batch list, inline `doneWhen`/loop picker. | **Richer Config/Goals/Batch Safety** — 9 Config sections, split-pane Goals + `doneWhen`/`L` loop picker, global `B` batch/plan list, `BatchView` `M`/`x` confirmation, mid-line cursor nav. **Missing:** top-level `Sessions` tab, Sessions actions/filters, multi-root Files, Chat overlays/search, Inbox/Notifications. | `parity-onboarding.md` §3 |

### Verified Finding Counts (from the three existing reports)

| UI Scope | Sev 4 | Sev 3 | Sev 2 | Sev 1 |
| :--- | :---: | :---: | :---: | :---: |
| **Zero-Dep Cockpit (`src/app/`)** | 1 | 23 | 22 | 12 |
| **Ink UI (`ui/`)** | 2 | 11 | 11 | 3 |
| **Docs / Launcher (`README.md`, `bin/relie-ui.mjs`)** | — | — | 2 | 7 |

*(Parity gaps in `parity-onboarding.md` are counted under the UI missing the feature.)*

---

## 2. Deduplicated Top 10 Findings (by Severity, then Effort)

Effort scale: **S** (< 1 hr, localized edit) · **M** (1–4 hrs, single-file layout/state refactor) · **L** (4+ hrs, cross-view or new feature).

| Rank | Sev | Effort | UI | Finding Summary | Verified Code Locations | Sources |
| :---: | :---: | :---: | :--- | :--- | :--- | :--- |
| **1** | **4** | **S** | Zero-Dep | **Single-keypress `M` (merge) and `x` (cancel) in Batch View have no confirmation prompt**, risking accidental merges or cancelled batches. | `src/app/views/batch.mjs:635-641`, `src/app/cockpit.mjs:1978-1995` | `parity-onboarding.md` §3.9 |
| **2** | **4** | **M** | Ink | **`--tab sessions` silently falls back to `goals`** because `bin/relie-ui.mjs` accepts `'sessions'` while `ui/index.mjs` `TABS` omits it and `SessionsView` is unwired. | `bin/relie-ui.mjs:16,28,77-80`, `ui/index.mjs:22,187`, `ui/views/sessions.mjs:732` | `parity-onboarding.md` §1, §3.1 |
| **3** | **4** | **M** | Ink | **`GoalsView` Overview completely clips `OPEN GATES`, `SESSIONS`, and `TASKS` at 80×24** because `compact = height < 17` does not trigger at 24 rows (`height = 20`) and `overflow: 'hidden'` cuts off the lower blocks. | `ui/views/goals.mjs:614-677,939,1008` | `ink-goals-batch.md` G1 |
| **4** | **3** | **S** | Zero-Dep | **Approvals `r reply` silently denies tool approvals** (`Message:` prompt emits `{ type: 'deny', allow: false, message }`). | `src/app/views/approvals.mjs:243-245,304,388-396` | `zero-dep-cockpit.md` §2 |
| **5** | **3** | **S** | Zero-Dep | **Global keys in `cockpit.mjs` shadow sub-view bindings:** `n` shadows `goalsKey` `newForGoal`; `A` shadows Config `add_each` (unhandled); `Tab`/`1-4` shadow Config `1-5`/`Tab` and Explorer `Tab` preview focus; `q` quits cockpit instead of closing Files. | `src/app/cockpit.mjs:533,1787,2187-2258,2475-2479`, `src/app/views/goals.mjs:206`, `src/app/views/config.mjs:161-164,232-256`, `src/app/views/explorer.mjs:544,561,809` | `zero-dep-cockpit.md` §2–3; `parity-onboarding.md` §3.6–3.7 |
| **6** | **3** | **S** | Zero-Dep | **Locked Chat search (`n`/`N`) hijacks typing into the composer** when `search && !search.editing` and `input.text` is non-empty. | `src/app/chat.mjs:1316-1333,1367` | `zero-dep-cockpit.md` §3 |
| **7** | **3** | **S** | Ink | **Failed task `error` is hidden by default in `BatchView`** until focusing `tasks`, selecting the task, and pressing `e`; `d`/`x` in `GoalsView` also close/drop goals with no confirmation. | `ui/views/batch.mjs:178-190,226-229`, `ui/views/goals.mjs:2017-2020,2107-2110` | `ink-goals-batch.md` B2, G5 |
| **8** | **3** | **S** | Zero-Dep | **Goal Detail renders `>` cursors for `gateCursor` and `stepCursor` with no keybinding to move them**, and Chat shows no scroll-offset indicator when `scroll > 0`. | `src/app/views/goal.mjs:243-262,590-607`, `src/app/chat.mjs:376-385,510-517` | `zero-dep-cockpit.md` §2 |
| **9** | **3** | **M** | Zero-Dep | **80×24 & 120×40 width/height overflows across shell and sub-views:** `renderTabs` (126 chars), tab footers (106–190 chars), Chat footer/suggestions (`bodyHeight` drops to `1`), Composer (`height` ignored, 105-char footer), Approvals (`width`/`height` ignored), Goal Detail (hardcoded 90/95-char limits), Config (no `height` scroll), Batch/Explorer footers. | `src/app/cockpit.mjs:311-337,434-438,503,516,588`, `src/app/chat.mjs:456-480`, `src/app/compose.mjs:187-226`, `src/app/views/approvals.mjs:253-308`, `src/app/views/goal.mjs:235-278`, `src/app/views/config.mjs:178-204`, `src/app/views/batch.mjs:253,541`, `src/app/views/explorer.mjs:809` | `zero-dep-cockpit.md` §4 |
| **10** | **3** | **L** | Ink | **Major functional parity gaps in Ink `SessionsView` and `FilesView`:** `SessionsView` lacks filtering, grouping, folding, stop/close/link, `R` raw CLI, and `w`/`W` windows; `FilesView` only browses single-root `cwd` instead of linked repositories. | `ui/views/sessions.mjs:732-815`, `ui/views/files.mjs:8-15`, `src/app/views/sessions.mjs`, `src/app/views/explorer.mjs` | `parity-onboarding.md` §3.3, §3.7 |

*(Note: Zero-Dep Config also lacks 4 sections present in Ink Config — `loops`, `postmortems`, `memories`, `plans` — which is Sev 3 / Effort L in `src/app/views/config.mjs` + `src/app/cockpit.mjs`.)*

---

## 3. Recommendation: Keep or Converge the Two UIs?

**Recommendation: Converge on `src/app/` (Zero-Dep Cockpit) as the single canonical TUI, and extract/port the remaining Ink-only features into `src/app/` rather than maintaining two divergent UIs.**

### Rationale
1. **Zero-Dep Cockpit is already mandatory:** `package.json` is strictly zero-dependency, and `bin/relie-ui.mjs` already falls back to `runCockpit` (`src/app/cockpit.mjs`) whenever `ui/node_modules/ink` is absent, offline, or in a read-only install. `src/app/` cannot be removed without breaking Relie's zero-dep guarantee and `--snapshot` support.
2. **Feature drift is severe in both directions:** `src/app/` leads in core workflows (Sessions filtering/grouping/lifecycle/resume/windows, multi-root Explorer, Chat search/overlays/history/copy, Batch preflight/reviews/transcripts, `?` help, `Ctrl+K` palette, `.`/`y` inbox, OSC 9 notifications). Meanwhile `ui/` leads in Config sections (9 vs 5), Batch `M`/`x` confirmation, inline `doneWhen`/loop picker, mid-line cursor editing, and split-pane layout. Maintaining two separate renderers and key-routers duplicates every bug fix and keybinding change.
3. **Shared logic is already proving the convergence path:** Both UIs already share `src/app/views/batch.mjs` (`renderBatchDraft`/`batchDraftKey`), `src/app/paste.mjs`, `src/app/input.mjs`, and `src/app/chat.mjs` (`parseChatCommand`).

### Concrete Path Forward
- **Immediate:** Fix safety and correctness bugs in `src/app/` (Batch `M`/`x` confirmation, keybinding collisions, 80×24 clipping, Approvals `r` label) and patch the blocking Ink bugs (`--tab sessions` or remove it from `bin/relie-ui.mjs`, `GoalsView` 80×24 `compact` threshold, `BatchView` `task.error`).
- **Medium-term:** Port Ink's missing capabilities (`loops`/`postmortems`/`memories`/`plans` in Config, inline `doneWhen` + loop picker, global `B` batch/plan list, mid-line cursor in `src/app/input.mjs`) into `src/app/`, then deprecate `ui/` (or reduce `ui/` to a thin optional wrapper over shared `src/app/` state machines).

---

## 4. Follow-Up Fix List Grouped by Non-Overlapping Files

Each group below owns disjoint files so fixes can be implemented and reviewed in parallel without merge conflicts.

### Group 1 — `src/app/cockpit.mjs` (Shell, Global Key Router & Batch/Config/Offline Wiring)
- **Sev 4:** Add `y/N` or double-press confirmation for `M` (`mergeBatch`) and `x` (`cancelBatch`) (`1978-1995`).
- **Sev 3:**
  - Fix key shadowing: let `goalsKey` handle `n` (`newForGoal`, `2201-2204`, `2475-2479`); exempt Config `links` from global `A` and handle `add_each` (or drop `A` from `config.mjs`); align `q` vs `Esc` on Files (`533, 1787`) and enable `?` on Files (`2195`).
  - Pass `width` to `renderTabs` and clip header badges to `width - 1` (`311-337`); clip tab footers (`503, 516, 588`) and subtract `(extra ? 1 : 0)` from `bodyHeight` (`494, 566`).
  - Pass `{ width, height }` to `renderApprovalsView` (`434-438`).
  - Surface persistent `[offline]` badge when `!apiReady()`, block `n` before opening Composer offline (`1707-1715`), and track `remoteError` in `refreshRemote` (`861-885`).
- **Sev 2:** Clear `showApprovals` on palette session picks (`1661`), fix `Shift+C` (`str === 'c'` at `2530`), update/paginate `HELP` (`364-416`), scope palette `r` hint (`1478-1490`), clear `statusMessage` on single-item `j`/`k` (`2261, 2480`).

### Group 2 — `src/app/chat.mjs` (Chat Footer, Scroll Indicator & Search/Overlay Keys)
- **Sev 3:**
  - Make `footerHint` width-aware (compact `< 100` cols, expanded `>= 100`) and cap `renderSuggestions`/`renderHistoryPicker`/`renderInputLines` so `bodyHeight >= 6` on 24-row screens (`456-480`).
  - Add scroll-offset indicator (`↑ ${s} lines (End to follow)`) when `s > 0` (`376-385, 510`).
  - Gate locked-search `n`/`N` on `!input.text` so typing `"no"` into the composer works (`1316-1333`).
- **Sev 2:** Switch `Esc close` hint to `Esc clear` when `input.text` is non-empty; fix `/remember foo` without `key: value` (`63-96`); close mutually exclusive overlays (`search`, `history`, `linkPicker`, `approvalMode`); route paste properly when `palette`/`search` is open (`1133-1140`); keep persistent offline banner and check `api.available()` before clearing `input` (`1375-1384`).

### Group 3 — `src/app/compose.mjs` (Composer Narrow Layout & History Mode)
- **Sev 3:** Accept `height`, clip metadata rows/`error`/`status`/footer to `width`, and cap suggestion/history rows to fit 80×24 (`187-226`).
- **Sev 2:** Use `decodeExtendedKey` in `composeKey` (`124-158`), add `Alt+O`/`Alt+P` backward cycle fallback, and render history-specific footer hints when `c.history` is active (`212, 225`).

### Group 4 — `src/app/views/approvals.mjs` (Approval Reply Label, Windowing & Keys)
- **Sev 3:**
  - Rename `r reply` / `Message:` to `r deny w/ msg` / `Deny reason:` for tool approvals (`243-245, 304, 388-396`).
  - Accept `{ width, height }`, wrap/clip detail lines, pass `width` to `highlightRow`/`fitRow`, and window the approval list (`170-308`).
- **Sev 2:** Handle `q`/`Esc` in `approvalsKey`, update empty-state/footer hints (`Esc/q back`, `Enter/a/y allow`, `Space/1-9 toggle`), and set `statusMessage` on empty reply (`262-271, 381`).

### Group 5 — `src/app/views/goal.mjs` (Goal Detail Cursors & Width Clamping)
- **Sev 3:**
  - Add keybinding (`Tab` or `[`/`]`) to move `gateCursor` and `stepCursor` and list it in `footerHints` (`243-262, 590-607`).
  - Replace hardcoded `90`/`95`-char `oneLine` limits with `width`-relative clamping and apply `fitRow` to unselected session rows (`235-278`).

### Group 6 — `src/app/views/explorer.mjs` (Explorer Focus, Footer & Preview Scroll)
- **Sev 3:**
  - Replace `Tab` pane switch (`561`) with `p` or `→` (unshadowed by `cockpit.mjs`), highlight active pane header (`[TREE]` / `[PREVIEW]`), and shorten/wrap the 99-char footer (`809-811`).
- **Sev 2:** Scroll `previewScroll` over wrapped visual lines with an upper bound (`578, 744-756`), wrap preview read errors (`735`), and truncate preview header to `rightWidth` (`739`).

### Group 7 — `src/app/views/config.mjs` (Zero-Dep Config Windowing & Hints)
- **Sev 3:** Add `height` windowing and `width`-sized divider rules (`178-204`); remove `1-5`/`Tab` from section hints (standardize on `h`/`l` and `←`/`→`), and resolve `A add_each` hint vs handler (`159-171, 232-256`).
- **Sev 1–2:** Remove `Backspace` delete binding (`296`), gate `t` tag to `links`/`reminders`, and add empty-state `press a to add` + `statusMessage` slot (`191`). *(Porting `loops`/`postmortems`/`memories`/`plans` is a separate Group 7b if converging.)*

### Group 8 — `src/app/views/goals.mjs` & `src/app/views/batch.mjs` (Zero-Dep List/Batch Polish)
- **`src/app/views/goals.mjs`:** Add view-level footer hints when populated (`125-163`), apply `fitRow` to headers (`96-145`), and handle `n` before the `items.length === 0` early return (`175`).
- **`src/app/views/batch.mjs`:** Wrap/clip `title`, `statusMessage`, and footers to `width` (`253, 260, 541, 550`), block `launchBatch` when `activeTasks.length === 0` (`519`), and add `Esc` hints to empty `!draft`/`!batch` states.

### Group 9 — `ui/index.mjs` & `bin/relie-ui.mjs` (Ink Entry & `--tab sessions`)
- **Sev 4:** Wire `SessionsView` (`ui/views/sessions.mjs`) into `ui/index.mjs` `TABS` (`['goals', 'sessions', 'config', 'files']`) so `--tab sessions` and `1-4` work (or explicitly remove `'sessions'` from `bin/relie-ui.mjs` `VALID_TABS`).
- **Sev 2:** Document `RELIE_NO_AUTO_INSTALL=1` in `bin/relie-ui.mjs` `HELP` (`18-31`) and check `accessSync(UI_DIR, W_OK)` before running `npm install`.

### Group 10 — `ui/views/goals.mjs` & `ui/theme.mjs` (Ink Goals 80×24 Layout & Safety)
- **Sev 4:** Trigger `compact` when `height < 24 || width < 60` (`939`), keep `SectionTabs` single-line without wrapping (`614-646`), and omit `GoalMetricsBar` in compact mode so `OPEN GATES`, `SESSIONS`, and `TASKS` are visible at 80×24.
- **Sev 3:**
  - Fix `isBatches` header overlap with `SectionTabs` (`1017-1024, 1054-1063`).
  - Align `STATUS_GLYPHS.idle` (`'◦'` in `ui/theme.mjs:53`), use a distinct `UNSEEN_INDICATOR.symbol` (`◆`/`★` instead of `'●'`), and hide/abbreviate `StatusLegend` when `width < 30` (`30, 42-52`).
  - Shorten footer hints (`962-978`) and add confirmation/undo for `d:done` and `x:drop` (`2017-2020, 2107-2110`).
- **Sev 2–1:** Disambiguate `n`/`v`/`e` (`2027-2135`), show `c:clear` in `FilterBar`, and add cursors/actions to `notes`/`gates`/`tasks` tabs.

### Group 11 — `ui/views/batch.mjs` (Ink Batch Overflow, Errors & Indicators)
- **Sev 3:**
  - Add `overflow: 'hidden'` and `wrap: 'truncate-end'` to `BatchListPane` and `BatchDetailPane` headers (`136-151, 194-205, 239-248`).
  - Render `task.error` in `taskLines` even when `expanded === false` (`178-190`).
  - Shorten footer hints and show `statusMessage` in a dedicated banner instead of overwriting embedded footer hints (`691-698`).
  - Add visible range indicator on `Items (1–3 of N):` (`289`).
- **Sev 2–1:** Render `confirming` as a full-width bar, clear `confirming` on `Esc` before closing (`567-589, 658`), and add scroll indicator to `BatchPlanPane` (`315-322`).

### Group 12 — `ui/views/sessions.mjs` & `ui/views/files.mjs` (Ink Parity, if keeping `ui/`)
- **`ui/views/sessions.mjs`:** Reuse `src/app/views/sessions.mjs` tree/filter/fold logic and wire `stop`/`close`/`link`/raw CLI (`R`)/window (`w`/`W`) actions.
- **`ui/views/files.mjs`:** Reuse `readFilesRoots` / `explorer-scope.mjs` for multi-root linked repository browsing, and wire `runEditor` (`e`/`o`) and `n` new session.

### Group 13 — `README.md` (Documentation Sync)
- Update CLI reference (`--tab <goals|sessions|config|files|board>`, `relie-ui` bin, `RELIE_NO_AUTO_INSTALL=1`), Cockpit/Chat/Approvals shortcut tables (`Tab/1-4`, `Ctrl+K`, `y`, `.`, `/remember`, `Ctrl+F/O/R/Y`), and architecture tree (`bin/relie-ui.mjs`, `ui/`).
