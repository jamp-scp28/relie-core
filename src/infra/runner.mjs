import { spawn as nodeSpawn } from 'node:child_process';
import { cleanChildEnv } from '../app/windows.mjs';
import { clearActivity, parseActivityEvent, writeActivity } from './activity.mjs';
import { addTurn, getSession, setCliId, setStatus } from './db/sessions.mjs';

/**
 * Builds the `claude` CLI argument list for a headless streaming turn.
 */
export function buildClaudeArgs({ prompt, cliId = null, model = null, dirs = [], permissionMode = null }) {
  const mode = typeof permissionMode === 'string' && permissionMode.length > 0 ? permissionMode : 'acceptEdits';
  const args = ['-p', String(prompt), '--output-format', 'stream-json', '--verbose', '--permission-mode', mode];
  if (typeof cliId === 'string' && cliId.length > 0) {
    args.push('--resume', cliId);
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

function mapAgyMode(permissionMode) {
  if (permissionMode === 'plan') return 'plan';
  if (permissionMode === 'auto' || permissionMode === 'bypassPermissions') return 'auto';
  return 'accept-edits';
}

/**
 * Builds the `agy` CLI argument list for a headless streaming turn.
 */
export function buildAgyArgs({ prompt, cliId = null, model = null, dirs = [], permissionMode = null }) {
  const args = ['-p', String(prompt), '--output-format', 'stream-json', '--mode', mapAgyMode(permissionMode)];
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

export function buildRunnerCommand(engine, opts) {
  if (engine === 'agy') {
    return { cmd: 'agy', args: buildAgyArgs(opts) };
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
 * Creates a zero-dependency headless `claude` process runner backed by `relie.db`.
 * Supports `send`, `stop`, `getQueue`, and `removeQueueItem` per session.
 */
export function createRunner({ db, workspace = null, spawn = nodeSpawn, env = process.env } = {}) {
  /** @type {Map<string, { child: any, stopped: boolean }>} */
  const active = new Map();
  /** @type {Map<string, Array<{ prompt: string, opts: object, resolve: Function, reject: Function }>>} */
  const queues = new Map();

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

  function runTurn(id, prompt, opts, resolve, reject) {
    const session = getSession(db, id);
    if (!session) {
      reject(new Error(`Session not found: ${id}`));
      return;
    }

    const cliId = opts.cliId !== undefined ? opts.cliId : session.cliId;
    const model = opts.model !== undefined ? opts.model : getSessionModel(db, id);
    const dirs = opts.dirs !== undefined ? opts.dirs : session.dirs;
    const permissionMode = opts.permissionMode !== undefined ? opts.permissionMode : session.permissionMode;
    const effectivePrompt = typeof opts.note === 'string' && opts.note.length > 0 ? `${prompt}${opts.note}` : prompt;
    const engine = session.engine || 'claude';
    const { cmd, args } = buildRunnerCommand(engine, { prompt: effectivePrompt, cliId, model, dirs, permissionMode });

    setStatus(db, id, 'running');
    addTurn(db, { session: id, role: 'user', text: prompt });

    const childEnv = cleanChildEnv(env);
    if (engine === 'agy') {
      childEnv.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    }
    const spawnOpts = {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: false,
      env: childEnv,
    };
    if (workspace) {
      spawnOpts.cwd = workspace;
    }

    let child;
    try {
      child = spawn(cmd, args, spawnOpts);
    } catch (err) {
      clearActivity(workspace, id);
      addTurn(db, { session: id, role: 'assistant', text: `[error] Failed to start ${cmd}: ${err?.message ?? err}` });
      setStatus(db, id, 'error');
      reject(err);
      drainNext(id);
      return;
    }

    const state = { child, stopped: false };
    active.set(id, state);

    let currentCliId = cliId || null;
    let currentActivity = null;
    let stdoutBuf = '';
    let stderrBuf = '';
    let resultError = '';
    let hasAssistantTurn = false;
    let hadError = false;
    let settled = false;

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

      if (typeof event.session_id === 'string' && event.session_id.length > 0 && event.session_id !== currentCliId) {
        currentCliId = event.session_id;
        setCliId(db, id, currentCliId);
      }

      const nextActivity = parseActivityEvent(event, currentActivity);
      if (nextActivity) {
        currentActivity = nextActivity;
        writeActivity(workspace, id, currentActivity);
      }

      if (event.type === 'assistant') {
        const text = extractAssistantText(event);
        if (text.trim() !== '') {
          hasAssistantTurn = true;
          addTurn(db, { session: id, role: 'assistant', text });
        }
      } else if (event.type === 'result') {
        if (event.is_error) {
          hadError = true;
          if (typeof event.error === 'string' && event.error.trim() !== '') {
            resultError = event.error.trim();
          }
        }
        const resultText = typeof event.result === 'string' ? event.result : '';
        if (!hasAssistantTurn && resultText.trim() !== '') {
          hasAssistantTurn = true;
          addTurn(db, { session: id, role: 'assistant', text: resultText });
        }
      }
    };

    const flushStdout = () => {
      if (stdoutBuf.trim() !== '') {
        handleLine(stdoutBuf);
      }
      stdoutBuf = '';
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
    });

    const finish = (code, signal, err = null) => {
      if (settled) return;
      settled = true;
      flushStdout();
      active.delete(id);
      clearActivity(workspace, id);

      if (err) {
        if (!hasAssistantTurn) {
          const detail = stderrBuf.trim();
          const msg = detail ? `[error] ${err.message ?? err}\n${detail}` : `[error] ${err.message ?? err}`;
          addTurn(db, { session: id, role: 'assistant', text: msg });
        }
        setStatus(db, id, 'error');
        reject(err);
        drainNext(id);
        return;
      }

      const failed = !state.stopped && (hadError || (typeof code === 'number' && code !== 0) || signal != null);
      if (failed && !hasAssistantTurn) {
        const why = [
          typeof code === 'number' && code !== 0 ? `exit code ${code}` : null,
          signal ? `signal ${signal}` : null,
          resultError || null,
          stderrBuf.trim() || null,
        ]
          .filter(Boolean)
          .join(': ');
        addTurn(db, {
          session: id,
          role: 'assistant',
          text: `[error] ${cmd} stopped unexpectedly${why ? ` (${why})` : ''}`,
        });
      }

      const finalStatus = state.stopped
        ? 'idle'
        : failed
          ? 'error'
          : 'idle';

      setStatus(db, id, finalStatus);
      resolve({
        status: finalStatus,
        code: code ?? 0,
        signal: signal ?? null,
        cliId: currentCliId,
        stopped: state.stopped,
      });
      if (!state.stopped) {
        drainNext(id);
      }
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
    runTurn(id, next.prompt, next.opts, next.resolve, next.reject);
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

    return new Promise((resolve, reject) => {
      runTurn(id, prompt, opts, resolve, reject);
    });
  }

  function stop(id) {
    const state = active.get(id);
    clearQueue(id, 'stopped');
    clearActivity(workspace, id);
    if (!state) return false;
    state.stopped = true;
    try {
      state.child.kill?.('SIGTERM');
    } catch {
      // Ignore kill errors if the process already exited.
    }
    return true;
  }

  return {
    send,
    stop,
    getQueue,
    removeQueueItem,
  };
}
