import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAutoWorker } from '../src/infra/autoworker.mjs';
import { hostWorker } from '../src/app/worker-host.mjs';
import { runWorker } from '../src/app/worker.mjs';
import { openDb } from '../src/infra/db/mod.mjs';

async function withWorkspace(settings, fn) {
  const ws = mkdtempSync(join(tmpdir(), 'relie-autoworker-'));
  try {
    if (settings) writeFileSync(join(ws, 'settings.json'), JSON.stringify(settings));
    await fn(ws);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

describe('startAutoWorker', () => {
  it('does nothing unless autoWorker is enabled', () =>
    withWorkspace(null, (ws) => {
      assert.equal(startAutoWorker(null, { workspace: ws, goalId: 1 }), false);
    }));

  it('only turns autopilot on', () =>
    withWorkspace({ autoWorker: true }, (ws) => {
      const updates = [];
      const db = {
        prepare: () => ({
          run: (...args) => (updates.push(args), { changes: 1 }),
          get: () => ({}),
          all: () => [{ name: 'rules' }],
        }),
        exec: () => {},
      };
      assert.equal(startAutoWorker(db, { workspace: ws, goalId: 7 }), true);
      assert.ok(updates.length > 0);
    }));
});

describe('hostWorker', () => {
  it('does not run the worker unless autoWorker is enabled', () =>
    withWorkspace(null, async (ws) => {
      const stop = hostWorker({ db: {}, workspace: ws, runWorkerImpl: () => assert.fail('must not run') });
      await stop();
    }));

  it('runs the worker in process, logs to worker.log and aborts it on stop', () =>
    withWorkspace({ autoWorker: true }, async (ws) => {
      let aborted = false;
      const stop = hostWorker({
        db: {},
        workspace: ws,
        runWorkerImpl: ({ signal, stdout }) =>
          new Promise((resolve) => {
            stdout.write('worker: started\n');
            signal.addEventListener('abort', () => {
              aborted = true;
              resolve();
            });
          }),
      });
      await new Promise((resolve) => setImmediate(resolve));
      await stop();
      assert.equal(aborted, true);
      assert.match(readFileSync(join(ws, '.relie-core', 'worker.log'), 'utf8'), /worker: started/);
    }));
});

describe('hostWorker lock takeover', () => {
  it('retries while another worker holds the lock', () =>
    withWorkspace({ autoWorker: true }, async (ws) => {
      let calls = 0;
      let taken;
      const took = new Promise((resolve) => (taken = resolve));
      const keepAlive = setTimeout(() => {}, 5000);
      const stop = hostWorker({
        db: {},
        workspace: ws,
        retryMs: 5,
        runWorkerImpl: async () => {
          calls += 1;
          if (calls < 3) return { acquired: false };
          taken();
          return { acquired: true };
        },
      });
      await took;
      clearTimeout(keepAlive);
      await stop();
      assert.equal(calls, 3);
    }));
});

describe('runWorker shutdown', () => {
  it('stops the agents it started when aborted', () =>
    withWorkspace(null, async (ws) => {
      const db = openDb(join(ws, 'relie.db'), { readonly: false });
      const abort = new AbortController();
      let stopped = 0;
      try {
        const done = runWorker({
          db,
          workspace: ws,
          signal: abort.signal,
          stdout: { write: () => {} },
          tickMs: 10,
          createStandaloneApiImpl: () => ({ stopAll: () => (stopped += 1) }),
          createApiImpl: () => ({ reachable: async () => true }),
        });
        setTimeout(() => abort.abort(), 50);
        await done;
        assert.equal(stopped, 1);
      } finally {
        db.close();
      }
    }));
});
