import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { editorCommand, runEditor } from '../src/app/editor.mjs';

function makeFakeSpawn(exitCode = 0, signal = null) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    queueMicrotask(() => {
      child.emit('exit', exitCode, signal);
    });
    return child;
  };
  return { spawn, calls };
}

describe('editorCommand', () => {
  it('returns null when file is missing or empty', () => {
    assert.equal(editorCommand({}), null);
    assert.equal(editorCommand({ file: '' }), null);
    assert.equal(editorCommand({ file: null }), null);
  });

  it('prefers VISUAL over EDITOR and splits command + args', () => {
    assert.deepEqual(
      editorCommand({
        file: 'src/index.mjs',
        line: 42,
        env: { VISUAL: 'code --wait', EDITOR: 'vi' },
        platform: 'linux',
      }),
      { cmd: 'code', args: ['--wait', '-g', 'src/index.mjs:42'] },
    );

    assert.deepEqual(
      editorCommand({
        file: 'src/index.mjs',
        line: 12,
        env: { VISUAL: '  ', EDITOR: 'nvim -u NONE' },
        platform: 'linux',
      }),
      { cmd: 'nvim', args: ['-u', 'NONE', '+12', 'src/index.mjs'] },
    );
  });

  it('handles quoted paths in VISUAL/EDITOR', () => {
    assert.deepEqual(
      editorCommand({
        file: 'app.mjs',
        line: 7,
        env: { EDITOR: '"C:\\Program Files\\Vim\\vim.exe" -R' },
        platform: 'win32',
      }),
      { cmd: 'C:\\Program Files\\Vim\\vim.exe', args: ['-R', '+7', 'app.mjs'] },
    );
  });

  it('uses +line for vi, nvim, and emacs and omits it when line is unset', () => {
    for (const ed of ['vi', 'nvim', 'emacs', '/usr/local/bin/nvim']) {
      assert.deepEqual(
        editorCommand({ file: 'a.mjs', line: 15, env: { EDITOR: ed }, platform: 'linux' }),
        { cmd: ed, args: ['+15', 'a.mjs'] },
      );
      assert.deepEqual(
        editorCommand({ file: 'a.mjs', env: { EDITOR: ed }, platform: 'linux' }),
        { cmd: ed, args: ['a.mjs'] },
      );
    }
  });

  it('falls back to code -g file:line when code is on PATH', () => {
    assert.deepEqual(
      editorCommand({
        file: 'src/app.mjs',
        line: 99,
        env: { PATH: '/usr/local/bin:/usr/bin' },
        platform: 'linux',
        existsSync: (p) => p === '/usr/local/bin/code',
      }),
      { cmd: 'code', args: ['-g', 'src/app.mjs:99'] },
    );

    assert.deepEqual(
      editorCommand({
        file: 'src/app.mjs',
        env: { PATH: 'C:\\VSCode\\bin' },
        platform: 'win32',
        existsSync: (p) => p === 'C:\\VSCode\\bin\\code.cmd',
      }),
      { cmd: 'code', args: ['src/app.mjs'] },
    );
  });

  it('falls back to notepad on win32 and vi elsewhere when no env or code is available', () => {
    assert.deepEqual(
      editorCommand({
        file: 'notes.txt',
        line: 5,
        env: {},
        platform: 'win32',
        existsSync: () => false,
      }),
      { cmd: 'notepad', args: ['notes.txt'] },
    );

    assert.deepEqual(
      editorCommand({
        file: 'notes.txt',
        line: 5,
        env: {},
        platform: 'linux',
        existsSync: () => false,
      }),
      { cmd: 'vi', args: ['+5', 'notes.txt'] },
    );
  });
});

describe('runEditor', () => {
  it('returns null when spec is missing', async () => {
    const { spawn, calls } = makeFakeSpawn(0);
    assert.equal(await runEditor(null, { spawn }), null);
    assert.equal(calls.length, 0);
  });

  it('spawns with inherited stdio, shell: false, and cleanChildEnv', async () => {
    const { spawn, calls } = makeFakeSpawn(0);
    const env = {
      PATH: '/bin',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      HOME: '/home/u',
    };

    const res = await runEditor({ cmd: 'vi', args: ['+10', 'file.mjs'] }, { spawn, env });
    assert.deepEqual(res, { code: 0, signal: null });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'vi');
    assert.deepEqual(calls[0].args, ['+10', 'file.mjs']);
    assert.equal(calls[0].opts.stdio, 'inherit');
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.windowsHide, false);
    assert.deepEqual(calls[0].opts.env, { PATH: '/bin', HOME: '/home/u' });
    assert.equal(env.CLAUDECODE, '1', 'caller env is not mutated');
  });

  it('propagates non-zero exit code and spawn errors', async () => {
    const { spawn } = makeFakeSpawn(2);
    const res = await runEditor({ cmd: 'vi', args: ['a.mjs'] }, { spawn, env: {} });
    assert.deepEqual(res, { code: 2, signal: null });

    const errorSpawn = () => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('error', new Error('ENOENT')));
      return child;
    };
    await assert.rejects(() => runEditor({ cmd: 'missing', args: ['a.mjs'] }, { spawn: errorSpawn, env: {} }), /ENOENT/);
  });
});
