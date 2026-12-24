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
  let lastUsage = null;
  /** @type {Map<number|string, { resolve: Function, reject: Function }>} */
  const pending = new Map();

  const recordUsage = (raw) => {
    if (!raw || typeof raw !== 'object') return;
    const inputTokens = Number(raw.inputTokens ?? raw.input_tokens ?? raw.promptTokens ?? raw.prompt_tokens ?? 0);
    const outputTokens = Number(raw.outputTokens ?? raw.output_tokens ?? raw.completionTokens ?? raw.completion_tokens ?? 0);
    const cacheCreate = Number(raw.cacheCreationInputTokens ?? raw.cache_creation_input_tokens ?? 0);
    const cacheRead = Number(raw.cacheReadInputTokens ?? raw.cache_read_input_tokens ?? 0);
    const contextTokensRaw = raw.contextTokens ?? raw.context_tokens ?? raw.contextWindowUsed ?? raw.used;
    const totalTokensRaw = raw.totalTokens ?? raw.total_tokens;
    const costUsdRaw = raw.costUsd ?? raw.cost_usd ?? raw.totalCostUsd ?? raw.total_cost_usd;

    const hasInput = Number.isFinite(inputTokens) && inputTokens > 0;
    const hasOutput = Number.isFinite(outputTokens) && outputTokens > 0;
    const hasCache = (Number.isFinite(cacheCreate) && cacheCreate > 0) || (Number.isFinite(cacheRead) && cacheRead > 0);
    const hasCtx = typeof contextTokensRaw === 'number' && Number.isFinite(contextTokensRaw) && contextTokensRaw >= 0;
    const hasTotal = typeof totalTokensRaw === 'number' && Number.isFinite(totalTokensRaw) && totalTokensRaw >= 0;
    const hasCost = typeof costUsdRaw === 'number' && Number.isFinite(costUsdRaw) && costUsdRaw >= 0;

    if (!hasInput && !hasOutput && !hasCache && !hasCtx && !hasTotal && !hasCost) return;

    const prev = lastUsage || {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      contextTokens: 0,
      costUsd: null,
    };
    const nextInput = hasInput || hasCache ? inputTokens + (Number.isFinite(cacheCreate) ? cacheCreate : 0) + (Number.isFinite(cacheRead) ? cacheRead : 0) : prev.inputTokens;
    const nextOutput = hasOutput ? outputTokens : prev.outputTokens;
    const nextCtx = hasCtx ? contextTokensRaw : (hasInput || hasCache ? nextInput : prev.contextTokens);
    const nextTotal = hasTotal ? totalTokensRaw : nextInput + nextOutput;
    const nextCost = hasCost ? costUsdRaw : prev.costUsd;

    lastUsage = {
      ...(Number.isFinite(raw.size) && raw.size > 0 ? { contextCapacity: raw.size } : {}),
      ...(hasCache ? { cachedTokens: cacheRead } : {}),
      inputTokens: nextInput,
      outputTokens: nextOutput,
      totalTokens: nextTotal,
      contextTokens: nextCtx,
      costUsd: nextCost,
    };
  };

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

    if (msg.method === 'session/update') {
      const params = msg.params ?? {};
      const update = params.update;
      if (update?.usage) recordUsage(update.usage);
      else if (params.usage) recordUsage(params.usage);
      else if (update?.sessionUpdate === 'usage' || update?.sessionUpdate === 'usage_update') recordUsage(update);
      if (typeof onUpdate === 'function') onUpdate(params);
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
      }, writeChunk).then((res) => {
        if (res && typeof res === 'object') {
          if (res.usage) recordUsage(res.usage);
          else if (res.costUsd != null || res.totalCostUsd != null || res.cost_usd != null) recordUsage(res);
        }
        return res;
      });
    },
    getUsage() {
      return lastUsage ? { ...lastUsage } : null;
    },
    resetUsage({ keepContext = false } = {}) {
      if (keepContext && lastUsage) {
        lastUsage = {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          contextTokens: lastUsage.contextTokens ?? 0,
          costUsd: null,
        };
      } else {
        lastUsage = null;
      }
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
