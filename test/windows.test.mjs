import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cleanChildEnv, findWindowsTerminal, openInNewWindow, windowCommand } from '../src/app/windows.mjs';

describe('findWindowsTerminal', () => {
  it('finds wt.exe on PATH without spawning a subprocess', () => {
    const checked = [];
    const found = findWindowsTerminal({
      env: { PATH: 'C:\\Windows\\System32;"C:\\Tools\\WT";' },
      existsSync: (p) => {
        checked.push(p);
        return p === 'C:\\Tools\\WT\\wt.exe';
      },
    });
    assert.equal(found, 'C:\\Tools\\WT\\wt.exe');
    assert.deepEqual(checked, ['C:\\Windows\\System32\\wt.exe', 'C:\\Tools\\WT\\wt.exe']);
  });

  it('falls back to %LOCALAPPDATA%\\Microsoft\\WindowsApps\\wt.exe', () => {
    const found = findWindowsTerminal({
      env: { Path: 'C:\\Windows\\System32', LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      existsSync: (p) => p === 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe',
    });
    assert.equal(found, 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe');
  });

  it('returns null when wt.exe is not found in PATH or LOCALAPPDATA', () => {
    assert.equal(findWindowsTerminal({ env: {}, existsSync: () => false }), null);
    assert.equal(
      findWindowsTerminal({
        env: { PATH: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
        existsSync: () => false,
      }),
      null,
    );
  });
});

describe('windowCommand', () => {
  it('returns null on win32 when wt is falsy (no cmd.exe /c start fallback)', () => {
    assert.equal(windowCommand({ title: 'T', cmd: 'node', args: ['a.mjs'] }, { platform: 'win32', wt: false }), null);
    assert.equal(windowCommand({ title: 'T', cmd: 'node', args: ['a.mjs'] }, { platform: 'win32' }), null);
  });

  it('builds wt.exe command on win32 when wt is true or a path', () => {
    const res = windowCommand({ title: 'My Chat', cmd: 'node', args: ['x.mjs'], cwd: 'C:/ws' }, { platform: 'win32', wt: true });
    assert.deepEqual(res, {
      cmd: 'wt.exe',
      args: ['-w', 'new', 'new-tab', '--title', 'My Chat', '-d', 'C:/ws', '--', 'node', 'x.mjs'],
    });

    const custom = windowCommand({ title: 'T', cmd: 'node' }, { platform: 'win32', wt: 'C:\\WT\\wt.exe' });
    assert.equal(custom.cmd, 'C:\\WT\\wt.exe');
  });

  it('opens a tab in the current wt window when tab is true', () => {
    const res = windowCommand({ title: 'T', cmd: 'claude', args: ['--resume', 'x'], tab: true }, { platform: 'win32', wt: true });
    assert.deepEqual(res.args, ['-w', '0', 'new-tab', '--title', 'T', '--', 'claude', '--resume', 'x']);
  });

  it('sanitizes shell/wt metacharacters [&|^%<>!;"\\r\\n] in safeTitle', () => {
    const dirty = 'a&b|c^d%e<f>g!h;i"j\rk\nl';
    const res = windowCommand({ title: dirty, cmd: 'node' }, { platform: 'win32', wt: true });
    const titleArg = res.args[res.args.indexOf('--title') + 1];
    assert.equal(titleArg, 'a b c d e f g h i j k l');

    const onlyMeta = windowCommand({ title: '&|^%<>!;"\r\n', cmd: 'node' }, { platform: 'win32', wt: true });
    assert.equal(onlyMeta.args[onlyMeta.args.indexOf('--title') + 1], 'Relie');
  });

  it('supports darwin and linux terminal commands', () => {
    const mac = windowCommand({ title: 'T', cmd: 'node', args: ['a.mjs'], cwd: '/ws' }, { platform: 'darwin' });
    assert.equal(mac.cmd, 'osascript');
    assert.match(mac.args[1], /cd '\/ws' && 'node' 'a\.mjs'/);

    const lin = windowCommand({ title: 'a&b', cmd: 'node', args: ['a.mjs'] }, { platform: 'linux' });
    assert.deepEqual(lin, { cmd: 'x-terminal-emulator', args: ['-T', 'a b', '-e', 'node', 'a.mjs'] });
  });
});

describe('openInNewWindow and cleanChildEnv', () => {
  it('returns null and does not spawn on win32 when wt is unavailable', () => {
    let spawned = false;
    const out = openInNewWindow(
      { title: 'T', cmd: 'node', args: ['a.mjs'] },
      { platform: 'win32', wt: false, spawn: () => { spawned = true; return null; } },
    );
    assert.equal(out, null);
    assert.equal(spawned, false);
  });

  it('spawns wt.exe with shell: false and stripped nested-agent env', () => {
    const calls = [];
    const env = { PATH: 'C:\\bin', CLAUDECODE: '1', claude_code_entrypoint: 'cli' };
    const out = openInNewWindow(
      { title: 'Chat', cmd: 'node', args: ['a.mjs'], cwd: 'C:/ws' },
      { platform: 'win32', wt: true, env, spawn: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return null; } },
    );
    assert.equal(out.cmd, 'wt.exe');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.detached, true);
    assert.deepEqual(calls[0].opts.env, { PATH: 'C:\\bin' });
    assert.deepEqual(cleanChildEnv(env), { PATH: 'C:\\bin' });
  });
});
