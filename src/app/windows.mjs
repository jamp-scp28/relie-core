import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync as fsExistsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute path of the `relie` CLI script, for re-launching it in another window. */
export const RELIE_BIN = fileURLToPath(new URL('../../bin/relie.mjs', import.meta.url));

/**
 * Env vars a parent Claude Code session sets that make a nested `claude`/`agy` think it is
 * running inside another agent (it then hangs or refuses to start an interactive session).
 */
export const NESTED_AGENT_ENV = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'];

/** Copy of `env` without the nested-agent markers, for spawning standalone CLI windows. */
export function cleanChildEnv(env = process.env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (NESTED_AGENT_ENV.includes(key.toUpperCase())) delete out[key];
  }
  return out;
}

/**
 * Locates Windows Terminal (`wt.exe`) on `PATH` or in `%LOCALAPPDATA%\Microsoft\WindowsApps`.
 * Pure-JS (no subprocess `where.exe` call). Returns the path if found, or `null`.
 */
export function findWindowsTerminal({ env = process.env, existsSync = fsExistsSync } = {}) {
  const pathVal = env.PATH ?? env.Path ?? '';
  for (const rawDir of String(pathVal).split(';')) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    const candidate = path.win32.join(dir, 'wt.exe');
    if (existsSync(candidate)) return candidate;
  }
  const localAppData = env.LOCALAPPDATA ?? env.LocalAppData;
  if (localAppData) {
    const dir = String(localAppData).trim().replace(/^"|"$/g, '');
    if (dir) {
      const candidate = path.win32.join(dir, 'Microsoft', 'WindowsApps', 'wt.exe');
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

let wtCache = null;
/** True when Windows Terminal (`wt.exe`) is available on PATH or in WindowsApps. */
export function hasWindowsTerminal() {
  if (wtCache === null) {
    wtCache = Boolean(findWindowsTerminal());
  }
  return wtCache;
}

/**
 * Builds the command that opens `cmd args` in a new terminal window.
 * Pure (platform and wt detection are injected) so it can be tested.
 * Returns `null` on `win32` when Windows Terminal is unavailable.
 * `tab: true` opens a tab in the current Windows Terminal window (`-w 0`) instead of a new window.
 */
export function windowCommand({ title = 'Relie', cmd, args = [], cwd = null, tab = false }, { platform = process.platform, wt = false } = {}) {
  const safeTitle = String(title).replace(/[&|^%<>!;"\r\n]/g, ' ').slice(0, 60).trim() || 'Relie';
  if (platform === 'win32') {
    if (!wt) return null;
    // `-w new` = its own window, `-w 0` = a new tab in the current window; wt treats a bare `;` as a command separator, so the title is sanitized above.
    // `--` ends wt's own options so the command's flags (e.g. `--resume`, `--add-dir`) are not parsed by wt.
    const out = ['-w', tab ? '0' : 'new', 'new-tab', '--title', safeTitle];
    if (cwd) out.push('-d', cwd);
    return { cmd: typeof wt === 'string' ? wt : 'wt.exe', args: [...out, '--', cmd, ...args] };
  }
  if (platform === 'darwin') {
    const line = [cmd, ...args].map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ');
    const script = `tell application "Terminal" to do script "${(cwd ? `cd '${cwd}' && ` : '') + line.replace(/"/g, '\\"')}"`;
    return { cmd: 'osascript', args: ['-e', script] };
  }
  return { cmd: 'x-terminal-emulator', args: ['-T', safeTitle, '-e', cmd, ...args] };
}

/** Opens a command in a new terminal window without waiting for it. Returns the spawned command, or `null` if unavailable. */
export function openInNewWindow(spec, { spawn = nodeSpawn, platform = process.platform, wt, env = process.env } = {}) {
  const useWt = wt ?? (platform === 'win32' && hasWindowsTerminal());
  const command = windowCommand(spec, { platform, wt: useWt });
  if (!command) return null;
  const child = spawn(command.cmd, command.args, {
    detached: true,
    stdio: 'ignore',
    shell: false,
    windowsHide: false,
    env: cleanChildEnv(env),
    ...(spec.cwd ? { cwd: spec.cwd } : {}),
  });
  child?.on?.('error', () => {});
  child?.unref?.();
  return command;
}

/** Opens `relie chat <id>` for a session in its own window. */
export function openChatWindow(session, { workspace = null, ...opts } = {}) {
  const args = [RELIE_BIN, 'chat', session.id];
  if (workspace) args.push('--workspace', workspace);
  return openInNewWindow(
    { title: session.shortTitle || session.title || session.id, cmd: process.execPath, args, cwd: workspace },
    opts,
  );
}
