/**
 * Bounded, nonbillable readiness probes for local coding-agent CLIs
 * (`claude`, `codex`, `agy`).
 *
 * Resolves executables via `buildRunnerCommand` (`src/infra/runner.mjs`) and
 * `resolveCodexBin` (`src/infra/codex-config.mjs`), executes non-shell probes
 * with strict timeouts and output caps, classifies results into
 * `ready | missing | login-required | unknown`, and redacts sensitive output.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { cleanChildEnv } from '../app/windows.mjs';
import { normalizeEngineId } from '../domain/engines.mjs';
import { resolveCodexBin } from './codex-config.mjs';
import { buildRunnerCommand } from './runner.mjs';

export const AGENT_READINESS_STATUSES = Object.freeze([
  'ready',
  'missing',
  'login-required',
  'unknown',
]);

export const DEFAULT_READINESS_AGENTS = Object.freeze(['claude', 'codex', 'agy']);
export const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024;
const DEFAULT_MAX_REDACTED_CHARS = 2_000;

const AGENT_LABELS = Object.freeze({
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity (agy)',
});

const PROBE_SPECS = Object.freeze({
  claude: Object.freeze(['auth', 'status', '--json']),
  codex: Object.freeze(['login', 'status']),
  agy: Object.freeze(['login', '--status']),
});

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SK_ANT_RE = /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g;
const SK_RE = /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}\b/g;
const GH_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g;
const GOOGLE_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}\b/g;
const MISC_TOKEN_RE = /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;
const AUTH_HEADER_RE = /(\b(?:Authorization|Proxy-Authorization)\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s"',;]+/gi;
const BEARER_RE = /(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/g;
const URL_SECRET_PARAM_RE = /([?&](?:token|access_token|refresh_token|id_token|api_key|apikey|key|secret|password|auth|code|t)=)([^&\s"'<>]+)/gi;
const JSON_SENSITIVE_KEY_RE =
  /("(?:email|orgId|orgName|storedLoginOrganizationUuid|organizationId|accountId|userId|projectsDirectory|configDirectory|apiKey|api_key|accessToken|access_token|refreshToken|refresh_token|idToken|id_token|token|secret|password|sessionKey|session_key|cookie|authorization)"\s*:\s*)"(?:\\.|[^"\\])*"/gi;
const ENV_SECRET_RE =
  /(\b(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|DEEPSEEK_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|GEMINI_API_KEY|GOOGLE_API_KEY|AZURE_DEVOPS_EXT_PAT|GH_TOKEN|GITHUB_TOKEN|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|SECRET|PASSWORD)\s*[:=]\s*["']?)([^\s"',;\]}]+)/gi;

const LOGIN_REQUIRED_RE =
  /\b(?:not logged in|not signed in|logged out|signed out|login required|authentication required|not authenticated|unauthenticated|please log ?in|please sign ?in|please authenticate|sign in required|no active session|auth(?:entication)? failed|no credentials|missing credentials|invalid api key|missing api key|unauthorized|run [`']?(?:claude(?: auth)? login|codex login|agy login)[`']?|token expired|session expired)\b/i;

const NEGATIVE_STATUS_ZERO_RE =
  /\b(?:not logged in|not signed in|logged out|signed out|not authenticated|unauthenticated|login required)\b/i;

const AGY_USAGE_OR_CRASH_RE =
  /\b(?:unknown flag|flag provided but not defined|unknown command|unrecognized|usage:|panic:|fatal error|segmentation fault|eacces|eperm)\b/i;

/**
 * Strips ANSI sequences, redacts credentials/tokens/emails/sensitive JSON fields,
 * and bounds output length for safe display in UI and logs.
 */
export function redactProbeOutput(text, { maxLength = DEFAULT_MAX_REDACTED_CHARS } = {}) {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = text
    .replace(ANSI_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(JSON_SENSITIVE_KEY_RE, '$1"[REDACTED]"')
    .replace(AUTH_HEADER_RE, '$1[REDACTED]')
    .replace(BEARER_RE, '$1[REDACTED]')
    .replace(URL_SECRET_PARAM_RE, '$1[REDACTED]')
    .replace(ENV_SECRET_RE, '$1[REDACTED]')
    .replace(SK_ANT_RE, '[REDACTED]')
    .replace(SK_RE, '[REDACTED]')
    .replace(GH_TOKEN_RE, '[REDACTED]')
    .replace(GOOGLE_KEY_RE, '[REDACTED]')
    .replace(MISC_TOKEN_RE, '[REDACTED]')
    .replace(JWT_RE, '[REDACTED]')
    .replace(EMAIL_RE, '[REDACTED]')
    .trim();

  if (typeof maxLength === 'number' && maxLength > 0 && out.length > maxLength) {
    out = `${out.slice(0, Math.max(0, maxLength - 3))}...`;
  }
  return out;
}

/**
 * Resolves the executable path/command for an agent using `buildRunnerCommand`
 * and `resolveCodexBin` without spawning a lookup shell.
 */
export function resolveAgentCommand(engine, { env = process.env, codexOptions = null } = {}) {
  const normalized = normalizeEngineId(engine);
  if (!normalized || !PROBE_SPECS[normalized]) {
    throw new Error(`Unsupported readiness agent: ${String(engine)}`);
  }

  const fromRunner = buildRunnerCommand(normalized, { env, prompt: '' }).cmd;
  if (normalized === 'codex') {
    return codexOptions ? resolveCodexBin(env, codexOptions) : resolveCodexBin(env);
  }
  if (normalized === 'claude') {
    const explicit = typeof env?.RELIE_CLAUDE_BIN === 'string' ? env.RELIE_CLAUDE_BIN.trim() : '';
    return explicit || fromRunner;
  }
  return fromRunner;
}

function tryParseJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function buildActionableMessages(engine, status, { cmd, probeArgs, timeoutMs, exitCode, spawnError }) {
  const label = AGENT_LABELS[engine] || engine;
  if (status === 'ready') {
    return {
      summary: `${label} is installed and authenticated.`,
      action: null,
    };
  }
  if (status === 'missing') {
    if (engine === 'claude') {
      return {
        summary: `Claude Code CLI (${cmd}) was not found.`,
        action: 'Install Claude Code and ensure `claude` is on PATH (or set RELIE_CLAUDE_BIN).',
      };
    }
    if (engine === 'codex') {
      return {
        summary: `Codex CLI (${cmd}) was not found.`,
        action: 'Install Codex CLI on PATH, open Codex Desktop once, or set RELIE_CODEX_BIN / CODEX_CLI_PATH.',
      };
    }
    return {
      summary: `Antigravity CLI (${cmd}) was not found.`,
      action: 'Install Antigravity CLI and ensure `agy` is on PATH (or set RELIE_AGY_BIN).',
    };
  }
  if (status === 'login-required') {
    if (engine === 'claude') {
      return {
        summary: 'Claude Code is installed but not authenticated.',
        action: 'Run `claude auth login` (or configure ANTHROPIC_API_KEY) and retry.',
      };
    }
    if (engine === 'codex') {
      return {
        summary: 'Codex CLI is installed but not authenticated.',
        action: 'Run `codex login` (or sign in via Codex Desktop) and retry.',
      };
    }
    return {
      summary: 'Antigravity CLI is installed but not authenticated.',
      action: 'Run `agy login` and retry.',
    };
  }
  if (spawnError) {
    const codeText = spawnError.code ? ` (${spawnError.code})` : '';
    return {
      summary: `${label} could not be started${codeText}.`,
      action: `Verify permissions or security policy for \`${cmd}\`, then retry or continue without it.`,
    };
  }
  if (timeoutMs) {
    return {
      summary: `${label} readiness check timed out after ${timeoutMs}ms.`,
      action: `Ensure \`${cmd}\` is not blocked or waiting for input, then retry or continue without it.`,
    };
  }
  const codePart = typeof exitCode === 'number' ? ` (exit code ${exitCode})` : '';
  return {
    summary: `${label} returned an inconclusive status${codePart}.`,
    action: `Run \`${cmd} ${probeArgs.join(' ')}\` manually to inspect its status, or continue without it.`,
  };
}

/**
 * Classifies a completed (or errored/timed-out) probe result into
 * `ready | missing | login-required | unknown` with redacted output and
 * actionable guidance.
 */
export function classifyProbeResult(
  engine,
  { stdout = '', stderr = '', exitCode = null, signal = null, timedOut = false, spawnError = null } = {},
  { cmd = engine, probeArgs = PROBE_SPECS[engine] || [], timeoutMs = DEFAULT_PROBE_TIMEOUT_MS } = {},
) {
  const combinedRaw = [stdout, stderr].filter((part) => typeof part === 'string' && part.trim() !== '').join('\n');
  const output = redactProbeOutput(combinedRaw);
  const cleanText = redactProbeOutput(combinedRaw, { maxLength: 0 });

  let status = 'unknown';

  if (spawnError) {
    if (spawnError.code === 'ENOENT' || spawnError.code === 'ENOTDIR') {
      status = 'missing';
    } else {
      status = 'unknown';
    }
  } else if (timedOut) {
    status = 'unknown';
  } else if (engine === 'claude') {
    const parsed = tryParseJson(stdout) || tryParseJson(combinedRaw);
    if (parsed && typeof parsed.loggedIn === 'boolean') {
      status = parsed.loggedIn ? 'ready' : 'login-required';
    } else if (exitCode === 0 && signal == null) {
      status = NEGATIVE_STATUS_ZERO_RE.test(cleanText) ? 'login-required' : 'ready';
    } else if (LOGIN_REQUIRED_RE.test(cleanText)) {
      status = 'login-required';
    }
  } else if (engine === 'codex') {
    if (exitCode === 0 && signal == null) {
      status = NEGATIVE_STATUS_ZERO_RE.test(cleanText) ? 'login-required' : 'ready';
    } else if (LOGIN_REQUIRED_RE.test(cleanText)) {
      status = 'login-required';
    }
  } else if (engine === 'agy') {
    if (exitCode === 0 && signal == null) {
      status = NEGATIVE_STATUS_ZERO_RE.test(cleanText) ? 'login-required' : 'ready';
    } else if (exitCode === 1 && signal == null) {
      if (AGY_USAGE_OR_CRASH_RE.test(cleanText)) {
        status = 'unknown';
      } else if (cleanText === '' || LOGIN_REQUIRED_RE.test(cleanText)) {
        status = 'login-required';
      } else {
        status = 'unknown';
      }
    } else if (LOGIN_REQUIRED_RE.test(cleanText)) {
      status = 'login-required';
    }
  }

  const messages = buildActionableMessages(engine, status, {
    cmd,
    probeArgs,
    timeoutMs: timedOut ? timeoutMs : 0,
    exitCode,
    spawnError,
  });

  return {
    status,
    ready: status === 'ready',
    summary: messages.summary,
    action: messages.action,
    output,
  };
}

function appendBounded(state, field, chunk, maxBytes) {
  const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  if (!str) return;
  const current = state[field];
  if (current.length >= maxBytes) {
    state.truncated = true;
    return;
  }
  const remaining = maxBytes - current.length;
  if (str.length > remaining) {
    state[field] = current + str.slice(0, remaining);
    state.truncated = true;
  } else {
    state[field] = current + str;
  }
}

function runBoundedProbe(
  cmd,
  args,
  { env, cwd, timeoutMs, maxOutputBytes, spawn = nodeSpawn },
) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const buffers = { stdout: '', stderr: '', truncated: false };
    let settled = false;
    let timedOut = false;
    let mainTimer = null;
    let killGraceTimer = null;
    let child = null;

    const finish = ({ exitCode = null, signal = null, spawnError = null } = {}) => {
      if (settled) return;
      settled = true;
      if (mainTimer) clearTimeout(mainTimer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      try { child?.stdout?.destroy?.(); } catch {}
      try { child?.stderr?.destroy?.(); } catch {}
      resolve({
        stdout: buffers.stdout,
        stderr: buffers.stderr,
        truncated: buffers.truncated,
        exitCode,
        signal,
        timedOut,
        spawnError,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    };

    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: false,
      });
      if (!child) {
        finish({ spawnError: new Error('spawn returned no child process') });
        return;
      }
    } catch (err) {
      finish({ spawnError: err });
      return;
    }

    mainTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try {
        child.kill?.('SIGTERM');
      } catch {
        // Ignore kill failures on already-exited processes.
      }
      const graceMs = Math.min(200, Math.max(25, Math.floor(timeoutMs / 4)));
      killGraceTimer = setTimeout(() => {
        if (settled) return;
        try {
          child.kill?.('SIGKILL');
        } catch {
          // Ignore kill failures.
        }
        finish({ signal: 'SIGKILL' });
      }, graceMs);
      killGraceTimer.unref?.();
    }, timeoutMs);
    mainTimer.unref?.();

    child.stdout?.on?.('data', (chunk) => appendBounded(buffers, 'stdout', chunk, maxOutputBytes));
    child.stderr?.on?.('data', (chunk) => appendBounded(buffers, 'stderr', chunk, maxOutputBytes));
    child.on?.('error', (err) => finish({ spawnError: err }));
    child.on?.('close', (code, signal) => finish({ exitCode: code, signal: signal ?? null }));
  });
}

function buildProbeEnv(engine, baseEnv) {
  const childEnv = cleanChildEnv(baseEnv);
  if (engine === 'agy') {
    childEnv.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  }
  return childEnv;
}

/**
 * Probes a single agent (`claude`, `codex`, or `agy`) with a bounded, nonbillable
 * check and returns a redacted readiness report.
 */
export async function probeAgent(
  engine,
  {
    env = process.env,
    cwd = process.cwd(),
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    spawn = nodeSpawn,
    codexOptions = null,
  } = {},
) {
  const normalized = normalizeEngineId(engine);
  const probeArgs = PROBE_SPECS[normalized];
  if (!normalized || !probeArgs) {
    return {
      engine: normalized || String(engine ?? ''),
      label: String(engine ?? ''),
      status: 'unknown',
      ready: false,
      command: '',
      probeArgs: [],
      exitCode: null,
      signal: null,
      timedOut: false,
      truncated: false,
      durationMs: 0,
      summary: `Unsupported agent "${String(engine ?? '')}".`,
      action: 'Choose claude, codex, or agy.',
      output: '',
    };
  }

  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : DEFAULT_PROBE_TIMEOUT_MS;
  const effectiveMaxBytes =
    typeof maxOutputBytes === 'number' && Number.isFinite(maxOutputBytes) && maxOutputBytes > 0
      ? Math.floor(maxOutputBytes)
      : DEFAULT_MAX_OUTPUT_BYTES;

  const cmd = resolveAgentCommand(normalized, { env, codexOptions });
  const childEnv = buildProbeEnv(normalized, env);
  const probe = await runBoundedProbe(cmd, [...probeArgs], {
    env: childEnv,
    cwd,
    timeoutMs: effectiveTimeoutMs,
    maxOutputBytes: effectiveMaxBytes,
    spawn,
  });

  const classified = classifyProbeResult(normalized, probe, {
    cmd,
    probeArgs: [...probeArgs],
    timeoutMs: effectiveTimeoutMs,
  });

  return {
    engine: normalized,
    label: AGENT_LABELS[normalized],
    status: classified.status,
    ready: classified.ready,
    command: cmd,
    probeArgs: [...probeArgs],
    exitCode: probe.exitCode,
    signal: probe.signal,
    timedOut: probe.timedOut,
    truncated: probe.truncated,
    durationMs: probe.durationMs,
    summary: classified.summary,
    action: classified.action,
    output: classified.output,
  };
}

/**
 * Checks readiness of local CLI agents (`claude`, `codex`, `agy` by default)
 * using bounded, nonbillable probes and redacted output.
 */
export async function checkAgentReadiness({
  agents = DEFAULT_READINESS_AGENTS,
  env = process.env,
  cwd = process.cwd(),
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  spawn = nodeSpawn,
  codexOptions = null,
  parallel = true,
} = {}) {
  const requested = Array.isArray(agents) && agents.length > 0 ? agents : DEFAULT_READINESS_AGENTS;
  const uniqueEngines = [];
  const seen = new Set();
  for (const raw of requested) {
    const id = normalizeEngineId(raw) || String(raw ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueEngines.push(id);
  }

  const probeOpts = { env, cwd, timeoutMs, maxOutputBytes, spawn, codexOptions };
  const list = parallel
    ? await Promise.all(uniqueEngines.map((engine) => probeAgent(engine, probeOpts)))
    : await (async () => {
        const results = [];
        for (const engine of uniqueEngines) {
          results.push(await probeAgent(engine, probeOpts));
        }
        return results;
      })();

  const agentsMap = {};
  const readyAgents = [];
  for (const item of list) {
    agentsMap[item.engine] = item;
    if (item.ready) readyAgents.push(item.engine);
  }

  return {
    checkedAt: new Date().toISOString(),
    anyReady: readyAgents.length > 0,
    readyAgents,
    agents: agentsMap,
    list,
  };
}
