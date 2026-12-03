# Ink UI (`ui/`) vs. Zero-Dep Cockpit (`src/app/`): Parity & Onboarding Audit

**Scope:** Side-by-side comparison of the optional Ink UI (`ui/`) and the zero-dependency terminal cockpit (`src/app/`), plus the first-run launcher (`bin/relie-ui.mjs`) and `README.md` accuracy.

**Fix Constraint:** EDR safety beats features — **no scripting-host spawns** (`cmd.exe`, `powershell.exe`, `wscript`, `cscript`, etc.) and **no new core dependencies** (`package.json` remains zero-dependency).

## Severity Scale (0–4)

| Severity | Meaning |
| :---: | :--- |
| **4** | **Blocker / Silent failure:** Broken CLI flag, silent fallback/drop, unreachable feature, or unguarded destructive action. |
| **3** | **Major:** Missing core workflow, absent top-level view/overlay, or keybinding collision/mismatch breaking navigation. |
| **2** | **Moderate:** Missing secondary workflow, telemetry gap, or degraded UX (e.g., missing scroll windowing or multi-field form). |
| **1** | **Minor:** Documentation drift, minor shortcut discrepancy, or cosmetic difference. |
| **0** | **Parity / Info:** Equivalent capability or intentional design divergence with no functional loss. |

---

## 1. First-Run Flow (`bin/relie-ui.mjs`) & `--tab sessions` Mismatch

| Aspect / Gap | Evidence (`file:line`) | Details | Sev | EDR-Safe Fix Idea |
| :--- | :--- | :--- | :---: | :--- |
| **`--tab sessions` silently falls back to `goals` in Ink UI** | `bin/relie-ui.mjs:16,28,77-80,93-95`<br>`ui/index.mjs:22,187`<br>`ui/views/sessions.mjs:732` | `bin/relie-ui.mjs` validates `--tab` against `VALID_TABS = ['goals', 'sessions', 'config', 'files']` and passes `tab: 'sessions'` to `runInkCockpit`. However, `ui/index.mjs:22` defines `TABS = ['goals', 'config', 'files']` (omitting `'sessions'`), so `ui/index.mjs:187` (`TABS.includes(initialTab) ? initialTab : 'goals'`) silently opens `goals`. `SessionsView` (`ui/views/sessions.mjs:732`) is exported but never wired into `ui/index.mjs`. When `--no-install` triggers the zero-dep fallback (`bin/relie-ui.mjs:98`), `--tab sessions` works (`src/app/cockpit.mjs:157-162`). | **4** | Either wire `SessionsView` into `ui/index.mjs` `TABS` (`['goals', 'sessions', 'config', 'files']`) or remove `'sessions'` from `bin/relie-ui.mjs:16,28` (or map it explicitly with a notice). |
| **First-run `npm install` via `process.execPath` (EDR-safe)** | `bin/relie-ui.mjs:14,33-52` | Checks `ui/node_modules/ink/package.json`. Unless `--no-install` or `RELIE_NO_AUTO_INSTALL=1`, locates `npm-cli.js` beside `process.execPath` and runs `spawnSync(process.execPath, [npmCli, 'install', '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: UI_DIR, stdio: 'inherit' })`. Avoids shells and postinstall scripts. | **0** | Keep `process.execPath` + `--ignore-scripts`; never invoke `npm.cmd` or a shell. |
| **First-run install failure in offline / read-only `ui/`** | `bin/relie-ui.mjs:45-51,92-99` | If offline or `ui/` is read-only (e.g., global/shared install), `npm install` prints raw npm errors to `stdio: 'inherit'` before falling back to `runCockpit`. Also, `RELIE_NO_AUTO_INSTALL=1` (`bin/relie-ui.mjs:35`) is omitted from `HELP` (`bin/relie-ui.mjs:18-31`). | **2** | Document `RELIE_NO_AUTO_INSTALL=1` in `HELP`; consider checking `accessSync(UI_DIR, W_OK)` before attempting install and printing a concise one-line fallback note. |
| **Silent `npm-cli.js` miss falls back cleanly** | `bin/relie-ui.mjs:38-43,96-99` | If `npm-cli.js` is not next to `process.execPath` (e.g., stripped Node distributions), `ensureUiDependencies` returns `false` and prints the manual `npm install` hint before launching `runCockpit`. | **1** | No code change required; matches EDR-safe fallback design. |

---

## 2. `README.md` Accuracy Audit

| Section / Claim | `README.md` Citation | Actual Code Citation | Discrepancy | Sev |
| :--- | :--- | :--- | :--- | :---: |
| **Two terminal UIs (`relie-ui` bin & env var)** | `README.md:78-84` | `package.json:6-9`<br>`bin/relie-ui.mjs:16,28-29,35` | Lists `node bin/relie-ui.mjs cockpit` and `--no-install`, but omits the `relie-ui` bin alias (`package.json:8`), `--tab`, and `RELIE_NO_AUTO_INSTALL=1`. | **1** |
| **CLI Reference: `cockpit --tab` options** | `README.md:142` | `src/api/cli/args.mjs:22`<br>`src/api/cli/commands.mjs:217-219` | Documents `cockpit [--snapshot] [--tab <goals|sessions>]`, omitting `config` and `files` (and `board` accepted in `src/api/cli/commands.mjs:218`). | **1** |
| **Cockpit Shortcuts: `Tab / 1 / 2`** | `README.md:173` | `README.md:50-51`<br>`src/app/cockpit.mjs:367,2205-2251` | Says `Tab / 1 / 2` switches between Goals and Sessions, omitting `3` (Config) and `4` (Files) even though `README.md:50-51` references `Config tab (3)` and `Files tab (4)`. | **1** |
| **Cockpit Shortcuts: Global triage & palette keys** | `README.md:171-176` | `src/app/cockpit.mjs:366-371,1396-1428,1774-1777,2182-2185` | Omits `Ctrl+K` (command palette), `y` (quick-approve), and `.` (jump to next item needing you), all present in `HELP` and `cockpit.mjs`. | **2** |
| **Chat Shortcuts: Commands & keys** | `README.md:189-191` | `src/app/chat.mjs:102-134,1166-1338` | Omits `/remember`, `Ctrl+K` (palette), `Ctrl+F` (search), `Ctrl+O` (link picker), `Ctrl+R` (history), and `Ctrl+Y` (copy reply). | **1** |
| **Approvals Shortcuts: Keys & `Ctrl+A` claim** | `README.md:192-196` | `src/app/views/approvals.mjs:407-550`<br>`src/app/cockpit.mjs:1804-1809`<br>`src/app/chat.mjs:1225-1267` | Omits `k`/`j`, `t`, and question keys (`1-9`, `Space`, `←`/`→`). Claims `Ctrl+A / Esc` closes approvals, but in cockpit approvals `Esc`/`q` close (`src/app/cockpit.mjs:1804`); `Ctrl+A` only toggles approvals inside `src/app/chat.mjs:1225`. | **1** |
| **Architecture tree** | `README.md:205-218` | `bin/relie-ui.mjs:1`<br>`ui/index.mjs:1` | Lists `bin/relie.mjs` only, omitting `bin/relie-ui.mjs` and `ui/`. | **1** |
| **Zero-dep claims vs `ui/`** | `README.md:3,6,19,46,82` | `package.json:1-36`<br>`ui/package.json:7-10` | Root `package.json` is 0-dep (`relie`), while `ui/package.json` depends on `ink` and `react`; `README.md:82` clarifies this under "Two terminal UIs". | **0** |

---

## 3. Feature & Tab Matrix (`ui/` vs. `src/app/`)

### 3.1 Global Shell, Tabs, Overlays & Telemetry

| Feature / Tab | Ink UI (`ui/`) | Zero-Dep Cockpit (`src/app/`) | Gap / Notes | Sev | EDR-Safe Fix Idea |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Top-level Tabs** | `['goals', 'config', 'files']` (`ui/index.mjs:22,592-604`) | `goals`, `sessions`, `config`, `files` (`src/app/cockpit.mjs:157-162,311-327,2205-2251`) | Ink UI omits `sessions` as a top-level tab; `SessionsView` (`ui/views/sessions.mjs:732`) is unwired, and sessions are only accessible via `m` toggle inside `GoalsView` (`ui/views/goals.mjs:1735,1924-1927`). | **4** | Wire `SessionsView` into `ui/index.mjs` `TABS` so `1-4` and `--tab sessions` match `src/app/cockpit.mjs`. |
| **Help Overlay (`?`)** | Missing (`ui/index.mjs:586-625`) | Global `?` opens `HELP` (`src/app/cockpit.mjs:364-416,1636-1640,2195-2199`) | Ink UI has no `?` shortcut reference overlay. | **2** | Add a pure Ink `HelpOverlay` state in `ui/index.mjs` without new deps. |
| **Command Palette (`Ctrl+K`)** | Missing (`ui/index.mjs:586-625`) | `Ctrl+K` fuzzy palette over goals, sessions, actions (`src/app/cockpit.mjs:1430-1507,1774-1777`; `src/app/palette.mjs:127-218`) | Ink UI lacks fast keyboard jump across goals/sessions/actions. | **2** | Reuse `src/app/palette.mjs` state/filtering inside an Ink overlay. |
| **Global Inbox (`.`) & Quick-Approve (`y`)** | Missing (`ui/index.mjs:586-625`); uses `P` / `0` pinned `MAIN` goals instead (`ui/index.mjs:206-265,605-608`) | `buildInbox` + `inboxSummary` + `.` jump (`src/app/inbox.mjs:52-99`; `src/app/cockpit.mjs:332-333,1340-1373,2182-2185`); `y` quick-approve (`src/app/cockpit.mjs:1396-1428`) | Different triage models: zero-dep has automatic inbox + `y` quick-approve; Ink UI has manual `MAIN` pins (`P`/`0`) which zero-dep lacks. | **2** | Port `inbox.mjs` + `.` / `y` into `ui/index.mjs`, and optionally port `pins.mjs` (`P`/`0`) to `cockpit.mjs`. |
| **Desk Notifications (OSC 9 + BEL)** | Missing (`ui/index.mjs`) | `createNotifier` polls DB/approvals and writes OSC 9 + BEL (`src/app/notify.mjs:93-154`; `src/app/cockpit.mjs:1552-1566`) | Ink UI does not alert on finished/failed sessions, approvals, or batch stops. | **2** | Reuse `src/app/notify.mjs` in `ui/index.mjs` (pure stdout OSC 9 + BEL, no scripting-host spawns). |
| **Engine Limits in Header** | Missing (`ui/index.mjs:70-152`) | `api.limits()` + `formatLimitsSummary` (`src/app/cockpit.mjs:282-337,865,881-884`) | Ink UI header shows goal status counts (`ui/index.mjs:72-79,704-717`) but not engine usage limits. | **1** | Poll `api.limits()` in `ui/index.mjs` and render `formatLimitsSummary`. |
| **Batches Entry Point (`B`)** | Global `B` opens `BatchView` list + plans (`ui/index.mjs:613-617,643-654`) | No global `B` overlay; entered from Goal Detail via `B` (draft) or `b` (latest) (`src/app/cockpit.mjs:2064-2086`) | Zero-dep cannot browse all batches/plans globally without opening a goal first. | **2** | Add a global `B` batch list overlay or palette action in `src/app/cockpit.mjs`. |
| **Non-interactive `--snapshot`** | Missing (`bin/relie-ui.mjs:54-65`) | `snapshot` / `snapshotCockpit` (`src/app/cockpit.mjs:597-665`; `src/api/cli/commands.mjs:221-223`) | `relie-ui` has no `--snapshot` flag for single-frame scripted output. | **1** | Keep `--snapshot` on `relie cockpit` (zero-dep) or render one Ink frame if needed. |
| **DB / API Polling & Flicker Control** | 1000ms DB/approval poll (`ui/index.mjs:290-308`); DEC 2026 line-diff stdout (`ui/index.mjs:778-835`) | `refreshMs` (2000ms) DB + remote API poll (`src/app/cockpit.mjs:717,1529-1547`); `createScreen` + `RESET_KEY_MODES` (`742,1512,1522`) | Ink UI does not poll `api.listApprovals()` / `api.getBatch()` / `api.listReviews()` remotely; relies on local DB/files. | **2** | Add optional remote API refresh in `ui/index.mjs` when `api.isStandalone === false`. |

### 3.2 Goals (List & Detail / Drill-down)

| Feature | Ink UI (`ui/views/goals.mjs`) | Zero-Dep Cockpit (`src/app/views/goals.mjs`, `goal.mjs`, `cockpit.mjs`) | Gap / Notes | Sev | EDR-Safe Fix Idea |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Layout** | Split-pane (`GoalListPane` left + `GoalDrillDown`/`SessionChatPane` right; `ui/views/goals.mjs:2144-2298`) | Full-screen list (`src/app/views/goals.mjs:125-163`) -> full-screen detail (`src/app/views/goal.mjs:201-363`) | Ink UI keeps list context visible; zero-dep uses full-screen drill-down. | **0** | Intentional layout difference. |
| **List Filtering & Grouping** | Project (`p`), status (`s`: `all`/`active`/`closed`/`GOAL_STATUSES`), grouping (`g`), reset (`c`), goals/sessions mode (`m`) (`ui/views/goals.mjs:31,1924-1928,2081-2102`) | Active goals only, `category -> project`, sorted `needsYou` (`!`) > `liveSessions` > recency (`src/app/views/goals.mjs:15,47-92`) | Zero-dep cannot inspect closed/dropped goals or filter by status/project in Goals tab. | **2** | Add status/project filter toggles to `src/app/views/goals.mjs`. |
| **Goal Detail Sections** | 5 tabs (`overview`, `batches`, `notes`, `gates`, `tasks`) via `1-5` (`ui/views/goals.mjs:32,1940-1944`) | Single stacked view with metadata, `Done when`, `Non-goals`, `Gates`, `Steps`, `Batches`, `Claims`, `Sessions`, `Notes` (`src/app/views/goal.mjs:201-363`) | Ink UI `1-5` captures number keys when right-focused (`ui/index.mjs:592,721-723`). | **0** | Intentional layout difference. |
| **Inline `doneWhen` Editor & Loop Picker** | `e` (`DoneWhenPane`, `ui/views/goals.mjs:1080-1108`); `L` (`LoopPickerPane`, `ui/views/goals.mjs:1110-1272`) | Missing (`src/app/views/goal.mjs:550-650`; `src/app/cockpit.mjs:2014-2180`) | Zero-dep cannot edit `doneWhen` or attach/manage goal loops interactively. | **2** | Add `e` prompt and `L` loop picker in `src/app/cockpit.mjs` using existing `loops.mjs` DB helpers. |
| **Inline Add Note** | Shows CLI hint `Use relie goal note <id>` (`ui/index.mjs:382-383`, `ui/views/goals.mjs:2034-2035`) | `N` opens inline note prompt (`src/app/cockpit.mjs:2106-2119`) | Ink UI cannot add a goal note inline. | **2** | Add an inline note input in `ui/views/goals.mjs` calling `api.addNote` / `addNote`. |
| **Arbitrary Status Transition** | `d` (done), `x` (drop), `r` (reopen) (`ui/index.mjs:330-335`) | `s` prompt for any status, `c` (done), `r` (reopen) (`src/app/cockpit.mjs:2087-2105,2122-2135`) | Ink UI lacks `s` for intermediate statuses (`paused`, `waiting`, etc.). | **1** | Add status picker/prompt in `ui/views/goals.mjs`. |
| **Goal Session Filter (`/`)** | Missing in `GoalDrillDown` (`ui/views/goals.mjs`) | `/` live filters related sessions in Goal Detail (`src/app/views/goal.mjs:529-566`) | Minor parity gap for goals with many sessions. | **1** | Add `/` filter state to `GoalDrillDown` in `ui/views/goals.mjs`. |

### 3.3 Sessions (List & Actions)

| Feature | Ink UI (`ui/views/sessions.mjs`, `ui/views/goals.mjs`) | Zero-Dep Cockpit (`src/app/views/sessions.mjs`, `cockpit.mjs`) | Gap / Notes | Sev | EDR-Safe Fix Idea |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Filtering & Grouping** | Groups by `@project` (`ui/views/sessions.mjs:49-82`) | `category -> project`, `/` text filter, `F` goal filter (`all`/`goals`/`no-goal`), `b` group-by-goal, auto-fold >3 chats (`GOAL_FOLD_AT`), `c` closed, `e` empty projects (`src/app/views/sessions.mjs:123-274`; `src/app/cockpit.mjs:2510-2560`) | Ink UI `SessionsView` lacks all filtering, grouping, folding, closed/empty toggles, and project collapse (`z`/`Z`). | **3** | Reuse `src/app/views/sessions.mjs` tree/filter logic inside `ui/views/sessions.mjs`. |
| **Session Lifecycle & Handoff** | Open chat (`Enter`/`l`/`→`), new session (`n`) (`ui/views/sessions.mjs:781-799`; `ui/views/goals.mjs:2051-2067`) | Stop (`x`), close (`X` confirm), link goal (`g`), open goal (`o`/`G`), transcript (`v`), new window (`w`/`W`, `src/app/windows.mjs:81-106`), raw CLI resume (`R`, `src/app/resume.mjs:19-82`) (`src/app/cockpit.mjs:2619-2729`) | Ink UI cannot stop/close/link sessions from the Sessions list, nor launch raw CLI (`R`) or new terminal windows (`w`/`W`). | **3** | Wire `api.stopSession`, `api.closeSession`, `api.setSessionGoal` in `ui/views/sessions.mjs`; use `openChatWindow`/`runResume` (`shell: false`, no scripting hosts). |
| **Triage Badges & Activity Line** | Basic status color (`ui/views/sessions.mjs:35`) | `actionBadge` (`src/app/cockpit.mjs:340-343`) + `formatActivityLine` (`src/app/views/sessions.mjs:33-58`) | Ink UI list lacks triage badges (`[APPROVE]`, `[STALLED]`, etc.) and live activity sub-lines. | **2** | Import `triageBadge` / `formatActivityLine` in `ui/views/sessions.mjs`. |

### 3.4 Live Chat & Transcript

| Feature | Ink UI (`ui/views/sessions.mjs:262-730`) | Zero-Dep Cockpit (`src/app/chat.mjs:545-1429`) | Gap / Notes | Sev | EDR-Safe Fix Idea |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Commands & Redirect** | `/stop`, `/close`, `/queue`, `/goal`, `/approvals`, `/remember` (`ui/index.mjs:393-515`), redirect on active turn (`504-515`) | Same `parseChatCommand` (`src/app/chat.mjs:102-134`) + redirect (`1388-1404`) | Full parity on slash commands and redirect. | **0** | — |
| **Transcript Search & Turn Jump** | Missing (`ui/views/sessions.mjs:500-604`) | `Ctrl+F` / `/` search (`n`/`N`), `[` / `]` jump turns (`src/app/chat.mjs:1298-1333,1344-1355`) | Ink UI cannot search or jump between turns in long transcripts. | **2** | Add search query & turn-offset jump to `SessionChatPane`. |
| **Chat Overlays (`Ctrl+O`, `Ctrl+A`, `Ctrl+K`, `Ctrl+R`)** | Only `/approvals` command (`ui/index.mjs:414-418`); no link picker, palette, or history | `Ctrl+O` link picker + file preview (`1171-1223`), `Ctrl+A` inline approvals (`1225-1267`), `Ctrl+K` palette (`1166-1169`), `Ctrl+R` history (`1282-1285`) | Zero-dep chat is much richer for keyboard-only workflows. | **2** | Wire `Ctrl+A` / `Ctrl+R` / `Ctrl+O` in `SessionChatPane`. |
| **Copy Last Reply (`Ctrl+Y`)** | Missing (`ui/views/sessions.mjs:500-604`) | `Ctrl+Y` copies last reply via OSC 52 (`src/app/chat.mjs:1287-1296`) | Ink UI lacks one-key reply copy. | **1** | Emit OSC 52 escape sequence directly to stdout (no subprocess). |
| **Mouse Wheel Scroll** | Missing | `ENABLE_ALT_SCROLL` (`src/app/chat.mjs:198-201`) | Zero-dep supports mouse wheel in alt screen. | **1** | — |

### 3.5 Composer, Text Editing, Completion & Paste

| Feature | Ink UI (`ui/views/goals.mjs`, `ui/text-field.mjs`, `ui/completion.mjs`) | Zero-Dep Cockpit (`src/app/compose.mjs`, `input.mjs`, `paste.mjs`) | Gap / Notes | Sev | EDR-Safe Fix Idea |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Composer Fields** | `type` (`t`), `project` (`p`), `engine` (`e`), `model` (`m`), `loop` (`l`), `title` (`d`), `message` (`i`) (`ui/views/goals.mjs:1276-1695`) | `Engine` (`Ctrl+E`), `Model` (`Ctrl+O`), `Project` (`Ctrl+P`), `Goal` (`Ctrl+G`) (`src/app/compose.mjs:28-227`) | Ink UI has `loop` and separate `title`; zero-dep has `Ctrl+R` history (`134-136`) and draft save on `Esc` (`src/app/cockpit.mjs:1703-1706`). | **2** | Add draft persistence + `Ctrl+R` to `NewChatGoalPane`; add optional `loop` picker to `compose.mjs`. |
| **Cursor Movement in Input** | Full cursor nav (`←`/`→`, word jump, `Home`/`End`, `Ctrl+A`/`Ctrl+E`, `↑`/`↓` wrapped rows, `Delete`; `ui/text-field.mjs:30-91`) | Append/backspace/`Ctrl+U`/`Ctrl+W` only; no mid-text cursor (`src/app/chat.mjs:1359`, `src/app/compose.mjs:158,225`) | Zero-dep cannot edit mid-line without deleting back. | **2** | Add cursor index support to `src/app/input.mjs`. |
| **Bracketed Paste** | Relies on `input.length > 1` in `useInput` (`ui/views/sessions.mjs:545-556`, `ui/views/goals.mjs:1404-1419`) | Enables `ENABLE_BRACKETED_PASTE` + `createPasteCollector` (`src/app/cockpit.mjs:1522,1527,1598`; `src/app/chat.mjs:796,1091,1133`) | Ink UI may split fast/multi-chunk pastes without bracketed paste mode. | **2** | Both share `src/app/paste.mjs` (`handleClipboardPaste`, `shouldOffloadPaste`); note `src/app/paste.mjs:439-442` uses `python`/`py` on Win32 (no PowerShell/shell). |

### 3.6 Config View

| Feature | Ink UI (`ui/views/config.mjs`, `ui/config-actions.mjs`) | Zero-Dep Cockpit (`src/app/views/config.mjs`, `cockpit.mjs`) | Gap / Notes | Sev | EDR-Safe Fix Idea |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Sections** | 9 sections: `links`, `projects`, `notes`, `reminders`, `settings`, `loops`, `postmortems`, `memories`, `plans` (`ui/views/config.mjs:15-25,115-136`) | 5 sections: `links`, `projects`, `notes`, `reminders`, `settings` (`src/app/views/config.mjs:8-14`) | Zero-dep lacks `loops`, `postmortems`, `memories`, and `plans` sections. | **3** | Port read/CRUD for `loops`, `postmortems`, `memories`, `plans` using existing `src/infra/db/` & `src/api/cli/config-commands.mjs`. |
| **Layout, Windowing & Cursors** | Split-pane (list + detail/form/confirm), scroll windowing, per-section cursor (`ui/views/config.mjs:202-484,730-786`) | Single-pane list, no scroll windowing, resets cursor to `0` on section switch (`src/app/views/config.mjs:178-204`; `src/app/cockpit.mjs:2267-2268`) | Long config lists overflow terminal height in zero-dep. | **2** | Add vertical windowing to `src/app/views/config.mjs:193-197`. |
| **Add Each Link (`A` / `Shift+A`)** | Missing (`ui/views/config.mjs:625-727`) | `configViewKey` emits `{ type: 'add_each', section: 'links' }` and advertises it (`src/app/views/config.mjs:164,254-256`), **but `src/app/cockpit.mjs:2258-2465` has no handler** | Advertised keybind in zero-dep Config is a silent no-op! | **3** | Implement `add_each` handler in `src/app/cockpit.mjs` (or remove hint until implemented). |
| **Section Switching (`Tab` / `1-5`)** | `h`/`←`, `l`/`→` (`ui/views/config.mjs:628-639`) | `configViewKey` handles `1-5` and `Tab`/`Shift+Tab` (`src/app/views/config.mjs:232-251`), **but `src/app/cockpit.mjs:2205-2251` intercepts `Tab` & `1-4` globally** | `1-4` and `Tab` switch cockpit tabs instead of config sections in live cockpit. | **2** | Document `h`/`l` / `←`/`→` as primary section keys, or only use `Tab`/`1-4` globally. |
| **Evaluate Postmortem (`v`)** | `v` evaluates postmortem (`ui/views/config.mjs:675-686`; `ui/config-actions.mjs:675-697`) | Missing | Tied to missing `postmortems` section in zero-dep. | **2** | Port alongside `postmortems` section. |
| **Forms vs Inline Prompt** | Multi-field `FormPane` (`ui/views/config.mjs:413-455`) | Single-line inline prompt (`src/app/cockpit.mjs:350-362,2332-2463`) + dedicated `r` (rename) / `t` (tag) | Zero-dep `t` on `notes` is a no-op on submit (`src/app/cockpit.mjs:2445-2463`). | **1** | Gate `t` in `configViewKey` to `links`/`reminders` only. |

### 3.7 Files / Explorer View

| Feature | Ink UI (`ui/views/files.mjs`) | Zero-Dep Cockpit (`src/app/views/explorer.mjs`, `editor.mjs`) | Gap / Notes | Sev | EDR-Safe Fix Idea |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Tree Model & Roots** | Single-root `cwd` browser with `..` (`ui/views/files.mjs:8-15,165-175`) | Multi-root expandable tree (`workspace` + `links`) with balanced BFS index (`src/app/cockpit.mjs:164-181`; `src/app/views/explorer.mjs:154-191`) | Ink UI cannot browse linked repositories outside `workspace`! | **3** | Reuse `readFilesRoots` / `explorer-scope.mjs` in `ui/views/files.mjs`. |
| **Auto-Preview & `file-preview.mjs`** | Auto-previews highlighted file, binary/size guards, search-line highlight (`ui/views/files.mjs:87-123,219-260`) | Previews only on `Enter` via raw `readFileSync` (`src/app/views/explorer.mjs:723-757`); **`src/app/views/file-preview.mjs` (LRU + markdown) is unused** | Zero-dep lacks auto-preview, binary/size guard, and markdown rendering even though `file-preview.mjs` exists. | **2** | Wire `src/app/views/file-preview.mjs` into `explorer.mjs`. |
| **Preview Focus (`Tab`)** | `Enter`/`l`/`→` focuses preview; `h`/`←`/`Esc` returns (`ui/views/files.mjs:316-320,387-399`) | `explorerKey` binds `Tab` to toggle `'tree'`/`'preview'` (`src/app/views/explorer.mjs:561-563`), **but `src/app/cockpit.mjs:2205-2211` intercepts `Tab` globally** | Preview focus in zero-dep Explorer is unreachable in live cockpit (`PgUp`/`PgDn`/`Ctrl+U`/`Ctrl+D` still scroll). | **3** | Bind `p` or `→` on a file to focus preview in `explorerKey` instead of `Tab`. |
| **External Editor (`e`/`o`) & New Session (`n`)** | Missing (`ui/views/files.mjs:262-418`) | `e`/`o` opens `$VISUAL`/`$EDITOR`/`code`/`notepad`/`vi` (`src/app/editor.mjs:88-174`); `n` opens composer with path (`src/app/cockpit.mjs:1150-1174`) | Ink UI cannot launch editor or new session from a file. | **2** | Reuse `runEditor` (`shell: false`, no scripting hosts) and `onCreateNew` in `ui/views/files.mjs`. |
| **Hidden Files Toggle (`.`)** | `.` toggles `showHidden` (`ui/views/files.mjs:148,366-370`) | Missing (`src/app/views/explorer.mjs`) | Zero-dep always shows dotfiles in tree view. | **1** | Add `showHidden` toggle (`.`) to `explorer.mjs`. |
| **Close Explorer (`q`)** | Not applicable | `explorerKey` emits `{ type: 'close' }` on `q`/`Esc` (`src/app/views/explorer.mjs:544-546`), **but global `q` (`src/app/cockpit.mjs:1787-1792`) quits cockpit** | `q` quits cockpit instead of returning to Goals. | **1** | Let `Esc` return to Goals and `q` quit uniformly, or document it. |

### 3.8 Approvals Overlay

| Feature | Ink UI (`ui/views/approvals.mjs`) | Zero-Dep Cockpit (`src/app/views/approvals.mjs`, `cockpit.mjs`) | Gap / Notes | Sev | EDR-Safe Fix Idea |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Data Source & Submission** | Reads/writes disk directly (`listPendingApprovals`, `writeApprovalAnswer`; `ui/views/approvals.mjs:3,225,273`) | Fetches/answers via `api.listApprovals` / `api.answerApproval` (`src/app/cockpit.mjs:864,1820-1835`) | Ink UI works offline/standalone on disk even without API, but misses remote Desktop-only approvals when connected. | **1** | Prefer `api.listApprovals`/`answerApproval` when connected, falling back to disk store. |
| **Layout & Details** | Responsive split-pane (`width >= 72`), JSON input fallback, `suggestions` session-rule hint (`ui/views/approvals.mjs:59-75,206-208,454-531`) | Single-column unwindowed vertical layout, no JSON fallback, no `suggestions` hint (`src/app/views/approvals.mjs:181-202,253-308`) | Zero-dep can overflow vertically with many pending approvals and hides non-standard tool input keys. | **2** | Add list windowing + JSON fallback + `suggestions` hint to `src/app/views/approvals.mjs`. |
| **AskUserQuestion & Reply Mode** | Multi-step questions, `1-9`, `Space`, `r`/`t` Other/deny-msg (`ui/views/approvals.mjs:121-182,287-450`) | Full parity (`src/app/views/approvals.mjs:129-168,310-550`) | Full parity on question & reply workflows. | **0** | — |

### 3.9 Batch & Batch Draft Views

| Feature | Ink UI (`ui/views/batch.mjs`) | Zero-Dep Cockpit (`src/app/views/batch.mjs`, `cockpit.mjs`) | Gap / Notes | Sev | EDR-Safe Fix Idea |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Batch Draft** | Reuses `renderBatchDraft` / `batchDraftKey` (`ui/views/batch.mjs:6-13,536-550`) | `renderBatchDraft` / `batchDraftKey` (`src/app/views/batch.mjs:317-384`; `src/app/cockpit.mjs:1888-1934`) | Shared implementation; Ink UI injects `models` upfront, zero-dep fetches `api.models()` on open. | **0** | — |
| **Batch List & Full Plan Pane (`i`)** | Global `BatchView` lists unlaunched `/batch-plan` drafts + batches; `i` opens full-screen `BatchPlanPane` (`ui/views/batch.mjs:71-79,118-126,551-562`) | No global Batch List; `i` only expands context block line limits (`src/app/views/batch.mjs:215-218,631-633`) | Zero-dep cannot browse unlaunched `/batch-plan` drafts globally. | **2** | Add a global batch/plan list view or palette entries in `src/app/cockpit.mjs`. |
| **Preflight, Reviews & Live Spinner** | Missing `preflightLine`, `shortRepo`, `api.listReviews()` fetch, and running spinner (`ui/views/batch.mjs:250-287`) | Renders `formatWaveProgress`, `riskBadge`, `formatReviewVerdict`, `branchLine`, `preflightLine`, polls `api.getBatch` + `api.listReviews`, animates spinner (`src/app/views/batch.mjs:498,538-547`; `src/app/cockpit.mjs:895-918,1023-1039`) | Ink UI omits preflight diff/verify status and passes no `reviewId` to `api.fixWave` (`ui/views/batch.mjs:52`). | **2** | Render `preflightLine` and fetch `api.listReviews()` in `ui/views/batch.mjs`; pass `reviewId` to `fixWave`. |
| **Task Transcript (`v`)** | Missing (`ui/views/batch.mjs:563-628`) | `v` opens selected task's session transcript (`src/app/views/batch.mjs:657-667`; `src/app/cockpit.mjs:1950-1970`) | Ink UI cannot inspect a batch task's transcript directly from Batch Detail. | **2** | Wire `v` in `ui/views/batch.mjs` to open `SessionChatPane` or transcript. |
| **Destructive Action Confirmation (`M` / `x`)** | `batchActionKeys` gates valid actions + requires double-press `confirm` for `M` (merge) and `x` (cancel) (`ui/views/batch.mjs:54-68,513-519`) | Always allows `M`, `x`, `R`, `r`, `F` with **no confirmation prompt** (`src/app/views/batch.mjs:635-641`; `src/app/cockpit.mjs:1978-1995`) | Single accidental keypress `M` or `x` immediately merges or cancels a batch in zero-dep. | **4** | Require `y/N` confirmation (or double-press) for `M` and `x` in `src/app/cockpit.mjs:1978-1995`. |

---

## 4. Keybinding Parity Matrix

| Context | Action | Ink UI (`ui/`) | Zero-Dep (`src/app/`) | Sev |
| :--- | :--- | :--- | :--- | :---: |
| **Global** | Switch tabs | `1-3`, `Tab`/`Shift+Tab` (`ui/index.mjs:592-604`) | `1-4`, `Tab` (`src/app/cockpit.mjs:2205-2251`) | **3** |
| **Global** | Approvals overlay | `A` (`ui/index.mjs:609-612`) | `A` (`src/app/cockpit.mjs:2187-2193`) | **0** |
| **Global** | Batches overlay | `B` (`ui/index.mjs:613-617`) | *(Goal Detail only: `B`/`b`, `src/app/cockpit.mjs:2064-2086`)* | **2** |
| **Global** | Help / Command palette | *(Missing)* | `?` (`src/app/cockpit.mjs:2195-2199`), `Ctrl+K` (`1774-1777`) | **2** |
| **Global** | Triage jump / Quick-approve | `0` pinned MAIN (`ui/index.mjs:605-608`) | `.` inbox (`src/app/cockpit.mjs:2182-2185`), `y` (`1396-1428`) | **2** |
| **Global** | Refresh / Quit | `r` (`ui/index.mjs:618-622`), `q`/`Ctrl+C` (`588-591`) | `r` (Sessions/Palette), `q`/`Ctrl+C` (`1630-1634,1787-1792`) | **0** |
| **Goals** | Navigate / Jump project | `j`/`k`/`↑`/`↓` (`ui/views/goals.mjs:1960-1971`), `p`/`s`/`g`/`c` (`2081-2102`) | `j`/`k`/`↑`/`↓`, `d`/`f`/`[`/`]`, `Home`/`End` (`src/app/views/goals.mjs:182-200`) | **1** |
| **Goals** | Pin / Loop / DoneWhen / Note | `P` pin (`2025`), `L` loop (`1110`), `e` doneWhen (`1080`) | `N` note (`src/app/cockpit.mjs:2106`), `s` status (`2087`), `A` autopilot (`2136`) | **2** |
| **Goals** | Done / Drop / Reopen | `d` done, `x` drop, `r` reopen (`ui/index.mjs:330-335`) | `c` close, `r` reopen (`src/app/cockpit.mjs:2122-2135`) | **1** |
| **Sessions** | Filter / Group / Fold | *(Missing in `ui/views/sessions.mjs`)* | `/`, `F`, `b`, `c`, `e`, `z`/`Z` (`src/app/cockpit.mjs:2510-2617`) | **3** |
| **Sessions** | Stop / Close / Link / Resume | *(Missing in `ui/views/sessions.mjs`)* | `x`, `X`, `g`, `o`/`G`, `v`, `w`/`W`, `R` (`src/app/cockpit.mjs:2619-2729`) | **3** |
| **Chat** | Scroll / Search / Turn jump | `PgUp`/`PgDn`/`u`/`d`/`j`/`k`/`g`/`G` (`ui/views/sessions.mjs:500-604`) | `↑`/`↓`/`PgUp`/`PgDn`/`Home`/`End`, `Ctrl+F`, `[`/`]` (`src/app/chat.mjs:1298-1365`) | **2** |
| **Chat** | Overlays & Copy | `b` batch plan (`573-576`), `/approvals` (`ui/index.mjs:414`) | `Ctrl+O` files, `Ctrl+A` approvals, `Ctrl+K`, `Ctrl+R`, `Ctrl+Y` (`src/app/chat.mjs:1166-1296`) | **2** |
| **Composer** | Fields & History | `t`/`p`/`e`/`m`/`l`/`d`/`i` (`ui/views/goals.mjs:1276-1695`) | `Ctrl+E`/`Ctrl+O`/`Ctrl+P`/`Ctrl+G`/`Ctrl+R` (`src/app/compose.mjs:28-227`) | **2** |
| **Config** | Switch section | `h`/`l`/`←`/`→` (`ui/views/config.mjs:628-639`) | `h`/`l`/`←`/`→` (`1-4` & `Tab` intercepted by `src/app/cockpit.mjs:2205-2251`) | **2** |
| **Config** | Add / Add Each / Edit / Del | `a`, `e`, `d`, `v` postmortem, `r` refresh (`ui/views/config.mjs:654-705`) | `a`/`n`, `A` (unhandled), `e`/`Enter`, `r` rename, `t` tag, `d`/`x` (`src/app/views/config.mjs:254-301`) | **3** |
| **Files** | Focus preview / Hidden / Editor | `Enter`/`l`/`→` focus (`ui/views/files.mjs:387`), `.` hidden (`366`) | `Tab` focus (intercepted by `src/app/cockpit.mjs:2205`), `e`/`o` editor, `n` new (`src/app/views/explorer.mjs:561,638-648`) | **3** |
| **Approvals** | Allow / Session / Deny / Reply | `a`/`y`/`Enter`, `A`, `d`/`n`, `r`/`t` (`ui/views/approvals.mjs:376-448`) | `a`/`y`/`Enter`, `A`, `d`/`n`, `r`/`t` (`src/app/views/approvals.mjs:447-550`) | **0** |
| **Batch** | Task transcript / Actions | `i` full plan, `M`/`x` confirm (`ui/views/batch.mjs:513-562`) | `v` transcript, `M`/`x` **no confirm** (`src/app/views/batch.mjs:635-667`) | **4** |
