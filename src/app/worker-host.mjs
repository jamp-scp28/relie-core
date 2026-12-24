import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readWorkspaceSettings } from '../infra/settings.mjs';
import { runWorker } from './worker.mjs';

const STOP_TIMEOUT_MS = 5000;
const LOCK_RETRY_MS = 15000;

/**
 * With `autoWorker: true`, runs the worker loop inside this process (the cockpit), so there is no
 * detached background process and agent children share the cockpit's console.
 * Output goes to `<workspace>/.relie-core/worker.log`.
 * While another worker holds the lock, it retries until that one is gone.
 * Returns an async `stop()` that aborts the loop and stops the agents it started.
 */
export function hostWorker({ db, workspace, runWorkerImpl = runWorker, retryMs = LOCK_RETRY_MS } = {}) {
  if (!db || !workspace || readWorkspaceSettings(workspace).autoWorker !== true) {
    return async () => {};
  }
  const dir = join(workspace, '.relie-core');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'worker.log');
  const log = {
    write: (text) => {
      try {
        appendFileSync(path, text);
      } catch {
        // Logging must never break the cockpit.
      }
    },
  };
  const ctrl = new AbortController();
  let waiting = false;
  // Retries repeat the same "lock held" line; keep only the first.
  const stdout = {
    write: (text) => {
      const held = String(text).includes('another worker holds');
      if (!(held && waiting)) log.write(text);
      waiting = held;
    },
  };
  const run = async () => {
    while (!ctrl.signal.aborted) {
      const result = await runWorkerImpl({ db, workspace, signal: ctrl.signal, stdout });
      if (result?.acquired !== false) return;
      await sleep(retryMs, undefined, { signal: ctrl.signal, ref: false }).catch(() => {});
    }
  };
  const onFatal = (kind) => (err) => {
    const detail = err?.stack ?? err?.message ?? String(err);
    log.write(`worker: fatal ${kind}: ${detail}\n`);
    process.stderr.write(`worker: fatal ${kind}: ${detail}\n`);
    process.exit(1);
  };
  const onUncaught = onFatal('uncaughtException');
  const onUnhandled = onFatal('unhandledRejection');
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUnhandled);

  const done = Promise.resolve()
    .then(run)
    .catch((err) => log.write(`worker: stopped on error: ${err?.message ?? err}
`));

  return async () => {
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUnhandled);
    ctrl.abort();
    let timer;
    await Promise.race([
      done,
      new Promise((resolve) => {
        timer = setTimeout(resolve, STOP_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
  };
}
