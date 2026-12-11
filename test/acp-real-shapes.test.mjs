import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { createAcpBackgroundTracker } from '../src/infra/acp-background.mjs';
import { readActivity } from '../src/infra/activity.mjs';
import { createSession, getSession, getTurns } from '../src/infra/db/sessions.mjs';
import { ACP_CLIENT_CAPABILITIES, createRunner } from '../src/infra/runner.mjs';
import { createFixture } from './fixtures/schema.mjs';

/**
 * Event shapes below were captured from the real `@agentclientprotocol/claude-agent-acp` adapter (0.114.x)
 * on 2026-12-11. Earlier tests used invented shapes (`state: 'running'` as a string, no command signals),
 * which is how background tracking passed its tests and still did nothing in real use.
 */
const ROOT = 'root-session';
const T = 'toolu_01F6gL2bfyaSJurbcyztyafK';

const realCommandEvents = {
  toolCall: {
    _meta: { claudeCode: { toolName: 'Bash' }, terminal_info: { terminal_id: T } },
    toolCallId: T,
    sessionUpdate: 'tool_call',
    name: 'Bash',
    rawInput: {},
    status: 'pending',
    title: 'Terminal',
    kind: 'execute',
    content: [{ type: 'terminal', terminalId: T }],
  },
  input: {
    _meta: { claudeCode: { toolName: 'Bash' } },
    toolCallId: T,
    sessionUpdate: 'tool_call_update',
    rawInput: { command: 'sleep 15 && echo BG_DONE_MARKER', description: 'Sleep then echo', run_in_background: true },
  },
  backgrounded: {
    _meta: {
      claudeCode: {
        toolResponse: { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: 'bsn635wu4' },
        toolName: 'Bash',
      },
    },
    toolCallId: T,
    sessionUpdate: 'tool_call_update',
  },
  output: {
    _meta: { terminal_output: { terminal_id: T, data: 'Command running in background with ID: bsn635wu4. Output is being written to: C:\\tmp\\bsn635wu4.output.' } },
    toolCallId: T,
    sessionUpdate: 'tool_call_update',
  },
  completed: {
    _meta: { claudeCode: { toolName: 'Bash' } },
    toolCallId: T,
    sessionUpdate: 'tool_call_update',
    status: 'completed',
  },
  exit: {
    sessionUpdate: 'tool_call_update',
    toolCallId: T,
    _meta: { terminal_exit: { terminal_id: T, exit_code: null, signal: null } },
  },
};

const finalUsage = { sessionUpdate: 'usage_update', used: 31011, size: 1000000, cost: { amount: 0.0066, currency: 'USD' } };
const stepUsage = { sessionUpdate: 'usage_update', used: 30968, size: 1000000 };

const obs = (tracker, update, sessionId = ROOT) => tracker.observe({ sessionId, update });

describe('ACP background tracking with real adapter event shapes', () => {
  it('tracks an RFD subagent whose state is an object, and stops tracking when it goes idle', () => {
    const tracker = createAcpBackgroundTracker();
    tracker.setRootSessionId(ROOT);
    const started = obs(tracker, {
      sessionUpdate: 'subagent_update',
      sessionId: 'a5235de6c5a8019bd',
      title: 'Run sleep 12 in background',
      description: 'general-purpose',
      capabilities: { cancel: {} },
      state: { state: 'running' },
    });
    assert.equal(started.agentsChanged, true);
    assert.equal(started.bookkeeping, true);
    assert.equal(tracker.count(), 1);
    assert.equal(tracker.agents()[0].title, 'Run sleep 12 in background');
    assert.equal(tracker.agents()[0].kind, 'subagent');

    obs(tracker, {
      sessionUpdate: 'subagent_update',
      sessionId: 'a5235de6c5a8019bd',
      state: { state: 'idle', stopReason: 'end_turn' },
    });
    assert.equal(tracker.count(), 0);
  });

  it('tracks a backgrounded shell command from its task id until terminal_exit', () => {
    const tracker = createAcpBackgroundTracker();
    tracker.setRootSessionId(ROOT);
    for (const key of ['toolCall', 'input']) obs(tracker, realCommandEvents[key]);
    assert.equal(tracker.count(), 0, 'a command is not background until the adapter says so');

    const bg = obs(tracker, realCommandEvents.backgrounded);
    assert.equal(bg.agentsChanged, true);
    assert.equal(tracker.count(), 1);
    assert.deepEqual(
      tracker.agents().map(({ title, kind, command }) => ({ title, kind, command })),
      [{ title: 'Sleep then echo', kind: 'command', command: 'sleep 15 && echo BG_DONE_MARKER' }],
    );

    obs(tracker, realCommandEvents.output);
    obs(tracker, realCommandEvents.completed);
    assert.equal(tracker.count(), 1, 'the tool call completing does not end the command');

    const exit = obs(tracker, realCommandEvents.exit);
    assert.equal(exit.agentsChanged, true);
    assert.equal(exit.bookkeeping, true, 'a bare terminal_exit is bookkeeping, not an autonomous turn');
    assert.equal(tracker.count(), 0);
  });

  it('does not track a command whose tool call had no terminal_info (no end signal would ever arrive)', () => {
    const tracker = createAcpBackgroundTracker();
    tracker.setRootSessionId(ROOT);
    const { _meta, ...bare } = realCommandEvents.toolCall;
    obs(tracker, { ...bare, _meta: { claudeCode: { toolName: 'Bash' } } });
    obs(tracker, realCommandEvents.backgrounded);
    assert.equal(tracker.count(), 0);
  });

  it('ignores a terminal_exit for a foreground command and for one it never tracked', () => {
    const tracker = createAcpBackgroundTracker();
    tracker.setRootSessionId(ROOT);
    obs(tracker, realCommandEvents.toolCall);
    const exit = obs(tracker, realCommandEvents.exit);
    assert.equal(exit.agentsChanged, false);
    assert.equal(tracker.count(), 0);
  });

  it('only the final cost-bearing usage_update ends an autonomous turn', () => {
    const tracker = createAcpBackgroundTracker();
    tracker.setRootSessionId(ROOT);
    assert.equal(obs(tracker, stepUsage).autonomousEnd, false);
    assert.equal(obs(tracker, finalUsage).autonomousEnd, true);
  });

  it('keeps tracking two commands independently', () => {
    const tracker = createAcpBackgroundTracker();
    tracker.setRootSessionId(ROOT);
    const second = 'toolu_second';
    for (const id of [T, second]) {
      obs(tracker, { ...realCommandEvents.toolCall, toolCallId: id, _meta: { claudeCode: { toolName: 'Bash' }, terminal_info: { terminal_id: id } } });
      obs(tracker, { ...realCommandEvents.input, toolCallId: id });
      obs(tracker, {
        ...realCommandEvents.backgrounded,
        toolCallId: id,
        _meta: { claudeCode: { toolName: 'Bash', toolResponse: { backgroundTaskId: `task-${id}` } } },
      });
    }
    assert.equal(tracker.count(), 2);
    obs(tracker, { ...realCommandEvents.exit, _meta: { terminal_exit: { terminal_id: second } }, toolCallId: second });
    assert.deepEqual(tracker.agents().map((a) => a.id), [`cmd:${T}`]);
  });
});

function makeAdapterSpawn(onPrompt) {
  const calls = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const sent = [];
    let closed = false;
    const push = (payload) => {
      if (!closed) child.stdout.write(`${JSON.stringify(payload)}\n`);
    };
    child.kill = () => {
      if (closed) return true;
      closed = true;
      queueMicrotask(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0);
      });
      return true;
    };
    let buf = '';
    child.stdin.on('data', (chunk) => {
      buf += String(chunk);
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        sent.push(msg);
        if (msg.method === 'initialize') push({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        else if (msg.method === 'session/new') push({ jsonrpc: '2.0', id: msg.id, result: { sessionId: ROOT } });
        else if (msg.method === 'session/set_config_option') push({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
        else if (msg.method === 'session/prompt') {
          onPrompt({
            update: (update) => push({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: ROOT, update } }),
            end: () => push({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }),
          });
        }
      }
    });
    const record = {
      sent,
      isClosed: () => closed,
      update: (update) => push({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: ROOT, update } }),
    };
    calls.push(record);
    return child;
  };
  return { spawn, calls };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describe('runner with a real-shaped backgrounded shell command', () => {
  it('shows the command as running after the turn ends, keeps the adapter alive, and does not open a turn when it exits', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-acp-realshape-'));
    let runner;
    try {
      createSession(db, { id: 's-cmd', title: 'Background command', engine: 'claude' });
      const { spawn, calls } = makeAdapterSpawn((ctrl) => {
        ctrl.update(realCommandEvents.toolCall);
        ctrl.update(realCommandEvents.input);
        ctrl.update(realCommandEvents.backgrounded);
        ctrl.update(realCommandEvents.output);
        ctrl.update(realCommandEvents.completed);
        ctrl.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'launched' } });
        ctrl.update(finalUsage);
        ctrl.end();
      });
      runner = createRunner({ db, workspace: ws, spawn, env: {}, acpIdleTtlMs: 40, acpAutonomousQuietMs: 500 });

      const res = await runner.send('s-cmd', 'run it in the background', { transport: 'acp', onPermissionRequest: async () => ({ allow: true }) });
      assert.equal(res.status, 'idle');
      assert.equal(res.backgroundAgents, 1);
      assert.equal(runner.backgroundAgents('s-cmd'), 1);

      const initialize = calls[0].sent.find((m) => m.method === 'initialize');
      assert.deepEqual(initialize.params.clientCapabilities, ACP_CLIENT_CAPABILITIES);
      assert.equal(initialize.params.clientCapabilities._meta.terminal_output, true);

      const idle = readActivity(ws, 's-cmd');
      assert.equal(idle?.backgroundAgents?.length, 1);
      assert.equal(idle.backgroundAgents[0].kind, 'command');
      assert.equal(idle.backgroundAgents[0].title, 'Sleep then echo');

      // The idle TTL (40ms) must not kill the adapter while the command runs.
      await wait(150);
      assert.equal(calls[0].isClosed(), false, 'adapter kept alive while a command runs');
      assert.equal(runner.backgroundAgents('s-cmd'), 1);

      // The command ends: bookkeeping only. No autonomous turn, status stays idle, sidecar clears.
      calls[0].update(realCommandEvents.exit);
      await wait(20);
      assert.equal(runner.backgroundAgents('s-cmd'), 0);
      assert.equal(getSession(db, 's-cmd').status, 'idle');
      assert.equal(readActivity(ws, 's-cmd'), null);
      const turnsAfterExit = getTurns(db, 's-cmd').length;

      // Nothing left to wait on: the idle TTL now evicts the adapter.
      await wait(150);
      assert.equal(calls[0].isClosed(), true);
      assert.equal(getTurns(db, 's-cmd').length, turnsAfterExit);
    } finally {
      runner?.shutdown?.();
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  it('records one assistant turn for a multi-step autonomous follow-up instead of splitting at each usage_update', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-acp-realshape-'));
    let runner;
    try {
      createSession(db, { id: 's-auto', title: 'Autonomous follow-up', engine: 'claude' });
      const { spawn, calls } = makeAdapterSpawn((ctrl) => {
        ctrl.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } });
        ctrl.update(finalUsage);
        ctrl.end();
      });
      runner = createRunner({ db, workspace: ws, spawn, env: {}, acpIdleTtlMs: 5000, acpAutonomousQuietMs: 5000 });
      await runner.send('s-auto', 'hi', { transport: 'acp', onPermissionRequest: async () => ({ allow: true }) });
      const before = getTurns(db, 's-auto').length;

      const a = calls[0];
      a.update(stepUsage);
      a.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking the result. ' } });
      a.update({ sessionUpdate: 'tool_call', toolCallId: 'x1', title: 'Read output', kind: 'read', status: 'in_progress' });
      a.update(stepUsage);
      await wait(15);
      assert.equal(getSession(db, 's-auto').status, 'running', 'still one running turn after an intermediate usage_update');
      a.update({ sessionUpdate: 'tool_call_update', toolCallId: 'x1', status: 'completed' });
      a.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All good.' } });
      a.update(finalUsage);
      await wait(15);

      assert.equal(getSession(db, 's-auto').status, 'idle');
      const turns = getTurns(db, 's-auto');
      assert.equal(turns.length, before + 1, 'exactly one new assistant turn');
      assert.equal(turns.at(-1).text, 'Checking the result. All good.');
    } finally {
      runner?.shutdown?.();
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  it('does not finish an autonomous turn on the quiet timer while one of its tool calls is still running', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-acp-realshape-'));
    let runner;
    try {
      createSession(db, { id: 's-quiet', title: 'Long tool', engine: 'claude' });
      const { spawn, calls } = makeAdapterSpawn((ctrl) => {
        ctrl.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } });
        ctrl.update(finalUsage);
        ctrl.end();
      });
      runner = createRunner({ db, workspace: ws, spawn, env: {}, acpIdleTtlMs: 5000, acpAutonomousQuietMs: 30 });
      await runner.send('s-quiet', 'hi', { transport: 'acp', onPermissionRequest: async () => ({ allow: true }) });

      const a = calls[0];
      a.update({ sessionUpdate: 'tool_call', toolCallId: 'slow', title: 'npm test', kind: 'execute', status: 'in_progress' });
      await wait(120);
      assert.equal(getSession(db, 's-quiet').status, 'running', 'a running tool is not "quiet"');

      a.update({ sessionUpdate: 'tool_call_update', toolCallId: 'slow', status: 'completed' });
      a.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Tests passed.' } });
      await wait(120);
      assert.equal(getSession(db, 's-quiet').status, 'idle');
      assert.equal(getTurns(db, 's-quiet').at(-1).text, 'Tests passed.');
    } finally {
      runner?.shutdown?.();
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });
});
