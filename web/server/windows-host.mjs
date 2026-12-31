/**
 * Named-pipe JSON-RPC 2.0 client for the Relie Island Windows host.
 *
 * Uses the exact 4-byte little-endian length-prefixed framing used by Skydive's
 * native pipe (`\\.\pipe\codex-skydive-*`), reading the active pipe path and
 * per-launch token from `<workspace>/.relie-core/island-host.json`.
 */
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';

export const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 10_000;
const SLOW_METHODS = new Set(['launch_app', 'get_window_state']);

export function hostDescriptorPath(workspace) {
  return join(workspace, '.relie-core', 'island-host.json');
}

export function readHostDescriptor(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  try {
    const data = JSON.parse(raw);
    if (
      !data ||
      typeof data.pipe !== 'string' ||
      !data.pipe.trim() ||
      typeof data.token !== 'string' ||
      !data.token.trim()
    ) {
      return null;
    }
    return {
      pid: Number.isInteger(data.pid) ? data.pid : null,
      pipe: data.pipe.trim(),
      token: data.token.trim(),
    };
  } catch {
    return null;
  }
}

/** Encodes a UTF-8 JSON payload with a 4-byte little-endian byte length prefix. */
export function encodeFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  if (body.length > MAX_REQUEST_BYTES) {
    throw new Error(`Windows host frame too large: ${body.length} bytes`);
  }
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32LE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

/**
 * Decodes one 4-byte little-endian length-prefixed JSON frame from `buf`.
 * Returns `{ message, rest }` when a complete frame is present, or `null` if more bytes are needed.
 */
export function decodeFrame(buf) {
  if (buf.length < 4) return null;
  const len = buf.readUInt32LE(0);
  if (len === 0 || len > MAX_RESPONSE_BYTES) {
    throw new Error(`Invalid Windows host frame length: ${len}`);
  }
  if (buf.length < 4 + len) return null;
  const message = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
  return { message, rest: buf.subarray(4 + len) };
}

/**
 * Sends one framed JSON-RPC 2.0 request over `pipePath` and resolves with `response.result`.
 */
export function callNamedPipe({ pipe, token, method, params = {}, timeoutMs, id = 1 }) {
  const effectiveTimeout = timeoutMs ?? (SLOW_METHODS.has(method) ? 15_000 : DEFAULT_TIMEOUT_MS);
  const frame = encodeFrame({ jsonrpc: '2.0', id, method, token, params });

  return new Promise((resolve, reject) => {
    let settled = false;
    let rx = Buffer.alloc(0);
    const socket = createConnection(pipe);

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Windows host request timed out: ${method}`));
    }, effectiveTimeout);
    timer.unref?.();

    socket.on('connect', () => {
      socket.write(frame, (err) => {
        if (err) finish(new Error(`Windows host write failed: ${err.message}`));
      });
    });

    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      try {
        const decoded = decodeFrame(rx);
        if (!decoded) return;
        const { message } = decoded;
        if (message?.error) {
          finish(new Error(message.error.message || 'Windows host error'));
        } else {
          finish(null, message?.result);
        }
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });

    socket.on('error', (err) => {
      if (err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED') {
        finish(new Error('Relie Island Windows host is not running; open Relie Island first'));
      } else {
        finish(new Error(`Windows host connection failed: ${err?.message || err}`));
      }
    });

    socket.on('close', () => {
      if (!settled) {
        finish(new Error('Windows host closed the pipe before responding'));
      }
    });
  });
}

/**
 * Creates a workspace-scoped Windows host client. Re-reads `island-host.json`
 * on each call so restarting Relie Island is picked up automatically.
 */
export function createWindowsHostClient({ workspace, descriptorPath = null, timeoutMs } = {}) {
  let nextId = 1;
  return {
    async request(method, params = {}, opts = {}) {
      const file = descriptorPath || (workspace ? hostDescriptorPath(workspace) : null);
      if (!file) throw new Error('Workspace is not configured for Windows host');
      const desc = readHostDescriptor(file);
      if (!desc) {
        throw new Error('Relie Island Windows host is not running; open Relie Island first');
      }
      const id = nextId++;
      return callNamedPipe({
        pipe: desc.pipe,
        token: desc.token,
        method,
        params,
        timeoutMs: opts.timeoutMs ?? timeoutMs,
        id,
      });
    },
  };
}
