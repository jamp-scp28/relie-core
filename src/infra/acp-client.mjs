import { spawn as nodeSpawn } from 'node:child_process';
import { cleanChildEnv } from '../app/windows.mjs';

/**
 * Minimal zero-dependency Agent Client Protocol (ACP) JSON-RPC 2.0 client over stdio.
 * Speaks newline-delimited JSON-RPC with ACP agents (`claude-agent-acp`, `agy acp`, `deepseek-acp.mjs`, etc.).
 */
export function createAcpClient({
  cmd = 'claude-agent-acp',
  args = [],
  cwd = null,
  env = process.env,
  spawn = nodeSpawn,
  onUpdate = null,
  onPermissionRequest = null,
  onStderr = null,
} = {}) {
  const spawnOpts = {
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: false,
    env: cleanChildEnv(env),
  };
  if (cwd) spawnOpts.cwd = cwd;

  const child = spawn(cmd, args, spawnOpts);
  let nextId = 1;
  let closed = false;
  let stdoutBuf = '';
  /** @type {Map<number|string, { resolve: Function, reject: Function }>} */
  const pending = new Map();

  const rejectAllPending = (err) => {
    for (const entry of pending.values()) {
      entry.reject(err);
    }
    pending.clear();
  };

  const writeMessage = (payload, writeChunk) => {
    if (closed) throw new Error('ACP client is closed');
    const chunk = `${JSON.stringify(payload)}\n`;
    if (writeChunk) writeChunk(child.stdin, chunk);
    else child.stdin?.write?.(chunk);
  };

  const request = (method, params = {}, writeChunk) =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error(`ACP client closed before ${method}`));
        return;
      }
      const id = nextId++;
      pending.set(id, { resolve, reject });
      try {
        writeMessage({ jsonrpc: '2.0', id, method, params }, writeChunk);
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
    });

  const notify = (method, params = {}) => {
    if (closed) return;
    writeMessage({ jsonrpc: '2.0', method, params });
  };

  const handleIncomingRequest = async (msg) => {
    const { id, method, params } = msg;
    if (method === 'session/request_permission' || method === 'request_permission') {
      let outcome = { outcome: 'cancelled' };
      if (typeof onPermissionRequest === 'function') {
        try {
          const decision = await onPermissionRequest(params ?? {});
          if (decision === true || decision?.allow === true || decision?.behavior === 'allow') {
            const optionId =
              decision?.optionId ??
              params?.options?.find((o) => o?.kind === 'allow_once' || o?.kind === 'allow_always')?.optionId ??
              params?.options?.[0]?.optionId ??
              'allow';
            outcome = { outcome: 'selected', optionId };
          }
        } catch {
          outcome = { outcome: 'cancelled' };
        }
      }
      if (!closed) {
        writeMessage({ jsonrpc: '2.0', id, result: { outcome } });
      }
      return;
    }

    if (!closed) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not implemented: ${method}` },
      });
    }
  };

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.method !== undefined) {
      void handleIncomingRequest(msg);
      return;
    }

    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || `ACP error (${msg.error.code})`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.method === 'session/update' && typeof onUpdate === 'function') {
      onUpdate(msg.params ?? {});
    }
  };

  child.stdout?.on?.('data', (chunk) => {
    stdoutBuf += String(chunk);
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      handleLine(line);
    }
  });

  child.stderr?.on?.('data', (chunk) => {
    if (typeof onStderr === 'function') onStderr(String(chunk));
  });

  const exitPromise = new Promise((resolveExit) => {
    child.on('error', (err) => {
      closed = true;
      rejectAllPending(err);
      resolveExit({ code: 1, error: err });
    });
    child.on('close', (code) => {
      closed = true;
      if (stdoutBuf.trim()) {
        handleLine(stdoutBuf);
        stdoutBuf = '';
      }
      if (pending.size > 0) {
        rejectAllPending(new Error(`ACP process exited with code ${code}`));
      }
      resolveExit({ code: code ?? 0, error: null });
    });
  });

  const buildSessionMeta = ({ dirs = [], chrome = false, settings = null } = {}) => {
    const meta = {};
    if (Array.isArray(dirs) && dirs.length > 0) meta.dirs = dirs;
    const extraArgs = {};
    // The adapter only reads claudeCode.options; a null extraArgs value is a bare `--chrome`.
    if (chrome) extraArgs.chrome = null;
    if (typeof settings === 'string' && settings.length > 0) extraArgs.settings = settings;
    if (Object.keys(extraArgs).length > 0) {
      meta.claudeCode = { options: { extraArgs } };
    }
    return meta;
  };

  return {
    child,
    exitPromise,
    initialize(clientCapabilities = { subagents: {}, _meta: { terminal_output: true } }) {
      return request('initialize', {
        protocolVersion: 1,
        clientCapabilities,
        clientInfo: { name: 'relie-core', version: '0.1.0' },
      });
    },
    newSession({ cwd: sessionCwd = cwd, mcpServers = [], dirs = [], chrome = false, settings = null } = {}) {
      const meta = buildSessionMeta({ dirs, chrome, settings });
      return request('session/new', {
        ...(sessionCwd ? { cwd: sessionCwd } : {}),
        mcpServers,
        ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
      });
    },
    loadSession({ sessionId, cwd: sessionCwd = cwd, mcpServers = [], chrome = false, settings = null }) {
      const meta = buildSessionMeta({ chrome, settings });
      return request('session/load', {
        sessionId,
        ...(sessionCwd ? { cwd: sessionCwd } : {}),
        mcpServers,
        ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
      });
    },
    setConfigOption({ sessionId, configId, value }) {
      return request('session/set_config_option', { sessionId, configId, value });
    },
    prompt({ sessionId, prompt: text, writeChunk }) {
      return request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: String(text ?? '') }],
      }, writeChunk);
    },
    cancel({ sessionId }) {
      notify('session/cancel', { sessionId });
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        child.stdin?.end?.();
      } catch {
        // Ignore stdin close errors.
      }
      try {
        child.kill?.();
      } catch {
        // Ignore kill errors.
      }
    },
  };
}
