# UX Heuristic Evaluation: `ui/views/goals.mjs` and `ui/views/batch.mjs`

**Scope:** `ui/views/goals.mjs` (`GoalsView`, `GoalListPane`, `GoalDrillDown`, `FilterBar`, `StatusLegend`, `SectionTabs`, `GoalMetricsBar`) and `ui/views/batch.mjs` (`BatchView`, `BatchListPane`, `BatchDetailPane`, `BatchPlanPane`).  
**Method:** Static inspection + live Ink renders at **80×24** and **120×40** backed by an in-memory SQLite database from `test/fixtures/schema.mjs` (`createFixture()`), never a real `relie.db`.  
**Scale:** Nielsen Usability Heuristics (H1–H10), Severity **0–4** (`0` = none, `1` = cosmetic, `2` = minor, `3` = major, `4` = catastrophe).

---

## Executive Summary

At **120×40**, both views are legible and functional, though footer keybinding hints still truncate in `GoalsView`. At **80×24**, both views suffer major layout degradation:

- **`GoalsView` (`80×24`):** `compact` mode (`height < 17`) does not trigger at 24 rows (`upperHeight = 20`), so the wrapped `SectionTabs`, wrapped `GoalMetricsBar`, `DONE WHEN`, and `PENDING` consume the entire `GoalDrillDown` pane and **completely clip `OPEN GATES`, `SESSIONS`, and `TASKS`**. `StatusLegend` truncates every label (`●wo…○open◐wait◦id… ●f…`).
- **`BatchView` embedded in `GoalsView` (`80×24`):** `BatchListPane` is 20 columns wide (16 inner columns) without `overflow: 'hidden'` or `wrap: 'truncate-end'`, causing `Batches (1)` and `[active]` to wrap onto two lines and `GoalDrillDown` header text to bleed into `SectionTabs`.
- **`BatchView` standalone (`80×24` & `120×40`):** Failed task errors are hidden until the user tabs into `Items`, navigates to the failed task, and presses `e`; footer hints truncate key actions (`n: launch plan`, `q/Esc: close`) at 80×24; and merge/cancel confirmations truncate at 40 chars in the top-right header.

---

## Evaluation: `ui/views/goals.mjs`

| # | Sev | Heuristic | Location | Issue Summary |
|---|-----|-----------|----------|---------------|
| G1 | **4** | H8 Minimalist design / H1 Visibility | `ui/views/goals.mjs:939`, `614-677`, `1008` | `OPEN GATES`, `SESSIONS`, and `TASKS` completely clipped in Overview at 80×24 |
| G2 | **3** | H1 Visibility / H8 Minimalist design | `ui/views/goals.mjs:983-994`, `1017-1024`, `1054-1063` | Embedded `Batches` tab header bleeds/wraps at 80×24 |
| G3 | **3** | H4 Consistency / H2 Real world | `ui/views/goals.mjs:30`, `42-52` (vs `ui/theme.mjs:48-55`) | `StatusLegend` uses wrong `idle` glyph (`◦` vs `○`), reuses `●`, truncates at 80×24 |
| G4 | **3** | H10 Help / H6 Recognition | `ui/views/goals.mjs:962-978`, `1070-1076` | Action footer truncates `P:pin`, `L:loop`, `S:session`, `v:chat` at 80×24 and 120×40 |
| G5 | **3** | H3 User control / H5 Error prevention | `ui/views/goals.mjs:2017-2020`, `2107-2110` | `d` (done) and `x` (drop) execute immediately with no confirmation or undo |
| G6 | **2** | H4 Consistency & standards | `ui/views/goals.mjs:1996-2035`, `2103-2135` | Keybindings `n`, `v`, and `e` change meaning across panes/tabs |
| G7 | **2** | H3 User control / H6 Recognition | `ui/views/goals.mjs:464`, `516`, `2081-2102` | One-way filter cycling (`p`/`s`); `c` reset key is undocumented in UI |
| G8 | **2** | H1 Visibility / H3 User control | `ui/views/goals.mjs:812-846`, `896-913`, `1959-2003` | `notes`, `gates`, and `tasks` tabs have no cursor, scroll, or item actions |
| G9 | **1** | H8 Aesthetic & minimalist design | `ui/views/goals.mjs:659-677` | `GoalMetricsBar` leaves a trailing `·` when wrapping at 80×24 |

### Detailed Findings (`ui/views/goals.mjs`)

- **G1 (Sev 4 — H8, H1) Overview sections clipped at 80×24 (`ui/views/goals.mjs:939`, `614-677`, `1008`)**
  - *Observed (80×24):* `GoalDrillDown` receives `height = 20` (`24 - 3 FilterBar - 1 pinHint`), so `compact = height < 17` is `false`. Non-compact mode renders a wrapped 2-line title, 2-line `SectionTabs`, divider, wrapped 2-line `GoalMetricsBar`, 3-line `DONE WHEN`, and 1-line `PENDING`. With `overflow: 'hidden'` (`1008`), `⚑ OPEN GATES (1)`, `SESSIONS (2)`, and `TASKS (1/2)` are completely clipped from the viewport.
  - *Fix idea:* Trigger `compact` when `height < 24 || width < 60`; keep `SectionTabs` single-line without wrapping at narrow widths (omit `(0)` counts and tighten spacing); omit `GoalMetricsBar` in compact mode.

- **G2 (Sev 3 — H1, H8) Embedded `Batches` tab header bleed at 80×24 (`ui/views/goals.mjs:983-994`, `1017-1024`, `1054-1063`)**
  - *Observed (80×24):* Switching to `2:batches` renders `│  1:overview p 2:batches(1) l 3:notes(0)            │`, where `p` and `l` from the goal title line bleed into the wrapped `SectionTabs` row.
  - *Fix idea:* Give the `isBatches` header `height: 1` and prevent `SectionTabs` from wrapping when `isBatches` is active (or use a compact tab strip `1:ovw 2:bat(1) 3:not(0) 4:gat(1) 5:tsk(2)`).

- **G3 (Sev 3 — H4, H2) `StatusLegend` glyph mismatch & truncation (`ui/views/goals.mjs:30`, `42-52`)**
  - *Observed (80×24):* `StatusLegend` renders `●wo…○open◐wait◦id… ●f…` inside the 22-char inner sidebar width. Additionally, `StatusLegend` uses `'◦'` for `idle` (`49`), while `ui/theme.mjs:53` defines `STATUS_GLYPHS.idle = '○'` (identical to `open`). `UNSEEN_INDICATOR.symbol` (`'●'`, `30`) duplicates `STATUS_GLYPHS.working` (`'●'`), relying solely on color.
  - *Fix idea:* Align `STATUS_GLYPHS.idle` with `'◦'` in `ui/theme.mjs`, use a distinct unseen glyph (`◆` or `★`), and hide or abbreviate `StatusLegend` when `width < 30`.

- **G4 (Sev 3 — H10, H6) Truncated action footer at 80×24 and 120×40 (`ui/views/goals.mjs:962-978`, `1070-1076`)**
  - *Observed (80×24 & 120×40):* `l:focus · Enter:open · d:done · x:drop · a:autopi…` (80×24) and `… · e:done when · P:pin · L:…` (120×40) hide `L:loop`, `S:session`, and `v:chat`.
  - *Fix idea:* Shorten labels (`d:done x:drop e:edit P:pin L:loop S:sess ?:help`) and add a `?` help overlay rather than packing all shortcuts onto one line.

- **G5 (Sev 3 — H3, H5) No confirmation or undo for `d:done` / `x:drop` (`ui/views/goals.mjs:2017-2020`, `2107-2110`)**
  - *Detail:* Pressing `d` or `x` immediately closes/drops the goal and removes it from the default `active` filter (`1733`).
  - *Fix idea:* Require a second keypress confirmation (matching `BatchView`'s `confirming` pattern) or display an undoable status banner.

- **G6 (Sev 2 — H4) Context-overloaded keys `n`, `v`, `e` (`ui/views/goals.mjs:1996-2035`, `2103-2135`)**
  - *Detail:* `n` creates a new goal on the left (`2125`), launches a session in `overview` (`1996`), and adds a note in other sections (`2034`). `v` cycles tabs on the left (`2103`) but opens chat on the right (`2005`). `e` edits `doneWhen` in `GoalsView` (`2027`) but expands task details in embedded `BatchView`.
  - *Fix idea:* Use `N` for `add-note` and reserve `1-5` for tab switching so `v` consistently opens chat.

- **G7 (Sev 2 — H3, H6) Undocumented filter reset (`c`) and forward-only cycling (`ui/views/goals.mjs:464`, `516`, `2081-2102`)**
  - *Detail:* `p` and `s` cycle forward only; `c` resets filters (`2097`), but neither `FilterBar` nor the empty-state message mentions `c`.
  - *Fix idea:* Show `c:clear` in `FilterBar` when `project !== 'all' || status !== 'active'` and in the empty-filter message.

- **G8 (Sev 2 — H1, H3) Non-interactive `notes`, `gates`, and `tasks` tabs (`ui/views/goals.mjs:812-846`, `896-913`, `1959-2003`)**
  - *Detail:* These tabs render `slice(0, maxRows)` with no cursor, scrolling, or item actions (e.g., gates can be approved from `overview` but not from the `gates` tab).
  - *Fix idea:* Add list cursor/scroll and item actions (`a:approve`, `x:dismiss`) in the `gates` and `tasks` tabs.

- **G9 (Sev 1 — H8) Trailing `·` on wrapped `GoalMetricsBar` (`ui/views/goals.mjs:659-677`)**
  - *Observed (80×24):* `Sessions:2(2 open) · Gates:1 · Tasks:1/2 ·` wraps with an orphan `·` at the end of line 1.
  - *Fix idea:* Use compact single-line counts (`S:2(2) G:1 T:1/2 B:1 N:0`) or omit literal `·` separators on wrap.

---

## Evaluation: `ui/views/batch.mjs`

| # | Sev | Heuristic | Location | Issue Summary |
|---|-----|-----------|----------|---------------|
| B1 | **3** | H1 Visibility / H8 Minimalist design | `ui/views/batch.mjs:136-151`, `194-205`, `239-248` | `BatchListPane` header wraps onto 2 lines when embedded at 80×24; panes lack `overflow: 'hidden'` |
| B2 | **3** | H9 Error recovery / H1 Visibility | `ui/views/batch.mjs:178-190`, `226-229`, `292-309` | Failed task `error` is hidden until focusing `tasks`, selecting the task, and pressing `e` |
| B3 | **3** | H10 Help / H6 Recognition | `ui/views/batch.mjs:691-698` | Footer hints truncate at 80×24; in embedded mode `statusMessage` overwrites all key hints |
| B4 | **3** | H1 Visibility of system status | `ui/views/batch.mjs:218-236`, `289-309` | No scroll/range indicator on `Items (N):` when tasks exceed `visibleTasks` |
| B5 | **2** | H5 Error prevention / H1 Visibility | `ui/views/batch.mjs:513-519`, `567-589`, `658` | Merge/cancel confirmation truncates at 40 cols (`safeWidth * 0.5`); `Esc` closes instead of cancelling prompt |
| B6 | **2** | H3 User control & freedom | `ui/views/batch.mjs:315-322` | `BatchPlanPane` (`i`) lacks scroll position / line-count indicator |
| B7 | **1** | H4 Consistency & standards | `ui/views/batch.mjs:559-562`, `596-600`, `696-697` | Footer labels `i: expected result` (opens full plan) and `n: launch plan` (even when no plan exists) are inaccurate |

### Detailed Findings (`ui/views/batch.mjs`)

- **B1 (Sev 3 — H1, H8) `BatchListPane` header wrapping & missing `overflow: 'hidden'` (`ui/views/batch.mjs:136-151`, `194-205`, `239-248`)**
  - *Observed (80×24 embedded):* `BatchView` width is 50, giving `BatchListPane` width 20 (16 inner cols). `Batches (1)` and `[active]` lack `wrap: 'truncate-end'`, wrapping into `Batches  [active` / `(1)      ]`. Neither `BatchListPane` nor `BatchDetailPane` sets `overflow: 'hidden'`.
  - *Fix idea:* Add `overflow: 'hidden'` to both panes, `wrap: 'truncate-end'` to the header `Text` nodes, and replace `[active]` with `●` when `width < 26`.

- **B2 (Sev 3 — H9, H1) Failed task error hidden by default (`ui/views/batch.mjs:178-190`, `226-229`, `292-309`)**
  - *Observed (80×24 & 120×40):* On initial load (`focus === 'batches'`), `w1.1 [failed] Wire keyboard navigation tests (codex)` shows no error message. Even after `Tab` + `j`, `taskLines(..., expanded=false)` (`179-180`) only renders `taskDetailBlock` and omits `task.error` until `e` is pressed.
  - *Fix idea:* Always render `task.error` (in `THEME.error`) in `taskLines` even when `expanded === false`, and surface a `e:view error` hint when `counts.failed > 0`.

- **B3 (Sev 3 — H10, H6) Truncated / overwritten footer hints (`ui/views/batch.mjs:691-698`)**
  - *Observed (80×24):* Standalone footer cuts off after `e: task detai…` (hiding `n: launch plan · q/Esc: close`). Embedded footer cuts off after `i: expected result…`, and any `statusMessage` completely replaces the embedded footer (`696`).
  - *Fix idea:* Use concise hints (`j/k:move Tab:tasks e:detail i:plan n:new q:close`) and render `statusMessage` in a dedicated banner rather than replacing the embedded footer.

- **B4 (Sev 3 — H1) No slice/scroll indicator for `Items` (`ui/views/batch.mjs:218-236`, `289-309`)**
  - *Detail:* When `tasks.length > visibleTasks`, `BatchDetailPane` slices around `taskIndex` (`232-236`) without indicating hidden items above or below.
  - *Fix idea:* Display the visible range on the header when sliced (e.g., `Items (1–3 of 8):`).

- **B5 (Sev 2 — H5, H1) Confirmation prompt truncation & `Esc` behavior (`ui/views/batch.mjs:513-519`, `567-589`, `658`)**
  - *Detail:* `Press M again to merge batch #1 into main.` is truncated to `Math.floor(safeWidth * 0.5)` (`658`)—40 chars at 80×24—cutting off the target branch. Also, `Esc` (`567-575`) exits `BatchView` rather than cancelling `confirming`.
  - *Fix idea:* Render `confirming` as a full-width warning bar and clear `confirming` on `Esc` before closing.

- **B6 (Sev 2 — H3) `BatchPlanPane` missing scroll indicator (`ui/views/batch.mjs:315-322`)**
  - *Observed (80×24):* Pressing `i` opens `BatchPlanPane`, which scrolls via `j/k` and `PgUp/PgDn` without showing current position or total lines.
  - *Fix idea:* Show `${scroll + 1}–${end}/${lines.length}` in the `BatchPlanPane` title row (`319`).

- **B7 (Sev 1 — H4) Inaccurate footer labels (`ui/views/batch.mjs:559-562`, `596-600`, `696-697`)**
  - *Detail:* `i: expected result` opens the full plan (`BatchPlanPane`), and `n: launch plan` is shown even when no plan exists.
  - *Fix idea:* Label `i: full plan` and dynamically show `n: open plan` vs `n: draft`.

---

## Prioritized Fix Checklist

1. **[Sev 4]** Fix `GoalsView` 80×24 overview clipping by lowering/widening the `compact` threshold (`height < 24 || width < 60`) and keeping `SectionTabs` single-line (`ui/views/goals.mjs:939`, `614-646`).
2. **[Sev 3]** Add `overflow: 'hidden'` and `wrap: 'truncate-end'` to `BatchListPane` / `BatchDetailPane`, and fix `GoalDrillDown` `isBatches` header overlap (`ui/views/batch.mjs:136-151`, `ui/views/goals.mjs:1017-1024`).
3. **[Sev 3]** Surface `task.error` in `taskLines` when `expanded === false` (`ui/views/batch.mjs:178-190`).
4. **[Sev 3]** Fix `StatusLegend` glyph mismatch (`idle`), duplicate `●` unseen indicator, and 80×24 truncation (`ui/views/goals.mjs:30`, `42-52`, `ui/theme.mjs:53`).
5. **[Sev 3]** Shorten footer hints in both views, add `?` help overlay, and add confirmation/undo for `d:done` / `x:drop` (`ui/views/goals.mjs:962-978`, `2017-2020`, `ui/views/batch.mjs:691-698`).
6. **[Sev 2–1]** Add `Items` and `BatchPlanPane` scroll indicators, full-width confirmation bar in `BatchView`, `c:clear` filter hint, and interactive cursors on `notes`/`gates`/`tasks` tabs.
