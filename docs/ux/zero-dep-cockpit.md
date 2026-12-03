# Zero-Dependency Cockpit UX Evaluation

**Scope:** `src/app/cockpit.mjs`, `src/app/chat.mjs`, `src/app/compose.mjs`, `src/app/views/*.mjs`  
**Fixture Basis:** In-memory SQLite fixture via `test/fixtures/schema.mjs` (`createFixture()`), never a real `relie.db`.  
**Severity Scale:** `4` = blocking / broken, `3` = major UX friction, `2` = moderate, `1` = minor polish, `0` = info / observation.

---

## 1. Rendered Frames at 80×24 and 120×40 (from `test/fixtures/schema.mjs`)

### 1.1 Cockpit — Goals Tab (`render({ tab: 'goals', ... })`)

**80×24** (`11` lines, `maxLen=126`, `2` lines exceed `80` cols):
```text
Relie Cockpit  [1: Goals]  2: Sessions  3: Config  4: Files  [A: Approvals (1)]  ⚑ 1 approval · 1 goal  limits: 0 85% · 1 100%

open
  Relie (1)
    >   #2 [open] Stabilize approval queue and search modal keybindings        

running
  Relie (1)
        #1 [open] Ship zero-dependency terminal cockpit UX fixes

↑/↓ move · d/f project · Enter open goal · n new session · A approvals · ? help · Tab/1-4 tabs · q quit
```

**120×40** (`11` lines, `maxLen=126`, `1` line exceeds `120` cols):
```text
Relie Cockpit  [1: Goals]  2: Sessions  3: Config  4: Files  [A: Approvals (1)]  ⚑ 1 approval · 1 goal  limits: 0 85% · 1 100%

open
  Relie (1)
    >   #2 [open] Stabilize approval queue and search modal keybindings                                                

running
  Relie (1)
        #1 [open] Ship zero-dependency terminal cockpit UX fixes

↑/↓ move · d/f project · Enter open goal · n new session · A approvals · ? help · Tab/1-4 tabs · q quit
```

### 1.2 Cockpit — Sessions & Config Tabs

**Sessions at 80×24** (`5` lines, `maxLen=190`, `2` lines exceed `80` cols) and **120×40** (`maxLen=190`, `2` lines exceed `120` cols):
```text
Relie Cockpit  1: Goals  [2: Sessions]  3: Config  4: Files  [A: Approvals (1)]  ⚑ 1 approval · 1 goal  limits: 0 85% · 1 100%
[by goal]
(no open sessions)

j/k move · d/f project · / filter · F all · b by-goal (on) · o/G goal · g link · x stop · X close · A approvals · n new · w window · Enter chat · R raw CLI · c closed (off) · ? help · q quit
```

**Config (Links) at 80×24** (`9` lines, `maxLen=108`, `2` lines exceed `80` cols; fits `120×40` at `maxLen=108`):
```text
Relie Cockpit  1: Goals  2: Sessions  [3: Config]  4: Files

Config  [1:Links]  2:Projects   3:Notes   4:Reminders   5:Settings 
───────────────────────────────────────────────────────────────────
  (no links configured)
───────────────────────────────────────────────────────────────────
j/k move  |  1-5/h/l/Tab section  |  a add  |  A add_each  |  e edit  |  r rename  |  t tag  |  d delete

h/l section · j/k move · a add · e edit · r rename · t tag · Space toggle · d delete · Tab/1-4 tabs · q quit
```

### 1.3 Chat (`renderChat` with `/ba` suggestions and empty state)

**Populated Chat at 80×24** (`24` lines, `maxLen=80`, `0` overflow; footer truncated at `Ct…`):
```text
Audit cockpit layout and key conflicts [claude] Relie · goal #1 ● running
────────────────────────────────────────────────────────────────────────────────
... (12 blank lines) ...
▎ Check 80x24

● Inspecting renderChat.

⠋ Running…
────────────────────────────────────────────────────────────────────────────────
› /ba 
  skills · ↑/↓ pick · Tab/Enter insert · Esc close
  > /batch-plan  Breaks work into waves.
Enter send · Ctrl+K palette · Ctrl+F search · Ctrl+R history · Ctrl+Y copy · Ct…
```

**Populated Chat at 120×40** (`40` lines, `maxLen=120`, `0` overflow; footer truncated at `[/] turn…`):
```text
Audit cockpit layout and key conflicts [claude] Relie · goal #1 ● running
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
... (28 blank lines) ...
▎ Check 80x24

● Inspecting renderChat.

⠋ Running…
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
› /ba 
  skills · ↑/↓ pick · Tab/Enter insert · Esc close
  > /batch-plan  Breaks work into waves.
Enter send · Ctrl+K palette · Ctrl+F search · Ctrl+R history · Ctrl+Y copy · Ctrl+O links · Ctrl+A approvals · [/] turn…
```

**Empty Chat at 80×24** (`24` lines, `maxLen=80`, `0` overflow):
```text
Empty Chat [agy] General (idle)
────────────────────────────────────────────────────────────────────────────────
... (18 blank lines) ...
(no turns)
────────────────────────────────────────────────────────────────────────────────
›  Message…  /skill  @repo
Enter send · Ctrl+K palette · Ctrl+F search · Ctrl+R history · Ctrl+Y copy · Ct…
```

### 1.4 Composer (`renderComposer`) & Approvals (`renderApprovalsView`)

**Composer at 80×24** (`10` lines, `maxLen=105`, `1` line exceeds `80` cols; fits `120×40`):
```text
Relie Cockpit  New session

  Engine   claude  Ctrl+E
  Model    Default (CLI)  Ctrl+O (Shift: back)
  Project  auto (Relie files it)  Ctrl+P (Shift: back)
  Goal     none  Ctrl+G toggles "goal:"

› Fix narrow terminal wrapping in cockpit 

Enter launch · Alt+V/Ctrl+V paste image · Ctrl+R history · Esc cancel · Ctrl+U clear · Ctrl+W delete word
```

**Approvals at 80×24 & 120×40** (`8` lines, `maxLen=59`, `0` overflow for 1 short item; wraps/overflows on long commands or >15 items):
```text
Pending Approvals (1)

  > [APPROVE] Run UX tests (s1)

Bash (s1)
  Run UX tests

↑/↓ item · a/y allow · A allow session · d/n deny · r reply
```

---

## 2. Discoverability Findings

| Sev | Location | Issue | Fix Idea |
| --- | --- | --- | --- |
| **3** | `src/app/cockpit.mjs:533,1787,2195`<br>`src/app/views/explorer.mjs:554,809` | **Files tab footer contradicts `q` behavior and hides `?` help.** `explorer.mjs:809` advertises `q close`, but `cockpit.mjs:1787` (`isQuit`) intercepts `q` when `filesState.mode === 'tree'` and exits the entire cockpit, making `cockpit.mjs:1175-1179` (`action.type === 'close'`) unreachable. `cockpit.mjs:2195` also disables `?` on `tab === 'files'`. | Align `q` behavior (either let `q` return from Files to Goals or remove `q close` from `explorer.mjs:809`), and surface `Ctrl+K palette` in the Files footer. |
| **3** | `src/app/chat.mjs:469,478` | **Chat footer hint is truncated at both 80 and 120 cols and omits keybindings.** `footerHint` (~185 chars) is clipped by `truncate(footerHint, w)`: at 80 cols everything after `Ctrl+O` disappears; at 120 cols everything after `[/] turn…` disappears. `Ctrl+V`/`Alt+V`, `Ctrl+J`/`Shift+Enter`, `Ctrl+U`/`Ctrl+W`, `Home`/`End`, and `Ctrl+C` are unlisted. | Use a responsive 1–2 line prioritized hint (compact at `w < 100`, expanded at `w >= 100`) and add a `/help` command or `?` overlay. |
| **3** | `src/app/chat.mjs:376-385,467-479,643-646` | **No scroll-offset indicator when scrolled up.** When `scroll > 0`, `draw()` freezes the viewport (`scroll += grew`), but neither header nor footer indicates the user is detached from the live bottom. | Show a badge such as `↑ ${scroll} lines (End to follow)` in the header or status line when `scroll > 0`. |
| **3** | `src/app/views/goals.mjs:125-163,169-208` | **Goals view shows no keybinding hints when populated.** `renderGoalsView` only prints a hint when `items.length === 0` (`goals.mjs:128`); when goals exist, `[/]`/`d/f`, `n`, `Enter`/`v` are undocumented in the view itself. | Add a width-aware footer hint line to `renderGoalsView` and reserve its row(s) from `height`. |
| **3** | `src/app/views/approvals.mjs:244,298,304,388-396` | **`r reply` silently denies tool approvals.** For tool approvals, the footer says `r reply` (`304`) and `replyMode` prompts `Message:` (`244`), but `approvalsKey` (`388-396`) emits `{ type: 'deny', allow: false, message: text }`. | Rename the footer action to `r deny w/ msg` and change the `replyMode` prompt/hint to `Deny reason:` / `Enter deny · Esc cancel`. |
| **3** | `src/app/views/goal.mjs:243-262,590-607` | **Goal Detail renders `>` cursors for gates/steps with no key to move them.** `renderGoalView` highlights `gateCursor` and `stepCursor` and `goalViewKey` acts on them (`G`, `a`, `D`), but no keybinding moves `gateCursor` or `stepCursor`. | Add `Tab` (or `[`/`]`) to cycle focus/selection across sessions, steps, and gates, and list it in `footerHints`. |
| **3** | `src/app/views/explorer.mjs:561,767-814` | **Explorer `Tab` pane switch is unlisted and lacks focus styling.** `Tab` toggles `state.focus` between `'tree'` and `'preview'`, but `Tab` is missing from the footer (`809`) and `renderExplorer` shows no visual indicator of which pane has focus. | Highlight the active pane header (`[TREE]` / `[PREVIEW]`) and add `Tab pane` to the footer. |
| **2** | `src/app/cockpit.mjs:364-416,427,944-945` | **`HELP` overlay is incomplete, stale, and overflows 80×24.** `HELP` omits **Config** and **Files** tabs, lists `g G` as `first / last` in Sessions (`381`) even though `g` links a goal (`2677`) and `G` opens the goal (`2619`), and omits most Goal Detail / Transcript keys. `renderHelp` outputs ~46 lines with no `height` scrolling, pushing the top ~22 lines off a 24-row screen. | Update `HELP` to match actual bindings and add `height`-aware scrolling/pagination to `renderHelp`. |
| **2** | `src/app/cockpit.mjs:503,516,588`<br>`src/app/views/config.mjs:201` | **Duplicate Config footer & missing global hints.** Config renders `renderConfigView`'s footer (`config.mjs:201`) directly above `cockpit.mjs:516`. Goals (`503`) and Sessions (`588`) footers omit `y`, `.`, and `Ctrl+K`. | Remove the duplicate footer in Config and include `Ctrl+K · . next · y approve · ? help` consistently. |
| **2** | `src/app/cockpit.mjs:1478-1490` | **Command palette advertises `r` globally as `Refresh`.** `r` only refreshes on Sessions (`2562`) and Files (`explorer.mjs:557`); in Goal Detail `r` reopens the goal (`goal.mjs:580`) and in Config `r` renames (`config.mjs:275`). | Scope the `'r'` hint in `openPalette` to tabs where `r` actually refreshes. |
| **2** | `src/app/chat.mjs:469,1342,1369-1372` | **`Esc close` footer hint is misleading when input is non-empty.** `onKey` only closes on `Esc` when `!input.text` (`1342`); otherwise `Esc` clears `input` (`1369-1372`). | Switch the hint dynamically to `Esc clear` when `input.text` is non-empty. |
| **2** | `src/app/chat.mjs:63-96,102-134` | **`/remember foo` silently sends as a chat prompt; `/help` is missing.** `/remember --project p foo` prints usage, but `/remember foo` (no flags, no `key: value`) returns `null` from `parseRememberArgs` (`95`) and submits as a prompt. `/help` is not in `BUILTIN_COMMANDS` (`43-50`). | Return `remember-usage` whenever `cmd === 'remember'` lacks `key: value`, and add `/help`. |
| **2** | `src/app/compose.mjs:212,225` | **Composer history mode keeps the launch footer; multiline keys are hidden.** When `c.history` is open, `renderComposer` still renders the input box and `Enter launch` footer even though `composeKey` (`125-132`) routes keys to `historyPickerKey`. `Ctrl+J`/`Shift+Enter` are undocumented. | Render history-specific footer hints when `c.history` is active and document newline shortcuts. |
| **2** | `src/app/views/approvals.mjs:269,300-305,447,493,538` | **Approvals view omits `q/Esc`, `Enter` allow, `Space` multi-select, and `1-9` toggle semantics.** Empty state advertises `q back` (`269`) but `approvalsKey` handles neither `q` nor `Esc` (outside `replyMode`). Non-empty footers omit `q/Esc`, `Enter` allow (`538`), `Space` (`493`), and `1-9` toggle behavior in `multiSelect`. | Handle `q`/`Esc` in `approvalsKey` and reflect `q/Esc back`, `Enter/a/y allow`, and `Space/1-9 toggle · Enter submit` in footers. |
| **2** | `src/app/views/transcript.mjs:279,292-338` | **Transcript footer advertises `Enter chat · w window` without handling them, and omits `PgUp/PgDn`.** `transcriptKey` handles `PageUp`/`PageDown`/`Home`/`End` (`324-331`) but not `Enter` or `w`. | Emit intents for `Enter`/`w` in `transcriptKey` (or document parent ownership) and add `PgUp/PgDn` to the footer. |
| **1** | `src/app/views/goal.mjs:289,470-523,532,567,640` | **Goal Detail omits `h`/`←`/`Backspace`, `W`, and `Ctrl+U` from hints.** | Add `Ctrl+U clear` to the filter bar (`289`) and `W` if resume-window is user-facing. |
| **1** | `src/app/views/config.mjs:159-171,232,259,268,296` | **Config hints omit `1-5` in `settings` and aliases (`Enter`, `n`, `x`/`Del`).** | Add `1-5` to `settings` hints and `Enter/e edit` to non-settings hints. |
| **1** | `src/app/views/link-picker.mjs:21` | **Link picker `FOOTER_HINT` omits `↑/↓` / `j/k`.** | Update `FOOTER_HINT` to `'↑/↓ move · Enter open · Ctrl+click link · Esc'`. |

---

## 3. Key Conflicts & Shadowed Keys

| Sev | Location | Conflict | Fix Idea |
| --- | --- | --- | --- |
| **3** | `src/app/cockpit.mjs:2201-2204,2475-2479`<br>`src/app/views/goals.mjs:206` | **Global `n` shadows `goalsKey`'s `newForGoal` intent.** `cockpit.mjs:2201` intercepts `n` before `goalsKey`, opening a blank composer instead of pre-attaching the highlighted goal (`views/goals.mjs:206` is dead code). | Let `goalsKey` handle `n` on the Goals tab and pass `intent.goal` to `openComposer({ goal: intent.goal })`. |
| **3** | `src/app/cockpit.mjs:2187-2193,2258`<br>`src/app/views/config.mjs:164,254-255` | **Global `A` (Approvals) shadows Config's `A` (`add_each`).** Config advertises `A add_each` (`config.mjs:164`) and returns `{ type: 'add_each' }`, which `cockpit.mjs` never handles because `A` opens Approvals globally. | Either exempt Config's `links` section from global `A` and handle `add_each`, or remove `A add_each` from `config.mjs`. |
| **3** | `src/app/cockpit.mjs:2205-2251`<br>`src/app/views/config.mjs:161,163,232-251` | **Global `Tab` and `1-4` shadow Config's `1-5/h/l/Tab` section switcher.** Pressing `1-4` or `Tab` in Config switches cockpit tabs instead of Config sections, while `5` falls through to Settings. | Remove `1-5` and `Tab` from Config's section hints/bindings and standardize on `h`/`l` and `←`/`→`. |
| **3** | `src/app/chat.mjs:1316-1333,1367` | **Locked search hijacks `n` and `N` while typing into the composer.** When `search && !search.editing`, `n`/`N` jump search matches (`1321-1328`) while other letters type into `input`, so typing `"no"` eats `n` and inserts `"o"`. | Gate `n`/`N` on `!input.text` (matching `/`), or keep search modal until `Esc`. |
| **2** | `src/app/cockpit.mjs:1650-1681,1774-1777,1803` | **`Ctrl+K` palette opens over `showApprovals` and can leave it stuck.** Picking a `session` (`1661`) or `action` (`1676`) from the palette does not reset `showApprovals = false`. | Clear `showApprovals = false` on palette `session` picks (or ignore `Ctrl+K` while `approvalsState.replyMode` is active). |
| **2** | `src/app/cockpit.mjs:2530`<br>`src/app/input.mjs:61-80` | **`Shift+C` triggers `c` (toggle closed sessions) on Sessions tab.** `cockpit.mjs:2530` checks `str === 'c' \|\| key.name === 'c'`, and `decodeExtendedKey`/readline sets `key.name = 'c'` for `Shift+C`. | Check `str === 'c'` only (without `\|\| key.name === 'c'`). |
| **2** | `src/app/chat.mjs:1133-1140` | **Bracketed paste routes to hidden `input` while `palette` or `search` is open.** `1136` excludes `approvalMode`, `linkPicker`, `filePreview`, `history`, but omits `palette` and `search`. | Route paste to `search.query`/`palette.query` or ignore paste into `input` when those overlays are active. |
| **2** | `src/app/chat.mjs:1171-1179,1225-1229,1282-1285,1298-1301` | **Chat overlays (`Ctrl+O`, `Ctrl+A`, `Ctrl+R`, `Ctrl+F`) stack without closing each other.** Opening `history` while `search` is open renders both simultaneously (`474-475`). | Guard or close mutually exclusive overlays (`search`, `history`, `linkPicker`, `approvalMode`) when opening another. |
| **2** | `src/app/chat.mjs:1344-1347` | **`/` opens search instead of typing a slash command when scrolled up and empty.** | Rely on `Ctrl+F` for search so `/` always begins a slash command. |
| **2** | `src/app/compose.mjs:124-158` | **`composeKey` does not call `decodeExtendedKey`, and `Ctrl+Shift+O`/`P` cannot be distinguished in standard terminals.** | Normalize keys with `decodeExtendedKey` in `composeKey` and offer `Alt+O`/`Alt+P` as a fallback for backward cycling. |
| **2** | `src/app/chat.mjs:1303-1314` | **Search editing lacks `Ctrl+U` and `Ctrl+W`.** | Support `Ctrl+U` (clear query) and `Ctrl+W` (delete word) in `search.editing`. |
| **2** | `src/app/views/transcript.mjs:293-338` | **Transcript lacks `j/k`, `g/G`, and raw arrow decoding.** | Normalize raw arrow sequences and add `j`/`k` and `g`/`G` in `transcriptKey`. |
| **2** | `src/app/views/explorer.mjs:544`, `batch.mjs:317,627`, `goal.mjs:567`, `approvals.mjs:269` | **Back/close key inconsistency across sub-views.** `Esc` only in `batch`/`transcript`/`link-picker`, `Esc`/`q` in `explorer`, `Esc`/`h`/`←`/`Backspace` in `goal`, and neither in `approvalsKey`. | Standardize `Esc` (and `q` when no text input is active) across all sub-views. |
| **1** | `src/app/views/config.mjs:296`, `goal.mjs:567` | **Destructive `Backspace` overloading.** `Backspace` navigates back in `goal.mjs:567`, but immediately deletes an item in `config.mjs:296`. | Remove `Backspace` from `config.mjs:296` delete bindings (keep `d`/`Delete`). |
| **1** | `src/app/views/goals.mjs:23-37` | **Incomplete `normalizeKey` and cursor wrap vs clamp inconsistency.** `goals.mjs` misses `\x1bOA`/`\x1bOB` and `Home`/`End`; `link-picker`/`explorer` clamp at ends while other views wrap. | Share one `normalizeKey` helper across views and pick one boundary convention. |

---

## 4. Narrow Terminals (80×24 vs 120×40)

| Sev | Location | Issue | Fix Idea |
| --- | --- | --- | --- |
| **3** | `src/app/cockpit.mjs:311-337,418,491` | **`renderTabs` header is unclipped and wraps past 80 and 120 cols.** With approvals badge, inbox summary, and `limits`, line 1 reached `126` chars in fixture output, breaking `HEADER_LINES = 2`. | Pass `width` to `renderTabs`, compact badges (e.g. `[A:2]`), and clip to `width - 1`. |
| **3** | `src/app/cockpit.mjs:503,516,588`<br>`src/app/views/config.mjs:188,200-201` | **Tab footers overflow 80/120 cols; Config has no `height` scrolling.** Goals (`106` chars) and Config (`108` chars) footers wrap at 80 cols; Sessions footer (`190` chars) wraps to 3 lines at 80 cols and 2 lines at 120 cols. `renderConfigView` ignores `height` and hardcodes 63-char rules. | Clip/wrap footers to `width - 1` (subtracting actual wrapped line count from `bodyHeight`), and add `height` windowing + `width`-sized rules to `renderConfigView`. |
| **3** | `src/app/compose.mjs:187-226` | **Composer footer wraps at 80 cols (`105` chars), rows are unclipped, and `height` is ignored.** On 80×24 with suggestions/history open, total height exceeds 24 rows. | Clip metadata rows, `error`, `status`, and footer to `w`, accept `height`, and cap suggestion/history rows to fit. |
| **3** | `src/app/chat.mjs:456,470-480,488-526`<br>`src/app/input.mjs:277-290` | **Suggestions + footer can starve `bodyHeight` to `1` line on 80×24.** Up to 9 suggestion lines + queue (5) + input (6) + header/footer leaves `bodyHeight = 1`, hiding the spinner and transcript. | Cap `renderSuggestions`, `renderHistoryPicker`, and `renderInputLines` dynamically from `h` so `bodyHeight >= 6` on 24-row screens. |
| **3** | `src/app/views/approvals.mjs:170-308`<br>`src/app/cockpit.mjs:434-438` | **`renderApprovalsView` ignores `width` and `height`.** Long commands, `q.question`, `highlightRow(row)`, and >15 items wrap on 80 cols and overflow 24 rows. | Accept `{ width, height }`, wrap/clip detail lines to `width`, pass `width` to `highlightRow`/`fitRow`, and window the list. |
| **3** | `src/app/views/batch.mjs:253,260,301,541,550,607` | **Batch draft (`113` chars) and batch view (`102` chars) footers wrap at 80 cols.** Wrapping invalidates `footerLines` (`260, 550`) and overflows 24 rows. | Wrap or clip footers and `title`/`statusMessage` to `width` and count wrapped lines in `overhead`. |
| **3** | `src/app/views/explorer.mjs:809-811` | **Explorer footer (`99` chars) clips `n session · q close` at 80 cols.** | Shorten labels or wrap to 2 lines when `width < 100` (adjusting `bodyHeight`). |
| **3** | `src/app/views/goal.mjs:103,235-293,302-310,359,466` | **Goal Detail hardcodes `90`/`95`-char truncation and omits `fitRow` on unselected session rows.** Lines wrap at 80 cols, invalidating `overhead` and overflowing 24 rows. | Clamp all header/section/filter/status lines and session rows to `width` (or count wrapped lines in `overhead`). |
| **2** | `src/app/cockpit.mjs:434-448,494,501,566,582` | **`extra` prompt/status line is not subtracted from `bodyHeight` in Goals, Sessions, and Transcript.** Active prompts/status push frames to `height + 1` lines. | Subtract `(extra ? 1 : 0)` from `bodyHeight` in Goals, Sessions, and Transcript. |
| **2** | `src/app/cockpit.mjs:524`<br>`src/app/views/explorer.mjs:739` | **Files `bodyHeight` floors at `5` and preview header is unclipped.** `previewPath (N lines)` wraps inside `hsplit` on 80-col screens. | Truncate preview header to `rightWidth` and allow `bodyHeight` below `5` on tiny terminals. |
| **2** | `src/app/chat.mjs:420-432,467-468,478` | **Chat approval overlay footer (`41` chars) is unclipped; long usage/error messages truncate at `w`.** | Clip `approvalMode` footer to `w` and allow up to 2 wrapped lines for `status` errors. |
| **2** | `src/app/views/explorer.mjs:578,744-756` | **Preview scroll indexes raw lines instead of wrapped visual lines and has no upper bound.** | Scroll over wrapped visual lines and clamp `previewScroll` to `[0, maxScroll]`. |
| **2** | `src/app/views/goals.mjs:96,107,117,139,145` | **Goals category/project headers skip `fitRow`; `goalRow` clips trailing tags at 80 cols.** | Apply `fitRow` to headers and size `title` from `width - prefixLen - visLen(tags)`. |
| **2** | `src/app/views/sessions.mjs:290-291,302,397-401` | **Sessions list pushes blank `''` lines when `above === 0`/`below === 0` and clips `(Enter shows them)`.** | Omit empty marker strings (as `goals.mjs:161` does) and truncate `row.title` before `(Enter shows them)`. |
| **1** | `src/app/chat.mjs:437,443` | **Chat queue header (`51+` chars) and overflow line are not clamped to `w`.** | Wrap with `truncate(..., w)`. |
| **0** | `src/app/views/style.mjs:29,58,64` | **`clipVisible(str, 0)` returns `str` unclipped when `width === 1` (`width - 1 === 0`).** | Return `''` when `max <= 0`. |

---

## 5. Empty & Error States

| Sev | Location | Issue | Fix Idea |
| --- | --- | --- | --- |
| **3** | `src/app/cockpit.mjs:311-337,1232-1234,1707-1715` | **No persistent offline/no-API badge; `n` opens composer before blocking launch.** When `!apiReady()`, pressing `n` sets `statusMessage` *and* opens the composer, letting the user type a full prompt before failing on `Enter`. | Show `[offline]` in `renderTabs` when `!apiReady()` and either block opening `n` or keep a persistent offline banner inside the composer. |
| **3** | `src/app/cockpit.mjs:861-885,2187-2193` | **`refreshRemote` swallows API failures, leaving stale approvals/limits.** Pressing `A` offline shows `(no pending approvals)` with no disconnect notice. | Track `remoteError`/`apiOffline` in `refreshRemote`, surface a notice, and show `'Relie server is not running'` in `A` when offline. |
| **2** | `src/app/cockpit.mjs:146,228-230,2273-2280` | **Uncaught `updateTaskDb` in Config toggle & silent DB read fallbacks.** `updateTaskDb` (`2275`) lacks `try/catch`, while `safe(..., [])` (`146, 228-230`) turns DB read errors into empty lists. | Wrap `updateTaskDb` in `try/catch` and surface a DB error banner when core reads fail. |
| **2** | `src/app/cockpit.mjs:1747,2261-2266,2480-2485` | **Stale `statusMessage` lingers on navigation in Config and single-item Goals.** | Clear `statusMessage` on `config` `j`/`k` and `goals` `j`/`k` regardless of list length. |
| **2** | `src/app/chat.mjs:570,994-998,1375-1384,1423` | **Read-only/offline banner disappears after a failed send, and slash commands lose text.** After `No agent engine connected` (`1382`), the next keystroke (`1423`) clears `status`. `input` is also cleared (`1377`) before checking `api.available()`, losing `/stop`/`/close`/`/goal` text. | Keep a persistent read-only indicator whenever `!api?.available?.()`, and check `api.available()` before clearing `input`. |
| **2** | `src/app/chat.mjs:1074,1395,1413` | **Async send/saveMemory failure clobbers text typed while request was in flight.** | Only restore failed `text` if `!input.text`. |
| **2** | `src/app/views/approvals.mjs:262-271,381` | **Empty approvals state shows `↑/↓ move · q back` (neither works); empty reply silently no-ops.** | Show `Esc/q back` on empty approvals and set a `statusMessage` when submitting an empty reply. |
| **2** | `src/app/views/batch.mjs:238,275,320-322,519` | **Empty `!draft`/`!batch` states lack `Esc` hint; `batchDraftKey` allows launching 0 active tasks.** | Add `Esc back/cancel` hints and block `launchBatch` when `activeTasks.length === 0`. |
| **2** | `src/app/views/explorer.mjs:735` | **`Cannot read ...` preview error is unwrapped and truncated by `hsplit`.** | Wrap the error text to `rightWidth` (matching `file-preview.mjs:173`). |
| **1** | `src/app/cockpit.mjs:561-564` | **Sessions empty state omits `n`, `c`, and `e` hints.** | Show `press n for new session` (and `c for closed` / `e for empty projects` when applicable). |
| **1** | `src/app/cockpit.mjs:1726-1727` | **`filterTyping` backspace uses `.slice(0, -1)`, splitting surrogate pairs.** | Use `Array.from(view.filter).slice(0, -1).join('')`. |
| **1** | `src/app/chat.mjs:563-564` | **`runChat` throws `Session not found: undefined` when `id` is missing.** | Validate `if (!id)` explicitly before querying. |
| **1** | `src/app/views/goals.mjs:128,175` | **Empty goals state advertises `n`, but `goalsKey` returns early when `items.length === 0`.** | Handle `n` before the `items.length === 0` early return in `goalsKey`. |
| **1** | `src/app/views/explorer-index.mjs:108-110,268-285,307-309` | **Explorer silently caps at 2000 entries and skips unreadable/large/binary files without notice.** | Show a partial-results indicator in the fuzzy/search footer when limits or skipped files occur. |
| **1** | `src/app/views/file-preview.mjs:172-174` | **Slicing wrapped yellow error text at `h` can drop `${ANSI.reset}` and leak color.** | Reset ANSI at the end of each wrapped error line. |
| **1** | `src/app/views/config.mjs:191` | **Config empty state lacks `press a to add` hint and `statusMessage` slot.** | Add `press a to add` for editable sections and render `state.statusMessage` when set. |
| **0** | `src/app/chat.mjs:483-526,1307,1373`<br>`src/app/compose.mjs:164-166` | **Verified OK empty/error states.** Empty chat renders `(no turns)` above the input rule; empty `compose` submission shows clear validation errors; empty `search` displays `(0/0)` and closes on `Enter`. | — |
