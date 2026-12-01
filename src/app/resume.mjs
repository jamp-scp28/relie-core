import { spawn as nodeSpawn } from 'node:child_process';

/**
 * Returns the CLI command and args to resume a session, or null if not resumable.
 * Only `claude` sessions with a non-empty `cliId` can be resumed.
 */
export function resumeCommand(session) {
  if (!session || session.engine !== 'claude' || !session.cliId) {
    return null;
  }
  return {
    cmd: 'claude',
    args: ['--resume', session.cliId],
  };
}

/**
 * Spawns the resume command in the current terminal with inherited stdio and no shell.
 * Returns null if the session cannot be resumed, or { code, signal } once exited.
 */
export async function runResume(session, { spawn = nodeSpawn } = {}) {
  const spec = resumeCommand(session);
  if (!spec) return null;

  const child = spawn(spec.cmd, spec.args, {
    stdio: 'inherit',
    shell: false,
    windowsHide: false,
  });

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
