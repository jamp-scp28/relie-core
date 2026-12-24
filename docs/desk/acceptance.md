# Desk Control Acceptance (`[R2]` `[R7]`)

Date: 2026-12-24  
Worktree / branch: `batch-100-t6` (HEAD `9a39142`, before this commit)  
Script updated: [scripts/desk-live-check.mjs](../../scripts/desk-live-check.mjs) (added `--prompt <text>` flag support so the requested prompt is forwarded verbatim instead of silently ignored).

## Summary

| Check | Mode | Result | Notes |
| --- | --- | --- | --- |
| `node scripts/desk-live-check.mjs --dry-run` | **Live** (local config + named pipe probe) | **Configured, pipe unreachable** | `computer-use@openai-bundled` enabled, `[mcp_servers.node_repl]` present, pipe `ENOENT` (`ready: false`). |
| `node scripts/desk-live-check.mjs --prompt "what windows are open and what is in Notepad?" --timeout-ms 90000` | **Live** (real `codex.exe exec --json` turn) | **Partial — look-only observed, pipe unavailable** | Codex Desktop was not running and Notepad was not open. `sky.list_windows()` and `cua.listWindows()` failed with `os error 2`; Codex fell back to PowerShell `Get-Process`. Zero input/mutating methods called. |
| `deskEngineStatus` (`codex`, `claude`, `agy`) | **Live** (domain module evaluation) | **Pass (verdict recorded)** | `claude` and `agy` return `supported: false` (no wired desk-control transport). `codex` is gated on probe availability. |
| `node --test --test-timeout=240000 test/desk-domain.test.mjs test/desk-probe.test.mjs test/desk-settings.test.mjs test/web-desk-panel.test.mjs` | **Automated / Simulated** | **24 / 24 passed** | All unit and mocked-pipe/DOM desk tests pass (206 ms). |
| `node --test --test-timeout=240000` (full suite) | **Automated / Simulated** | **1401 / 1408 passed (7 failed)** | 40.4 s. All 7 failures are pre-existing baseline failures outside desk control (listed below). |

## Live vs Simulated Breakdown

### Live (real local environment & real Codex CLI)
- **Process check (`Get-Process`):** Only `codex-windows-sandbox-service` (PID `16872`) was running. **Codex Desktop** was not running, and **Notepad** was not open.
- **Named pipe check (`\\.\pipe\`):** Only `OpenAI.CodexSandbox.OpenAI.Codex_2p2nqsd0c76g0` existed. The configured Computer Use pipe `\\.\pipe\codex-computer-use-83de4397-baf8-40a0-9f6d-00a4fe113d82` returned `ENOENT`.
- **Probe (`probeDesk()`):**
  - `codexHome`: `C:\Users\jorge\.codex`
  - `configFound`: `true`
  - `plugin`: `{ name: "computer-use@openai-bundled", present: true, enabled: true }`
  - `nodeRepl`: `{ present: true, skyNativePipe: true, pipeDirectory: "\\\\.\\pipe\\codex-computer-use-83de4397-baf8-40a0-9f6d-00a4fe113d82" }`
  - `pipe`: `{ reachable: false, status: "unreachable", error: "ENOENT" }`
  - `engine.codex`: `{ configured: true, available: false, reason: "pipe_unreachable" }`
- **Real Codex turn (`scripts/desk-live-check.mjs --prompt "what windows are open and what is in Notepad?" --timeout-ms 90000`):**
  - Command: `C:\Program Files\WindowsApps\OpenAI.Codex_26.1218.6710.0_x64__2p2nqsd0c76g0\app\resources\codex.exe exec --json --skip-git-repo-check --approve-for-me -C C:\Users\jorge\AppData\Local\Temp\relie-desk-live-iDx1gs -`
  - Result: `status: "idle"`, `cliId: "01a2aa49-04c2-71d2-9829-979ae134450d"`, `timedOut: false`, `error: null`
  - Usage: `182,646` input tokens (`166,310` cached), `668` output tokens (`13` reasoning)
  - Unrelated MCP startup warnings on stderr: `meta-ads` and `atlassian` required auth; `stitch` was still starting up.

### Live Run Transcript (Summary + Verbatim Assistant Reply)

1. `agent_message` (commentary): *"I’ll use the computer-use skill to check which windows are open and read what’s visible in Notepad."*
2. `command_execution` (`item_2`): read `computer-use/26.1218.51550/skills/computer-use/SKILL.md`
3. `command_execution` (`item_4`): read `computer-use/26.1218.51550/docs/guidance.md`
4. `mcp_tool_call` (`item_6`, `node_repl` / `js`): called `sky.list_windows()` → **failed**: `"Computer Use native pipe is unavailable: failed to connect native pipe: El sistema no puede encontrar el archivo especificado. (os error 2)"`
5. `mcp_tool_call` (`item_7`, `cua_repl` / `js`): called `cua.getState()` → returned Computer Use guidance markdown
6. `mcp_tool_call` (`item_8`, `cua_repl` / `js`): called `cua.listWindows()` → **failed**: `"Computer Use native pipe is unavailable: failed to connect native pipe: El sistema no puede encontrar el archivo especificado. (os error 2)"`
7. `agent_message` (commentary): `::browser-complete{title="Found desktop connection unavailable"}`
8. `command_execution` (`item_11` & `item_13`, `pwsh`): ran `Get-Process | Where-Object { $_.MainWindowTitle -or $_.ProcessName -eq "Notepad" } | Select-Object ProcessName,MainWindowTitle | Format-Table -Wrap` (returned Brave, WhatsApp, Windows Terminal, Windows Settings, TextInputHost; no Notepad)
9. `agent_message` (`item_14`, final answer, verbatim):

```text
I found these open windows:

- **Brave** — YouTube, “ME MULTARON EN LA VIA A BOGOTA | Motovlog | El Muñe”
- **WhatsApp** — (28)
- **Windows Terminal** — claude
- **Windows Settings** — Configuración
- **Windows Input Experience**

**Notepad:** No running Notepad process was detected. The desktop connection was also unavailable, so I couldn't visually verify its contents.
```

### Methods Called (Look-Only Check)

- Computer Use / MCP methods attempted:
  - `node_repl` (`@oai/sky`): `sky.list_windows()` (in `DESK_LOOK_ONLY_METHODS`) — failed (`os error 2`).
  - `cua_repl`: `cua.getState()`, `cua.listWindows()` — `listWindows()` failed (`os error 2`).
- Shell commands executed (read-only):
  - `Get-Content` on bundled `SKILL.md` and `docs/guidance.md`.
  - `Get-Process` / `Get-ChildItem -Name`.
- Forbidden / mutating input methods (`click`, `click_element`, `type_text`, `paste`, `scroll`, `drag`, `move`, `press_key`, `set_value`, `select_text`, `perform_secondary_action`, `activate_window`, `launch_app`): **none called**.

### Approval Behaviour (Live Observation)

- *Historical note:* The live run recorded above (`d912139`) executed **before** `a7a318a` and `bf08e94`, when `scripts/desk-live-check.mjs` passed `permissionMode: 'auto'` (`--approve-for-me`) and forwarded `--prompt` verbatim without `deskNote()`.
- **Current code (`a7a318a`, `bf08e94`):**
  - `scripts/desk-live-check.mjs` always prepends `deskNote({ mode: 'look', approvedApps })` even when `--prompt` is passed, and defaults `permissionMode` to `'plan'` (configurable via `--permission-mode <mode>`).
  - `src/infra/standalone-api.mjs` forces `permissionMode: 'plan'` for all `origin === 'desk'` sessions regardless of client or workspace defaults.
  - `deskNote()` (`src/domain/desk.mjs`) forbids shell commands, scripts, and process listings, and instructs the model to stop and tell the user to start Codex Desktop when Computer Use is unavailable.
- `permissionCallbacks`: `[]` — **no** Relie `onPermissionRequest` callback fired during the recorded turn.
- No Computer Use per-app `approvalRequest` or elicitation event was emitted because the native pipe failed immediately with `os error 2` before reaching any app-approval gate.
- Because the native pipe was down and `--approve-for-me` was active in that pre-fix run, Codex fell back to `pwsh` `Get-Process` without asking the user to inspect window titles.

### Simulated (Unit & Integration Tests)
- `test/desk-probe.test.mjs` uses fake `EventEmitter` sockets and temp `config.toml` fixtures.
- `test/desk-domain.test.mjs`, `test/desk-settings.test.mjs`, and `test/web-desk-panel.test.mjs` use pure domain calls, temp directories, and mocked DOM/fetch.
- No live browser rendering of `desk-panel.mjs` or live approval-card UI interaction was run here.

## Claude / agy Verdict (`deskEngineStatus`)

Evaluated directly against [src/domain/desk.mjs](../../src/domain/desk.mjs):

| Engine | Probe | `supported` | `reason` |
| --- | --- | --- | --- |
| `codex` | `null` (unprobed) | `true` | `Codex includes bundled computer-use configuration (not probed).` |
| `codex` | `{ available: false, reason: 'pipe_unreachable' }` | `false` | `pipe_unreachable` |
| `claude` | `null` | `false` | `claude does not have a wired desk-control transport yet; use codex.` |
| `agy` | `null` | `false` | `agy does not have a wired desk-control transport yet; use codex.` |

**Verdict:** Only `codex` has a bundled desk-control transport configured on this machine, and it is currently gated off when the native pipe is unreachable (`pipe_unreachable`). `claude` and `agy` are explicitly unsupported for desk control until a transport is wired and probed.

## Full Test Suite (`node --test --test-timeout=240000`)

- Totals: **1408 tests, 381 suites, 1401 passed, 7 failed, 0 cancelled, 0 skipped, 40.4 s**.
- All 4 desk test files passed (**24 / 24**).
- The 7 failures are unrelated pre-existing baseline failures (matching prior acceptance runs in `docs/brain-injection-acceptance.md`):
  1. `test/cli-t9.test.mjs:38` — `supports goal step, facts, wait, rounds, prs...` (`(no facts for goal #1)`)
  2. `test/cli-t9.test.mjs:173` — `supports loop edit --cycles with validateCycles, retro collect...` (`No API or runner available to start retro`)
  3. `test/web-config-routes.test.mjs:708` — `supports brain overview, auto-distill, approve/retire/delete items, and dismiss/delete cases`
  4. `test/web-goal-loop-routes.test.mjs:144` — `serves GET facts, jobs, rounds, prs and POST step, wait, jobs/approve, pr/supersede`
  5. `test/worker-pacing.test.mjs:142` — `reports the phase while on a goal, the next tick when idle, and alive:false without a fresh lock`
  6. `test/worker-t7-goal-loop.test.mjs:133` — `applies job signal and syncs PRs (upsert + supersede) only when no step session is running for that goal`
  7. `test/worker-t7-goal-loop.test.mjs:330` — `evaluates onStepTransition on step change, pauses with round_cap, and does not count going back as a failure`

## Unverified Cases

- **Live `sky.list_windows()` / `sky.get_window_state()` with Codex Desktop running and Notepad open:** Could not be verified because Codex Desktop and Notepad were not open during this session (pipe `ENOENT`).
- **Live re-run with current `plan` mode + `deskNote()` enforcement (`a7a318a`, `bf08e94`):** Re-run `node scripts/desk-live-check.mjs --prompt "what windows are open and what is in Notepad?" --timeout-ms 90000` once Codex Desktop and Notepad are open to confirm the updated look-only / no-shell-fallback behavior end-to-end.
- **Live per-app `approvalRequest` / elicitation event:** Never reached because the native pipe failed before any app-inspection call succeeded.
- **Live Chromium PiP pop-out rendering:** Not exercised in a real browser window (covered by unit tests with a fake DOM).
- **Live `claude` / `agy` desk turns:** Not run; both report `supported: false` in `deskEngineStatus`.
