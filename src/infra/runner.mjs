import { saveUsage, recordProviderLimits } from './provider-usage.mjs';
import { ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createAcpBackgroundTracker } from './acp-background.mjs';
import { createAcpClient } from './acp-client.mjs';
import { ensureClaudeAcpInstalled, resolveClaudeAcpEntry } from './acp-deps.mjs';
import {
  buildCodexMcpConfigArgs,
  formatTomlString,
  formatTomlStringArray,
  resolveCodexBin,
} from './codex-config.mjs';
import { buildCodexHookArgs } from './codex-hooks.mjs';
import { readMcpServers, resolveMcpConfigPath } from './mcp-config.mjs';
import { cleanChildEnv, RELIE_BIN } from '../app/windows.mjs';
import { recordAttempt } from '../app/adaptive-brain.mjs';
import { recordTurnChanges } from '../app/turn-review.mjs';
import { checkpointTask } from '../app/recovery.mjs';
import { normalizeEngineId } from '../domain/engines.mjs';
import { setPersistedCooldown } from './db/usage.mjs';
import {
  clearActivity,
  createInitialActivity,
  parseAcpActivityUpdate,
  parseActivityEvent,
  readActivity,
  updateActivityState,
  writeActivity,
} from './activity.mjs';
import { saveTurnProposals, splitNextSteps } from './db/board.mjs';
import { recordTurnAuthor } from './db/provenance.mjs';
import { addTurn, getSession, setCliId, setStatus } from './db/sessions.mjs';
import {
  DEFAULT_PERMISSION_MODE,
  isBypassPermissionMode,
  readProviderSecrets,
  readWorkspaceAcpMode,
  readWorkspaceCodexReasoningEffort,
  readWorkspacePermissionMode,
} from './settings.mjs';

export { DEFAULT_PERMISSION_MODE, readWorkspacePermissionMode };

/**
 * Returns a shared `CARGO_TARGET_DIR` inside `.relie-worktrees/.cargo-target`
 * when a session runs inside an isolated `.relie-worktrees/<checkout>` folder
 * and the caller has not explicitly configured `CARGO_TARGET_DIR`.
 */
export function sharedWorktreeCargoTargetDir(cwd, env = null) {
  if (!cwd || env?.CARGO_TARGET_DIR) return null;
  const normalized = resolvePath(String(cwd));
  const parts = normalized.split(/[\\/]+/);
  let idx = -1;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (parts[i].toLowerCase() === '.relie-worktrees') {
      idx = i;
      break;
    }
  }
  if (idx < 0 || idx === parts.length - 1) return null;
  const marker = '.relie-worktrees';
  const markerPos = normalized.toLowerCase().lastIndexOf(marker);
  if (markerPos < 0) return null;
  return join(normalized.slice(0, markerPos + marker.length), '.cargo-target');
}

/**
 * Built-in Claude Code tools a headless Relie turn cannot use; excluding them
 * saves ~2.9k tokens of tool schemas on every request.
 */
export const CLAUDE_DISALLOWED_TOOLS = [
  'ScheduleWakeup',
  'ReportFindings',
  'ListAgents',
  'RemoteTrigger',
  'CronCreate',
  'CronDelete',
  'CronList',
  'PushNotification',
];

export const CLAUDE_AUTOCOMPACT_TOKENS = 100_000;
export const CLAUDE_RESUME_MAX_CONTEXT_TOKENS = 140_000;
export const CLAUDE_RESUME_CACHE_TTL_MS = 5 * 60 * 1000;
export const CLAUDE_RESUME_STALE_CACHE_MIN_TOKENS = 80_000;
export const ACP_HANDSHAKE_TIMEOUT_MS = 30_000;
export const ACP_IDLE_TTL_MS = 5 * 60 * 1000;
export const ACP_AUTONOMOUS_QUIET_MS = 10_000;
export const ACP_BACKGROUND_MAX_MS = 60 * 60 * 1000;
/** An autonomous turn with a tool call still open is not "quiet" for longer than this. */
export const ACP_AUTONOMOUS_OPEN_TOOL_MAX_MS = 10 * 60 * 1000;
/**
 * Client capabilities sent to ACP adapters. `terminal_output` (Zed-style, not AIR) makes the Claude adapter
 * describe shell commands as terminals and report `terminal_exit` when a backgrounded command ends, which is
 * the only end signal a plain ACP client gets for background commands.
 */
export const ACP_CLIENT_CAPABILITIES = Object.freeze({ subagents: {}, _meta: { terminal_output: true } });
const ACP_MAX_BULLETS = 20;
const ACP_MUTATING_KINDS = new Set(['edit', 'delete', 'move', 'write', 'create']);
const ACP_FILE_INPUT_KEYS = ['file_path', 'path', 'notebook_path', 'target_file', 'TargetFile', 'AbsolutePath', 'destination', 'new_path'];

function quoteHookArg(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

/**
 * Builds the Claude Code `PreToolUse` hook command string invoking `bin/relie.mjs hook --engine claude`
 * with absolute quoted paths for Node, `bin/relie.mjs`, and `--workspace` (when provided).
 */
export function buildClaudePreToolUseCommand({
  workspace = null,
  nodePath = process.execPath,
  relieBin = RELIE_BIN,
} = {}) {
  const parts = [
    quoteHookArg(resolvePath(nodePath)),
    quoteHookArg(resolvePath(relieBin)),
    'hook',
    '--engine',
    'claude',
  ];
  if (typeof workspace === 'string' && workspace.trim().length > 0) {
    parts.push('--workspace', quoteHookArg(resolvePath(workspace.trim())));
  }
  return parts.join(' ');
}

/**
 * Builds the `--settings` JSON for a Claude turn. Remote MCP servers and claude.ai connectors
 * (Atlassian Rovo, Drive...) load as configured in Claude. Local stdio servers would spawn
 * npx/cmd on every turn, which EDR flags, so only those in the workspace `.mcp.json` may start.
 * Registers Relie's `PreToolUse` hook and propagates `RELIE_SESSION_ID` when provided.
 */
export function buildClaudeSettings(mcpConfig = null, opts = {}) {
  const options =
    mcpConfig && typeof mcpConfig === 'object'
      ? mcpConfig
      : { mcpConfig, ...(opts && typeof opts === 'object' ? opts : {}) };
  const resolvedMcpConfig =
    typeof options.mcpConfig === 'string' && options.mcpConfig.length > 0
      ? options.mcpConfig
      : null;
  const workspace =
    typeof options.workspace === 'string' && options.workspace.trim().length > 0
      ? options.workspace.trim()
      : null;
  const sessionId =
    typeof options.sessionId === 'string' && options.sessionId.trim().length > 0
      ? options.sessionId.trim()
      : null;

  const localCommands = [];
  if (resolvedMcpConfig) {
    try {
      const { mcpServers } = JSON.parse(readFileSync(resolvedMcpConfig, 'utf8'));
      for (const server of Object.values(mcpServers ?? {})) {
        if (typeof server?.command === 'string') {
          localCommands.push({ serverCommand: [server.command, ...(server.args ?? [])] });
        }
      }
    } catch {
      // Unreadable config: claude reports it itself through --mcp-config.
    }
  }
  const settings = {
    skillListingMaxDescChars: 250,
    allowedMcpServers: [
      { serverUrl: 'https://*' },
      { serverUrl: 'http://*' },
      // Without at least one command entry, Claude would not match local servers by command.
      { serverCommand: ['relie-no-local-mcp'] },
      ...localCommands,
    ],
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: buildClaudePreToolUseCommand({ workspace }),
            },
          ],
        },
      ],
    },
  };
  if (sessionId) {
    settings.env = { RELIE_SESSION_ID: sessionId };
  }
  return JSON.stringify(settings);
}

export const CLAUDE_SESSION_SETTINGS = buildClaudeSettings();

export const CLAUDE_EFFICIENCY_SYSTEM_PROMPT =
  'Be token-efficient: use Grep and Read with offset/limit instead of reading large files whole, ' +
  'pipe noisy Bash output (tests, git log/diff) through head/tail/grep, and use the Explore subagent for broad codebase sweeps.';

/**
 * Builds the `claude` CLI argument list for a headless streaming turn.
 */
export function buildClaudeArgs({
  cliId = null,
  model = null,
  effort = null,
  dirs = [],
  permissionMode = null,
  mcpConfig = null,
  chrome = false,
  agents = null,
  workspace = null,
  sessionId = null,
} = {}) {
  const mode = typeof permissionMode === 'string' && permissionMode.length > 0 ? permissionMode : DEFAULT_PERMISSION_MODE;
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-mode',
    mode,
    '--permission-prompt-tool',
    'stdio',
    // Headless turns only get the browser tools with an explicit --chrome.
    chrome ? '--chrome' : '--no-chrome',
    '--prompt-suggestions',
    'false',
    '--autocompact',
    String(CLAUDE_AUTOCOMPACT_TOKENS),
    '--disallowedTools',
    CLAUDE_DISALLOWED_TOOLS.join(','),
    '--settings',
    buildClaudeSettings({ mcpConfig, workspace, sessionId }),
    '--append-system-prompt',
    CLAUDE_EFFICIENCY_SYSTEM_PROMPT,
  ];
  if (typeof mcpConfig === 'string' && mcpConfig.length > 0) {
    args.push('--mcp-config', mcpConfig);
  }
  if (agents && typeof agents === 'object' && Object.keys(agents).length > 0) {
    args.push('--agents', JSON.stringify(agents));
  }
  if (typeof cliId === 'string' && cliId.length > 0) {
    args.push('--resume', cliId);
  }
  if (typeof model === 'string' && model.length > 0) {
    args.push('--model', model);
  }
  if (effort) args.push('--effort', effort);
  if (Array.isArray(dirs)) {
    for (const dir of dirs) {
      if (typeof dir === 'string' && dir.length > 0) {
        args.push('--add-dir', dir);
      }
    }
  }
  return args;
}

function mapAgyMode(permissionMode) {
  if (permissionMode === 'plan') return 'plan';
  if (permissionMode === 'acceptEdits' || permissionMode === 'accept-edits') return 'accept-edits';
  return 'auto';
}

/**
 * Builds the `agy` CLI argument list for a headless streaming turn.
 * When `permissionMode` is bypass (`bypassPermissions`), passes `--dangerously-skip-permissions`
 * instead of `--mode` so headless `agy` auto-approves tools even on accounts without `--mode auto`.
 */
export function buildAgyArgs({ prompt, cliId = null, model = null, dirs = [], permissionMode = null }) {
  const args = ['-p', String(prompt), '--output-format', 'stream-json'];
  if (isBypassPermissionMode(permissionMode)) {
    args.push('--dangerously-skip-permissions');
  } else {
    args.push('--mode', mapAgyMode(permissionMode));
  }
  if (typeof cliId === 'string' && cliId.length > 0) {
    args.push('--conversation', cliId);
  }
  if (typeof model === 'string' && model.length > 0) {
    args.push('--model', model);
  }
  if (Array.isArray(dirs)) {
    for (const dir of dirs) {
      if (typeof dir === 'string' && dir.length > 0) {
        args.push('--add-dir', dir);
      }
    }
  }
  return args;
}

/**
 * Builds the `codex` CLI argument list for a headless JSONL turn (`codex exec` / `codex exec resume`).
 * Always passes `--skip-git-repo-check` (so non-git workspaces like relie-workspace work)
 * and `-` so the prompt + injected Relie context streams over stdin without Windows argv limits.
 */
export function buildCodexArgs({
  cliId = null,
  model = null,
  dirs = [],
  permissionMode = null,
  mcpConfig = null,
  cwd = null,
  reasoningEffort = null,
  relieHook = false,
  workspace = null,
} = {}) {
  const isResume = typeof cliId === 'string' && cliId.length > 0;
  const args = isResume
    ? ['exec', 'resume', '--json', '--skip-git-repo-check']
    : ['exec', '--json', '--skip-git-repo-check'];

  if (isBypassPermissionMode(permissionMode)) {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else if (permissionMode === 'plan') {
    if (isResume) {
      args.push('-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"');
    } else {
      args.push('-s', 'read-only', '-c', 'approval_policy="never"');
    }
  } else if (permissionMode === 'acceptEdits' || permissionMode === 'accept-edits') {
    if (isResume) {
      args.push('-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"');
    } else {
      args.push('-s', 'workspace-write', '-c', 'approval_policy="never"');
    }
  } else if (isResume) {
    args.push('-c', 'approvals_reviewer="auto_review"', '-c', 'sandbox_mode="workspace-write"');
  } else {
    args.push('--approve-for-me');
  }

  if (!isResume && typeof cwd === 'string' && cwd.length > 0) {
    args.push('-C', cwd);
  }
  if (typeof model === 'string' && model.length > 0) {
    args.push('-m', model);
  }
  if (typeof reasoningEffort === 'string' && reasoningEffort.trim().length > 0) {
    args.push('-c', `model_reasoning_effort=${formatTomlString(reasoningEffort.trim())}`);
  }

  const cleanDirs = Array.isArray(dirs)
    ? dirs.filter((dir) => typeof dir === 'string' && dir.length > 0)
    : [];
  if (cleanDirs.length > 0) {
    if (isResume) {
      args.push('-c', `sandbox_workspace_write.writable_roots=${formatTomlStringArray(cleanDirs)}`);
    } else {
      for (const dir of cleanDirs) {
        args.push('--add-dir', dir);
      }
    }
  }

  if (typeof mcpConfig === 'string' && mcpConfig.length > 0) {
    args.push(...buildCodexMcpConfigArgs(mcpConfig));
  }

  // Trusted Relie invocations only: attach the per-invocation PreToolUse hook (fresh and resume).
  args.push(...buildCodexHookArgs({ enabled: relieHook === true, workspace }).args);

  if (isResume) {
    args.push(cliId, '-');
  } else {
    args.push('-');
  }
  return args;
}

const DEEPSEEK_ACP_ENTRY = join(dirname(fileURLToPath(import.meta.url)), 'deepseek-acp.mjs');

export function buildAcpCommand(engine, { env: targetEnv = process.env, autoInstall = false, permissionMode = null } = {}) {
  if (engine === 'agy') {
    const bin = targetEnv?.RELIE_AGY_BIN || 'agy';
    const args = isBypassPermissionMode(permissionMode) ? ['acp', '--dangerously-skip-permissions'] : ['acp'];
    return { cmd: bin, args };
  }
  // Both claude and deepseek run via @agentclientprotocol/claude-agent-acp on node.exe.
  // DeepSeek uses Claude Code's ACP with ANTHROPIC_BASE_URL pointed at DeepSeek's Anthropic-compatible API.
  let claudeAcpEntry = resolveClaudeAcpEntry({ env: targetEnv });
  if (!claudeAcpEntry && autoInstall) {
    claudeAcpEntry = ensureClaudeAcpInstalled({ env: targetEnv });
  }
  if (typeof claudeAcpEntry === 'string' && claudeAcpEntry.length > 0) {
    return { cmd: process.execPath, args: [claudeAcpEntry] };
  }
  return { cmd: 'claude-agent-acp', args: [] };
}

export function buildRunnerCommand(engine, opts) {
  const eng = normalizeEngineId(engine) || 'claude';
  if (opts?.transport === 'acp' && eng !== 'codex') {
    return buildAcpCommand(eng, opts);
  }
  if (eng === 'agy') {
    return { cmd: opts?.env?.RELIE_AGY_BIN || 'agy', args: buildAgyArgs(opts) };
  }
  if (eng === 'codex') {
    return { cmd: resolveCodexBin(opts?.env), args: buildCodexArgs(opts) };
  }
  return { cmd: 'claude', args: buildClaudeArgs(opts) };
}

function getSessionModel(db, id) {
  try {
    const row = db.prepare('SELECT model FROM sessions WHERE id = ?1').get(id);
    return row?.model || null;
  } catch {
    return null;
  }
}

function extractAssistantText(event) {
  const content = event?.message?.content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        parts.push(block.text);
      }
    }
    return parts.join('');
  }
  if (typeof event?.text === 'string') return event.text;
  return '';
}

/**
 * Writes `chunk` to a child stdin stream/stub and resolves once the transport accepts it,
 * or rejects if stdin is missing/closed/destroyed, throws synchronously, emits an error,
 * closes prematurely before the write callback completes, or passes an error to the write callback.
 */
function writePromptChunk(stdin, chunk) {
  return new Promise((resolve, reject) => {
    if (
      !stdin ||
      typeof stdin.write !== 'function' ||
      stdin.destroyed ||
      stdin.writableEnded ||
      stdin.writableFinished ||
      stdin.writable === false
    ) {
      reject(new Error('Child stdin is not writable'));
      return;
    }

    let settled = false;
    const cleanup = () => {
      stdin.removeListener?.('error', onError);
      stdin.removeListener?.('close', onClose);
    };
    const settle = (err = null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const onError = (err) => {
      settle(err || new Error('Child stdin write failed'));
    };
    const onClose = () => {
      settle(new Error('Child stdin closed before prompt write completed'));
    };

    if (typeof stdin.listenerCount === 'function' && stdin.listenerCount('error') === 0) {
      stdin.on?.('error', () => {});
    }
    stdin.once?.('error', onError);
    stdin.once?.('close', onClose);

    const writeFn = stdin.write;
    const writeArity = writeFn.length;
    try {
      writeFn.call(stdin, chunk, (err) => {
        settle(err || null);
      });
    } catch (err) {
      settle(err || new Error('Child stdin write threw'));
      return;
    }

    if (!settled && writeArity < 2) {
      if (stdin instanceof Writable) {
        setImmediate(() => settle(null));
      } else {
        process.nextTick(() => settle(null));
      }
    }
  });
}

/**
 * Confirms that a spawned child process started without a spawn error.
 * Real Node `ChildProcess` instances wait for `'spawn'` (or reject immediately when `pid === undefined`);
 * test EventEmitter doubles resolve on `nextTick` unless `'error'` fires first.
 */
function confirmChildSpawn(child) {
  return new Promise((resolve, reject) => {
    if (!child) {
      reject(new Error('Child process was not created'));
      return;
    }
    if (child instanceof ChildProcess && child.pid === undefined) {
      let settled = false;
      child.once?.('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err || new Error('Child process failed to spawn'));
      });
      return;
    }

    let settled = false;
    const cleanup = () => {
      child.removeListener?.('spawn', onSpawn);
      child.removeListener?.('error', onError);
    };
    const onSpawn = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err || new Error('Child process failed to spawn'));
    };

    child.once?.('spawn', onSpawn);
    child.once?.('error', onError);

    if (!(child instanceof ChildProcess)) {
      process.nextTick(onSpawn);
    }
  });
}

/**
 * Creates a zero-dependency headless `claude` process runner backed by `relie.db`.
 * Supports `send`, `stop`, `getQueue`, and `removeQueueItem` per session.
 */
export function createRunner({
  db,
  workspace = null,
  spawn = nodeSpawn,
  env = process.env,
  onPermissionRequest = null,
  onPromptDelivered = null,
  allowBypass = true,
  acpIdleTtlMs = null,
  acpBackgroundMaxMs = null,
  acpAutonomousQuietMs = null,
} = {}) {
  /** @type {Map<string, { child: any, stopped: boolean }>} */
  const active = new Map();
  /** @type {Map<string, Array<{ prompt: string, opts: object, resolve: Function, reject: Function }>>} */
  const queues = new Map();
  /** @type {Map<string, { cliId: string, contextTokens: number, updatedAt: number }>} */
  const lastContextBySession = new Map();
  /** @type {Map<string, object>} */
  const nextTurnOptionsBySession = new Map();

  const RATE_LIMIT_RE = /\b(rate[_\s-]?limit|429|quota[_\s-]?exceeded|too many requests|exhausted|usage limit)\b/i;

  // The activity sidecar is the only record of a turn's edits; keep them before it goes away.
  function snapshotTurnChanges(id) {
    if (!workspace) return;
    recordTurnChanges(db, id, readActivity(workspace, id)?.filesChanged);
  }

  function endTurnActivity(id) {
    snapshotTurnChanges(id);
    clearActivity(workspace, id);
  }

  function safeRecordTurnMetric({
    id,
    opts = {},
    engine,
    model = null,
    effort = null,
    outcome = 'pending',
    durationMs = 0,
    usage = null,
    receipt = null,
    errorText = null,
  }) {
    try {
      saveUsage(db, id, engine, usage);
      recordAttempt(db, {
        sessionId: id,
        taskId: opts.taskId ?? null,
        attemptId: opts.attemptId ?? null,
        role: opts.role ?? null,
        difficulty: opts.difficulty ?? null,
        engine,
        model: receipt?.effective?.model ?? model ?? null,
        effort: receipt?.effective?.effort ?? effort ?? null,
        pool: opts.pool ?? null,
        providerAccount: opts.providerAccount ?? opts.accountId ?? 'default',
        outcome,
        accepted: outcome === 'failed' && opts.decisionId && !opts.batchId ? false : null,
        durationMs: Math.max(0, Math.round(durationMs)),
        retryCount: Number.isFinite(Number(opts.retryCount)) ? Number(opts.retryCount) : 0,
        costUsd: usage?.costUsd ?? null,
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        decisionId: opts.decisionId ?? null,
        evidence: errorText ? { error: String(errorText).slice(0, 500) } : undefined,
      });
    } catch {
      // Non-fatal: legacy fixtures or closed DBs may not have brain_turn_metrics.
    }
  }

  function safeCheckpointOnInterrupt({ id, opts = {}, engine, model = null, reason = 'interrupted', errorText = null, contextTokens = 0 }) {
    const info = {
      sessionId: id,
      engine,
      model,
      reason,
      error: errorText || null,
      contextTokens,
      at: new Date().toISOString(),
    };
    if (typeof opts.onContextCheckpoint === 'function') {
      try {
        opts.onContextCheckpoint(info);
      } catch {
        // Best-effort callback.
      }
    }
    if (opts.batchId != null && opts.taskId != null) {
      try {
        checkpointTask(db, {
          batchId: opts.batchId,
          taskId: opts.taskId,
          sessionId: id,
          reason,
          route: { engine, model },
          summary: errorText ? `Interrupted: ${String(errorText).slice(0, 240)}` : `Interrupted (${reason})`,
          error: errorText || null,
        });
      } catch {
        // Non-fatal: checkpointing is best-effort during runner teardown.
      }
    }
  }

  function safeRecordRateLimitCooldown({ opts = {}, engine, errorText = '' }) {
    if (!errorText || !RATE_LIMIT_RE.test(errorText)) return;
    try {
      setPersistedCooldown(db, {
        engine,
        accountId: opts.providerAccount ?? opts.accountId ?? null,
        pool: opts.pool ?? null,
        reason: 'rate_limit',
        durationMs: Number.isFinite(Number(opts.cooldownMs)) ? Number(opts.cooldownMs) : 5 * 60 * 1000,
      });
    } catch {
      // Non-fatal: usage_cooldowns table may not exist in minimal fixtures.
    }
  }

  function consumeNextTurnOptions(id, opts = {}) {
    const pending = nextTurnOptionsBySession.get(id);
    if (!pending) return opts;
    nextTurnOptionsBySession.delete(id);
    return { ...pending, ...opts, _nextTurnApplied: true };
  }

  function setNextTurnOptions(id, patch = {}) {
    if (!id) throw new Error('Session id is required');
    const prev = nextTurnOptionsBySession.get(id) || {};
    const next = { ...prev, ...(patch && typeof patch === 'object' ? patch : {}) };
    nextTurnOptionsBySession.set(id, next);
    return { ...next };
  }

  function getNextTurnOptions(id) {
    const pending = nextTurnOptionsBySession.get(id);
    return pending ? { ...pending } : null;
  }
  /** @type {Map<string, {
   *   sessionId: string,
   *   acp: any,
   *   configKey: string,
   *   acpSessionId: string|null,
   *   configOptions: Array<any>,
   *   appliedPermissionMode: string|null,
   *   appliedModel: string|null,
   *   appliedEffort: string|null,
   *   closed: boolean,
   *   stopped: boolean,
   *   suppressReplay: boolean,
   *   idleTimer: ReturnType<typeof setTimeout>|null,
   *   bgMaxTimer: ReturnType<typeof setTimeout>|null,
   *   turnHandlers: { onUpdate?: Function, onPermissionRequest?: Function, onStderr?: Function, onExit?: Function }|null,
   *   tracker: ReturnType<typeof createAcpBackgroundTracker>,
   *   lastPermHandler: Function|null,
   *   bgState: object|null,
   *   engine: string,
   * }>} */
  const acpPool = new Map();

  const rawIdleTtl = acpIdleTtlMs ?? env?.RELIE_ACP_IDLE_TTL_MS;
  const parsedIdleTtl =
    rawIdleTtl !== undefined && rawIdleTtl !== null && rawIdleTtl !== ''
      ? Number(rawIdleTtl)
      : ACP_IDLE_TTL_MS;
  const resolvedAcpIdleTtlMs =
    Number.isFinite(parsedIdleTtl) && parsedIdleTtl >= 0 ? parsedIdleTtl : ACP_IDLE_TTL_MS;

  const rawBgMax = acpBackgroundMaxMs ?? env?.RELIE_ACP_BACKGROUND_MAX_MS;
  const parsedBgMax =
    rawBgMax !== undefined && rawBgMax !== null && rawBgMax !== ''
      ? Number(rawBgMax)
      : ACP_BACKGROUND_MAX_MS;
  const resolvedAcpBackgroundMaxMs =
    Number.isFinite(parsedBgMax) && parsedBgMax > 0 ? parsedBgMax : ACP_BACKGROUND_MAX_MS;

  const rawQuiet = acpAutonomousQuietMs ?? env?.RELIE_ACP_AUTONOMOUS_QUIET_MS;
  const parsedQuiet =
    rawQuiet !== undefined && rawQuiet !== null && rawQuiet !== ''
      ? Number(rawQuiet)
      : ACP_AUTONOMOUS_QUIET_MS;
  const resolvedAcpAutonomousQuietMs =
    Number.isFinite(parsedQuiet) && parsedQuiet >= 0 ? parsedQuiet : ACP_AUTONOMOUS_QUIET_MS;

  function clearAcpIdleTimer(entry) {
    if (entry?.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  function clearAcpBgMaxTimer(entry) {
    if (entry?.bgMaxTimer) {
      clearTimeout(entry.bgMaxTimer);
      entry.bgMaxTimer = null;
    }
  }

  function clearAcpBgQuietTimer(entry) {
    if (entry?.bgState?.quietTimer) {
      clearTimeout(entry.bgState.quietTimer);
      entry.bgState.quietTimer = null;
    }
  }

  function appendTurn(id, role, text, author = null) {
    const turnId = addTurn(db, { session: id, role, text });
    if (author) {
      recordTurnAuthor(db, { turnId, author });
    }
    return turnId;
  }

  function createPromptDeliveryNotifier(id, opts, getTurnId) {
    const handler =
      opts && opts.onPromptDelivered !== undefined
        ? (typeof opts.onPromptDelivered === 'function' ? opts.onPromptDelivered : null)
        : (typeof onPromptDelivered === 'function' ? onPromptDelivered : null);
    const state = opts?._deliveryState ?? { delivered: false };
    const notify = () => {
      if (state.delivered) return;
      const turnId = getTurnId();
      if (turnId == null) return;
      state.delivered = true;
      if (!handler) return;
      try {
        const out = handler({ sessionId: id, turnId });
        if (out && typeof out.catch === 'function') {
          out.catch(() => {});
        }
      } catch {
        // Delivery observer errors must not disrupt an active turn after handoff.
      }
    };
    return { state, hasHandler: Boolean(handler), notify };
  }

  function recordAcpAssistantTurn(id, rawText) {
    const trimmed = String(rawText ?? '').trim();
    if (!trimmed) return;
    const { cleanReply, steps } = splitNextSteps(trimmed);
    const textToSave = cleanReply.trim() !== '' ? cleanReply.trim() : trimmed;
    appendTurn(id, 'assistant', textToSave, 'agent');
    if (steps.length > 0) {
      saveTurnProposals(db, { sessionId: id, steps });
    }
  }

  function syncIdleAcpSidecar(id, entry) {
    if (!workspace) return;
    const agents = entry.tracker.agents();
    if (agents.length === 0 || entry.closed) {
      endTurnActivity(id);
      return;
    }
    const prev = readActivity(workspace, id);
    const next = {
      ...(prev && typeof prev === 'object' ? prev : {}),
      activeStep: '',
      partialText: '',
      backgroundAgents: agents,
      updatedAt: new Date().toISOString(),
    };
    delete next.waiting;
    writeActivity(workspace, id, next);
  }

  function evictAcpEntry(id, expectedEntry = null, { flushBg = false, clearSidecar = true } = {}) {
    const entry = acpPool.get(id);
    if (!entry) return;
    if (expectedEntry && entry !== expectedEntry) return;
    clearAcpIdleTimer(entry);
    clearAcpBgMaxTimer(entry);
    clearAcpBgQuietTimer(entry);
    if (entry.bgState) {
      if (flushBg) {
        recordAcpAssistantTurn(id, entry.bgState.streamTextBuf);
      }
      const current = getSession(db, id);
      if (current && current.status !== 'closed') {
        setStatus(db, id, 'idle');
      }
      entry.bgState = null;
    }
    if (clearSidecar && !active.has(id)) {
      endTurnActivity(id);
    }
    acpPool.delete(id);
    entry.closed = true;
    entry.turnHandlers = null;
    try {
      entry.acp.close();
    } catch {
      // Ignore close errors if the process already exited.
    }
  }

  function scheduleAcpIdleEviction(id, entry) {
    clearAcpIdleTimer(entry);
    if (!entry || entry.closed || entry.tracker.count() > 0) return;
    if (resolvedAcpIdleTtlMs <= 0) {
      evictAcpEntry(id, entry);
      return;
    }
    entry.idleTimer = setTimeout(() => {
      evictAcpEntry(id, entry, { flushBg: true });
    }, resolvedAcpIdleTtlMs);
    entry.idleTimer.unref?.();
  }

  function ensureAcpBgMaxTimer(id, entry) {
    if (!entry || entry.closed || entry.bgMaxTimer) return;
    entry.bgMaxTimer = setTimeout(() => {
      entry.bgMaxTimer = null;
      if (entry.closed || acpPool.get(id) !== entry) return;
      if (entry.acpSessionId) {
        try {
          entry.acp.cancel({ sessionId: entry.acpSessionId });
        } catch {
          // Ignore cancel errors.
        }
      }
      const turnState = active.get(id);
      if (turnState) {
        turnState.stopped = true;
      }
      evictAcpEntry(id, entry, { flushBg: true });
    }, resolvedAcpBackgroundMaxMs);
    entry.bgMaxTimer.unref?.();
  }

  function syncAcpTimers(id, entry) {
    if (!entry || entry.closed) return;
    if (entry.tracker.count() > 0) {
      clearAcpIdleTimer(entry);
      ensureAcpBgMaxTimer(id, entry);
      return;
    }
    clearAcpBgMaxTimer(entry);
    if (!entry.turnHandlers && !entry.bgState) {
      scheduleAcpIdleEviction(id, entry);
    } else {
      clearAcpIdleTimer(entry);
    }
  }

  /** Creates shared ACP activity, tool, stderr, and permission handlers for a turn or autonomous session. */
  function createAcpActivityController({ id, entry, stateRef }) {
    const persistActivity = (next, { throttleMs = 0 } = {}) => {
      if (!workspace || stateRef.isSettled() || !next) return;
      const withAgents = {
        ...next,
        backgroundAgents: entry.tracker.agents(),
      };
      stateRef.currentActivity = withAgents;
      if (throttleMs > 0) {
        const now = Date.now();
        if (now - stateRef.lastPartialWriteAt < throttleMs) return;
        stateRef.lastPartialWriteAt = now;
      }
      writeActivity(workspace, id, withAgents);
    };

    const recordToolUpdate = (update) => {
      const toolCallId = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId : null;
      const prev = toolCallId ? stateRef.toolCalls.get(toolCallId) : null;
      const kind = typeof update.kind === 'string' && update.kind ? update.kind : (prev?.kind || '');
      const rawTitle = typeof update.title === 'string' && update.title.trim() ? update.title.trim() : '';
      const title = rawTitle || prev?.title || 'Running tool';

      let bulletIndex = prev?.bulletIndex;
      if (typeof bulletIndex === 'number') {
        const arrIdx = bulletIndex - stateRef.bulletOffset;
        if (arrIdx >= 0 && arrIdx < stateRef.bullets.length) {
          if (rawTitle && rawTitle !== prev.title) {
            stateRef.bullets[arrIdx] = rawTitle;
          }
        } else {
          bulletIndex = undefined;
        }
      }
      if (bulletIndex === undefined) {
        if (stateRef.bullets[stateRef.bullets.length - 1] !== title) {
          stateRef.bullets.push(title);
          if (stateRef.bullets.length > ACP_MAX_BULLETS) {
            stateRef.bullets.shift();
            stateRef.bulletOffset += 1;
          }
        }
        bulletIndex = stateRef.bulletOffset + stateRef.bullets.length - 1;
      }

      if (toolCallId) {
        const status = typeof update.status === 'string' && update.status ? update.status : prev?.status || 'pending';
        stateRef.toolCalls.set(toolCallId, { title, kind, bulletIndex, status });
      }

      const isMutating = kind
        ? ACP_MUTATING_KINDS.has(kind.toLowerCase())
        : /^(edit|editing|write|writing|create|creating|delete|deleting|move|moving|replace|replacing|patch|patching)\b/i.test(title);
      if (isMutating) {
        const candidates = [];
        if (Array.isArray(update.locations)) {
          for (const loc of update.locations) {
            if (typeof loc?.path === 'string' && loc.path.trim()) {
              candidates.push(loc.path.trim());
            }
          }
        }
        if (update.rawInput && typeof update.rawInput === 'object') {
          for (const key of ACP_FILE_INPUT_KEYS) {
            const val = update.rawInput[key];
            if (typeof val === 'string' && val.trim()) {
              candidates.push(val.trim());
            }
          }
        }
        for (const file of candidates) {
          if (!stateRef.filesChanged.includes(file)) {
            stateRef.filesChanged.push(file);
          }
        }
      }

      const parsed = parseAcpActivityUpdate(update, stateRef.currentActivity, { partialText: stateRef.streamTextBuf });
      const next = {
        ...(parsed || updateActivityState(stateRef.currentActivity, { phase: 'tool' })),
        activeStep: title,
        bullets: [...stateRef.bullets],
        filesChanged: [...stateRef.filesChanged],
      };
      persistActivity(next);
    };

    const handleStderr = (chunk) => {
      const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
      stateRef.stderrBuf += text;
      if (stateRef.stderrBuf.length > 4000) stateRef.stderrBuf = stateRef.stderrBuf.slice(-4000);
      if (workspace && !stateRef.isSettled()) {
        const lastLine = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .pop();
        const now = Date.now();
        if (lastLine && now - stateRef.lastStderrActivityAt >= 500) {
          stateRef.lastStderrActivityAt = now;
          const clipped = lastLine.length > 70 ? `${lastLine.slice(0, 67)}...` : lastLine;
          const looksLikeWait = /retry|429|503|502|rate.?limit|timeout|waiting|capacity|error/i.test(clipped);
          persistActivity(
            updateActivityState(stateRef.currentActivity, {
              phase: looksLikeWait ? 'waiting' : (stateRef.currentActivity?.phase ?? 'starting'),
              activeStep: clipped,
              waiting: clipped,
              logGlyph: '!',
              logText: clipped,
            }),
          );
        }
      }
    };

    const handleRootUpdate = (update, { agentsChanged = false } = {}) => {
      if (update.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
        stateRef.streamTextBuf += update.content.text;
        const next = parseAcpActivityUpdate(update, stateRef.currentActivity, { partialText: stateRef.streamTextBuf });
        persistActivity(next, { throttleMs: agentsChanged ? 0 : 120 });
      } else if (update.sessionUpdate === 'agent_thought_chunk') {
        const next = parseAcpActivityUpdate(update, stateRef.currentActivity, { partialText: stateRef.streamTextBuf });
        persistActivity(next, { throttleMs: agentsChanged ? 0 : 120 });
      } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        recordToolUpdate(update);
      } else {
        const next = parseAcpActivityUpdate(update, stateRef.currentActivity, { partialText: stateRef.streamTextBuf });
        persistActivity(next);
      }
    };

    const handlePermissionRequest = async (permHandler, params) => {
      if (!permHandler) return { allow: false };
      const toolTitle = params?.toolCall?.title ?? params?.toolName ?? 'tool';
      const waitLabel = `Waiting for approval: ${toolTitle}`;
      persistActivity(
        updateActivityState(stateRef.currentActivity, {
          phase: 'waiting',
          activeStep: waitLabel,
          waiting: waitLabel,
          logGlyph: '⏳',
          logText: waitLabel,
        }),
      );
      const decision = await permHandler({
        sessionId: id,
        requestId: params?.toolCall?.toolCallId ?? null,
        toolName: toolTitle,
        input: params?.toolCall?.rawInput ?? {},
        request: params,
      });
      const allowed =
        decision === true ||
        (decision && typeof decision === 'object' && (decision.behavior === 'allow' || decision.allow === true));
      persistActivity(
        updateActivityState(stateRef.currentActivity, {
          phase: 'tool',
          activeStep: allowed ? toolTitle : `Denied: ${toolTitle}`,
          waiting: null,
          logGlyph: allowed ? '✓' : '✕',
          logText: allowed ? `Approved: ${toolTitle}` : `Denied: ${toolTitle}`,
        }),
      );
      return decision;
    };

    return { persistActivity, handleStderr, handleRootUpdate, handlePermissionRequest };
  }

  function finishAutonomousTurn(id, entry, { syncTimers = true } = {}) {
    const bgState = entry?.bgState;
    if (!bgState) {
      if (syncTimers) {
        syncIdleAcpSidecar(id, entry);
        syncAcpTimers(id, entry);
      }
      return;
    }
    clearAcpBgQuietTimer(entry);
    entry.bgState = null;
    recordAcpAssistantTurn(id, bgState.streamTextBuf);
    const current = getSession(db, id);
    if (current && current.status !== 'closed') {
      setStatus(db, id, 'idle');
    }
    if (syncTimers) {
      syncIdleAcpSidecar(id, entry);
      syncAcpTimers(id, entry);
    }
  }

  /** True while the autonomous turn has a tool call that has not finished (a long command is not "quiet"). */
  function hasOpenToolCall(bgState) {
    for (const call of bgState?.toolCalls?.values?.() ?? []) {
      const status = String(call?.status ?? '').toLowerCase();
      if (status !== 'completed' && status !== 'failed' && status !== 'cancelled' && status !== 'canceled') {
        return true;
      }
    }
    return false;
  }

  function resetAcpBgQuietTimer(id, entry) {
    clearAcpBgQuietTimer(entry);
    if (!entry?.bgState || entry.closed) return;
    const bgState = entry.bgState;
    bgState.lastUpdateAt = Date.now();
    const arm = () => {
      bgState.quietTimer = setTimeout(() => {
        if (entry.closed || entry.bgState !== bgState || entry.turnHandlers) return;
        if (hasOpenToolCall(bgState) && Date.now() - bgState.lastUpdateAt < ACP_AUTONOMOUS_OPEN_TOOL_MAX_MS) {
          arm();
          return;
        }
        finishAutonomousTurn(id, entry);
      }, resolvedAcpAutonomousQuietMs);
      bgState.quietTimer.unref?.();
    };
    arm();
  }

  function startAutonomousTurn(id, entry) {
    if (entry.bgState) return entry.bgState;
    clearAcpIdleTimer(entry);
    const current = getSession(db, id);
    if (current && current.status !== 'closed') {
      setStatus(db, id, 'running');
    }
    const bgState = {
      streamTextBuf: '',
      stderrBuf: '',
      lastPartialWriteAt: 0,
      lastStderrActivityAt: 0,
      quietTimer: null,
      currentActivity: workspace ? createInitialActivity({ engine: entry.engine, transport: 'acp', step: 'Continuing in background…' }) : null,
      bullets: [],
      bulletOffset: 0,
      filesChanged: [],
      toolCalls: new Map(),
      isSettled: () => entry.closed || entry.bgState !== bgState,
    };
    bgState.controller = createAcpActivityController({ id, entry, stateRef: bgState });
    entry.bgState = bgState;
    if (bgState.currentActivity) {
      bgState.controller.persistActivity(bgState.currentActivity);
    }
    return bgState;
  }

  function handleAcpUpdate(id, entry, params) {
    if (entry.suppressReplay || entry.closed) return;
    const obs = entry.tracker.observe(params);

    if (entry.turnHandlers?.onUpdate) {
      entry.turnHandlers.onUpdate(params, obs);
      return;
    }

    // Between turns (turnHandlers === null): session handler takes over.
    const update = params?.update;
    if (!update || typeof update !== 'object') {
      syncAcpTimers(id, entry);
      return;
    }

    if (obs.scope === 'child') {
      // Child-scope updates never go into streamTextBuf or root activity.
      syncAcpTimers(id, entry);
      return;
    }

    if (obs.autonomousEnd) {
      finishAutonomousTurn(id, entry);
      return;
    }

    const kind = update.sessionUpdate;
    if (obs.bookkeeping || kind === 'user_message_chunk') {
      if (entry.bgState) {
        if (obs.agentsChanged && entry.bgState.currentActivity) {
          entry.bgState.controller.persistActivity(entry.bgState.currentActivity);
        }
      } else if (obs.agentsChanged) {
        syncIdleAcpSidecar(id, entry);
      }
      syncAcpTimers(id, entry);
      return;
    }

    const bgState = startAutonomousTurn(id, entry);
    bgState.controller.handleRootUpdate(update, { agentsChanged: obs.agentsChanged });
    resetAcpBgQuietTimer(id, entry);
    syncAcpTimers(id, entry);
  }

  async function handleAcpPermissionRequest(id, entry, params) {
    if (entry.turnHandlers?.onPermissionRequest) {
      return entry.turnHandlers.onPermissionRequest(params);
    }
    const permHandler = entry.lastPermHandler;
    if (!permHandler) return { allow: false };
    clearAcpIdleTimer(entry);
    if (entry.bgState) {
      clearAcpBgQuietTimer(entry);
      try {
        return await entry.bgState.controller.handlePermissionRequest(permHandler, params);
      } finally {
        if (entry.bgState && !entry.closed && !entry.turnHandlers) {
          resetAcpBgQuietTimer(id, entry);
          syncAcpTimers(id, entry);
        }
      }
    }
    const tempState = {
      streamTextBuf: '',
      stderrBuf: '',
      lastPartialWriteAt: 0,
      lastStderrActivityAt: 0,
      currentActivity: workspace
        ? (readActivity(workspace, id) ?? createInitialActivity({ engine: entry.engine, transport: 'acp' }))
        : null,
      bullets: [],
      bulletOffset: 0,
      filesChanged: [],
      toolCalls: new Map(),
      isSettled: () => entry.closed || Boolean(entry.turnHandlers),
    };
    const controller = createAcpActivityController({ id, entry, stateRef: tempState });
    try {
      return await controller.handlePermissionRequest(permHandler, params);
    } finally {
      if (!entry.closed && !entry.turnHandlers && !entry.bgState) {
        syncIdleAcpSidecar(id, entry);
        syncAcpTimers(id, entry);
      }
    }
  }

  function getQueue(id) {
    const q = queues.get(id);
    return q ? q.map((item) => item.prompt) : [];
  }

  function removeQueueItem(id, index) {
    const q = queues.get(id);
    if (!q || !Number.isInteger(index) || index < 0 || index >= q.length) {
      return getQueue(id);
    }
    const [removed] = q.splice(index, 1);
    if (q.length === 0) queues.delete(id);
    removed?.resolve?.({ cancelled: true, status: 'cancelled' });
    return getQueue(id);
  }

  function clearQueue(id, status = 'stopped') {
    const q = queues.get(id);
    if (!q) return;
    queues.delete(id);
    for (const item of q) {
      item.resolve({ cancelled: true, status });
    }
  }


  function runAcpTurn({
    id,
    prompt,
    effectivePrompt,
    opts,
    engine,
    cwd,
    cliId,
    model,
    dirs = [],
    permissionMode = null,
    chrome = false,
    mcpConfig,
    resolve,
    reject,
  }) {
    const existingPoolEntry = acpPool.get(id);
    if (existingPoolEntry && !existingPoolEntry.closed && existingPoolEntry.bgState) {
      finishAutonomousTurn(id, existingPoolEntry, { syncTimers: false });
    }

    setStatus(db, id, 'running');
    let userTurnId = opts._userTurnId ?? null;
    if (!opts._skipUserTurn) {
      userTurnId = appendTurn(id, 'user', prompt, opts.author ?? null);
    }
    const delivery = createPromptDeliveryNotifier(id, opts, () => userTurnId);

    const { cmd, args } = buildRunnerCommand(engine, { transport: 'acp', env, autoInstall: false, permissionMode });
    const mcpServers = readMcpServers(mcpConfig);
    let acpSessionId = cliId || null;
    let settled = false;

    const turnRef = {
      streamTextBuf: '',
      stderrBuf: '',
      lastPartialWriteAt: 0,
      lastStderrActivityAt: 0,
      currentActivity: workspace ? createInitialActivity({ engine, transport: 'acp' }) : null,
      bullets: [],
      bulletOffset: 0,
      filesChanged: [],
      toolCalls: new Map(),
      isSettled: () => settled,
    };

    const rawHandshakeTimeout = opts.handshakeTimeoutMs ?? env?.RELIE_ACP_HANDSHAKE_TIMEOUT_MS;
    const turnStartedAt = Date.now();
    const acpReceipt = {
      boundary: 'session_start',
      transport: 'acp',
      requested: {
        engine,
        model: model ?? null,
        effort: opts.effort ?? null,
        permissionMode: permissionMode ?? null,
      },
      effective: {
        engine,
        model: null,
        effort: null,
        permissionMode: permissionMode ?? null,
      },
      applied: [],
      warnings: [],
    };
    const parsedHandshakeTimeout =
      rawHandshakeTimeout !== undefined && rawHandshakeTimeout !== null && rawHandshakeTimeout !== ''
        ? Number(rawHandshakeTimeout)
        : ACP_HANDSHAKE_TIMEOUT_MS;
    const handshakeTimeoutMs =
      Number.isFinite(parsedHandshakeTimeout) && parsedHandshakeTimeout > 0
        ? parsedHandshakeTimeout
        : ACP_HANDSHAKE_TIMEOUT_MS;

    const permHandler = typeof opts.onPermissionRequest === 'function'
      ? opts.onPermissionRequest
      : typeof onPermissionRequest === 'function'
        ? onPermissionRequest
        : null;

    const providerSecrets = readProviderSecrets(workspace);
    const worktreeCargoTarget = sharedWorktreeCargoTargetDir(cwd, env);
    let acpEnv = {
      ...(env || {}),
      RELIE_SESSION_ID: id,
      ...(worktreeCargoTarget ? { CARGO_TARGET_DIR: worktreeCargoTarget } : {}),
      ...(providerSecrets.deepseekApiKey && !env?.DEEPSEEK_API_KEY
        ? { DEEPSEEK_API_KEY: providerSecrets.deepseekApiKey }
        : {}),
    };
    if (engine === 'deepseek') {
      const deepseekKey = acpEnv?.DEEPSEEK_API_KEY || providerSecrets.deepseekApiKey || '';
      acpEnv = {
        ...acpEnv,
        ANTHROPIC_BASE_URL: acpEnv?.DEEPSEEK_ANTHROPIC_BASE_URL || 'https://api.deepseek.com/anthropic',
        ...(deepseekKey ? { ANTHROPIC_API_KEY: deepseekKey, ANTHROPIC_AUTH_TOKEN: deepseekKey } : {}),
        ...(model ? { ANTHROPIC_MODEL: model } : {}),
      };
    }

    const claudeSettings =
      engine === 'claude'
        ? buildClaudeSettings({ mcpConfig, workspace, sessionId: id })
        : null;

    const configKey = JSON.stringify({
      engine,
      cmd,
      args,
      cwd: cwd || '',
      mcpConfig: mcpConfig || '',
      dirs: Array.isArray(dirs) ? dirs : [],
      chrome: Boolean(chrome),
      settings: claudeSettings || '',
      model: engine === 'deepseek' ? (model || '') : '',
    });

    const existingEntry = acpPool.get(id);
    const isWarm = Boolean(
      existingEntry &&
      !existingEntry.closed &&
      existingEntry.configKey === configKey &&
      existingEntry.acpSessionId &&
      acpSessionId === existingEntry.acpSessionId,
    );

    if (existingEntry && !isWarm) {
      evictAcpEntry(id, existingEntry, { clearSidecar: false });
    }

    let entry;
    let acp;
    if (isWarm) {
      clearAcpIdleTimer(existingEntry);
      entry = existingEntry;
      entry.suppressReplay = false;
      if (acpSessionId) {
        entry.tracker.setRootSessionId(acpSessionId);
      }
      acp = existingEntry.acp;
    } else {
      entry = {
        sessionId: id,
        acp: null,
        configKey,
        acpSessionId: null,
        configOptions: [],
        appliedPermissionMode: null,
        appliedModel: null,
        appliedEffort: null,
        closed: false,
        stopped: false,
        spawnFailed: false,
        suppressReplay: false,
        idleTimer: null,
        bgMaxTimer: null,
        turnHandlers: null,
        tracker: createAcpBackgroundTracker(),
        lastPermHandler: permHandler,
        bgState: null,
        engine,
      };
      try {
        acp = createAcpClient({
          cmd,
          args,
          cwd,
          env: acpEnv,
          spawn,
          onStderr: (chunk) => {
            if (entry.turnHandlers?.onStderr) {
              entry.turnHandlers.onStderr(chunk);
            } else if (entry.bgState) {
              entry.bgState.controller.handleStderr(chunk);
            }
          },
          onPermissionRequest: (params) => handleAcpPermissionRequest(id, entry, params),
          onUpdate: (params) => handleAcpUpdate(id, entry, params),
        });
      } catch (err) {
        endTurnActivity(id);
        appendTurn(id, 'assistant', `[error] Failed to start ${cmd}: ${err?.message ?? err}`, 'system');
        setStatus(db, id, 'error');
        reject(err);
        drainNext(id);
        return;
      }
      entry.acp = acp;
      entry.spawnFailed = acp.child instanceof ChildProcess && acp.child.pid === undefined;
      acp.child?.on?.('error', () => {
        entry.spawnFailed = true;
      });
      acp.child?.stdin?.on?.('error', () => {});
      acpPool.set(id, entry);
      acp.exitPromise?.then?.(({ code, error }) => {
        entry.closed = true;
        clearAcpIdleTimer(entry);
        clearAcpBgMaxTimer(entry);
        clearAcpBgQuietTimer(entry);
        if (acpPool.get(id) === entry) {
          acpPool.delete(id);
        }
        if (entry.turnHandlers) {
          entry.turnHandlers.onExit?.({ code, error });
        } else {
          if (entry.bgState) {
            const bgState = entry.bgState;
            entry.bgState = null;
            if (entry.stopped || code === 0) {
              if (!entry.stopped) {
                recordAcpAssistantTurn(id, bgState.streamTextBuf);
              }
              const current = getSession(db, id);
              if (current && current.status !== 'closed') setStatus(db, id, 'idle');
            } else {
              const msg = error?.message || bgState.stderrBuf.trim() || `${cmd} exited with code ${code ?? 1}`;
              appendTurn(id, 'assistant', `[error] ${msg}`, 'system');
              const current = getSession(db, id);
              if (current && current.status !== 'closed') setStatus(db, id, 'error');
            }
          }
          if (!active.has(id)) {
            endTurnActivity(id);
          }
        }
      });
    }

    if (permHandler) {
      entry.lastPermHandler = permHandler;
    }

    const controller = createAcpActivityController({ id, entry, stateRef: turnRef });
    const persistActivity = controller.persistActivity;
    if (turnRef.currentActivity) {
      persistActivity(turnRef.currentActivity);
    }

    let finalize = () => {};
    entry.turnHandlers = {
      onStderr: controller.handleStderr,
      onPermissionRequest: (params) => controller.handlePermissionRequest(permHandler, params),
      onUpdate: (params, obs) => {
        if (entry.suppressReplay || settled) return;
        const update = params?.update;
        if (!update) return;
        if (!entry.suppressReplay && obs?.scope !== 'child' &&
            (update.rate_limit_info || update.rate_limits || update._meta?.['_claude/rateLimit'])) {
          recordProviderLimits(db, engine, update, opts.accountId ?? opts.providerAccount);
        }
        if (obs?.scope === 'child') {
          // Child-scope updates never go into streamTextBuf or root activity.
          return;
        }
        controller.handleRootUpdate(update, { agentsChanged: Boolean(obs?.agentsChanged) });
      },
      onExit: ({ code, error }) => {
        finalize({
          status: state.stopped ? 'idle' : 'error',
          code: code ?? 1,
          errorText: error?.message ?? '',
        });
      },
    };

    const state = {
      child: acp.child,
      stopped: false,
      cancel: () => {
        if (acpSessionId) acp.cancel({ sessionId: acpSessionId });
        evictAcpEntry(id, entry);
      },
    };
    active.set(id, state);

    finalize = ({ status = 'idle', code = 0, errorText = '' } = {}) => {
      if (settled) return;
      settled = true;
      active.delete(id);
      entry.turnHandlers = null;

      const current = getSession(db, id);
      const keepWarm =
        status === 'idle' &&
        !state.stopped &&
        !entry.closed &&
        Boolean(acpSessionId) &&
        current?.status !== 'closed';
      const bgCount = keepWarm ? entry.tracker.count() : 0;

      if (keepWarm) {
        syncIdleAcpSidecar(id, entry);
        syncAcpTimers(id, entry);
      } else {
        endTurnActivity(id);
        evictAcpEntry(id, entry);
      }

      if (state.stopped) {
        const flushedText = String(turnRef.streamTextBuf || '').trim();
        if (flushedText) {
          recordAcpAssistantTurn(id, flushedText);
          turnRef.streamTextBuf = '';
        } else if (!(queues.get(id)?.length > 0)) {
          const step = String(turnRef.currentActivity?.activeStep || '').trim();
          const note = step
            ? `[stopped] Turn stopped before a final response (last step: ${step}).`
            : '[stopped] Turn stopped before a final response.';
          appendTurn(id, 'assistant', note, 'system');
        }
        if (current && current.status !== 'closed') setStatus(db, id, 'idle');
        const usage = acp.getUsage?.() ?? null;
        safeRecordTurnMetric({
          id,
          opts,
          engine,
          model,
          effort: opts.effort ?? null,
          outcome: 'cancelled',
          durationMs: Date.now() - turnStartedAt,
          usage,
          receipt: acpReceipt,
        });
        safeCheckpointOnInterrupt({
          id,
          opts,
          engine,
          model: acpReceipt.effective.model ?? model,
          reason: 'stopped',
          contextTokens: usage?.contextTokens ?? 0,
        });
        resolve({ cliId: acpSessionId, status: 'idle', code, stopped: true, backgroundAgents: 0, usage, receipt: acpReceipt });
        drainNext(id);
        return;
      }

      if (status === 'error') {
        const msg = errorText || turnRef.stderrBuf.trim() || `${cmd} exited with code ${code}`;
        appendTurn(id, 'assistant', `[error] ${msg}`, 'system');
        if (current && current.status !== 'closed') setStatus(db, id, 'error');
        const usage = acp.getUsage?.() ?? null;
        safeRecordRateLimitCooldown({ opts, engine, errorText: msg });
        safeRecordTurnMetric({
          id,
          opts,
          engine,
          model,
          effort: opts.effort ?? null,
          outcome: 'failed',
          durationMs: Date.now() - turnStartedAt,
          usage,
          receipt: acpReceipt,
          errorText: msg,
        });
        safeCheckpointOnInterrupt({
          id,
          opts,
          engine,
          model: acpReceipt.effective.model ?? model,
          reason: RATE_LIMIT_RE.test(msg) ? 'quota_exhausted' : 'error',
          errorText: msg,
          contextTokens: usage?.contextTokens ?? 0,
        });
        resolve({ cliId: acpSessionId, status: 'error', code, stopped: false, backgroundAgents: 0, usage, receipt: acpReceipt, errorText: String(msg ?? '').slice(0, 1000) });
        drainNext(id);
        return;
      }

      recordAcpAssistantTurn(id, turnRef.streamTextBuf);
      snapshotTurnChanges(id);
      if (current && current.status !== 'closed') setStatus(db, id, 'idle');
      const usage = acp.getUsage?.() ?? null;
      if (usage?.contextTokens > 0) {
        lastContextBySession.set(id, {
          cliId: acpSessionId,
          contextTokens: usage.contextTokens,
          updatedAt: Date.now(),
        });
      }
      safeRecordTurnMetric({
        id,
        opts,
        engine,
        model,
        effort: opts.effort ?? null,
        outcome: 'pending',
        durationMs: Date.now() - turnStartedAt,
        usage,
        receipt: acpReceipt,
      });
      resolve({ cliId: acpSessionId, status: 'idle', code: 0, stopped: false, backgroundAgents: bgCount, usage, receipt: acpReceipt });
      drainNext(id);
    };

    const withHandshakeTimeout = (promise, stage) => {
      if (!(handshakeTimeoutMs > 0)) return promise;
      let timer = null;
      const timeoutPromise = new Promise((_, rejectTimeout) => {
        timer = setTimeout(() => {
          const err = new Error(`ACP handshake timed out during ${stage} after ${handshakeTimeoutMs}ms`);
          err.isHandshakeTimeout = true;
          rejectTimeout(err);
        }, handshakeTimeoutMs);
      });
      return Promise.race([promise, timeoutPromise]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    };

    (async () => {
      let configOptions = entry.configOptions;
      acpReceipt.boundary = isWarm ? 'next_turn' : 'session_start';
      acpReceipt.effective.model = isWarm ? (entry.appliedModel ?? model ?? null) : null;
      acpReceipt.effective.effort = isWarm ? (entry.appliedEffort ?? null) : null;
      acpReceipt.effective.permissionMode = isWarm
        ? (entry.appliedPermissionMode ?? permissionMode ?? null)
        : (permissionMode ?? null);
      acp.resetUsage?.({ keepContext: isWarm });
      if (!isWarm) {
        persistActivity(
          updateActivityState(turnRef.currentActivity, {
            phase: 'starting',
            activeStep: 'Initializing ACP…',
            logGlyph: '·',
            logText: 'Initializing ACP…',
          }),
        );
        await withHandshakeTimeout(acp.initialize(ACP_CLIENT_CAPABILITIES), 'initialize');
        let sessionRes = null;
        if (acpSessionId) {
          entry.tracker.setRootSessionId(acpSessionId);
          persistActivity(
            updateActivityState(turnRef.currentActivity, {
              phase: 'starting',
              activeStep: 'Resuming ACP session…',
              logGlyph: '·',
              logText: 'Resuming ACP session…',
            }),
          );
          entry.suppressReplay = true;
          try {
            sessionRes = await withHandshakeTimeout(
              acp.loadSession({
                sessionId: acpSessionId,
                cwd,
                mcpServers,
                chrome,
                settings: claudeSettings,
              }),
              'session/load',
            );
            // Clear any history chunks replayed during session/load so resumed replies do not duplicate prior turns.
            turnRef.streamTextBuf = '';
          } catch (loadErr) {
            if (loadErr?.isHandshakeTimeout) throw loadErr;
            acpSessionId = null;
            entry.tracker.setRootSessionId(null);
            turnRef.streamTextBuf = '';
          } finally {
            entry.suppressReplay = false;
          }
        }
        if (!sessionRes) {
          persistActivity(
            updateActivityState(turnRef.currentActivity, {
              phase: 'starting',
              activeStep: 'Creating ACP session…',
              logGlyph: '·',
              logText: 'Creating ACP session…',
            }),
          );
          sessionRes = await withHandshakeTimeout(
            acp.newSession({ cwd, mcpServers, dirs, chrome, settings: claudeSettings }),
            'session/new',
          );
          acpSessionId = sessionRes?.sessionId ?? acpSessionId;
        }
        configOptions = Array.isArray(sessionRes?.configOptions) ? sessionRes.configOptions : [];
        entry.acpSessionId = acpSessionId;
        entry.configOptions = configOptions;
        entry.tracker.setRootSessionId(acpSessionId);
        if (acpSessionId) {
          setCliId(db, id, acpSessionId);
        }
      }
      const skipAgyBypassMode = engine === 'agy' && isBypassPermissionMode(permissionMode);
      if (
        typeof permissionMode === 'string' &&
        permissionMode.length > 0 &&
        acpSessionId &&
        !skipAgyBypassMode &&
        (!isWarm || entry.appliedPermissionMode !== permissionMode)
      ) {
        const acpModeValue = engine === 'agy' ? mapAgyMode(permissionMode) : permissionMode;
        const modeOpt = configOptions.find((o) => o?.id === 'mode' || o?.category === 'mode');
        if (modeOpt || opts.strictPermissionMode) {
          try {
            await withHandshakeTimeout(
              acp.setConfigOption({ sessionId: acpSessionId, configId: modeOpt?.id || 'mode', value: acpModeValue }),
              'session/set_config_option(mode)',
            );
            entry.appliedPermissionMode = permissionMode;
          } catch (modeErr) {
            if (modeErr?.isHandshakeTimeout) throw modeErr;
            throw new Error(`ACP adapter refused permissionMode "${permissionMode}": ${modeErr?.message ?? modeErr}`);
          }
        }
      }
      if (
        typeof model === 'string' &&
        model.length > 0 &&
        acpSessionId &&
        engine !== 'deepseek' &&
        (!isWarm || entry.appliedModel !== model)
      ) {
        await withHandshakeTimeout(
          acp.setConfigOption({ sessionId: acpSessionId, configId: 'model', value: model }),
          'session/set_config_option(model)',
        );
        entry.appliedModel = model;
        acpReceipt.effective.model = model;
        acpReceipt.applied.push('model');
      } else if (model) {
        acpReceipt.effective.model = entry.appliedModel ?? model;
      }
      if (
        typeof opts.effort === 'string' &&
        opts.effort.length > 0 &&
        acpSessionId &&
        (!isWarm || entry.appliedEffort !== opts.effort)
      ) {
        const effortOpt = configOptions.find((o) => o?.id === 'effort' || o?.category === 'effort');
        if (configOptions.length > 0 && !effortOpt && !opts.strictEffort) {
          acpReceipt.warnings.push(`ACP adapter does not advertise "effort" config option; requested "${opts.effort}" was not applied`);
          acpReceipt.effective.effort = entry.appliedEffort ?? null;
        } else {
          await withHandshakeTimeout(
            acp.setConfigOption({ sessionId: acpSessionId, configId: effortOpt?.id || 'effort', value: opts.effort }),
            'session/set_config_option(effort)',
          );
          entry.appliedEffort = opts.effort;
          acpReceipt.effective.effort = opts.effort;
          acpReceipt.applied.push('effort');
        }
      } else if (opts.effort) {
        acpReceipt.effective.effort = entry.appliedEffort ?? null;
      }
      if (settled || state.stopped || entry.closed || entry.spawnFailed) {
        if (!settled) {
          finalize({ status: state.stopped ? 'idle' : 'error', code: state.stopped ? 0 : 1 });
        }
        return;
      }
      persistActivity(
        updateActivityState(turnRef.currentActivity, {
          phase: 'thinking',
          activeStep: 'Sending prompt…',
          logGlyph: '·',
          logText: 'Prompt sent — waiting for agent…',
        }),
      );
      const acpStdin = acp.child?.stdin;
      if (
        !acpStdin ||
        typeof acpStdin.write !== 'function' ||
        acpStdin.destroyed ||
        acpStdin.writableEnded ||
        acpStdin.writableFinished ||
        acpStdin.writable === false
      ) {
        throw new Error('ACP stdin is not writable');
      }

      let promptWritePromise;
      const promptPromise = acp.prompt({
        sessionId: acpSessionId,
        prompt: effectivePrompt,
        writeChunk(stdin, chunk) {
          promptWritePromise = writePromptChunk(stdin, chunk);
        },
      });
      promptPromise.catch(() => {});

      if (!promptWritePromise) {
        await promptPromise;
        throw new Error('ACP prompt was not written to transport');
      }

      let onChildErrorDuringWrite = null;
      const childErrorPromise = new Promise((_, rejectChildErr) => {
        onChildErrorDuringWrite = (err) =>
          rejectChildErr(err || new Error('ACP process error during prompt write'));
        acp.child?.once?.('error', onChildErrorDuringWrite);
      });
      try {
        await Promise.race([promptWritePromise, childErrorPromise]);
      } finally {
        if (onChildErrorDuringWrite) {
          acp.child?.removeListener?.('error', onChildErrorDuringWrite);
        }
      }

      if (!entry.spawnFailed && !state.stopped) {
        delivery.notify();
      }
      await promptPromise;
      finalize({ status: 'idle', code: 0 });
    })().catch((err) => {
      finalize({ status: 'error', code: 1, errorText: err?.message ?? String(err) });
    });
  }

  function runTurn(id, prompt, opts, resolve, reject) {
    const session = getSession(db, id);
    if (!session) {
      reject(new Error(`Session not found: ${id}`));
      return;
    }

    const rawCliId = opts.cliId !== undefined ? opts.cliId : session.cliId;
    const model = opts.model !== undefined ? opts.model : getSessionModel(db, id);
    const dirs = opts.dirs !== undefined ? opts.dirs : session.dirs;
    const engine = normalizeEngineId(session.engine) || 'claude';
    let cliId = rawCliId;
    if (engine === 'claude' && opts.cliId === undefined && typeof rawCliId === 'string' && rawCliId.length > 0) {
      const prevCtx = lastContextBySession.get(id);
      if (prevCtx && prevCtx.cliId === rawCliId) {
        const isTooLarge = prevCtx.contextTokens >= CLAUDE_RESUME_MAX_CONTEXT_TOKENS;
        const isStaleLarge =
          prevCtx.contextTokens >= CLAUDE_RESUME_STALE_CACHE_MIN_TOKENS &&
          Date.now() - prevCtx.updatedAt > CLAUDE_RESUME_CACHE_TTL_MS;
        if (isTooLarge || isStaleLarge) {
          cliId = null;
        }
      }
    }
    const permissionMode = opts.permissionMode !== undefined
      ? opts.permissionMode
      : session.permissionMode || readWorkspacePermissionMode(workspace, engine) || DEFAULT_PERMISSION_MODE;
    const bypassOk =
      allowBypass === true ||
      allowBypass === engine ||
      (Array.isArray(allowBypass) && allowBypass.includes(engine));
      if (!bypassOk && isBypassPermissionMode(permissionMode)) {
      reject(new Error(`Bypass permission mode is not allowed (${permissionMode})`));
      drainNext(id);
      return;
    }
    const cwd = opts.cwd || workspace;
    const mcpConfig = resolveMcpConfigPath({
      cwd,
      repoRoot: opts.repoRoot ?? null,
      workspace,
      dirs,
    });
    const effectivePrompt = typeof opts.note === 'string' && opts.note.length > 0 ? `${prompt}${opts.note}` : prompt;
    const useAcp =
      engine !== 'codex' &&
      (engine === 'deepseek' || opts.transport === 'acp' || env?.RELIE_ACP === '1' || readWorkspaceAcpMode(workspace) === 'on');
    const effort = opts.effort ?? session.effort;
    if (opts.routeAtLaunch) {
      const { routeAtLaunch, ...options } = opts;
      opts = routeAtLaunch({ ...session, engine, model, effort }, options);
    }
    if (useAcp) {
      runAcpTurn({
        id,
        prompt,
        effectivePrompt,
        opts: { ...opts, effort },
        engine,
        cwd,
        cliId,
        model,
        dirs,
        permissionMode,
        chrome: Boolean(opts.chrome),
        mcpConfig,
        resolve,
        reject,
      });
      return;
    }
    const reasoningEffort =
      opts.reasoningEffort !== undefined
        ? opts.reasoningEffort
        : engine === 'codex'
          ? session.effort || readWorkspaceCodexReasoningEffort(workspace)
          : null;
    const { cmd, args } = buildRunnerCommand(engine, {
      prompt: effectivePrompt,
      cliId,
      model,
      dirs,
      permissionMode,
      mcpConfig,
      cwd,
      workspace,
      sessionId: id,
      env,
      relieHook: true,
      reasoningEffort,
      effort,
      chrome: opts.chrome === true,
    });

    setStatus(db, id, 'running');
    let userTurnId = opts._userTurnId ?? null;
    if (!opts._skipUserTurn) {
      userTurnId = appendTurn(id, 'user', prompt, opts.author ?? null);
    }
    const delivery = createPromptDeliveryNotifier(id, opts, () => userTurnId);

    const childEnv = cleanChildEnv(env);
    childEnv.RELIE_SESSION_ID = id;
    const worktreeCargoTarget = sharedWorktreeCargoTargetDir(cwd, childEnv);
    if (worktreeCargoTarget) {
      childEnv.CARGO_TARGET_DIR = worktreeCargoTarget;
    }
    if (engine === 'agy') {
      childEnv.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    }
    const spawnOpts = {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: false,
      env: childEnv,
    };
    if (cwd) {
      spawnOpts.cwd = cwd;
    }

    let child;
    try {
      child = spawn(cmd, args, spawnOpts);
      if (!child) {
        throw new Error('spawn returned no child process');
      }
    } catch (err) {
      endTurnActivity(id);
      appendTurn(id, 'assistant', `[error] Failed to start ${cmd}: ${err?.message ?? err}`, 'system');
      setStatus(db, id, 'error');
      reject(err);
      drainNext(id);
      return;
    }

    let spawnFailed = child instanceof ChildProcess && child.pid === undefined;
    child.on?.('error', () => {
      spawnFailed = true;
    });
    child.stdin?.on?.('error', () => {});

    const state = { child, stopped: false };
    active.set(id, state);

    let currentCliId = cliId || null;
    const turnStartedAt = Date.now();
    let lastTurnContextTokens = 0;
    let lastOutputTokens = 0;
    let cachedTokens = null;
    let measuredInput = null;
    let lastCostUsd = null;
    const nativeReceipt = {
      boundary: opts._nextTurnApplied ? 'next_turn' : 'session_start',
      transport: 'native',
      requested: {
        engine,
        model: model ?? null,
        effort: (engine === 'codex' ? reasoningEffort : effort) ?? null,
        permissionMode: permissionMode ?? null,
      },
      effective: {
        engine,
        model: model ?? null,
        effort: engine === 'agy' ? null : ((engine === 'codex' ? reasoningEffort : effort) ?? null),
        permissionMode: permissionMode ?? null,
      },
      applied: [],
      warnings: [],
    };
    if (engine === 'agy' && effort) {
      nativeReceipt.warnings.push('agy CLI does not support --effort flag on native transport');
    } else if (nativeReceipt.effective.effort) {
      nativeReceipt.applied.push('effort');
    }
    if (nativeReceipt.effective.model) nativeReceipt.applied.push('model');
    let currentActivity = workspace ? createInitialActivity({ engine, transport: 'cli' }) : null;
    let stdoutBuf = '';
    let stderrBuf = '';
    let resultError = '';
    let hasAssistantTurn = false;
    let hadError = false;
    let settled = false;
    let stdinEnded = false;
    let agyStepIndex = null;
    let agyResponseBuf = '';
    let codexLastCommentary = '';
    let streamTextBuf = '';
    let lastPartialWriteAt = 0;
    let lastStderrActivityAt = 0;

    if (currentActivity) {
      writeActivity(workspace, id, currentActivity);
    }

    const writePartialActivity = (text, force = false) => {
      if (!workspace || settled) return;
      const now = Date.now();
      if (!force && now - lastPartialWriteAt < 120) return;
      lastPartialWriteAt = now;
      const keepStep =
        currentActivity?.activeStep &&
        !currentActivity?.waiting &&
        currentActivity?.phase !== 'starting';
      currentActivity = updateActivityState(currentActivity, {
        phase: text ? 'responding' : (currentActivity?.phase ?? 'working'),
        activeStep: keepStep ? currentActivity.activeStep : (text ? 'Responding…' : ''),
        waiting: null,
        partialText: text || '',
      });
      writeActivity(workspace, id, currentActivity);
    };

    const writeStdinLine = (payload) => {
      if (settled || stdinEnded || state.stopped) return;
      try {
        child.stdin?.write?.(`${JSON.stringify(payload)}\n`);
      } catch {
        // Ignore control write errors after shutdown.
      }
    };

    const endStdin = () => {
      if (stdinEnded) return null;
      stdinEnded = true;
      try {
        child.stdin?.end?.();
        return null;
      } catch (err) {
        return err || new Error('Failed to end child stdin');
      }
    };

    const spawnUndefinedStdin = engine !== 'agy' && child.stdin === undefined;
    const spawnConfirmPromise = confirmChildSpawn(child);
    let promptWritePromise;
    if (engine === 'agy') {
      const endErr = endStdin();
      promptWritePromise = endErr ? Promise.reject(endErr) : Promise.resolve();
    } else if (engine === 'codex') {
      if (spawnFailed || settled || stdinEnded || state.stopped) {
        endStdin();
        promptWritePromise = Promise.reject(new Error('Codex stdin is not available'));
      } else {
        const rawWrite = writePromptChunk(child.stdin, String(effectivePrompt));
        const endErr = endStdin();
        if (endErr) {
          rawWrite.catch(() => {});
          promptWritePromise = Promise.reject(endErr);
        } else {
          promptWritePromise = rawWrite;
        }
      }
    } else if (spawnFailed || settled || stdinEnded || state.stopped) {
      promptWritePromise = Promise.reject(new Error('CLI stdin is not available'));
    } else {
      promptWritePromise = writePromptChunk(
        child.stdin,
        `${JSON.stringify({
          type: 'user',
          message: { role: 'user', content: effectivePrompt },
        })}\n`,
      );
    }

    let abortedForRetry = false;
    let handoffSettled = false;
    const handoffPromise = Promise.all([spawnConfirmPromise, promptWritePromise]).then(
      () => {
        handoffSettled = true;
        if (!spawnFailed && !state.stopped && !abortedForRetry) {
          delivery.notify();
        }
      },
      (handoffErr) => {
        handoffSettled = true;
        if (!settled && !spawnFailed && !state.stopped && !spawnUndefinedStdin) {
          try {
            child.kill?.('SIGTERM');
          } catch {
            // Ignore kill errors.
          }
          finish(null, null, handoffErr);
        }
      },
    );

    const permHandler = typeof opts.onPermissionRequest === 'function'
      ? opts.onPermissionRequest
      : typeof onPermissionRequest === 'function'
        ? onPermissionRequest
        : null;

    const handleControlRequest = async (event) => {
      const requestId = event.request_id;
      const req = event.request;
      if (!requestId || !req || req.subtype !== 'can_use_tool') return;

      let decision = null;
      let denyMessage = 'Permission denied';
      if (permHandler) {
        const toolLabel = req.tool_name || 'tool';
        const waitLabel = `Waiting for approval: ${toolLabel}`;
        if (workspace && !settled) {
          currentActivity = updateActivityState(currentActivity, {
            phase: 'waiting',
            activeStep: waitLabel,
            waiting: waitLabel,
            logGlyph: '⏳',
            logText: waitLabel,
          });
          writeActivity(workspace, id, currentActivity);
        }
        try {
          decision = await permHandler({
            sessionId: id,
            requestId,
            toolName: req.tool_name,
            input: req.input ?? {},
            request: req,
          });
        } catch (err) {
          decision = null;
          denyMessage = err?.message ? String(err.message) : 'Permission request failed';
        }
      }

      const allowed =
        decision === true ||
        (decision && typeof decision === 'object' && (decision.behavior === 'allow' || decision.allow === true));

      if (permHandler && workspace && !settled) {
        const toolLabel = req.tool_name || 'tool';
        currentActivity = updateActivityState(currentActivity, {
          phase: 'tool',
          activeStep: allowed ? `Running ${toolLabel}` : `Denied: ${toolLabel}`,
          waiting: null,
          logGlyph: allowed ? '✓' : '✕',
          logText: allowed ? `Approved: ${toolLabel}` : `Denied: ${toolLabel}`,
        });
        writeActivity(workspace, id, currentActivity);
      }

      const responsePayload = allowed
        ? {
            behavior: 'allow',
            updatedInput: decision?.updatedInput ?? req.input ?? {},
            ...(decision?.updatedPermissions ? { updatedPermissions: decision.updatedPermissions } : {}),
          }
        : {
            behavior: 'deny',
            message: typeof decision?.message === 'string' && decision.message ? decision.message : denyMessage,
          };

      writeStdinLine({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: responsePayload,
        },
      });
    };

    const recordAssistantTurn = (rawText) => {
      const { cleanReply, steps } = splitNextSteps(rawText);
      const textToSave = cleanReply.trim() !== '' ? cleanReply : String(rawText ?? '');
      if (textToSave.trim() !== '') {
        hasAssistantTurn = true;
        appendTurn(id, 'assistant', textToSave, 'agent');
      }
      if (steps.length > 0) {
        saveTurnProposals(db, { sessionId: id, steps });
      }
    };

    const flushAgyResponse = () => {
      if (agyResponseBuf.trim() !== '') {
        recordAssistantTurn(agyResponseBuf);
      }
      agyResponseBuf = '';
      agyStepIndex = null;
      if (currentActivity?.partialText) {
        writePartialActivity('', true);
      }
    };

    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (!event || typeof event !== 'object') return;

      const eventCliId =
        (typeof event.session_id === 'string' && event.session_id) ||
        (typeof event.thread_id === 'string' && event.thread_id) ||
        (typeof event.conversation_id === 'string' && event.conversation_id) ||
        (typeof event.step_update?.conversation_id === 'string' && event.step_update.conversation_id) ||
        (typeof event.result?.conversation_id === 'string' && event.result.conversation_id) ||
        '';
      if (eventCliId && eventCliId !== currentCliId) {
        currentCliId = eventCliId;
        setCliId(db, id, currentCliId);
      }

      if (event.rate_limit_info || event.rate_limits) {
        recordProviderLimits(db, engine, event, opts.accountId ?? opts.providerAccount);
      }
      const eventUsage = event.message?.usage || (event.type === 'result' ? event.usage : null);
      if (eventUsage && typeof eventUsage === 'object') {
        const ctxTokens =
          (eventUsage.input_tokens || 0) +
          (eventUsage.cache_creation_input_tokens || 0) +
          (eventUsage.cache_read_input_tokens || 0);
        if (ctxTokens > 0) {
          measuredInput = ctxTokens;
          if (event.type !== 'result' || !lastTurnContextTokens) lastTurnContextTokens = ctxTokens;
          if (Number.isFinite(eventUsage.cache_read_input_tokens)) cachedTokens = eventUsage.cache_read_input_tokens;
        }
        if (typeof eventUsage.output_tokens === 'number' && eventUsage.output_tokens > 0) {
          lastOutputTokens = eventUsage.output_tokens;
        }
        if (typeof event.total_cost_usd === 'number' && Number.isFinite(event.total_cost_usd)) {
          lastCostUsd = event.total_cost_usd;
        }
      }

      const nextActivity = parseActivityEvent(event, currentActivity);
      if (nextActivity) {
        currentActivity = {
          ...nextActivity,
          ...(currentActivity?.partialText ? { partialText: currentActivity.partialText } : {}),
        };
        writeActivity(workspace, id, currentActivity);
      }

      if (event.type === 'control_request') {
        void handleControlRequest(event);
      } else if (event.type === 'stream_event' && event.event && typeof event.event === 'object') {
        const se = event.event;
        if (se.type === 'content_block_delta' && se.delta?.type === 'text_delta' && typeof se.delta.text === 'string') {
          streamTextBuf += se.delta.text;
          writePartialActivity(streamTextBuf);
        } else if (se.type === 'content_block_stop' && streamTextBuf) {
          writePartialActivity(streamTextBuf, true);
        }
      } else if (event.type === 'assistant') {
        streamTextBuf = '';
        if (currentActivity?.partialText) {
          writePartialActivity('', true);
        }
        const text = extractAssistantText(event);
        if (text.trim() !== '') {
          recordAssistantTurn(text);
        }
      } else if (event.type === 'result') {
        endStdin();
        if (event.is_error) {
          hadError = true;
          if (typeof event.error === 'string' && event.error.trim() !== '') {
            resultError = event.error.trim();
          }
        }
        const resultText = typeof event.result === 'string' ? event.result : '';
        if (!hasAssistantTurn && resultText.trim() !== '') {
          recordAssistantTurn(resultText);
        }
        if (Array.isArray(event.permission_denials) && event.permission_denials.length > 0) {
          const details = event.permission_denials
            .map((d) => {
              const name = d?.tool_name || d?.name || 'unknown tool';
              const input = d?.tool_input ?? d?.input;
              const summary =
                input && typeof input === 'object'
                  ? input.command || input.file_path || input.path || ''
                  : '';
              return summary ? `${name} (${summary})` : name;
            })
            .join(', ');
          hasAssistantTurn = true;
          appendTurn(id, 'assistant', `[permission denied] ${details}`, 'system');
        }
      } else if (event.event === 'step_update' && event.step_update && typeof event.step_update === 'object') {
        const su = event.step_update;
        if (su.step_type === 'agent_response') {
          if (agyStepIndex !== null && su.step_index !== agyStepIndex) {
            flushAgyResponse();
          }
          agyStepIndex = su.step_index ?? agyStepIndex;
          if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
            agyResponseBuf += su.text_delta;
            if (su.state !== 'DONE') {
              writePartialActivity(agyResponseBuf);
            }
          }
          if (su.state === 'DONE') {
            flushAgyResponse();
          }
        } else {
          flushAgyResponse();
        }
      } else if (event.event === 'result') {
        flushAgyResponse();
        const r = event.result && typeof event.result === 'object' ? event.result : null;
        if (r) {
          if (r.status && r.status !== 'SUCCESS') {
            hadError = true;
            if (typeof r.error === 'string' && r.error.trim() !== '') {
              resultError = r.error.trim();
            } else if (typeof r.message === 'string' && r.message.trim() !== '') {
              resultError = r.message.trim();
            } else {
              resultError = `status ${r.status}`;
            }
          }
          const resultText = typeof r.response === 'string' ? r.response : '';
          if (!hasAssistantTurn && resultText.trim() !== '') {
            recordAssistantTurn(resultText);
          }
          if (!hasAssistantTurn && Array.isArray(r.denied_actions) && r.denied_actions.length > 0) {
            hadError = true;
            const actions = r.denied_actions
              .map((d) => d?.display_name || d?.action)
              .filter(Boolean)
              .join(', ');
            resultError = resultError || (actions ? `denied permission for: ${actions}` : 'tool permission denied');
          }
        }
      } else if (event.type === 'item.completed' && event.item && typeof event.item === 'object') {
        const item = event.item;
        if (item.type === 'agent_message') {
          const text = typeof item.text === 'string' ? item.text : '';
          if (text.trim() !== '') {
            if (item.phase === 'commentary') {
              codexLastCommentary = text;
              writePartialActivity(text, true);
            } else {
              codexLastCommentary = '';
              if (currentActivity?.partialText) {
                writePartialActivity('', true);
              }
              recordAssistantTurn(text);
            }
          }
        } else if (item.type === 'error') {
          const msg = typeof item.message === 'string' ? item.message.trim() : '';
          if (typeof item.severity === 'string' && item.severity.trim().toLowerCase() === 'warning') {
            // Explicit Codex warnings (e.g. "Model metadata not found") are nonfatal:
            // keep them on the receipt without touching hadError/resultError.
            if (msg) nativeReceipt.warnings.push(`codex warning: ${msg}`);
          } else {
            hadError = true;
            if (msg) resultError = msg;
          }
        }
      } else if (event.type === 'turn.completed') {
        if (!hasAssistantTurn && codexLastCommentary.trim() !== '') {
          recordAssistantTurn(codexLastCommentary);
        }
        codexLastCommentary = '';
        if (currentActivity?.partialText) {
          writePartialActivity('', true);
        }
        const usage = event.usage && typeof event.usage === 'object' ? event.usage : null;
        if (usage && typeof usage.input_tokens === 'number' && usage.input_tokens > 0) {
          measuredInput = usage.input_tokens;
          lastTurnContextTokens = usage.input_tokens;
        }
        if (Number.isFinite(usage?.output_tokens)) lastOutputTokens = usage.output_tokens;
        if (Number.isFinite(usage?.cached_input_tokens)) cachedTokens = usage.cached_input_tokens;
      } else if (event.type === 'turn.failed' || event.type === 'error') {
        hadError = true;
        const msg =
          (typeof event.error?.message === 'string' && event.error.message.trim()) ||
          (typeof event.error === 'string' && event.error.trim()) ||
          (typeof event.message === 'string' && event.message.trim()) ||
          '';
        if (msg) resultError = msg;
      }
    };

    const flushStdout = () => {
      if (stdoutBuf.trim() !== '') {
        handleLine(stdoutBuf);
      }
      stdoutBuf = '';
      flushAgyResponse();
      if (!hasAssistantTurn && codexLastCommentary.trim() !== '') {
        recordAssistantTurn(codexLastCommentary);
        codexLastCommentary = '';
      }
    };

    child.stdout?.on?.('data', (chunk) => {
      stdoutBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        handleLine(line);
      }
    });

    child.stderr?.on?.('data', (chunk) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderrBuf = (stderrBuf + text).slice(-2000);
      if (workspace && !settled) {
        const lastLine = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => Boolean(l) && !(engine === 'codex' && /\b(?:codex_mcp_startup|rmcp::transport::worker)\b/.test(l)))
          .pop();
        const now = Date.now();
        if (lastLine && now - lastStderrActivityAt >= 500) {
          lastStderrActivityAt = now;
          const clipped = lastLine.length > 70 ? `${lastLine.slice(0, 67)}...` : lastLine;
          currentActivity = updateActivityState(currentActivity, {
            phase: 'waiting',
            activeStep: clipped,
            waiting: clipped,
            logGlyph: '!',
            logText: clipped,
          });
          writeActivity(workspace, id, currentActivity);
        }
      }
    });

    const finish = (code, signal, err = null) => {
      if (settled) return;
      settled = true;
      endStdin();
      flushStdout();
      active.delete(id);
      endTurnActivity(id);

      if (err) {
        if (!hasAssistantTurn) {
          const notFoundHint =
            err?.code === 'ENOENT' && engine === 'codex'
              ? 'Codex CLI not found. Install it on PATH, open Codex Desktop once (after an update it rewrites ~/.codex/config.toml with the new package path), or set RELIE_CODEX_BIN to codex.exe.'
              : '';
          const detail = [notFoundHint, stderrBuf.trim()].filter(Boolean).join('\n');
          const msg = detail ? `[error] ${err.message ?? err}\n${detail}` : `[error] ${err.message ?? err}`;
          appendTurn(id, 'assistant', msg, 'system');
        }
        setStatus(db, id, 'error');
        reject(err);
        drainNext(id);
        return;
      }

      const failed =
        !state.stopped &&
        (hadError ||
          (typeof code === 'number' && code !== 0) ||
          signal != null ||
          (!hasAssistantTurn && stderrBuf.trim() !== ''));

      const shouldRetryAgyBypass =
        (allowBypass === true || allowBypass === engine) &&
        engine === 'agy' &&
        failed &&
        !hasAssistantTurn &&
        !opts._agyBypassRetry &&
        !isBypassPermissionMode(permissionMode) &&
        /--mode auto is not available/i.test(`${stderrBuf}\n${resultError}`);
      if (shouldRetryAgyBypass) {
        abortedForRetry = true;
        runTurn(
          id,
          prompt,
          {
            ...opts,
            permissionMode: 'bypassPermissions',
            cliId: currentCliId,
            _agyBypassRetry: true,
            _skipUserTurn: true,
            _userTurnId: userTurnId,
            _deliveryState: delivery.state,
          },
          resolve,
          reject,
        );
        return;
      }

      if (failed && !hasAssistantTurn) {
        const why = [
          typeof code === 'number' && code !== 0 ? `exit code ${code}` : null,
          signal ? `signal ${signal}` : null,
          resultError || null,
          stderrBuf.trim() || null,
        ]
          .filter(Boolean)
          .join(': ');
        appendTurn(id, 'assistant', `[error] ${cmd} stopped unexpectedly${why ? ` (${why})` : ''}`, 'system');
      } else if (state.stopped && !hasAssistantTurn && !(queues.get(id)?.length > 0)) {
        const step = String(currentActivity?.activeStep || '').trim();
        const note = step
          ? `[stopped] Turn stopped before a final response (last step: ${step}).`
          : '[stopped] Turn stopped before a final response.';
        appendTurn(id, 'assistant', note, 'system');
      }

      const finalStatus = state.stopped
        ? 'idle'
        : failed
          ? 'error'
          : 'idle';

      if (engine === 'claude' && currentCliId && lastTurnContextTokens > 0) {
        lastContextBySession.set(id, {
          cliId: currentCliId,
          contextTokens: lastTurnContextTokens,
          updatedAt: Date.now(),
        });
      }

      setStatus(db, id, finalStatus);
      const nativeUsage =
        lastTurnContextTokens > 0 || lastOutputTokens > 0 || lastCostUsd !== null
          ? {
              inputTokens: measuredInput ?? lastTurnContextTokens,
              ...(cachedTokens == null ? {} : { cachedTokens }),
              outputTokens: lastOutputTokens,
              totalTokens: (measuredInput ?? lastTurnContextTokens) + lastOutputTokens,
              contextTokens: lastTurnContextTokens,
              costUsd: lastCostUsd,
            }
          : null;
      safeRecordTurnMetric({
        id,
        opts,
        engine,
        model,
        effort: nativeReceipt.effective.effort,
        outcome: state.stopped ? 'cancelled' : failed ? 'failed' : 'pending',
        durationMs: Date.now() - turnStartedAt,
        usage: nativeUsage,
        receipt: nativeReceipt,
        errorText: failed ? (resultError || stderrBuf.trim() || `exit code ${code ?? 1}`) : null,
      });
      if (state.stopped || failed) {
        const errText = failed ? (resultError || stderrBuf.trim() || `exit code ${code ?? 1}`) : null;
        if (failed && errText) safeRecordRateLimitCooldown({ opts, engine, errorText: errText });
        safeCheckpointOnInterrupt({
          id,
          opts,
          engine,
          model,
          reason: state.stopped ? 'stopped' : (errText && RATE_LIMIT_RE.test(errText) ? 'quota_exhausted' : 'error'),
          errorText: errText,
          contextTokens: lastTurnContextTokens,
        });
      }
      const resultPayload = {
        status: finalStatus,
        code: code ?? 0,
        signal: signal ?? null,
        cliId: currentCliId,
        stopped: state.stopped,
        backgroundAgents: 0,
        usage: nativeUsage,
        receipt: nativeReceipt,
        // The real failure reason (e.g. a provider usage limit), even when the agent already replied.
        ...(failed && !state.stopped
          ? { errorText: String(resultError || stderrBuf.trim() || `exit code ${code ?? 1}`).slice(0, 1000) }
          : {}),
      };
      if (!handoffSettled && delivery.hasHandler && !err && !spawnFailed && !state.stopped) {
        handoffPromise.finally(() => {
          resolve(resultPayload);
          drainNext(id);
        });
        return;
      }
      resolve(resultPayload);
      // stop() already clears any previously queued prompts, so anything left in
      // the queue here was enqueued after stop() (e.g. an immediate redirect).
      drainNext(id);
    };

    child.on?.('error', (err) => finish(null, null, err));
    child.on?.('close', (code, signal) => finish(code, signal));
    child.on?.('exit', (code, signal) => {
      // Wait for stdout/close if stdout is a readable stream that hasn't ended yet.
      if (!child.stdout || child.stdout.readableEnded || child.stdout.destroyed) {
        finish(code, signal);
      }
    });
  }

  function drainNext(id) {
    if (active.has(id)) return;
    const q = queues.get(id);
    if (!q || q.length === 0) return;
    const next = q.shift();
    if (q.length === 0) queues.delete(id);
    // A preceding write may have succeeded or failed while this message waited.
    try {
      const refreshed = next.opts.refreshQueuedTurn?.();
      const merged = consumeNextTurnOptions(id, refreshed ? { ...next.opts, ...refreshed } : next.opts);
      runTurn(id, next.prompt, merged, next.resolve, next.reject);
    } catch (err) {
      next.reject(err);
      queueMicrotask(() => drainNext(id));
    }
  }

  function send(id, prompt, opts = {}) {
    if (!id) return Promise.reject(new Error('Session id is required'));
    if (typeof prompt !== 'string' || prompt.trim() === '') {
      return Promise.reject(new Error('Prompt must be a non-empty string'));
    }

    if (active.has(id)) {
      if (opts.queue === false) {
        return Promise.reject(new Error(`Session ${id} is already running`));
      }
      return new Promise((resolve, reject) => {
        let q = queues.get(id);
        if (!q) {
          q = [];
          queues.set(id, q);
        }
        q.push({ prompt, opts, resolve, reject });
      });
    }

    const effectiveOpts = consumeNextTurnOptions(id, opts);
    return new Promise((resolve, reject) => {
      runTurn(id, prompt, effectiveOpts, resolve, reject);
    });
  }

  function stop(id) {
    const state = active.get(id);
    clearQueue(id, 'stopped');
    endTurnActivity(id);
    if (!state) {
      const entry = acpPool.get(id);
      const hadBg = Boolean(entry && !entry.closed && (entry.bgState || entry.tracker.count() > 0));
      if (entry) {
        entry.stopped = true;
        if (hadBg && entry.acpSessionId) {
          try {
            entry.acp.cancel({ sessionId: entry.acpSessionId });
          } catch {
            // Ignore cancel errors.
          }
        }
        evictAcpEntry(id, entry);
        if (hadBg) {
          const current = getSession(db, id);
          if (current && current.status !== 'closed') setStatus(db, id, 'idle');
        }
      }
      return hadBg;
    }
    state.stopped = true;
    try {
      state.cancel?.();
      state.child.kill?.('SIGTERM');
    } catch {
      // Ignore kill errors if the process already exited.
    }
    evictAcpEntry(id);
    return true;
  }

  /** Stops all active turns, clears queues, and closes all warm pooled ACP clients. */
  function shutdown() {
    for (const id of [...active.keys()]) {
      stop(id);
    }
    for (const id of [...queues.keys()]) {
      clearQueue(id, 'stopped');
    }
    for (const id of [...acpPool.keys()]) {
      evictAcpEntry(id);
    }
  }

  function acpBackgroundSessionIds() {
    const ids = [];
    for (const [id, entry] of acpPool) {
      if (!entry.closed && (entry.tracker.count() > 0 || entry.bgState != null)) {
        ids.push(id);
      }
    }
    return ids;
  }

  /** Number of active ACP background subagents for a session. */
  function backgroundAgents(id) {
    const entry = acpPool.get(id);
    if (!entry || entry.closed) return 0;
    return entry.tracker.count();
  }

  /** Number of those background items that are shell commands (not subagents). */
  function backgroundCommands(id) {
    const entry = acpPool.get(id);
    if (!entry || entry.closed) return 0;
    return entry.tracker.agents().filter((a) => a.kind === 'command').length;
  }

  /**
   * Cancels a session's tracked ACP background subagents (best effort) and clears the tracker,
   * without stopping the whole session. Background shell commands can only be untracked, not
   * cancelled (the ACP adapter owns their lifecycle).
   */
  function stopBackgroundAgents(id, { cancel = true } = {}) {
    const entry = acpPool.get(id);
    if (!entry || entry.closed) return { cancelled: 0, cleared: 0 };
    const agents = entry.tracker.agents();
    let cancelled = 0;
    if (cancel) {
      for (const agent of agents) {
        if (agent.kind === 'command') continue;
        if (!agent.id || agent.id === entry.acpSessionId) continue;
        try {
          entry.acp.cancel({ sessionId: agent.id });
          cancelled += 1;
        } catch {
          // Ignore cancel errors if the ACP client already closed.
        }
      }
    }
    const cleared = entry.tracker.clear();
    syncIdleAcpSidecar(id, entry);
    syncAcpTimers(id, entry);
    return { cancelled, cleared };
  }

  /** True while any turn, queue, or ACP background work is active in this process. */
  function busy() {
    return active.size > 0 || queues.size > 0 || acpBackgroundSessionIds().length > 0;
  }

  /** Ids of sessions with an active turn, queue, or ACP background work in this process. */
  function sessionIds() {
    return [...new Set([...active.keys(), ...queues.keys(), ...acpBackgroundSessionIds()])];
  }

  return {
    send,
    stop,
    shutdown,
    sessionIds,
    busy,
    backgroundAgents,
    backgroundCommands,
    stopBackgroundAgents,
    getQueue,
    removeQueueItem,
    setNextTurnOptions,
    getNextTurnOptions,
  };
}
