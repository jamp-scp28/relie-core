/**
 * Pure-Node probe for the Codex Computer Use desk stack.
 *
 * Reads `$CODEX_HOME/config.toml` (reusing `resolveCodexHome` from
 * `codex-config.mjs`) to inspect the `computer-use@openai-bundled` plugin and
 * `[mcp_servers.node_repl]` configuration, and checks reachability of
 * `SKY_CUA_NATIVE_PIPE_DIRECTORY` via `net.connect` without spawning processes.
 *
 * Never returns unrelated environment variables or credentials from config.toml.
 */
import {
  existsSync as fsExistsSync,
  readFileSync as fsReadFileSync,
} from 'node:fs';
import { connect as netConnect } from 'node:net';
import { homedir as osHomedir } from 'node:os';
import { join } from 'node:path';
import { resolveCodexHome } from './codex-config.mjs';

export const COMPUTER_USE_PLUGIN_NAME = 'computer-use@openai-bundled';
export const DEFAULT_PIPE_TIMEOUT_MS = 500;

const SECTION_HEADER_RE = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/;
const ARRAY_TABLE_HEADER_RE = /^\s*\[\[.+?\]\]\s*(?:#.*)?$/;

/**
 * Strips an inline `# ...` comment outside single- or double-quoted strings.
 */
function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Splits a TOML dotted section path (e.g. `plugins."computer-use@openai-bundled"`)
 * into unquoted segment names.
 */
function parseSectionPath(headerBody) {
  const parts = [];
  let i = 0;
  const len = headerBody.length;
  while (i < len) {
    while (i < len && /\s/.test(headerBody[i])) i += 1;
    if (i >= len) break;
    let part = '';
    if (headerBody[i] === '"') {
      i += 1;
      while (i < len && headerBody[i] !== '"') {
        if (headerBody[i] === '\\' && i + 1 < len) {
          part += headerBody[i + 1];
          i += 2;
        } else {
          part += headerBody[i];
          i += 1;
        }
      }
      if (i < len && headerBody[i] === '"') i += 1;
    } else if (headerBody[i] === "'") {
      i += 1;
      while (i < len && headerBody[i] !== "'") {
        part += headerBody[i];
        i += 1;
      }
      if (i < len && headerBody[i] === "'") i += 1;
    } else {
      const start = i;
      while (i < len && headerBody[i] !== '.' && !/\s/.test(headerBody[i])) i += 1;
      part = headerBody.slice(start, i);
    }
    if (part.length > 0) parts.push(part);
    while (i < len && /\s/.test(headerBody[i])) i += 1;
    if (i < len && headerBody[i] === '.') i += 1;
  }
  return parts;
}

/**
 * Splits a TOML `key = value` line at the first `=` outside quotes.
 */
function splitKeyValue(line) {
  const cleaned = stripTomlComment(line).trim();
  if (!cleaned) return null;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '=') {
      const key = cleaned.slice(0, i).trim();
      const rawValue = cleaned.slice(i + 1).trim();
      if (!key) return null;
      return { key: unquoteTomlKey(key), rawValue };
    }
  }
  return null;
}

function unquoteTomlKey(key) {
  if (key.length >= 2 && key[0] === "'" && key[key.length - 1] === "'") {
    return key.slice(1, -1);
  }
  if (key.length >= 2 && key[0] === '"' && key[key.length - 1] === '"') {
    return decodeBasicString(key.slice(1, -1));
  }
  return key;
}

function decodeBasicString(inner) {
  let out = '';
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1];
      i += 1;
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else if (next === '\\') out += '\\';
      else if (next === '"') out += '"';
      else out += next;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseTomlScalar(rawValue) {
  if (rawValue === 'true') return true;
  if (rawValue === 'false') return false;
  if (rawValue.length >= 2 && rawValue[0] === "'" && rawValue[rawValue.length - 1] === "'") {
    return rawValue.slice(1, -1);
  }
  if (rawValue.length >= 2 && rawValue[0] === '"' && rawValue[rawValue.length - 1] === '"') {
    return decodeBasicString(rawValue.slice(1, -1));
  }
  if (/^-?\d+$/.test(rawValue)) return Number(rawValue);
  return rawValue;
}

/**
 * Parses only the desk-relevant sections from Codex's `config.toml`:
 *  - `[plugins."computer-use@openai-bundled"]`
 *  - `[mcp_servers.node_repl]`
 *  - `[mcp_servers.node_repl.env]`
 */
export function parseCodexDeskConfig(raw) {
  const plugin = {
    name: COMPUTER_USE_PLUGIN_NAME,
    present: false,
    enabled: false,
  };
  const nodeRepl = {
    present: false,
    command: null,
    skyNativePipe: false,
    pipeDirectory: null,
  };

  if (typeof raw !== 'string' || raw.length === 0) {
    return { plugin, nodeRepl };
  }

  let section = null;
  const lines = raw.split(/\r?\n/);

  for (const line of lines) {
    if (ARRAY_TABLE_HEADER_RE.test(line)) {
      section = null;
      continue;
    }
    const headerMatch = line.match(SECTION_HEADER_RE);
    if (headerMatch) {
      const parts = parseSectionPath(headerMatch[1]);
      if (parts.length === 2 && parts[0] === 'plugins' && parts[1] === COMPUTER_USE_PLUGIN_NAME) {
        section = 'plugin';
        plugin.present = true;
      } else if (parts.length === 2 && parts[0] === 'mcp_servers' && parts[1] === 'node_repl') {
        section = 'node_repl';
        nodeRepl.present = true;
      } else if (
        parts.length === 3 &&
        parts[0] === 'mcp_servers' &&
        parts[1] === 'node_repl' &&
        parts[2] === 'env'
      ) {
        section = 'node_repl_env';
        nodeRepl.present = true;
      } else {
        section = null;
      }
      continue;
    }

    if (!section) continue;
    const kv = splitKeyValue(line);
    if (!kv) continue;
    const value = parseTomlScalar(kv.rawValue);

    if (section === 'plugin' && kv.key === 'enabled') {
      plugin.enabled = value === true;
    } else if (section === 'node_repl' && kv.key === 'command') {
      nodeRepl.command = typeof value === 'string' && value.trim() ? value.trim() : null;
    } else if (section === 'node_repl_env') {
      if (kv.key === 'SKY_CUA_NATIVE_PIPE') {
        nodeRepl.skyNativePipe = value === true || value === '1' || value === 'true';
      } else if (kv.key === 'SKY_CUA_NATIVE_PIPE_DIRECTORY') {
        nodeRepl.pipeDirectory = typeof value === 'string' && value.trim() ? value.trim() : null;
      }
    }
  }

  return { plugin, nodeRepl };
}

/**
 * Checks whether a named pipe / Unix socket path accepts a connection using
 * `net.connect` with a bounded timeout and clean socket/timer teardown.
 */
export function checkPipe(
  pipePath,
  { connect = netConnect, timeoutMs = DEFAULT_PIPE_TIMEOUT_MS } = {},
) {
  const cleanPath = typeof pipePath === 'string' ? pipePath.trim() : '';
  if (!cleanPath) {
    return Promise.resolve({
      path: null,
      reachable: false,
      status: 'missing',
      error: null,
    });
  }

  const boundedTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : DEFAULT_PIPE_TIMEOUT_MS;

  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (socket) {
        socket.removeListener?.('connect', onConnect);
        socket.removeListener?.('error', onError);
        try {
          socket.destroy?.();
        } catch {
          // Ignore close/destroy errors during probe cleanup.
        }
      }
      resolve(result);
    };

    const onConnect = () => {
      finish({
        path: cleanPath,
        reachable: true,
        status: 'reachable',
        error: null,
      });
    };

    const onError = (err) => {
      finish({
        path: cleanPath,
        reachable: false,
        status: 'unreachable',
        error: err?.code || err?.message || String(err),
      });
    };

    timer = setTimeout(() => {
      finish({
        path: cleanPath,
        reachable: false,
        status: 'timeout',
        error: 'ETIMEDOUT',
      });
    }, boundedTimeout);

    try {
      socket = connect(cleanPath);
      if (!socket || typeof socket.once !== 'function') {
        finish({
          path: cleanPath,
          reachable: false,
          status: 'unreachable',
          error: 'INVALID_SOCKET',
        });
        return;
      }
      socket.once('connect', onConnect);
      socket.once('error', onError);
    } catch (err) {
      finish({
        path: cleanPath,
        reachable: false,
        status: 'unreachable',
        error: err?.code || err?.message || String(err),
      });
    }
  });
}

function deriveCodexEngineStatus({ configFound, plugin, nodeRepl, pipe }) {
  const configured = Boolean(configFound && plugin.enabled && nodeRepl.present);
  let reason = 'ready';
  if (!configFound) reason = 'config_missing';
  else if (!plugin.enabled) reason = 'plugin_disabled';
  else if (!nodeRepl.present) reason = 'node_repl_missing';
  else if (!pipe.path) reason = 'pipe_missing';
  else if (pipe.status === 'timeout') reason = 'pipe_timeout';
  else if (!pipe.reachable) reason = 'pipe_unreachable';

  return {
    configured,
    available: reason === 'ready',
    reason,
  };
}

/**
 * Probes the local Codex Computer Use desk stack without spawning processes.
 */
export async function probeDesk({
  codexHome,
  env = process.env,
  homeDir = osHomedir(),
  existsSync = fsExistsSync,
  readFileSync = fsReadFileSync,
  connect = netConnect,
  pipeTimeoutMs = DEFAULT_PIPE_TIMEOUT_MS,
} = {}) {
  const resolvedHome =
    typeof codexHome === 'string' && codexHome.trim()
      ? codexHome.trim()
      : resolveCodexHome({ env, homeDir });
  const configPath = resolvedHome ? join(resolvedHome, 'config.toml') : null;
  const configFound = Boolean(configPath && existsSync(configPath));

  let raw = '';
  let configError = null;
  if (configFound) {
    try {
      raw = readFileSync(configPath, 'utf8');
    } catch (err) {
      configError = err?.code || err?.message || String(err);
    }
  }

  const { plugin, nodeRepl } = parseCodexDeskConfig(raw);
  const pipe = await checkPipe(nodeRepl.pipeDirectory, { connect, timeoutMs: pipeTimeoutMs });
  const codex = deriveCodexEngineStatus({
    configFound: configFound && !configError,
    plugin,
    nodeRepl,
    pipe,
  });

  const result = {
    codexHome: resolvedHome || null,
    configPath,
    configFound: Boolean(configFound && !configError),
    plugin,
    nodeRepl,
    pipe,
    engine: { codex },
    ready: codex.available,
    checkedAt: new Date().toISOString(),
  };
  if (configError) {
    result.configError = configError;
  }
  return result;
}
