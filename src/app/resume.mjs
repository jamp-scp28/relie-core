import { spawn as nodeSpawn } from 'node:child_process';
import { normalizeEngineId } from '../domain/engines.mjs';
import { resolveCodexBin } from '../infra/codex-config.mjs';
import { cleanChildEnv } from './windows.mjs';

/** `--add-dir <dir>` for every non-empty string in `dirs`. */
function addDirArgs(dirs) {
  const out = [];
  if (Array.isArray(dirs)) {
    for (const dir of dirs) {
      if (typeof dir === 'string' && dir.length > 0) out.push('--add-dir', dir);
    }
  }
  return out;
}

/**
 * Returns the CLI command, args, and cwd to resume a session, or null if not resumable.
 * Supports `claude`, `agy`, and `codex` sessions with a non-empty `cliId`.
 */
export function resumeCommand(session, { workspace = null, env = process.env } = {}) {
  if (!session || !session.cliId) {
    return null;
  }

  const cwd = workspace ?? null;
  const engine = normalizeEngineId(session.engine);

  if (engine === 'claude') {
    return { cmd: 'claude', args: ['--resume', session.cliId, ...addDirArgs(session.dirs)], cwd };
  }

  if (engine === 'agy') {
    return {
      cmd: 'agy',
      args: ['--conversation', session.cliId, ...addDirArgs(session.dirs)],
      cwd,
    };
  }

  if (engine === 'codex') {
    return {
      cmd: resolveCodexBin(env),
      args: ['resume', session.cliId, ...addDirArgs(session.dirs)],
      cwd,
    };
  }

  return null;
}

/**
 * Spawns the resume command in the current terminal with inherited stdio and no shell,
 * without the parent agent's nested-session env markers.
 * Returns null if the session cannot be resumed, or { code, signal } once exited.
 */
export async function runResume(session, { spawn = nodeSpawn, workspace = null, env = process.env } = {}) {
  const spec = resumeCommand(session, { workspace, env });
  if (!spec) return null;

  const spawnOpts = {
    stdio: 'inherit',
    shell: false,
    windowsHide: false,
    env: cleanChildEnv(env),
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
