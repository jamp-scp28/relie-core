#!/usr/bin/env node
/**
 * Zero-dependency pure-Node.js ACP server for DeepSeek and OpenAI-compatible APIs.
 * Speaks newline-delimited JSON-RPC 2.0 over stdio (`initialize`, `session/new`,
 * `session/set_config_option`, `session/prompt`, `session/cancel`).
 */
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const DEFAULT_ENDPOINT = 'https://api.deepseek.com/chat/completions';
const DEFAULT_MODEL = 'deepseek-v4-flash';

// DeepSeek retired the `deepseek-chat` / `deepseek-reasoner` aliases on 2026-07-24;
// both pointed at deepseek-v4-flash. Map saved settings/env values so they keep working.
const LEGACY_MODEL_ALIASES = Object.freeze({
  'deepseek-chat': 'deepseek-v4-flash',
  'deepseek-reasoner': 'deepseek-v4-flash',
});

const MODEL_OPTIONS = Object.freeze([
  { value: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash' },
  { value: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
]);

function normalizeModel(value) {
  const id = String(value ?? '').trim();
  return LEGACY_MODEL_ALIASES[id] ?? id;
}

const sessions = new Map();

function write(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  write({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

function sendUpdate(sessionId, update) {
  write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
}

async function handlePrompt(id, params) {
  const session = sessions.get(params?.sessionId);
  if (!session) {
    sendError(id, -32602, `Unknown session: ${params?.sessionId}`);
    return;
  }

  const userText = Array.isArray(params?.prompt)
    ? params.prompt.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n')
    : String(params?.prompt ?? '');

  session.messages.push({ role: 'user', content: userText });
  const controller = new AbortController();
  session.abortController = controller;

  const apiKey = process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY || '';
  const endpoint = process.env.DEEPSEEK_BASE_URL || process.env.OPENAI_BASE_URL || DEFAULT_ENDPOINT;
  if (!apiKey) {
    sendError(id, -32001, 'Missing DEEPSEEK_API_KEY or OPENAI_API_KEY');
    return;
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: session.model,
        messages: session.messages,
        stream: false,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      sendError(id, -32002, `Upstream ${res.status}: ${errBody.slice(0, 300)}`);
      return;
    }

    const data = await res.json();
    const replyText = data?.choices?.[0]?.message?.content ?? '';
    if (replyText) {
      session.messages.push({ role: 'assistant', content: replyText });
      sendUpdate(session.id, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: replyText },
      });
    }
    sendResult(id, { stopReason: 'end_turn' });
  } catch (err) {
    if (controller.signal.aborted) {
      sendResult(id, { stopReason: 'cancelled' });
    } else {
      sendError(id, -32003, err?.message ?? String(err));
    }
  } finally {
    session.abortController = null;
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = msg;
  if (method === 'initialize') {
    sendResult(id, {
      protocolVersion: 1,
      agentInfo: { name: 'relie-deepseek-acp', version: '0.1.0' },
      agentCapabilities: { loadSession: false },
    });
    return;
  }

  if (method === 'session/new') {
    const sessionId = `ds-${randomUUID()}`;
    sessions.set(sessionId, {
      id: sessionId,
      cwd: params?.cwd ?? process.cwd(),
      model: normalizeModel(process.env.DEEPSEEK_MODEL) || DEFAULT_MODEL,
      messages: [],
      abortController: null,
    });
    sendResult(id, {
      sessionId,
      configOptions: [
        {
          id: 'model',
          category: 'model',
          type: 'select',
          currentValue: normalizeModel(process.env.DEEPSEEK_MODEL) || DEFAULT_MODEL,
          options: MODEL_OPTIONS.map((o) => ({ ...o })),
        },
      ],
    });
    return;
  }

  if (method === 'session/set_config_option') {
    const session = sessions.get(params?.sessionId);
    if (!session) {
      sendError(id, -32602, `Unknown session: ${params?.sessionId}`);
      return;
    }
    if (params?.configId === 'model' && typeof params?.value === 'string' && params.value) {
      session.model = normalizeModel(params.value);
    }
    sendResult(id, { configOptions: [{ id: 'model', currentValue: session.model }] });
    return;
  }

  if (method === 'session/prompt') {
    void handlePrompt(id, params);
    return;
  }

  if (method === 'session/cancel') {
    const session = sessions.get(params?.sessionId);
    session?.abortController?.abort();
    return;
  }

  if (id !== undefined) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
});
