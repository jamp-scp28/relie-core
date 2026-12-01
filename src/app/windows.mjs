import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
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

let wtCache = null;
/** True when Windows Terminal (`wt.exe`) is on PATH. */
export function hasWindowsTerminal() {
  if (wtCache === null) {
    try {
      wtCache = spawnSync('where', ['wt'], { windowsHide: true, stdio: 'ignore' }).status === 0;
    } catch {
      wtCache = false;
    }
  }
  return wtCache;
}

/**
 * Builds the command that opens `cmd args` in a new terminal window.
 * Pure (platform and wt detection are injected) so it can be tested.
 */
export function windowCommand({ title = 'Relie', cmd, args = [], cwd = null }, { platform = process.platform, wt = false } = {}) {
  const safeTitle = String(title).replace(/[;"\r\n]/g, ' ').slice(0, 60).trim() || 'Relie';
  if (platform === 'win32') {
    if (wt) {
      // `-w new` = its own window; wt treats a bare `;` as a command separator, so the title is sanitized above.
      // `--` ends wt's own options so the command's flags (e.g. `--resume`, `--add-dir`) are not parsed by wt.
      const out = ['-w', 'new', 'new-tab', '--title', safeTitle];
      if (cwd) out.push('-d', cwd);
      return { cmd: 'wt.exe', args: [...out, '--', cmd, ...args] };
    }
    // cmd.exe has its own quoting rules, so this branch is passed verbatim (see openInNewWindow).
    const q = (a) => (/[\s"]/.test(String(a)) ? `"${String(a).replace(/"/g, '')}"` : String(a));
    const out = ['/c', 'start', `"${safeTitle}"`];
    if (cwd) out.push('/D', q(cwd));
    return { cmd: 'cmd.exe', args: [...out, q(cmd), ...args.map(q)], verbatim: true };
  }
  if (platform === 'darwin') {
    const line = [cmd, ...args].map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ');
    const script = `tell application "Terminal" to do script "${(cwd ? `cd '${cwd}' && ` : '') + line.replace(/"/g, '\\"')}"`;
    return { cmd: 'osascript', args: ['-e', script] };
  }
  return { cmd: 'x-terminal-emulator', args: ['-T', safeTitle, '-e', cmd, ...args] };
}

/** Opens a command in a new terminal window without waiting for it. Returns the spawned command. */
export function openInNewWindow(spec, { spawn = nodeSpawn, platform = process.platform, wt, env = process.env } = {}) {
  const useWt = wt ?? (platform === 'win32' && hasWindowsTerminal());
  const command = windowCommand(spec, { platform, wt: useWt });
  const child = spawn(command.cmd, command.args, {
    detached: true,
    stdio: 'ignore',
    shell: false,
    windowsHide: false,
    env: cleanChildEnv(env),
    ...(command.verbatim ? { windowsVerbatimArguments: true } : {}),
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
