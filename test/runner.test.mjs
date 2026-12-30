import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { createFixture } from './fixtures/schema.mjs';
import { readActivity } from '../src/infra/activity.mjs';
import { listProposals } from '../src/infra/db/board.mjs';
import { createSession, getSession, getTurns, setCliId, setStatus } from '../src/infra/db/sessions.mjs';
import {
  buildAgyArgs,
  buildClaudeArgs,
  buildClaudePreToolUseCommand,
  buildRunnerCommand,
  CLAUDE_AUTOCOMPACT_TOKENS,
  CLAUDE_DISALLOWED_TOOLS,
  CLAUDE_EFFICIENCY_SYSTEM_PROMPT,
  CLAUDE_SESSION_SETTINGS,
  buildClaudeSettings,
  createRunner,
  readWorkspacePermissionMode,
} from '../src/infra/runner.mjs';
import { RELIE_BIN } from '../src/app/windows.mjs';

function makeFakeSpawn() {
  const calls = [];
  const children = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdinChunks = [];
    child.stdinEnded = false;
    child.stdin.on('data', (chunk) => {
      child.stdinChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });
    child.stdin.on('finish', () => {
      child.stdinEnded = true;
    });
    child.readStdinLines = () =>
      child.stdinChunks
        .join('')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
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
  it('passes an explicit session effort and otherwise keeps the CLI default', () => {
    const args = buildClaudeArgs({ effort: 'high' });
    assert.equal(args[args.indexOf('--effort') + 1], 'high');
    assert.ok(!buildClaudeArgs().includes('--effort'));
  });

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
        '--output-format',
        'stream-json',
        '--input-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--permission-mode',
        'auto',
        '--permission-prompt-tool',
        'stdio',
        '--no-chrome',
        '--prompt-suggestions',
        'false',
        '--autocompact',
        String(CLAUDE_AUTOCOMPACT_TOKENS),
        '--disallowedTools',
        CLAUDE_DISALLOWED_TOOLS.join(','),
        '--settings',
        CLAUDE_SESSION_SETTINGS,
        '--append-system-prompt',
        CLAUDE_EFFICIENCY_SYSTEM_PROMPT,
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
      '--output-format',
      'stream-json',
      '--input-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-mode',
      'plan',
      '--permission-prompt-tool',
      'stdio',
      '--no-chrome',
      '--prompt-suggestions',
      'false',
      '--autocompact',
      String(CLAUDE_AUTOCOMPACT_TOKENS),
      '--disallowedTools',
      CLAUDE_DISALLOWED_TOOLS.join(','),
      '--settings',
      CLAUDE_SESSION_SETTINGS,
      '--append-system-prompt',
      CLAUDE_EFFICIENCY_SYSTEM_PROMPT,
    ]);
  });
});

describe('runner chrome option', () => {
  it('passes --chrome instead of --no-chrome only when the turn asks for it', async () => {
    const db = createFixture();
    createSession(db, { id: 's-chrome', title: 'Chrome', engine: 'claude' });
    const { spawn, calls, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn, env: {} });
    for (const chrome of [true, undefined]) {
      const p = runner.send('s-chrome', 'Hi', { chrome });
      const { args } = calls.at(-1);
      assert.equal(args.includes('--chrome'), chrome === true);
      assert.equal(args.includes('--no-chrome'), chrome !== true);
      finishChild(children.at(-1), [{ type: 'result', subtype: 'success', result: 'ok' }], 0);
      await p;
    }
  });
});

describe('permission mode resolution', () => {
  it('uses workspace settings.json permissionMode, with the session override winning', async () => {
    const { writeFileSync } = await import('node:fs');
    const ws = mkdtempSync(join(tmpdir(), 'relie-perm-'));
    try {
      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ permissionMode: 'bypassPermissions' }));
      assert.equal(readWorkspacePermissionMode(ws), 'bypassPermissions');
      assert.equal(readWorkspacePermissionMode(join(ws, 'missing')), null);

      const db = createFixture();
      createSession(db, { id: 's1', title: 'T', engine: 'claude' });
      createSession(db, { id: 's2', title: 'T', engine: 'claude' });
      db.prepare("UPDATE sessions SET permission_mode = 'plan' WHERE id = 's2'").run();
      const { spawn, calls } = makeFakeSpawn();
      const runner = createRunner({ db, workspace: ws, spawn, env: {} });
      runner.send('s1', 'a');
      runner.send('s2', 'b');
      const modeOf = (args) => args[args.indexOf('--permission-mode') + 1];
      assert.equal(modeOf(calls[0].args), 'bypassPermissions');
      assert.equal(modeOf(calls[1].args), 'plan');
      runner.stop('s1');
      runner.stop('s2');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('supports agyPermissionMode bypassPermissions (--dangerously-skip-permissions) independently of claude', async () => {
    const { writeFileSync } = await import('node:fs');
    const ws = mkdtempSync(join(tmpdir(), 'relie-agy-perm-'));
    try {
      writeFileSync(
        join(ws, 'settings.json'),
        JSON.stringify({ permissionMode: 'auto', agyPermissionMode: 'bypassPermissions' }),
      );
      assert.equal(readWorkspacePermissionMode(ws, 'claude'), 'auto');
      assert.equal(readWorkspacePermissionMode(ws, 'agy'), 'bypassPermissions');

      const db = createFixture();
      createSession(db, { id: 's-c', title: 'Claude', engine: 'claude' });
      createSession(db, { id: 's-a', title: 'Agy', engine: 'agy' });
      const { spawn, calls } = makeFakeSpawn();
      const runner = createRunner({ db, workspace: ws, spawn, env: {} });
      runner.send('s-c', 'hello');
      runner.send('s-a', 'hello');

      assert.equal(calls[0].cmd, 'claude');
      assert.equal(calls[0].args[calls[0].args.indexOf('--permission-mode') + 1], 'auto');

      assert.equal(calls[1].cmd, 'agy');
      assert.ok(calls[1].args.includes('--dangerously-skip-permissions'));
      assert.ok(!calls[1].args.includes('--mode'));

      runner.stop('s-c');
      runner.stop('s-a');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('registers Claude PreToolUse hook in CLI --settings with absolute quoted paths, workspace, and RELIE_SESSION_ID while preserving MCP, Chrome, and other engines', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie claude hook '));
    const mcpPath = join(ws, '.mcp.json');
    writeFileSync(
      mcpPath,
      JSON.stringify({ mcpServers: { localTool: { command: 'node', args: ['tool.mjs'] } } }),
    );
    const db = createFixture();
    try {
      createSession(db, { id: 's-claude-hook', title: 'Claude Hook', engine: 'claude' });
      createSession(db, { id: 's-codex-keep', title: 'Codex Keep', engine: 'codex' });
      const { spawn, calls, children } = makeFakeSpawn();
      const runner = createRunner({ db, workspace: ws, spawn, env: {} });

      const pClaude = runner.send('s-claude-hook', 'Check hooks', { chrome: true });
      const claudeCall = calls[0];
      assert.equal(claudeCall.cmd, 'claude');
      assert.ok(claudeCall.args.includes('--chrome'));
      assert.equal(claudeCall.args[claudeCall.args.indexOf('--mcp-config') + 1], mcpPath);
      assert.equal(claudeCall.opts.env.RELIE_SESSION_ID, 's-claude-hook');

      const settingsRaw = claudeCall.args[claudeCall.args.indexOf('--settings') + 1];
      const settings = JSON.parse(settingsRaw);
      assert.equal(settings.env?.RELIE_SESSION_ID, 's-claude-hook');
      assert.ok(settings.allowedMcpServers.some((e) => e.serverUrl === 'https://*'));
      assert.deepEqual(settings.allowedMcpServers.at(-1), { serverCommand: ['node', 'tool.mjs'] });

      const preToolUse = settings.hooks?.PreToolUse;
      assert.ok(Array.isArray(preToolUse) && preToolUse.length === 1);
      assert.equal(preToolUse[0].matcher, '*');
      assert.equal(preToolUse[0].hooks[0].type, 'command');
      const expectedCmd = buildClaudePreToolUseCommand({ workspace: ws });
      assert.equal(preToolUse[0].hooks[0].command, expectedCmd);
      assert.ok(isAbsolute(process.execPath));
      assert.ok(isAbsolute(RELIE_BIN));
      assert.equal(
        expectedCmd,
        `"${resolve(process.execPath)}" "${resolve(RELIE_BIN)}" hook --engine claude --workspace "${resolve(ws)}"`,
      );

      finishChild(children[0], [{ type: 'result', subtype: 'success', result: 'ok' }], 0);
      await pClaude;

      const pCodex = runner.send('s-codex-keep', 'Run codex');
      assert.ok(!calls[1].args.includes('--settings'));
      finishChild(children[1], [{ type: 'turn.completed' }], 0);
      await pCodex;
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('createRunner', () => {
  it('spawns claude with stdio pipe, stream-json stdin prompt, cleanChildEnv, and --resume/--model/--add-dir', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'runner-delivery-'));
    const db = createFixture();
    try {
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
      workspace: workspace,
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
      '--output-format',
      'stream-json',
      '--input-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-mode',
      'auto',
      '--permission-prompt-tool',
      'stdio',
      '--no-chrome',
      '--prompt-suggestions',
      'false',
      '--autocompact',
      String(CLAUDE_AUTOCOMPACT_TOKENS),
      '--disallowedTools',
      CLAUDE_DISALLOWED_TOOLS.join(','),
      '--settings',
      buildClaudeSettings({ workspace: workspace, sessionId: 's1' }),
      '--append-system-prompt',
      CLAUDE_EFFICIENCY_SYSTEM_PROMPT,
      '--resume',
      'cli-prev',
      '--model',
      'claude-opus-4-1',
      '--add-dir',
      'C:\\repos\\relie-core',
    ]);
    assert.deepEqual(calls[0].opts.stdio, ['pipe', 'pipe', 'pipe']);
    assert.equal(children[0].stdin.writableEnded, false);
    assert.deepEqual(children[0].readStdinLines(), [
      {
        type: 'user',
        message: { role: 'user', content: 'Inspect logs\n\nApproved: C:\\repos\\relie-core' },
      },
    ]);
    assert.equal(getTurns(db, 's1')[0].text, 'Inspect logs');
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.windowsHide, false);
    assert.equal(calls[0].opts.cwd, workspace);
    assert.equal(calls[0].opts.env.CLAUDECODE, undefined);
    assert.equal(calls[0].opts.env.CLAUDE_CODE_ENTRYPOINT, undefined);
    assert.equal(calls[0].opts.env.ENABLE_CLAUDEAI_MCP_SERVERS, undefined);
    assert.equal(calls[0].opts.env.CUSTOM_VAR, 'keep-me');
    assert.equal(calls[0].opts.env.RELIE_SESSION_ID, 's1');
    assert.equal(getSession(db, 's1').status, 'running');

    finishChild(children[0], [{ type: 'result', subtype: 'success', result: 'Done' }], 0);
    const res = await p;
    assert.equal(children[0].stdin.writableEnded, true);
    assert.equal(res.status, 'idle');
    assert.equal(getSession(db, 's1').status, 'idle');
    } finally { db.close(); rmSync(workspace, {recursive:true, force:true}); }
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
    assert.deepEqual(children[1].readStdinLines(), [
      { type: 'user', message: { role: 'user', content: 'Third' } },
    ]);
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

  it('drains a redirect prompt sent right after stop() before the stopped child exits', async () => {
    const db = createFixture();
    createSession(db, { id: 's-redir', title: 'Redirect', engine: 'claude' });

    const { spawn, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn, env: {} });

    const p1 = runner.send('s-redir', 'Old task');
    const pOldQueued = runner.send('s-redir', 'Stale queued task');

    // Override kill so child 0 does not close synchronously (simulates real OS process exit delay).
    children[0].kill = (sig = 'SIGTERM') => {
      children[0].killedWith = sig;
      return true;
    };

    assert.equal(runner.stop('s-redir'), true);
    assert.equal(children[0].killedWith, 'SIGTERM');
    assert.deepEqual(await pOldQueued, { cancelled: true, status: 'stopped' });

    // Send redirect message immediately while child 0 is still shutting down.
    const pRedirect = runner.send('s-redir', 'Do this instead');
    assert.equal(children.length, 1);

    // Once child 0 finishes closing, the redirect turn must drain and spawn immediately.
    finishChild(children[0], [], null);
    const res1 = await p1;
    assert.equal(res1.stopped, true);

    assert.equal(children.length, 2, 'redirect prompt must spawn a new turn after stopped child exits');
    assert.equal(getSession(db, 's-redir').status, 'running');
    assert.equal(getTurns(db, 's-redir').at(-1)?.text, 'Do this instead');

    finishChild(children[1], [{ type: 'result', subtype: 'success', result: 'Redirected OK' }], 0);
    const res2 = await pRedirect;
    assert.equal(res2.status, 'idle');
    assert.equal(getSession(db, 's-redir').status, 'idle');
  });

  it('writes sidecar activity during tool_use events and clears it when the turn ends', async () => {
    const db = createFixture();
    createSession(db, { id: 's-act', title: 'Activity', engine: 'claude' });
    const ws = mkdtempSync(join(tmpdir(), 'relie-runner-act-'));

    try {
      const { spawn, children } = makeFakeSpawn();
      const runner = createRunner({ db, workspace: ws, spawn, env: {} });

      const p = runner.send('s-act', 'Update cockpit');
      const initial = readActivity(ws, 's-act');
      assert.ok(initial, 'writes initial starting activity immediately');
      assert.equal(initial.phase, 'starting');
      assert.equal(initial.activeStep, 'Starting claude…');
      assert.ok(initial.startedAt);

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
    assert.deepEqual(
      buildAgyArgs({ prompt: 'Hi', cliId: 'conv-1', model: 'gemini-4-neon-high', dirs: ['/repo'], permissionMode: 'bypassPermissions' }),
      ['-p', 'Hi', '--output-format', 'stream-json', '--dangerously-skip-permissions', '--conversation', 'conv-1', '--model', 'gemini-4-neon-high', '--add-dir', '/repo'],
    );
    assert.deepEqual(
      buildAgyArgs({ prompt: 'Hi', permissionMode: 'dangerously-skip-permissions' }),
      ['-p', 'Hi', '--output-format', 'stream-json', '--dangerously-skip-permissions'],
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

  it('retries agy once with --dangerously-skip-permissions when --mode auto is unavailable for the account', async () => {
    const db = createFixture();
    createSession(db, { id: 's-agy-fallback', title: 'Agy fallback', engine: 'agy' });

    const { spawn, calls, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn, env: {} });
    const p = runner.send('s-agy-fallback', 'Commit changes');

    assert.ok(calls[0].args.includes('--mode'));
    assert.ok(calls[0].args.includes('auto'));
    children[0].stderr.write('warning: --mode auto is not available for this account; continuing in the default mode.\n');
    finishChild(
      children[0],
      [
        { event: 'init', conversation_id: 'agy-conv-fb' },
        {
          event: 'result',
          result: {
            conversation_id: 'agy-conv-fb',
            status: 'SUCCESS',
            response: '',
            denied_actions: [{ action: 'command', display_name: 'Bash' }],
          },
        },
      ],
      0,
    );

    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 2);
    assert.ok(calls[1].args.includes('--dangerously-skip-permissions'));
    assert.ok(!calls[1].args.includes('--mode'));

    finishChild(
      children[1],
      [
        { event: 'init', conversation_id: 'agy-conv-fb' },
        { event: 'step_update', step_update: { conversation_id: 'agy-conv-fb', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'Committed!' } },
        { event: 'result', result: { conversation_id: 'agy-conv-fb', status: 'SUCCESS', response: 'Committed!' } },
      ],
      0,
    );

    const res = await p;
    assert.equal(res.status, 'idle');
    const turns = getTurns(db, 's-agy-fallback');
    assert.equal(turns.length, 2);
    assert.equal(turns[0].role, 'user');
    assert.equal(turns[1].text, 'Committed!');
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

  it('handles control_request can_use_tool via onPermissionRequest allow/deny and denies when no callback is provided', async () => {
    const db = createFixture();
    createSession(db, { id: 's-perm-cb', title: 'Perm callback', engine: 'claude' });
    createSession(db, { id: 's-perm-nocb', title: 'Perm no callback', engine: 'claude' });

    const seen = [];
    const { spawn, children } = makeFakeSpawn();
    const runnerWithCb = createRunner({
      db,
      spawn,
      env: {},
      onPermissionRequest: async (req) => {
        seen.push(req);
        if (req.toolName === 'Read') return true;
        return { behavior: 'deny', message: 'No bash allowed' };
      },
    });

    const p1 = runnerWithCb.send('s-perm-cb', 'Check files');
    children[0].stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-allow',
        request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: 'a.txt' } },
      })}\n`,
    );
    children[0].stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-deny',
        request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf /' } },
      })}\n`,
    );

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(seen.length, 2);
    assert.equal(seen[0].sessionId, 's-perm-cb');
    assert.equal(seen[0].toolName, 'Read');
    assert.equal(children[0].stdin.writableEnded, false);

    assert.deepEqual(children[0].readStdinLines().slice(1), [
      {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-allow',
          response: { behavior: 'allow', updatedInput: { file_path: 'a.txt' } },
        },
      },
      {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-deny',
          response: { behavior: 'deny', message: 'No bash allowed' },
        },
      },
    ]);

    finishChild(children[0], [{ type: 'result', subtype: 'success', result: 'Done' }], 0);
    await p1;
    assert.equal(children[0].stdin.writableEnded, true);

    const runnerNoCb = createRunner({ db, spawn, env: {} });
    const p2 = runnerNoCb.send('s-perm-nocb', 'Try edit');
    children[1].stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-auto-deny',
        request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: 'b.txt' } },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 10));

    assert.deepEqual(children[1].readStdinLines().slice(1), [
      {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-auto-deny',
          response: { behavior: 'deny', message: 'Permission denied' },
        },
      },
    ]);

    finishChild(children[1], [{ type: 'result', subtype: 'success', result: 'Skipped' }], 0);
    await p2;
  });

  it('shows permission_denials from result event in the chat turns', async () => {
    const db = createFixture();
    createSession(db, { id: 's-denials', title: 'Denials', engine: 'claude' });

    const { spawn, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn, env: {} });
    const p = runner.send('s-denials', 'Run command');

    finishChild(
      children[0],
      [
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'I could not run that.' }] },
        },
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'I could not run that.',
          permission_denials: [
            { tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'npm test' } },
            { tool_name: 'Edit', tool_use_id: 'toolu_2', tool_input: { file_path: 'src/a.mjs' } },
          ],
        },
      ],
      0,
    );

    const res = await p;
    assert.equal(res.status, 'idle');
    const turns = getTurns(db, 's-denials');
    assert.deepEqual(
      turns.map((t) => `${t.role}:${t.text}`),
      [
        'user:Run command',
        'assistant:I could not run that.',
        'assistant:[permission denied] Bash (npm test), Edit (src/a.mjs)',
      ],
    );
  });

  it('tracks partial stream_event text_delta and tool_use in sidecar activity and clears on assistant/finish', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-partial-'));
    try {
      const db = createFixture();
      createSession(db, { id: 's-partial', title: 'Partial', engine: 'claude' });

      const { spawn, children } = makeFakeSpawn();
      const runner = createRunner({ db, workspace: ws, spawn, env: {} });
      const p = runner.send('s-partial', 'Analyze');

      children[0].stdout.write(
        `${JSON.stringify({
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'Read', input: { file_path: 'src/a.mjs' } } },
        })}\n`,
      );
      children[0].stdout.write(
        `${JSON.stringify({
          type: 'stream_event',
          event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Working on ' } },
        })}\n`,
      );
      children[0].stdout.write(
        `${JSON.stringify({
          type: 'stream_event',
          event: { type: 'content_block_stop', index: 1 },
        })}\n`,
      );
      await new Promise((r) => setTimeout(r, 10));

      const mid = readActivity(ws, 's-partial');
      assert.equal(mid.activeStep, 'Reading a.mjs');
      assert.deepEqual(mid.bullets, ['Reading a.mjs']);
      assert.equal(mid.partialText, 'Working on ');

      finishChild(
        children[0],
        [
          { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Working on it!' }] } },
          { type: 'result', subtype: 'success', is_error: false, result: 'Working on it!' },
        ],
        0,
      );

      await p;
      assert.equal(readActivity(ws, 's-partial'), null);
      assert.equal(getTurns(db, 's-partial').at(-1).text, 'Working on it!');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('blocks bypass permission modes when allowBypass is false', async () => {
    const { writeFileSync } = await import('node:fs');
    const ws = mkdtempSync(join(tmpdir(), 'relie-no-bypass-'));
    try {
      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ permissionMode: 'bypassPermissions' }));
      const db = createFixture();
      createSession(db, { id: 's-ws', title: 'WS bypass', engine: 'claude' });
      createSession(db, { id: 's-sess', title: 'Session bypass', engine: 'claude' });
      db.prepare("UPDATE sessions SET permission_mode = 'dangerously-skip-permissions' WHERE id = 's-sess'").run();
      createSession(db, { id: 's-ok', title: 'Accept edits', engine: 'claude' });

      const { spawn, calls, children } = makeFakeSpawn();
      const runner = createRunner({ db, workspace: ws, spawn, env: {}, allowBypass: false });

      await assert.rejects(() => runner.send('s-ws', 'hi'), /Bypass permission mode is not allowed/);
      await assert.rejects(() => runner.send('s-sess', 'hi'), /Bypass permission mode is not allowed/);
      await assert.rejects(
        () => runner.send('s-ok', 'hi', { permissionMode: 'bypassPermissions' }),
        /Bypass permission mode is not allowed/,
      );
      assert.equal(calls.length, 0);

      const p = runner.send('s-ok', 'hi', { permissionMode: 'acceptEdits' });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].args[calls[0].args.indexOf('--permission-mode') + 1], 'acceptEdits');
      finishChild(children[0], [{ type: 'result', subtype: 'success', is_error: false, result: 'ok' }], 0);
      const res = await p;
      assert.equal(res.status, 'idle');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('does not retry agy with --dangerously-skip-permissions when allowBypass is false', async () => {
    const db = createFixture();
    createSession(db, { id: 's-agy-no-retry', title: 'Agy no retry', engine: 'agy' });

    const { spawn, calls, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn, env: {}, allowBypass: false });
    const p = runner.send('s-agy-no-retry', 'Run');

    children[0].stderr.write('Error: --mode auto is not available for this account\n');
    finishChild(children[0], [], 1);

    const res = await p;
    assert.equal(res.status, 'error');
    assert.equal(calls.length, 1);
    assert.ok(!calls[0].args.includes('--dangerously-skip-permissions'));
  });

  it('loads remote MCP servers but only local ones from the workspace .mcp.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-mcp-'));
    const file = join(dir, '.mcp.json');
    writeFileSync(file, JSON.stringify({
      mcpServers: { local: { command: 'node', args: ['s.mjs'] }, remote: { type: 'http', url: 'https://x.test' } },
    }));
    try {
      const base = JSON.parse(buildClaudeSettings());
      assert.equal(base.disableClaudeAiConnectors, undefined);
      assert.ok(base.allowedMcpServers.some((e) => e.serverUrl === 'https://*'));
      assert.ok(base.allowedMcpServers.some((e) => e.serverCommand));
      const args = buildClaudeArgs({ mcpConfig: file });
      assert.ok(!args.includes('--strict-mcp-config'));
      const withLocal = JSON.parse(args[args.indexOf('--settings') + 1]);
      assert.deepEqual(withLocal.allowedMcpServers.at(-1), { serverCommand: ['node', 's.mjs'] });
      assert.equal(withLocal.allowedMcpServers.length, base.allowedMcpServers.length + 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes workspace .mcp.json when present and rotates --resume once context exceeds threshold', async () => {
    const { writeFileSync } = await import('node:fs');
    const ws = mkdtempSync(join(tmpdir(), 'relie-mcp-'));
    const mcpPath = join(ws, '.mcp.json');
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: {} }));
    try {
      const db = createFixture();
      createSession(db, { id: 's-rot', title: 'Rotate', engine: 'claude' });
      const { spawn, calls, children } = makeFakeSpawn();
      const runner = createRunner({ db, workspace: ws, spawn, env: {} });

      // Turn 1: fresh session reports 150k context tokens
      const p1 = runner.send('s-rot', 'First turn');
      assert.equal(calls[0].args[calls[0].args.indexOf('--mcp-config') + 1], mcpPath);
      assert.ok(!calls[0].args.includes('--resume'));
      finishChild(
        children[0],
        [
          {
            type: 'assistant',
            session_id: 'cli-big',
            message: {
              content: [{ type: 'text', text: 'Done 1' }],
              usage: { input_tokens: 10, cache_creation_input_tokens: 20000, cache_read_input_tokens: 130000 },
            },
          },
          { type: 'result', subtype: 'success', session_id: 'cli-big', result: 'Done 1' },
        ],
        0,
      );
      await p1;
      assert.equal(getSession(db, 's-rot').cliId, 'cli-big');

      // Turn 2: omits --resume because Turn 1 exceeded 140k context tokens
      const p2 = runner.send('s-rot', 'Second turn');
      assert.ok(!calls[1].args.includes('--resume'));
      finishChild(
        children[1],
        [{ type: 'result', subtype: 'success', session_id: 'cli-fresh', result: 'Done 2' }],
        0,
      );
      await p2;
      assert.equal(getSession(db, 's-rot').cliId, 'cli-fresh');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('registers Claude PreToolUse hook in CLI --settings with absolute quoted paths, workspace, and RELIE_SESSION_ID while preserving MCP, Chrome, and other engines', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie claude hook '));
    const mcpPath = join(ws, '.mcp.json');
    writeFileSync(
      mcpPath,
      JSON.stringify({ mcpServers: { localTool: { command: 'node', args: ['tool.mjs'] } } }),
    );
    const db = createFixture();
    try {
      createSession(db, { id: 's-claude-hook', title: 'Claude Hook', engine: 'claude' });
      createSession(db, { id: 's-codex-keep', title: 'Codex Keep', engine: 'codex' });
      const { spawn, calls, children } = makeFakeSpawn();
      const runner = createRunner({ db, workspace: ws, spawn, env: {} });

      const pClaude = runner.send('s-claude-hook', 'Check hooks', { chrome: true });
      const claudeCall = calls[0];
      assert.equal(claudeCall.cmd, 'claude');
      assert.ok(claudeCall.args.includes('--chrome'));
      assert.equal(claudeCall.args[claudeCall.args.indexOf('--mcp-config') + 1], mcpPath);
      assert.equal(claudeCall.opts.env.RELIE_SESSION_ID, 's-claude-hook');

      const settingsRaw = claudeCall.args[claudeCall.args.indexOf('--settings') + 1];
      const settings = JSON.parse(settingsRaw);
      assert.equal(settings.env?.RELIE_SESSION_ID, 's-claude-hook');
      assert.ok(settings.allowedMcpServers.some((e) => e.serverUrl === 'https://*'));
      assert.deepEqual(settings.allowedMcpServers.at(-1), { serverCommand: ['node', 'tool.mjs'] });

      const preToolUse = settings.hooks?.PreToolUse;
      assert.ok(Array.isArray(preToolUse) && preToolUse.length === 1);
      assert.equal(preToolUse[0].matcher, '*');
      assert.equal(preToolUse[0].hooks[0].type, 'command');
      const expectedCmd = buildClaudePreToolUseCommand({ workspace: ws });
      assert.equal(preToolUse[0].hooks[0].command, expectedCmd);
      assert.ok(isAbsolute(process.execPath));
      assert.ok(isAbsolute(RELIE_BIN));
      assert.equal(
        expectedCmd,
        `"${resolve(process.execPath)}" "${resolve(RELIE_BIN)}" hook --engine claude --workspace "${resolve(ws)}"`,
      );

      finishChild(children[0], [{ type: 'result', subtype: 'success', result: 'ok' }], 0);
      await pClaude;

      const pCodex = runner.send('s-codex-keep', 'Run codex');
      assert.ok(!calls[1].args.includes('--settings'));
      finishChild(children[1], [{ type: 'turn.completed' }], 0);
      await pCodex;
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('buildCodexArgs relie PreToolUse hook', () => {
  it('attaches the hook on fresh and resumed launches only for trusted Relie invocations', async () => {
    const { buildCodexArgs } = await import('../src/infra/runner.mjs');
    for (const cliId of [null, 'thread-1']) {
      const on = buildCodexArgs({ cliId, relieHook: true, workspace: 'C:/ws' });
      assert.ok(!on.includes('--dangerously-bypass-hook-trust'));
      const i = on.findIndex(arg => arg.startsWith('hooks.PreToolUse='));
      assert.equal(on[i - 1], '-c');
      assert.match(on[i], /^hooks\.PreToolUse=.*hook --engine codex/);
      assert.equal(on.at(-1), '-');
      if (cliId) assert.equal(on.at(-2), cliId);
      assert.ok(i < on.length - 1 - (cliId ? 1 : 0));
      const off = buildCodexArgs({ cliId });
      assert.ok(!off.some(arg => arg.startsWith('hooks.PreToolUse=')));
    }
  });
});

describe('worktree Cargo cache and stopped agy turn visibility', () => {
  it('sharedWorktreeCargoTargetDir resolves sibling .cargo-target only for worktree checkouts', async () => {
    const { sharedWorktreeCargoTargetDir } = await import('../src/infra/runner.mjs');
    const base = join(tmpdir(), 'relie-cargo-test');
    const wt = join(base, '.relie-worktrees', 'writer-abc');
    assert.equal(
      sharedWorktreeCargoTargetDir(wt, {}),
      join(base, '.relie-worktrees', '.cargo-target'),
    );
    assert.equal(sharedWorktreeCargoTargetDir(wt, { CARGO_TARGET_DIR: '/custom/target' }), null);
    assert.equal(sharedWorktreeCargoTargetDir(join(base, 'relie-core'), {}), null);
    assert.equal(sharedWorktreeCargoTargetDir(join(base, '.relie-worktrees'), {}), null);
  });

  it('passes shared CARGO_TARGET_DIR for worktree turns and records a stopped note when interrupted before response', async () => {
    const db = createFixture();
    try {
      createSession(db, { id: 's-agy-stop', title: 'Agy Stop', engine: 'agy' });
      const { spawn, calls } = makeFakeSpawn();
      const runner = createRunner({ db, spawn, env: {} });
      const base = join(tmpdir(), 'relie-cargo-test');
      const wt = join(base, '.relie-worktrees', 'writer-123');

      const p = runner.send('s-agy-stop', 'Build island', { cwd: wt });
      assert.equal(calls.length, 1);
      assert.equal(
        calls[0].opts.env.CARGO_TARGET_DIR,
        join(base, '.relie-worktrees', '.cargo-target'),
      );

      assert.equal(runner.stop('s-agy-stop'), true);
      const res = await p;
      assert.equal(res.stopped, true);
      const assistantTurns = getTurns(db, 's-agy-stop').filter((t) => t.role === 'assistant');
      assert.equal(assistantTurns.length, 1);
      assert.match(assistantTurns[0].text, /^\[stopped\]/);
    } finally {
      db.close();
    }
  });
});
