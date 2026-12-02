import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createFixture } from './fixtures/schema.mjs';
import { readActivity } from '../src/infra/activity.mjs';
import { listProposals } from '../src/infra/db/board.mjs';
import { createSession, getSession, getTurns, setCliId, setStatus } from '../src/infra/db/sessions.mjs';
import { buildAgyArgs, buildClaudeArgs, buildRunnerCommand, createRunner } from '../src/infra/runner.mjs';

function makeFakeSpawn() {
  const calls = [];
  const children = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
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

describe('buildClaudeArgs', () => {
  it('builds base flags and optional --resume, --model, and --add-dir args', () => {
    assert.deepEqual(
      buildClaudeArgs({
        prompt: 'Hello world',
        cliId: 'cli-1',
        model: 'claude-sonnet-4-5',
        dirs: ['C:\\repos\\a', '', null, 'C:\\repos\\b'],
      }),
      [
        '-p',
        'Hello world',
        '--output-format',
        'stream-json',
        '--verbose',
        '--permission-mode',
        'acceptEdits',
        '--resume',
        'cli-1',
        '--model',
        'claude-sonnet-4-5',
        '--add-dir',
        'C:\\repos\\a',
        '--add-dir',
        'C:\\repos\\b',
      ],
    );

    assert.deepEqual(buildClaudeArgs({ prompt: 'Hi', permissionMode: 'plan' }), [
      '-p',
      'Hi',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'plan',
    ]);
  });
});

describe('createRunner', () => {
  it('spawns claude with shell:false, windowsHide:false, cleanChildEnv, and --resume/--model/--add-dir', async () => {
    const db = createFixture();
    createSession(db, { id: 's1', title: 'Test', engine: 'claude' });
    setCliId(db, 's1', 'cli-prev');
    db.prepare('UPDATE sessions SET dirs = ?2, model = ?3 WHERE id = ?1').run(
      's1',
      JSON.stringify(['C:\\repos\\relie-core']),
      'claude-opus-4-1',
    );

    const { spawn, calls, children } = makeFakeSpawn();
    const runner = createRunner({
      db,
      workspace: 'C:\\workspace',
      spawn,
      env: {
        PATH: 'C:\\Windows\\System32',
        CLAUDECODE: '1',
        CLAUDE_CODE_ENTRYPOINT: 'cli',
        CUSTOM_VAR: 'keep-me',
      },
    });

    const p = runner.send('s1', 'Inspect logs', { note: '\n\nApproved: C:\\repos\\relie-core' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'claude');
    assert.deepEqual(calls[0].args, [
      '-p',
      'Inspect logs\n\nApproved: C:\\repos\\relie-core',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'acceptEdits',
      '--resume',
      'cli-prev',
      '--model',
      'claude-opus-4-1',
      '--add-dir',
      'C:\\repos\\relie-core',
    ]);
    assert.equal(getTurns(db, 's1')[0].text, 'Inspect logs');
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.windowsHide, false);
    assert.equal(calls[0].opts.cwd, 'C:\\workspace');
    assert.equal(calls[0].opts.env.CLAUDECODE, undefined);
    assert.equal(calls[0].opts.env.CLAUDE_CODE_ENTRYPOINT, undefined);
    assert.equal(calls[0].opts.env.CUSTOM_VAR, 'keep-me');
    assert.equal(getSession(db, 's1').status, 'running');

    finishChild(children[0], [{ type: 'result', subtype: 'success', result: 'Done' }], 0);
    const res = await p;
    assert.equal(res.status, 'idle');
    assert.equal(getSession(db, 's1').status, 'idle');
  });

  it('parses chunked NDJSON to call setCliId, addTurn, and setStatus without duplicating result', async () => {
    const db = createFixture();
    createSession(db, { id: 's2', title: 'NDJSON', engine: 'claude' });

    const { spawn, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn, env: {} });

    const p = runner.send('s2', 'Explain runner');
    const child = children[0];

    const line1 = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cli-new-99' });
    const line2 = JSON.stringify({
      type: 'assistant',
      session_id: 'cli-new-99',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Part 1. ' }, { type: 'text', text: 'Part 2.' }] },
    });
    const line3 = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Part 1. Part 2.',
      session_id: 'cli-new-99',
    });

    // Split across chunks, include CRLF and invalid/empty lines.
    const payload = `${line1}\r\nnot-json\n\n${line2}\n${line3}\n`;
    const mid = Math.floor(payload.length / 2);
    child.stdout.write(payload.slice(0, mid));
    child.stdout.write(payload.slice(mid));
    child.stdout.end();
    child.stderr.end();
    child.emit('close', 0, null);

    const res = await p;
    assert.equal(res.cliId, 'cli-new-99');
    assert.equal(res.status, 'idle');

    const session = getSession(db, 's2');
    assert.equal(session.cliId, 'cli-new-99');
    assert.equal(session.status, 'idle');

    const turns = getTurns(db, 's2');
    assert.equal(turns.length, 2);
    assert.equal(turns[0].role, 'user');
    assert.equal(turns[0].text, 'Explain runner');
    assert.equal(turns[1].role, 'assistant');
    assert.equal(turns[1].text, 'Part 1. Part 2.');
  });

  it('sets status to error on non-zero exit or result.is_error without overriding closed', async () => {
    const db = createFixture();
    createSession(db, { id: 's-err', title: 'Error', engine: 'claude' });
    createSession(db, { id: 's-closed', title: 'Closed', engine: 'claude' });

    const { spawn, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn, env: {} });

    const p1 = runner.send('s-err', 'Fail please');
    finishChild(children[0], [{ type: 'result', is_error: true, result: 'Boom' }], 1);
    const res1 = await p1;
    assert.equal(res1.status, 'error');
    assert.equal(getSession(db, 's-err').status, 'error');
    assert.equal(getTurns(db, 's-err')[1].text, 'Boom');

    const p2 = runner.send('s-closed', 'Close mid-run');
    setStatus(db, 's-closed', 'closed');
    finishChild(children[1], [{ type: 'result', result: 'Late' }], 0);
    await p2;
    assert.equal(getSession(db, 's-closed').status, 'closed');
  });

  it('queues concurrent sends, supports getQueue and removeQueueItem, and drains in order', async () => {
    const db = createFixture();
    createSession(db, { id: 's-q', title: 'Queue', engine: 'claude' });

    const { spawn, calls, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn, env: {} });

    const p1 = runner.send('s-q', 'First');
    const p2 = runner.send('s-q', 'Second');
    const p3 = runner.send('s-q', 'Third');

    assert.equal(calls.length, 1);
    assert.deepEqual(runner.getQueue('s-q'), ['Second', 'Third']);

    const remaining = runner.removeQueueItem('s-q', 0);
    assert.deepEqual(remaining, ['Third']);
    assert.deepEqual(runner.getQueue('s-q'), ['Third']);
    assert.deepEqual(await p2, { cancelled: true, status: 'cancelled' });

    await assert.rejects(() => runner.send('s-q', 'Nope', { queue: false }), /already running/);

    finishChild(children[0], [{ type: 'result', result: 'Ans 1' }], 0);
    await p1;

    // Drain should now have spawned 'Third'
    assert.equal(calls.length, 2);
    assert.equal(calls[1].args[1], 'Third');
    assert.deepEqual(runner.getQueue('s-q'), []);

    finishChild(children[1], [{ type: 'result', result: 'Ans 3' }], 0);
    await p3;

    const turns = getTurns(db, 's-q').map((t) => `${t.role}:${t.text}`);
    assert.deepEqual(turns, ['user:First', 'assistant:Ans 1', 'user:Third', 'assistant:Ans 3']);
  });

  it('stop kills the active child, clears queued items, and returns status to idle', async () => {
    const db = createFixture();
    createSession(db, { id: 's-stop', title: 'Stop', engine: 'claude' });

    const { spawn, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn, env: {} });

    assert.equal(runner.stop('s-stop'), false);

    const p1 = runner.send('s-stop', 'Long task');
    const p2 = runner.send('s-stop', 'Queued task');

    assert.equal(runner.stop('s-stop'), true);
    assert.equal(children[0].killedWith, 'SIGTERM');
    assert.deepEqual(runner.getQueue('s-stop'), []);
    assert.deepEqual(await p2, { cancelled: true, status: 'stopped' });

    const res = await p1;
    assert.equal(res.stopped, true);
    assert.equal(res.status, 'idle');
    assert.equal(getSession(db, 's-stop').status, 'idle');
  });

  it('writes sidecar activity during tool_use events and clears it when the turn ends', async () => {
    const db = createFixture();
    createSession(db, { id: 's-act', title: 'Activity', engine: 'claude' });
    const ws = mkdtempSync(join(tmpdir(), 'relie-runner-act-'));

    try {
      const { spawn, children } = makeFakeSpawn();
      const runner = createRunner({ db, workspace: ws, spawn, env: {} });

      const p = runner.send('s-act', 'Update cockpit');
      assert.equal(readActivity(ws, 's-act'), null);

      children[0].stdout.write(
        `${JSON.stringify({
          type: 'assistant',
          message: {
            content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/app/cockpit.mjs' } }],
          },
        })}\n`,
      );
      children[0].stdout.write(
        `${JSON.stringify({
          type: 'assistant',
          message: {
            content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }],
          },
        })}\n`,
      );

      await new Promise((r) => setImmediate(r));
      const mid = readActivity(ws, 's-act');
      assert.ok(mid);
      assert.equal(mid.activeStep, 'Running npm test');
      assert.deepEqual(mid.bullets, ['Editing cockpit.mjs', 'Running npm test']);
      assert.deepEqual(mid.filesChanged, ['src/app/cockpit.mjs']);

      finishChild(children[0], [{ type: 'result', result: 'Done' }], 0);
      await p;
      assert.equal(readActivity(ws, 's-act'), null);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('spawns agy with agy flags and AGY_CLI_DISABLE_AUTO_UPDATE=true, and records stderr on unexpected exit', async () => {
    const db = createFixture();
    createSession(db, { id: 's-agy', title: 'Agy run', engine: 'agy' });
    db.prepare('UPDATE sessions SET model = ?1 WHERE id = ?2').run('gemini-4-neon-high', 's-agy');

    assert.deepEqual(
      buildAgyArgs({ prompt: 'Hi', cliId: 'conv-1', model: 'gemini-4-neon-high', dirs: ['/repo'] }),
      ['-p', 'Hi', '--output-format', 'stream-json', '--mode', 'auto', '--conversation', 'conv-1', '--model', 'gemini-4-neon-high', '--add-dir', '/repo'],
    );
    assert.deepEqual(
      buildAgyArgs({ prompt: 'Hi', cliId: 'conv-1', model: 'gemini-4-neon-high', dirs: ['/repo'], permissionMode: 'acceptEdits' }),
      ['-p', 'Hi', '--output-format', 'stream-json', '--mode', 'accept-edits', '--conversation', 'conv-1', '--model', 'gemini-4-neon-high', '--add-dir', '/repo'],
    );
    assert.equal(buildRunnerCommand('agy', { prompt: 'Hi' }).cmd, 'agy');

    const { spawn, calls, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn, env: {} });
    const p = runner.send('s-agy', 'Check agy');

    assert.equal(calls[0].cmd, 'agy');
    assert.equal(calls[0].opts.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.equal(calls[0].opts.windowsHide, false);

    children[0].stderr.write('model quota exceeded\n');
    finishChild(children[0], [], 1);

    const res = await p;
    assert.equal(res.status, 'error');
    const turns = getTurns(db, 's-agy');
    assert.equal(turns.length, 2);
    assert.match(turns[1].text, /agy stopped unexpectedly \(exit code 1: model quota exceeded\)/);
  });

  it('parses agy stream-json init, agent_response deltas, and result events', async () => {
    const db = createFixture();
    createSession(db, { id: 's-agy-ok', title: 'Agy ok', engine: 'agy' });

    const { spawn, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn, env: {} });
    const p = runner.send('s-agy-ok', 'Say hello');

    finishChild(
      children[0],
      [
        { event: 'init', conversation_id: 'agy-conv-42', init: { model: 'gemini-4-hydrogen-medium' } },
        { event: 'step_update', step_update: { conversation_id: 'agy-conv-42', step_index: 0, state: 'DONE', step_type: 'user_input' } },
        { event: 'step_update', step_update: { conversation_id: 'agy-conv-42', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Hello ' } },
        { event: 'step_update', step_update: { conversation_id: 'agy-conv-42', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'world!' } },
        { event: 'result', result: { conversation_id: 'agy-conv-42', status: 'SUCCESS', response: 'Hello world!' } },
      ],
      0,
    );

    const res = await p;
    assert.equal(res.status, 'idle');
    assert.equal(res.cliId, 'agy-conv-42');
    assert.equal(getSession(db, 's-agy-ok').cliId, 'agy-conv-42');
    const turns = getTurns(db, 's-agy-ok');
    assert.deepEqual(
      turns.map((t) => `${t.role}:${t.text}`),
      ['user:Say hello', 'assistant:Hello world!'],
    );
  });

  it('reports agy denied_actions on exit 0 as an error turn instead of silent idle', async () => {
    const db = createFixture();
    createSession(db, { id: 's-agy-deny', title: 'Agy deny', engine: 'agy' });

    const { spawn, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn, env: {} });
    const p = runner.send('s-agy-deny', 'Run tests');

    children[0].stderr.write('jetski: no output produced — tool auto-denied\n');
    finishChild(
      children[0],
      [
        { event: 'init', conversation_id: 'agy-conv-99' },
        {
          event: 'result',
          result: {
            conversation_id: 'agy-conv-99',
            status: 'SUCCESS',
            response: '',
            denied_actions: [{ action: 'command', display_name: 'Bash' }],
          },
        },
      ],
      0,
    );

    const res = await p;
    assert.equal(res.status, 'error');
    assert.equal(getSession(db, 's-agy-deny').cliId, 'agy-conv-99');
    const turns = getTurns(db, 's-agy-deny');
    assert.equal(turns.length, 2);
    assert.match(turns[1].text, /agy stopped unexpectedly \(denied permission for: Bash: jetski: no output produced/);
  });

  it('extracts <next-steps> wave proposals into the proposals table for the session goal', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO goals (id, project, title, status, created_at) VALUES (50, 'relie', 'Migrate config', 'working', '2026-12-01T00:00:00Z')").run();
    createSession(db, { id: 's-wave', title: 'Batch plan', engine: 'agy', project: 'relie', goalId: 50 });

    const { spawn, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn, env: {} });
    const p = runner.send('s-wave', '/batch-plan');

    const reply = [
      'Here is the wave plan.',
      '',
      '<next-steps>',
      '- [Wave 1] Add links DB module',
      '- [Wave 1] Add projects DB module',
      '- [Wave 2] Wire Config tab in cockpit',
      '</next-steps>',
    ].join('\n');

    finishChild(
      children[0],
      [
        { event: 'init', conversation_id: 'agy-conv-wave' },
        { event: 'step_update', step_update: { conversation_id: 'agy-conv-wave', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: reply } },
        { event: 'result', result: { conversation_id: 'agy-conv-wave', status: 'SUCCESS', response: reply } },
      ],
      0,
    );

    await p;
    const turns = getTurns(db, 's-wave');
    assert.equal(turns[1].text, 'Here is the wave plan.');

    const proposals = listProposals(db).filter((prop) => prop.goal === 50);
    assert.deepEqual(
      proposals.map((prop) => prop.text),
      [
        '[Wave 1] Add links DB module',
        '[Wave 1] Add projects DB module',
        '[Wave 2] Wire Config tab in cockpit',
      ],
    );
  });
});
