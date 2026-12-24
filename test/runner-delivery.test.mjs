import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';

import { createSession, getSession, getTurns } from '../src/infra/db/sessions.mjs';
import { createRunner } from '../src/infra/runner.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeFakeCliSpawn({ onSpawn = null } = {}) {
  const calls = [];
  const children = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdinChunks = [];
    child.stdin.on('data', (chunk) => {
      child.stdinChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });
    child.killedWith = null;
    child.kill = (sig = 'SIGTERM') => {
      child.killedWith = sig;
      queueMicrotask(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit('close', null, sig);
      });
      return true;
    };
    calls.push({ cmd, args, opts });
    children.push(child);
    onSpawn?.(child, { cmd, args, opts, index: children.length - 1 });
    return child;
  };
  return { spawn, calls, children };
}

function finishChild(child, lines = [], code = 0) {
  for (const line of lines) {
    child.stdout.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`);
  }
  child.stdout.end();
  child.stderr.end();
  child.emit('close', code, null);
}

function makeFakeAcpSpawn(handler) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let closed = false;

    const send = (payload) => {
      if (!closed) {
        child.stdout.write(`${JSON.stringify(payload)}\n`);
      }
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
        handler(msg, send, child);
      }
    });

    calls.push({ cmd, args, opts, child, send });
    return child;
  };
  return { spawn, calls };
}

const flushTicks = () => new Promise((resolve) => setImmediate(resolve));

describe('runner opts.onPromptDelivered — CLI (Claude & Agy)', () => {
  it('invokes onPromptDelivered once after Claude CLI stdin handoff while turn is still running, with exact appendTurn IDs across turns', async () => {
    const db = createFixture();
    let runner;
    try {
      createSession(db, { id: 's-cli-ok', title: 'Claude Delivery', engine: 'claude' });
      const { spawn, children } = makeFakeCliSpawn();
      runner = createRunner({ db, spawn, env: {} });

      const delivered = [];
      const p1 = runner.send('s-cli-ok', 'First prompt', {
        note: '\n\n[Brain check]',
        onPromptDelivered: (payload) => delivered.push({ ...payload, statusAtDelivery: getSession(db, 's-cli-ok').status }),
      });

      // Synchronously before spawn/write tick settles, delivery is not prematurely reported.
      assert.equal(delivered.length, 0);

      await flushTicks();
      // Handoff succeeded while child 0 is still actively running!
      const turnsAfterHandoff1 = getTurns(db, 's-cli-ok');
      assert.equal(turnsAfterHandoff1.length, 1);
      assert.equal(turnsAfterHandoff1[0].role, 'user');
      assert.equal(delivered.length, 1);
      assert.deepEqual(delivered[0], {
        sessionId: 's-cli-ok',
        turnId: turnsAfterHandoff1[0].id,
        statusAtDelivery: 'running',
      });

      finishChild(children[0], [{ type: 'result', subtype: 'success', result: 'Reply 1' }], 0);
      const res1 = await p1;
      assert.equal(res1.status, 'idle');
      // Must not invoke a second time on turn completion.
      assert.equal(delivered.length, 1);

      // Turn 2: synchronous finishChild before nextTick still delivers once with Turn 2's user turnId before send() resolves.
      const p2 = runner.send('s-cli-ok', 'Second prompt', {
        onPromptDelivered: (payload) => delivered.push(payload),
      });
      finishChild(children[1], [{ type: 'result', subtype: 'success', result: 'Reply 2' }], 0);
      const res2 = await p2;
      assert.equal(res2.status, 'idle');

      const allTurns = getTurns(db, 's-cli-ok');
      const userTurns = allTurns.filter((t) => t.role === 'user');
      assert.equal(userTurns.length, 2);
      assert.equal(delivered.length, 2);
      assert.deepEqual(delivered[1], {
        sessionId: 's-cli-ok',
        turnId: userTurns[1].id,
      });
      assert.notEqual(delivered[0].turnId, delivered[1].turnId);
    } finally {
      runner?.shutdown();
      db.close();
    }
  });

  it('invokes onPromptDelivered once for Agy CLI and does not duplicate across --mode auto bypass retry', async () => {
    const db = createFixture();
    let runner;
    try {
      createSession(db, { id: 's-agy-retry', title: 'Agy Retry Delivery', engine: 'agy' });
      const { spawn, calls, children } = makeFakeCliSpawn();
      runner = createRunner({ db, spawn, env: {} });

      const delivered = [];
      const p = runner.send('s-agy-retry', 'Run deploy check', {
        onPromptDelivered: (payload) => delivered.push(payload),
      });

      await flushTicks();
      const userTurn = getTurns(db, 's-agy-retry')[0];
      assert.equal(userTurn.role, 'user');
      assert.deepEqual(delivered, [{ sessionId: 's-agy-retry', turnId: userTurn.id }]);

      // Simulate --mode auto unavailable triggering internal _agyBypassRetry
      children[0].stderr.write('warning: --mode auto is not available for this account\n');
      finishChild(
        children[0],
        [
          { event: 'init', conversation_id: 'agy-c1' },
          {
            event: 'result',
            result: {
              conversation_id: 'agy-c1',
              status: 'SUCCESS',
              response: '',
              denied_actions: [{ action: 'command', display_name: 'Bash' }],
            },
          },
        ],
        0,
      );

      await flushTicks();
      assert.equal(calls.length, 2);
      assert.ok(calls[1].args.includes('--dangerously-skip-permissions'));

      finishChild(
        children[1],
        [
          { event: 'init', conversation_id: 'agy-c1' },
          { event: 'result', result: { conversation_id: 'agy-c1', status: 'SUCCESS', response: 'Done!' } },
        ],
        0,
      );

      const res = await p;
      assert.equal(res.status, 'idle');
      assert.deepEqual(delivered, [{ sessionId: 's-agy-retry', turnId: userTurn.id }]);
    } finally {
      runner?.shutdown();
      db.close();
    }
  });

  it('never invokes onPromptDelivered on CLI failed spawn or failed stdin write', async () => {
    const db = createFixture();
    const tmp = mkdtempSync(join(tmpdir(), 'relie-cli-fail-'));
    let runner;
    try {
      createSession(db, { id: 's-cli-sync-throw', title: 'Sync Throw', engine: 'claude' });
      createSession(db, { id: 's-cli-micro-err', title: 'Microtask Err', engine: 'claude' });
      createSession(db, { id: 's-cli-sync-err', title: 'Immediate Err', engine: 'claude' });
      createSession(db, { id: 's-agy-real-enoent', title: 'Real Agy ENOENT', engine: 'agy' });
      createSession(db, { id: 's-cli-write-throw', title: 'Write Throw', engine: 'claude' });
      createSession(db, { id: 's-cli-write-cb-err', title: 'Write Cb Err', engine: 'claude' });
      createSession(db, { id: 's-cli-stdin-destroyed', title: 'Stdin Destroyed', engine: 'claude' });
      createSession(db, { id: 's-cli-stdin-abort', title: 'Stdin Abort Mid-Write', engine: 'claude' });

      const delivered = [];
      const record = (payload) => delivered.push(payload);

      // 1. Synchronous spawn throw
      const rThrow = createRunner({
        db,
        env: {},
        spawn: () => {
          throw Object.assign(new Error('spawn EACCES'), { code: 'EACCES' });
        },
      });
      await assert.rejects(rThrow.send('s-cli-sync-throw', 'Hello', { onPromptDelivered: record }), /EACCES/);

      // 2. Async spawn error on microtask
      const { spawn: spawnMicroErr } = makeFakeCliSpawn({
        onSpawn(child) {
          queueMicrotask(() => {
            child.emit('error', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }));
          });
        },
      });
      const rMicroErr = createRunner({ db, spawn: spawnMicroErr, env: {} });
      await assert.rejects(rMicroErr.send('s-cli-micro-err', 'Hello', { onPromptDelivered: record }), /ENOENT/);

      // 3. Immediate synchronous child.emit('error') right after send()
      const { spawn: spawnImmErr, children: immChildren } = makeFakeCliSpawn();
      const rImmErr = createRunner({ db, spawn: spawnImmErr, env: {} });
      const pImm = rImmErr.send('s-cli-sync-err', 'Hello', { onPromptDelivered: record });
      immChildren[0].emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
      await assert.rejects(pImm, /ENOENT/);

      // 4. Real OS nodeSpawn ENOENT (pid === undefined)
      const rRealEnoent = createRunner({
        db,
        env: { RELIE_AGY_BIN: join(tmp, 'nonexistent-agy-binary.exe') },
      });
      await assert.rejects(rRealEnoent.send('s-agy-real-enoent', 'Hello', { onPromptDelivered: record }), /ENOENT/);

      // 5. Synchronous stdin.write throw
      const { spawn: spawnWriteThrow } = makeFakeCliSpawn({
        onSpawn(child) {
          child.stdin.write = () => {
            throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
          };
        },
      });
      const rWriteThrow = createRunner({ db, spawn: spawnWriteThrow, env: {} });
      await assert.rejects(rWriteThrow.send('s-cli-write-throw', 'Hello', { onPromptDelivered: record }), /EPIPE/);

      // 6. Async Writable callback EPIPE error
      const { spawn: spawnWriteCbErr } = makeFakeCliSpawn({
        onSpawn(child) {
          child.stdin = new Writable({
            write(_chunk, _enc, cb) {
              process.nextTick(() => cb(Object.assign(new Error('broken pipe'), { code: 'EPIPE' })));
            },
          });
        },
      });
      const rWriteCbErr = createRunner({ db, spawn: spawnWriteCbErr, env: {} });
      await assert.rejects(
        rWriteCbErr.send('s-cli-write-cb-err', 'Hello', { onPromptDelivered: record }),
        /broken pipe/,
      );

      // 7. Destroyed stdin before write
      const { spawn: spawnDestroyed } = makeFakeCliSpawn({
        onSpawn(child) {
          child.stdin.destroy();
        },
      });
      const rDestroyed = createRunner({ db, spawn: spawnDestroyed, env: {} });
      await assert.rejects(
        rDestroyed.send('s-cli-stdin-destroyed', 'Hello', { onPromptDelivered: record }),
        /not writable/,
      );

      // 8. Stdin destroyed mid-write without error argument before write callback completes
      const { spawn: spawnMidAbort } = makeFakeCliSpawn({
        onSpawn(child) {
          child.stdin = new Writable({
            write() {
              // Slow write aborted by destroy()
              queueMicrotask(() => child.stdin.destroy());
            },
          });
        },
      });
      runner = createRunner({ db, spawn: spawnMidAbort, env: {} });
      await assert.rejects(
        runner.send('s-cli-stdin-abort', 'Hello', { onPromptDelivered: record }),
        /closed before prompt write completed/,
      );

      await flushTicks();
      assert.deepEqual(delivered, []);
    } finally {
      runner?.shutdown();
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('distinguishes active handoff from preparation/queuing, pre-spawn rejection, queue removal, and stop() cancellation', async () => {
    const db = createFixture();
    let runner;
    try {
      createSession(db, { id: 's-queue', title: 'Queue & Cancel', engine: 'claude' });
      const { spawn, children } = makeFakeCliSpawn();
      runner = createRunner({ db, spawn, env: {}, allowBypass: false });

      const events = [];

      // Pre-spawn rejections never invoke callback
      await assert.rejects(
        runner.send('missing-session', 'Hi', { onPromptDelivered: (d) => events.push(['missing', d]) }),
        /Session not found/,
      );
      await assert.rejects(
        runner.send('s-queue', '   ', { onPromptDelivered: (d) => events.push(['empty', d]) }),
        /non-empty/,
      );
      await assert.rejects(
        runner.send('s-queue', 'Hi', {
          permissionMode: 'bypassPermissions',
          onPromptDelivered: (d) => events.push(['bypass', d]),
        }),
        /Bypass permission mode is not allowed/,
      );
      assert.deepEqual(events, []);

      // Start Turn 1
      const p1 = runner.send('s-queue', 'Turn 1', {
        onPromptDelivered: (d) => events.push(['t1', d]),
      });
      await flushTicks();
      assert.equal(events.length, 1);
      assert.equal(events[0][0], 't1');

      // queue: false rejection while busy
      await assert.rejects(
        runner.send('s-queue', 'No queue', {
          queue: false,
          onPromptDelivered: (d) => events.push(['no-queue', d]),
        }),
        /already running/,
      );

      // Enqueue Turn 2 (will be cancelled via removeQueueItem) and Turn 3 (will drain)
      const p2 = runner.send('s-queue', 'Turn 2', {
        onPromptDelivered: (d) => events.push(['t2', d]),
      });
      let refreshed = 0;
      const p3 = runner.send('s-queue', 'Turn 3', {
        refreshQueuedTurn: () => { refreshed++; return {note: 'refreshed'}; },
        onPromptDelivered: (d) => events.push(['t3', d]),
      });

      await flushTicks();
      // While queued (preparation), neither t2 nor t3 has been delivered!
      assert.equal(events.length, 1);

      assert.equal(refreshed, 0);
      // Cancel t2 from queue
      runner.removeQueueItem('s-queue', 0);
      assert.deepEqual(await p2, { cancelled: true, status: 'cancelled' });
      assert.equal(events.length, 1);

      // Finish Turn 1 -> Turn 3 drains and delivers with its own user turnId
      finishChild(children[0], [{ type: 'result', result: 'Done 1' }], 0);
      await p1;
      await flushTicks();

      assert.equal(events.length, 2);
      assert.equal(refreshed, 1);
      assert.equal(events[1][0], 't3');
      const turn3Row = getTurns(db, 's-queue').find((t) => t.role === 'user' && t.text === 'Turn 3');
      assert.ok(turn3Row);
      assert.deepEqual(events[1][1], { sessionId: 's-queue', turnId: turn3Row.id });

      // Enqueue Turn 4 and cancel via stop()
      const p4 = runner.send('s-queue', 'Turn 4', {
        onPromptDelivered: (d) => events.push(['t4', d]),
      });
      runner.stop('s-queue');
      assert.deepEqual(await p4, { cancelled: true, status: 'stopped' });
      await p3;

      // Turn 3 was already delivered once before stop(), Turn 2 and Turn 4 were never delivered
      assert.deepEqual(
        events.map(([tag]) => tag),
        ['t1', 't3'],
      );
    } finally {
      runner?.shutdown();
      db.close();
    }
  });
});

describe('runner opts.onPromptDelivered — Codex', () => {
  it('invokes onPromptDelivered once after Codex stdin write/end handoff (including real child process and ACP workspace mode)', async () => {
    const db = createFixture();
    const tmp = mkdtempSync(join(tmpdir(), 'relie-codex-delivery-'));
    let runner;
    try {
      writeFileSync(join(tmp, 'settings.json'), JSON.stringify({ acpMode: 'on' }));
      createSession(db, { id: 's-codex-fake', title: 'Codex Fake', engine: 'codex' });
      createSession(db, { id: 's-codex-real', title: 'Codex Real Process', engine: 'codex' });

      // 1. Fake Codex child with 1-arg plain object stdin stub (matching codex-support.test.mjs)
      const stubCalls = [];
      const stubDelivered = [];
      const rStub = createRunner({
        db,
        workspace: tmp,
        env: { RELIE_CODEX_BIN: '/fake/codex' },
        spawn: (cmd, args) => {
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.stdinChunks = [];
          child.stdinEnded = false;
          child.stdin = {
            write: (chunk) => {
              child.stdinChunks.push(String(chunk));
            },
            end: () => {
              child.stdinEnded = true;
            },
          };
          stubCalls.push({ cmd, args, child });
          queueMicrotask(() => {
            child.stdout.emit('data', `${JSON.stringify({ type: 'thread.started', thread_id: 'thr-1' })}\n`);
            child.stdout.emit(
              'data',
              `${JSON.stringify({
                type: 'item.completed',
                item: { id: 'm1', type: 'agent_message', text: 'Codex reply', phase: 'final_answer' },
              })}\n`,
            );
            child.stdout.emit('data', `${JSON.stringify({ type: 'turn.completed' })}\n`);
            child.emit('close', 0, null);
          });
          return child;
        },
      });

      const resStub = await rStub.send('s-codex-fake', 'Audit codex', {
        note: '\n\nInjected rule',
        transport: 'acp',
        onPromptDelivered: (payload) => stubDelivered.push(payload),
      });
      assert.equal(resStub.status, 'idle');
      assert.equal(stubCalls[0].child.stdinChunks.join(''), 'Audit codex\n\nInjected rule');
      assert.equal(stubCalls[0].child.stdinEnded, true);
      const fakeUserTurn = getTurns(db, 's-codex-fake').find((t) => t.role === 'user');
      assert.deepEqual(stubDelivered, [{ sessionId: 's-codex-fake', turnId: fakeUserTurn.id }]);

      // 2. Real OS subprocess via nodeSpawn (node.exe executing `exec` script in cwd)
      const fakeCodexExecScript = join(tmp, 'exec');
      writeFileSync(
        fakeCodexExecScript,
        [
          "let input = '';",
          "process.stdin.setEncoding('utf8');",
          "process.stdin.on('data', (c) => { input += c; });",
          "process.stdin.on('end', () => {",
          "  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr-real-1' }) + '\\n');",
          "  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'Got: ' + input.trim(), phase: 'final_answer' } }) + '\\n');",
          "  process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');",
          '});',
        ].join('\n'),
      );

      const realDelivered = [];
      runner = createRunner({
        db,
        workspace: tmp,
        env: { ...process.env, RELIE_CODEX_BIN: process.execPath },
      });
      const resReal = await runner.send('s-codex-real', 'Real codex prompt', {
        cwd: tmp,
        onPromptDelivered: (payload) => realDelivered.push(payload),
      });
      assert.equal(resReal.status, 'idle');
      assert.equal(resReal.cliId, 'thr-real-1');
      const realTurns = getTurns(db, 's-codex-real');
      assert.equal(realTurns[0].role, 'user');
      assert.equal(realTurns[1].text, 'Got: Real codex prompt');
      assert.deepEqual(realDelivered, [{ sessionId: 's-codex-real', turnId: realTurns[0].id }]);
    } finally {
      runner?.shutdown();
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('never invokes onPromptDelivered on Codex failed spawn or failed stdin write/end', async () => {
    const db = createFixture();
    const tmp = mkdtempSync(join(tmpdir(), 'relie-codex-fail-'));
    let runner;
    try {
      createSession(db, { id: 's-codex-enoent', title: 'Codex ENOENT', engine: 'codex' });
      createSession(db, { id: 's-codex-throw', title: 'Codex Spawn Throw', engine: 'codex' });
      createSession(db, { id: 's-codex-write-err', title: 'Codex Write Err', engine: 'codex' });
      createSession(db, { id: 's-codex-end-err', title: 'Codex End Throw', engine: 'codex' });

      const delivered = [];
      const record = (payload) => delivered.push(payload);

      // 1. Real nodeSpawn ENOENT
      const rEnoent = createRunner({
        db,
        env: { RELIE_CODEX_BIN: join(tmp, 'missing-codex-binary.exe') },
      });
      await assert.rejects(
        rEnoent.send('s-codex-enoent', 'Run codex', { onPromptDelivered: record }),
        /ENOENT/,
      );

      // 2. Sync spawn throw
      const rThrow = createRunner({
        db,
        env: { RELIE_CODEX_BIN: '/fake/codex' },
        spawn: () => {
          throw new Error('codex spawn failed');
        },
      });
      await assert.rejects(
        rThrow.send('s-codex-throw', 'Run codex', { onPromptDelivered: record }),
        /codex spawn failed/,
      );

      // 3. Stdin write callback error (EPIPE)
      const { spawn: spawnWriteErr } = makeFakeCliSpawn({
        onSpawn(child) {
          child.stdin = new Writable({
            write(_chunk, _enc, cb) {
              cb(Object.assign(new Error('codex pipe closed'), { code: 'EPIPE' }));
            },
          });
        },
      });
      const rWriteErr = createRunner({
        db,
        spawn: spawnWriteErr,
        env: { RELIE_CODEX_BIN: '/fake/codex' },
      });
      await assert.rejects(
        rWriteErr.send('s-codex-write-err', 'Run codex', { onPromptDelivered: record }),
        /codex pipe closed/,
      );

      // 4. Stdin end() synchronous throw
      const { spawn: spawnEndErr } = makeFakeCliSpawn({
        onSpawn(child) {
          child.stdin = {
            write: () => true,
            end: () => {
              throw new Error('codex stdin end failed');
            },
          };
        },
      });
      runner = createRunner({
        db,
        spawn: spawnEndErr,
        env: { RELIE_CODEX_BIN: '/fake/codex' },
      });
      await assert.rejects(
        runner.send('s-codex-end-err', 'Run codex', { onPromptDelivered: record }),
        /codex stdin end failed/,
      );

      await flushTicks();
      assert.deepEqual(delivered, []);
    } finally {
      runner?.shutdown();
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('runner opts.onPromptDelivered — ACP', () => {
  it('invokes onPromptDelivered once after session/prompt handoff (not during handshake) across cold, warm, and real subprocess ACP turns', async () => {
    const db = createFixture();
    const tmp = mkdtempSync(join(tmpdir(), 'relie-acp-delivery-'));
    let runner;
    let realRunner;
    try {
      createSession(db, { id: 's-acp-ok', title: 'ACP Delivery', engine: 'agy' });
      createSession(db, { id: 's-acp-real', title: 'ACP Real Process', engine: 'claude' });

      const stages = [];
      const delivered = [];
      let releasePrompt1 = null;

      const { spawn, calls } = makeFakeAcpSpawn((msg, send) => {
        stages.push(msg.method);
        if (msg.method === 'initialize') {
          assert.equal(delivered.length, 0, 'must not deliver during initialize');
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          assert.equal(delivered.length, 0, 'must not deliver during session/new');
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'acp-sess-1',
              configOptions: [{ id: 'mode', category: 'mode', type: 'select' }],
            },
          });
        } else if (msg.method === 'session/set_config_option') {
          assert.equal(delivered.length, 0, 'must not deliver during session/set_config_option');
          send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
        } else if (msg.method === 'session/prompt') {
          const text = msg.params?.prompt?.[0]?.text ?? '';
          if (text.startsWith('Cold turn')) {
            releasePrompt1 = () => {
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'acp-sess-1',
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Cold reply' } },
                },
              });
              send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            };
          } else {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'acp-sess-1',
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Warm reply' } },
              },
            });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          }
        }
      });

      runner = createRunner({ db, spawn, env: {}, acpIdleTtlMs: 60_000 });

      // Turn 1 (cold ACP): verify delivery fires right after session/prompt write BEFORE end_turn arrives
      const p1 = runner.send('s-acp-ok', 'Cold turn', {
        transport: 'acp',
        note: '\n\n[Brain context]',
        permissionMode: 'acceptEdits',
        onPromptDelivered: (payload) => delivered.push(payload),
      });

      while (!releasePrompt1) {
        await flushTicks();
      }
      await flushTicks();

      const turn1Rows = getTurns(db, 's-acp-ok');
      assert.equal(turn1Rows.length, 1);
      assert.equal(turn1Rows[0].role, 'user');
      // Delivered while turn is still waiting for agent response!
      assert.deepEqual(delivered, [{ sessionId: 's-acp-ok', turnId: turn1Rows[0].id }]);

      releasePrompt1();
      const res1 = await p1;
      assert.equal(res1.status, 'idle');
      assert.equal(delivered.length, 1);

      // Turn 2 (warm pooled ACP client): reuses same child, delivers once with Turn 2's user turnId
      const res2 = await runner.send('s-acp-ok', 'Warm turn', {
        transport: 'acp',
        permissionMode: 'acceptEdits',
        onPromptDelivered: (payload) => delivered.push(payload),
      });
      assert.equal(res2.status, 'idle');
      assert.equal(calls.length, 1, 'reused warm ACP process');

      const userTurns = getTurns(db, 's-acp-ok').filter((t) => t.role === 'user');
      assert.equal(userTurns.length, 2);
      assert.deepEqual(delivered, [
        { sessionId: 's-acp-ok', turnId: userTurns[0].id },
        { sessionId: 's-acp-ok', turnId: userTurns[1].id },
      ]);

      // Real subprocess ACP adapter test via RELIE_CLAUDE_ACP_ENTRY
      const acpAdapterScript = join(tmp, 'fake-acp-adapter.mjs');
      writeFileSync(
        acpAdapterScript,
        [
          "let buf = '';",
          "process.stdin.setEncoding('utf8');",
          "process.stdin.on('data', (chunk) => {",
          '  buf += chunk;',
          '  let idx;',
          "  while ((idx = buf.indexOf('\\n')) !== -1) {",
          '    const line = buf.slice(0, idx).trim();',
          '    buf = buf.slice(idx + 1);',
          '    if (!line) continue;',
          '    const msg = JSON.parse(line);',
          "    if (msg.method === 'initialize') {",
          "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');",
          "    } else if (msg.method === 'session/new') {",
          "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'real-acp-1' } }) + '\\n');",
          "    } else if (msg.method === 'session/prompt') {",
          "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'real-acp-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Real ACP OK' } } } }) + '\\n');",
          "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');",
          '    }',
          '  }',
          '});',
        ].join('\n'),
      );

      const realDelivered = [];
      realRunner = createRunner({
        db,
        env: { ...process.env, RELIE_CLAUDE_ACP_ENTRY: acpAdapterScript },
        acpIdleTtlMs: 0,
      });
      const resReal = await realRunner.send('s-acp-real', 'Hello real ACP', {
        transport: 'acp',
        onPromptDelivered: (payload) => realDelivered.push(payload),
      });
      assert.equal(resReal.status, 'idle');
      const realUserTurn = getTurns(db, 's-acp-real').find((t) => t.role === 'user');
      assert.deepEqual(realDelivered, [{ sessionId: 's-acp-real', turnId: realUserTurn.id }]);
    } finally {
      runner?.shutdown();
      realRunner?.shutdown();
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('never invokes onPromptDelivered on ACP failed spawn, handshake timeout/error, mid-handshake cancellation, or failed session/prompt write', async () => {
    const db = createFixture();
    const tmp = mkdtempSync(join(tmpdir(), 'relie-acp-fail-'));
    let rTimeout;
    let rModeFail;
    let rCancel;
    let rWriteThrow;
    let rWriteCbErr;
    let rWarmBroken;
    try {
      createSession(db, { id: 's-acp-spawn-throw', title: 'ACP Spawn Throw', engine: 'agy' });
      createSession(db, { id: 's-acp-real-enoent', title: 'ACP Real ENOENT', engine: 'agy' });
      createSession(db, { id: 's-acp-timeout', title: 'ACP Handshake Timeout', engine: 'agy' });
      createSession(db, { id: 's-acp-mode-refused', title: 'ACP Mode Refused', engine: 'agy' });
      createSession(db, { id: 's-acp-cancel-hs', title: 'ACP Cancel Handshake', engine: 'agy' });
      createSession(db, { id: 's-acp-write-throw', title: 'ACP Prompt Write Throw', engine: 'agy' });
      createSession(db, { id: 's-acp-write-cb-err', title: 'ACP Prompt Write EPIPE', engine: 'agy' });
      createSession(db, { id: 's-acp-warm-broken', title: 'ACP Warm Broken Stdin', engine: 'agy' });

      const delivered = [];
      const record = (payload) => delivered.push(payload);

      // 1. Synchronous spawn throw
      const rSpawnThrow = createRunner({
        db,
        env: {},
        spawn: () => {
          throw new Error('acp spawn failed');
        },
      });
      await assert.rejects(
        rSpawnThrow.send('s-acp-spawn-throw', 'Hello', { transport: 'acp', onPromptDelivered: record }),
        /acp spawn failed/,
      );

      // 2. Real OS nodeSpawn ENOENT during ACP startup
      const rRealEnoent = createRunner({
        db,
        env: { RELIE_AGY_BIN: join(tmp, 'missing-agy-acp.exe') },
      });
      const resEnoent = await rRealEnoent.send('s-acp-real-enoent', 'Hello', {
        transport: 'acp',
        onPromptDelivered: record,
      });
      assert.equal(resEnoent.status, 'error');

      // 3. Handshake timeout during initialize
      const { spawn: spawnHang } = makeFakeAcpSpawn(() => {});
      rTimeout = createRunner({ db, spawn: spawnHang, env: {} });
      const resTimeout = await rTimeout.send('s-acp-timeout', 'Hello', {
        transport: 'acp',
        handshakeTimeoutMs: 30,
        onPromptDelivered: record,
      });
      assert.equal(resTimeout.status, 'error');

      // 4. Adapter refuses permissionMode during session/set_config_option before session/prompt
      const { spawn: spawnModeFail } = makeFakeAcpSpawn((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: 'acp-m1', configOptions: [{ id: 'mode', category: 'mode' }] },
          });
        } else if (msg.method === 'session/set_config_option') {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'mode unsupported' } });
        }
      });
      rModeFail = createRunner({ db, spawn: spawnModeFail, env: {} });
      const resModeFail = await rModeFail.send('s-acp-mode-refused', 'Hello', {
        transport: 'acp',
        permissionMode: 'plan',
        onPromptDelivered: record,
      });
      assert.equal(resModeFail.status, 'error');

      // 5. Cancellation via runner.stop() while session/new handshake is in flight
      let sawSessionNew = false;
      const { spawn: spawnSlowHs } = makeFakeAcpSpawn((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          sawSessionNew = true;
          // Hold session/new open until runner.stop() cancels the turn
        }
      });
      rCancel = createRunner({ db, spawn: spawnSlowHs, env: {} });
      const pCancel = rCancel.send('s-acp-cancel-hs', 'Cancel me', {
        transport: 'acp',
        onPromptDelivered: record,
      });
      while (!sawSessionNew) {
        await flushTicks();
      }
      assert.equal(rCancel.stop('s-acp-cancel-hs'), true);
      const resCancel = await pCancel;
      assert.equal(resCancel.stopped, true);

      // 6. Cold ACP succeeds handshake, then stdin.write throws synchronously on session/prompt
      const { spawn: spawnPromptThrow } = makeFakeAcpSpawn((msg, send, child) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          // Break stdin.write right after responding to session/new so session/prompt write throws
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-wt-1' } });
          child.stdin.write = () => {
            throw Object.assign(new Error('acp prompt write EPIPE'), { code: 'EPIPE' });
          };
        }
      });
      rWriteThrow = createRunner({ db, spawn: spawnPromptThrow, env: {} });
      const resWriteThrow = await rWriteThrow.send('s-acp-write-throw', 'Hello', {
        transport: 'acp',
        onPromptDelivered: record,
      });
      assert.equal(resWriteThrow.status, 'error');

      // 7. Cold ACP succeeds handshake, then Writable callback fails asynchronously on session/prompt
      const { spawn: spawnPromptCbErr } = makeFakeAcpSpawn((msg, send, child) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-wcb-1' } });
          child.stdin = new Writable({
            write(_chunk, _enc, cb) {
              process.nextTick(() => cb(Object.assign(new Error('acp async EPIPE'), { code: 'EPIPE' })));
            },
          });
        }
      });
      rWriteCbErr = createRunner({ db, spawn: spawnPromptCbErr, env: {} });
      const resWriteCbErr = await rWriteCbErr.send('s-acp-write-cb-err', 'Hello', {
        transport: 'acp',
        onPromptDelivered: record,
      });
      assert.equal(resWriteCbErr.status, 'error');

      // 8. Warm pooled ACP client succeeds on Turn 1, then stdin is destroyed before Turn 2's session/prompt
      const warmDelivered = [];
      const { spawn: spawnWarm, calls: warmCalls } = makeFakeAcpSpawn((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-warm-1' } });
        } else if (msg.method === 'session/prompt') {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });
      rWarmBroken = createRunner({ db, spawn: spawnWarm, env: {}, acpIdleTtlMs: 60_000 });
      const resWarm1 = await rWarmBroken.send('s-acp-warm-broken', 'Turn 1 ok', {
        transport: 'acp',
        onPromptDelivered: (d) => warmDelivered.push(d),
      });
      assert.equal(resWarm1.status, 'idle');
      assert.equal(warmDelivered.length, 1);

      // Destroy the warm child's stdin right before Turn 2
      warmCalls[0].child.stdin.destroy();
      const resWarm2 = await rWarmBroken.send('s-acp-warm-broken', 'Turn 2 broken stdin', {
        transport: 'acp',
        onPromptDelivered: record,
      });
      assert.equal(resWarm2.status, 'error');
      assert.equal(warmDelivered.length, 1);

      await flushTicks();
      assert.deepEqual(delivered, []);
    } finally {
      rTimeout?.shutdown();
      rModeFail?.shutdown();
      rCancel?.shutdown();
      rWriteThrow?.shutdown();
      rWriteCbErr?.shutdown();
      rWarmBroken?.shutdown();
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
