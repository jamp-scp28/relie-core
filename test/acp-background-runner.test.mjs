import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { readActivity } from '../src/infra/activity.mjs';
import { listProposals } from '../src/infra/db/board.mjs';
import { createSession, getSession, getTurns } from '../src/infra/db/sessions.mjs';
import { createRunner } from '../src/infra/runner.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeControllableAcpSpawn(onPrompt) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const sent = [];
    let closed = false;

    const pushJson = (payload) => {
      if (!closed) {
        child.stdout.write(`${JSON.stringify(payload)}\n`);
      }
    };

    const waitForRequestResponse = (reqId) =>
      new Promise((resolve) => {
        pendingReplies.set(reqId, resolve);
      });

    const pendingReplies = new Map();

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
        if (msg.id !== undefined && msg.method === undefined && pendingReplies.has(msg.id)) {
          const resolve = pendingReplies.get(msg.id);
          pendingReplies.delete(msg.id);
          resolve(msg);
          continue;
        }
        if (msg.method === 'initialize') {
          pushJson({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new' || msg.method === 'session/load') {
          pushJson({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-root-1' } });
        } else if (msg.method === 'session/set_config_option') {
          pushJson({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
        } else if (msg.method === 'session/prompt') {
          onPrompt?.(msg, {
            sendUpdate: (params) => pushJson({ jsonrpc: '2.0', method: 'session/update', params }),
            endTurn: (stopReason = 'end_turn') => pushJson({ jsonrpc: '2.0', id: msg.id, result: { stopReason } }),
            requestPermission: (id, params) => {
              const p = waitForRequestResponse(id);
              pushJson({ jsonrpc: '2.0', id, method: 'session/request_permission', params });
              return p;
            },
            pushJson,
            child,
          });
        }
      }
    });

    const record = {
      cmd,
      args,
      opts,
      child,
      sent,
      isClosed: () => closed,
      sendUpdate: (params) => pushJson({ jsonrpc: '2.0', method: 'session/update', params }),
      requestPermission: (id, params) => {
        const p = waitForRequestResponse(id);
        pushJson({ jsonrpc: '2.0', id, method: 'session/request_permission', params });
        return p;
      },
    };
    calls.push(record);
    return child;
  };
  return { spawn, calls };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describe('runner ACP background subagent timeline', () => {
  it('tracks background agents across turns, isolates child chunks, handles between-turn permissions/autonomous turns, and re-arms idle eviction', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-acp-bg-timeline-'));
    let runner;
    try {
      createSession(db, { id: 's-bg-1', title: 'BG Timeline', engine: 'agy' });
      const permRequests = [];
      let controller;

      const { spawn, calls } = makeControllableAcpSpawn((msg, ctrl) => {
        controller = ctrl;
        const promptText = msg.params?.prompt?.[0]?.text ?? '';
        if (promptText === 'Start workers') {
          ctrl.sendUpdate({
            sessionId: 'acp-root-1',
            update: { sessionUpdate: 'subagent_update', sessionId: 'child-1', state: 'running', title: 'Explore repo' },
          });
          ctrl.sendUpdate({
            sessionId: 'acp-root-1',
            update: { sessionUpdate: 'subagent_spawned', subagentSessionId: 'child-2', title: 'Run tests' },
          });
          // Child-scope text MUST never enter root streamTextBuf
          ctrl.sendUpdate({
            sessionId: 'child-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CHILD INTERNAL TEXT' } },
          });
          ctrl.sendUpdate({
            sessionId: 'acp-root-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Spawned workers.' } },
          });
          ctrl.endTurn();
        }
      });

      runner = createRunner({
        db,
        workspace: ws,
        spawn,
        env: {},
        acpIdleTtlMs: 60,
        acpAutonomousQuietMs: 500,
      });

      const res1 = await runner.send('s-bg-1', 'Start workers', {
        transport: 'acp',
        onPermissionRequest: async (req) => {
          permRequests.push(req);
          return { allow: true };
        },
      });

      // Turn 1 finished while 2 background agents remain active
      assert.equal(res1.status, 'idle');
      assert.equal(res1.backgroundAgents, 2);
      assert.equal(getSession(db, 's-bg-1').status, 'idle');
      assert.equal(runner.backgroundAgents('s-bg-1'), 2);
      assert.equal(runner.busy(), true);
      assert.ok(runner.sessionIds().includes('s-bg-1'));

      const turn1Reply = getTurns(db, 's-bg-1').at(-1).text;
      assert.equal(turn1Reply, 'Spawned workers.');
      assert.ok(!turn1Reply.includes('CHILD INTERNAL TEXT'));

      const idleAct1 = readActivity(ws, 's-bg-1');
      assert.ok(idleAct1, 'sidecar activity retained while background agents run');
      assert.deepEqual(
        idleAct1.backgroundAgents.map((a) => ({ id: a.id, title: a.title })),
        [
          { id: 'child-1', title: 'Explore repo' },
          { id: 'child-2', title: 'Run tests' },
        ],
      );

      // Idle timer must NOT be armed while count > 0 (wait longer than acpIdleTtlMs=60ms)
      await wait(100);
      assert.equal(calls[0].isClosed(), false, 'ACP client stays alive while backgroundAgents > 0');

      // Child update between turns does not flip status to running or buffer into root turns
      calls[0].sendUpdate({
        sessionId: 'child-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CHILD BETWEEN TURNS' } },
      });
      await wait(10);
      assert.equal(getSession(db, 's-bg-1').status, 'idle');

      // Child 1 finishes -> count becomes 1
      calls[0].sendUpdate({
        sessionId: 'acp-root-1',
        update: { sessionUpdate: 'subagent_update', sessionId: 'child-1', state: 'idle' },
      });
      await wait(10);
      assert.equal(runner.backgroundAgents('s-bg-1'), 1);
      assert.deepEqual(
        readActivity(ws, 's-bg-1')?.backgroundAgents?.map((a) => a.id),
        ['child-2'],
      );

      // Between-turn permission request routes to the last permHandler
      const permResp = await calls[0].requestPermission(701, {
        sessionId: 'acp-root-1',
        toolCall: { toolCallId: 'tc-bg', title: 'Run linter', rawInput: { cmd: 'npm run lint' } },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }],
      });
      assert.equal(permRequests.length, 1);
      assert.equal(permRequests[0].toolName, 'Run linter');
      assert.deepEqual(permResp.result, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

      // Root wakes up autonomously between turns: sets status running, buffers text, ignores child chunk
      calls[0].sendUpdate({
        sessionId: 'acp-root-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Worker 1 reported back.\n\n' },
        },
      });
      await wait(5);
      assert.equal(getSession(db, 's-bg-1').status, 'running');
      assert.equal(readActivity(ws, 's-bg-1')?.backgroundAgents?.length, 1);

      calls[0].sendUpdate({
        sessionId: 'child-2',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CHILD 2 NOISE' } },
      });
      calls[0].sendUpdate({
        sessionId: 'acp-root-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '<next-steps>\n- [W1] Verify patch\n</next-steps>' },
        },
      });
      // Root usage_update triggers autonomousEnd
      calls[0].sendUpdate({
        sessionId: 'acp-root-1',
        update: { sessionUpdate: 'usage_update', used: 2000, size: 100000, cost: { amount: 0.01, currency: 'USD' } },
      });
      await wait(10);

      assert.equal(getSession(db, 's-bg-1').status, 'idle');
      const autoTurn1 = getTurns(db, 's-bg-1').at(-1).text;
      assert.equal(autoTurn1, 'Worker 1 reported back.');
      assert.ok(!autoTurn1.includes('CHILD 2 NOISE'));
      assert.deepEqual(
        listProposals(db, { sessionId: 's-bg-1' }).map((p) => p.text),
        ['[W1] Verify patch'],
      );
      assert.equal(runner.backgroundAgents('s-bg-1'), 1);

      // Child 2 finishes -> count drops to 0, root sends final summary + usage_update
      calls[0].sendUpdate({
        sessionId: 'acp-root-1',
        update: { sessionUpdate: 'subagent_state_update', subagentSessionId: 'child-2', status: 'completed' },
      });
      calls[0].sendUpdate({
        sessionId: 'acp-root-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All workers finished.' } },
      });
      calls[0].sendUpdate({
        sessionId: 'acp-root-1',
        update: { sessionUpdate: 'usage_update', used: 3000, size: 100000, cost: { amount: 0.01, currency: 'USD' } },
      });
      await wait(10);

      assert.equal(runner.backgroundAgents('s-bg-1'), 0);
      assert.equal(getSession(db, 's-bg-1').status, 'idle');
      assert.equal(getTurns(db, 's-bg-1').at(-1).text, 'All workers finished.');
      assert.equal(readActivity(ws, 's-bg-1'), null, 'sidecar cleared once idle with 0 background agents');
      assert.equal(runner.busy(), false);
      assert.ok(!runner.sessionIds().includes('s-bg-1'));

      // Idle timer is now armed (60ms) and re-armed on every update when count === 0
      await wait(35);
      assert.equal(calls[0].isClosed(), false);
      calls[0].sendUpdate({
        sessionId: 'acp-root-1',
        update: { sessionUpdate: 'usage_update', used: 3100, size: 100000, cost: { amount: 0.01, currency: 'USD' } },
      });
      await wait(35);
      // 70ms since last turn, but only 35ms since update -> still alive because re-armed!
      assert.equal(calls[0].isClosed(), false, 'idle timer re-armed on update');
      await wait(45);
      assert.equal(calls[0].isClosed(), true, 'idle timer evicted ACP client after TTL');
      assert.ok(controller);
    } finally {
      runner?.shutdown();
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('flushes autonomous turn after quiet timeout when no usage_update arrives', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-acp-bg-quiet-'));
    let runner;
    try {
      createSession(db, { id: 's-bg-quiet', title: 'BG Quiet', engine: 'agy' });
      const { spawn, calls } = makeControllableAcpSpawn((_msg, ctrl) => {
        ctrl.sendUpdate({
          sessionId: 'acp-root-1',
          update: { sessionUpdate: 'subagent_update', sessionId: 'child-q', state: 'running', title: 'Quiet worker' },
        });
        ctrl.sendUpdate({
          sessionId: 'acp-root-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started.' } },
        });
        ctrl.endTurn();
      });

      runner = createRunner({
        db,
        workspace: ws,
        spawn,
        env: {},
        acpIdleTtlMs: 200,
        acpAutonomousQuietMs: 50,
      });

      const res = await runner.send('s-bg-quiet', 'Go', { transport: 'acp' });
      assert.equal(res.backgroundAgents, 1);

      calls[0].sendUpdate({
        sessionId: 'acp-root-1',
        update: { sessionUpdate: 'subagent_update', sessionId: 'child-q', state: 'idle' },
      });
      calls[0].sendUpdate({
        sessionId: 'acp-root-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Quiet completion.\n\n<next-steps>\n- [W1] Follow up\n</next-steps>' },
        },
      });
      await wait(10);
      assert.equal(getSession(db, 's-bg-quiet').status, 'running');

      await wait(70);
      assert.equal(getSession(db, 's-bg-quiet').status, 'idle');
      assert.equal(getTurns(db, 's-bg-quiet').at(-1).text, 'Quiet completion.');
      assert.deepEqual(
        listProposals(db, { sessionId: 's-bg-quiet' }).map((p) => p.text),
        ['[W1] Follow up'],
      );
      assert.equal(readActivity(ws, 's-bg-quiet'), null);
      assert.equal(runner.busy(), false);
    } finally {
      runner?.shutdown();
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('enforces hard cap RELIE_ACP_BACKGROUND_MAX_MS / acpBackgroundMaxMs when background agents never finish', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-acp-bg-cap-'));
    let runner;
    try {
      createSession(db, { id: 's-bg-cap', title: 'BG Cap', engine: 'agy' });
      const { spawn, calls } = makeControllableAcpSpawn((_msg, ctrl) => {
        ctrl.sendUpdate({
          sessionId: 'acp-root-1',
          update: { sessionUpdate: 'subagent_update', sessionId: 'child-stuck', state: 'running', title: 'Stuck worker' },
        });
        ctrl.sendUpdate({
          sessionId: 'acp-root-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Launched.' } },
        });
        ctrl.endTurn();
      });

      runner = createRunner({
        db,
        workspace: ws,
        spawn,
        env: { RELIE_ACP_BACKGROUND_MAX_MS: '70' },
        acpIdleTtlMs: 500,
      });

      const res = await runner.send('s-bg-cap', 'Run forever', { transport: 'acp' });
      assert.equal(res.backgroundAgents, 1);
      assert.equal(runner.busy(), true);

      // Even if child keeps sending updates, hard cap is not reset
      await wait(35);
      calls[0].sendUpdate({
        sessionId: 'child-stuck',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'still working...' } },
      });
      assert.equal(calls[0].isClosed(), false);

      await wait(60);
      assert.equal(calls[0].isClosed(), true, 'ACP process evicted at hard cap');
      assert.ok(
        calls[0].sent.some((m) => m.method === 'session/cancel'),
        'sends session/cancel on hard cap',
      );
      assert.equal(runner.backgroundAgents('s-bg-cap'), 0);
      assert.equal(runner.busy(), false);
      assert.ok(!runner.sessionIds().includes('s-bg-cap'));
      assert.equal(readActivity(ws, 's-bg-cap'), null);
    } finally {
      runner?.shutdown();
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('flushes active autonomous buffer before a new send() and cleans up on stop(id)', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-acp-bg-stop-'));
    let runner;
    try {
      createSession(db, { id: 's-bg-stop', title: 'BG Stop', engine: 'agy' });
      const { spawn, calls } = makeControllableAcpSpawn((msg, ctrl) => {
        const text = msg.params?.prompt?.[0]?.text ?? '';
        if (text === 'Turn 1') {
          ctrl.sendUpdate({
            sessionId: 'acp-root-1',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc-fb',
              title: 'Launch background task',
              status: 'completed',
              rawOutput: 'Async agent launched\nagentId: bg-99',
            },
          });
          ctrl.sendUpdate({
            sessionId: 'acp-root-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Turn 1 done.' } },
          });
          ctrl.endTurn();
        } else {
          ctrl.sendUpdate({
            sessionId: 'acp-root-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Turn 2 done.' } },
          });
          ctrl.endTurn();
        }
      });

      runner = createRunner({
        db,
        workspace: ws,
        spawn,
        env: {},
        acpIdleTtlMs: 500,
        acpAutonomousQuietMs: 500,
      });

      const r1 = await runner.send('s-bg-stop', 'Turn 1', { transport: 'acp' });
      assert.equal(r1.backgroundAgents, 1);

      // Start buffering autonomous response, then immediately send Turn 2
      calls[0].sendUpdate({
        sessionId: 'acp-root-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Autonomous partial.' } },
      });
      await wait(5);
      assert.equal(getSession(db, 's-bg-stop').status, 'running');

      const r2 = await runner.send('s-bg-stop', 'Turn 2', { transport: 'acp' });
      assert.equal(r2.status, 'idle');
      assert.equal(r2.backgroundAgents, 1);

      const turns = getTurns(db, 's-bg-stop').map((t) => `${t.role}:${t.text}`);
      assert.deepEqual(turns, [
        'user:Turn 1',
        'assistant:Turn 1 done.',
        'assistant:Autonomous partial.',
        'user:Turn 2',
        'assistant:Turn 2 done.',
      ]);

      // stop(id) cancels and evicts pooled session with active background agents
      assert.equal(runner.stop('s-bg-stop'), true);
      await wait(15);
      assert.equal(calls[0].isClosed(), true);
      assert.equal(runner.backgroundAgents('s-bg-stop'), 0);
      assert.equal(runner.busy(), false);
      assert.equal(readActivity(ws, 's-bg-stop'), null);
      assert.equal(getSession(db, 's-bg-stop').status, 'idle');
    } finally {
      runner?.shutdown();
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('stopBackgroundAgents cancels tracked subagents and clears them without stopping the session', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-acp-bg-stopagents-'));
    let runner;
    try {
      createSession(db, { id: 's-bg-cancel', title: 'BG Cancel', engine: 'agy' });
      const { spawn, calls } = makeControllableAcpSpawn((msg, ctrl) => {
        const text = msg.params?.prompt?.[0]?.text ?? '';
        if (text === 'Start workers') {
          ctrl.sendUpdate({
            sessionId: 'acp-root-1',
            update: { sessionUpdate: 'subagent_update', sessionId: 'child-1', state: 'running', title: 'Explore repo' },
          });
          ctrl.sendUpdate({
            sessionId: 'acp-root-1',
            update: { sessionUpdate: 'subagent_spawned', subagentSessionId: 'child-2', title: 'Run tests' },
          });
          ctrl.sendUpdate({
            sessionId: 'acp-root-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Spawned workers.' } },
          });
          ctrl.endTurn();
        }
      });

      runner = createRunner({
        db,
        workspace: ws,
        spawn,
        env: {},
        acpIdleTtlMs: 60_000,
        acpAutonomousQuietMs: 500,
      });

      const res = await runner.send('s-bg-cancel', 'Start workers', { transport: 'acp' });
      assert.equal(res.backgroundAgents, 2);
      assert.equal(runner.backgroundAgents('s-bg-cancel'), 2);

      const result = runner.stopBackgroundAgents('s-bg-cancel');
      assert.equal(result.cancelled, 2);
      assert.equal(result.cleared, 2);
      assert.equal(runner.backgroundAgents('s-bg-cancel'), 0);
      assert.equal(runner.backgroundCommands('s-bg-cancel'), 0);

      // Each tracked subagent got a session/cancel notification.
      const cancels = calls[0].sent.filter((m) => m.method === 'session/cancel').map((m) => m.params?.sessionId);
      assert.deepEqual(cancels.sort(), ['child-1', 'child-2']);

      // Sidecar no longer advertises background agents; the session itself stays idle and warm.
      assert.equal(readActivity(ws, 's-bg-cancel'), null);
      assert.equal(getSession(db, 's-bg-cancel').status, 'idle');
      assert.equal(calls[0].isClosed(), false);

      // Idempotent when nothing is tracked.
      assert.deepEqual(runner.stopBackgroundAgents('s-bg-cancel'), { cancelled: 0, cleared: 0 });
    } finally {
      runner?.shutdown();
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
