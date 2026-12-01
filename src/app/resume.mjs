import { spawn as nodeSpawn } from 'node:child_process';

/**
 * Returns the CLI command, args, and cwd to resume a session, or null if not resumable.
 * Supports `claude` and `agy` sessions with a non-empty `cliId`.
 */
export function resumeCommand(session, { workspace = null } = {}) {
  if (!session || !session.cliId) {
    return null;
  }

  const cwd = workspace ?? null;

  if (session.engine === 'claude') {
    const args = ['--resume', session.cliId];
    if (Array.isArray(session.dirs)) {
      for (const dir of session.dirs) {
        if (typeof dir === 'string' && dir.length > 0) {
          args.push('--add-dir', dir);
        }
      }
    }
    return { cmd: 'claude', args, cwd };
  }

  if (session.engine === 'agy') {
    return {
      cmd: 'agy',
      args: ['--conversation', session.cliId],
      cwd,
    };
  }

  return null;
}

/**
 * Spawns the resume command in the current terminal with inherited stdio and no shell.
 * Returns null if the session cannot be resumed, or { code, signal } once exited.
 */
export async function runResume(session, { spawn = nodeSpawn, workspace = null } = {}) {
  const spec = resumeCommand(session, { workspace });
  if (!spec) return null;

  const spawnOpts = {
    stdio: 'inherit',
    shell: false,
    windowsHide: false,
  };
  if (spec.cwd) {
    spawnOpts.cwd = spec.cwd;
  }

  const child = spawn(spec.cmd, spec.args, spawnOpts);

  if (!child || typeof child.on !== 'function') {
    return { code: child?.status ?? 0, signal: null };
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({ code: code ?? 0, signal: signal ?? null });
    };

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.on('exit', finish);
    child.on('close', finish);
  });
}
