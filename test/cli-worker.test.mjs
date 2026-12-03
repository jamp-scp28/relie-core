import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HELP_TEXT, parseCliArgs } from '../src/api/cli/args.mjs';
import { isReadOnlyCommand } from '../src/api/cli/commands.mjs';
import { runCli } from '../src/api/cli/index.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeStream() {
  let buf = '';
  return {
    write(chunk) {
      buf += String(chunk);
    },
    toString() {
      return buf;
    },
  };
}

describe('CLI worker command', () => {
  it('parses worker [--once] and job flags and includes worker in HELP_TEXT', () => {
    const workerOnce = parseCliArgs(['worker', '--once']);
    assert.deepEqual(workerOnce.positionals, ['worker']);
    assert.equal(workerOnce.values.once, true);

    const workerLoop = parseCliArgs(['worker']);
    assert.deepEqual(workerLoop.positionals, ['worker']);
    assert.equal(workerLoop.values.once, false);

    const jobAdd = parseCliArgs(['job', 'add', 'daily', '--every', '15', '--prompt', 'Check']);
    assert.deepEqual(jobAdd.positionals, ['job', 'add', 'daily']);
    assert.equal(jobAdd.values.every, '15');
    assert.equal(jobAdd.values.prompt, 'Check');

    assert.match(HELP_TEXT, /worker \[--once\]/);
    assert.match(HELP_TEXT, /job list\|add\|approve\|pause\|resume\|rm/);
    assert.equal(isReadOnlyCommand(['worker']), false);
  });

  it('dispatches worker --once via runCli and formats --json output', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-cli-worker-'));
    try {
      const calls = [];
      const fakeRunWorker = async (opts) => {
        calls.push(opts);
        opts.stdout?.write?.('worker: tick\n');
        return {
          acquired: true,
          stepsByGoal: new Map([[1, 2]]),
          jobsRun: 1,
        };
      };

      const stdout = makeStream();
      const stderr = makeStream();
      const code = await runCli(['worker', '--once', '--workspace', ws], {
        db,
        stdout,
        stderr,
        runWorker: fakeRunWorker,
      });
      assert.equal(code, 0, stderr.toString());
      assert.equal(calls.length, 1);
      assert.equal(calls[0].once, true);
      assert.equal(calls[0].workspace, ws);
      assert.equal(stdout.toString(), 'worker: tick\n');

      const jsonOut = makeStream();
      const jsonErr = makeStream();
      const jsonCode = await runCli(['worker', '--once', '--json', '--workspace', ws], {
        db,
        stdout: jsonOut,
        stderr: jsonErr,
        runWorker: fakeRunWorker,
      });
      assert.equal(jsonCode, 0, jsonErr.toString());
      assert.deepEqual(JSON.parse(jsonOut.toString()), {
        acquired: true,
        stepsByGoal: { 1: 2 },
        jobsRun: 1,
      });
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('stops real runWorker cleanly on Ctrl+C (SIGINT) and releases worker.lock', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-cli-worker-sigint-'));
    const fakeProcess = new EventEmitter();
    try {
      const stdout = makeStream();
      const stderr = makeStream();
      const runPromise = runCli(['worker', '--workspace', ws], {
        db,
        stdout,
        stderr,
        process: fakeProcess,
        workerOpts: {
          tickMs: 5000,
          createApiImpl: () => ({ reachable: async () => true }),
        },
      });

      // Wait briefly for the worker to acquire the lock and enter sleepAbortable
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(existsSync(join(ws, '.relie-core', 'worker.lock')), true);

      fakeProcess.emit('SIGINT');
      const code = await runPromise;
      assert.equal(code, 0, stderr.toString());
      assert.equal(existsSync(join(ws, '.relie-core', 'worker.lock')), false);
      assert.equal(fakeProcess.listenerCount('SIGINT'), 0);
      assert.equal(fakeProcess.listenerCount('SIGTERM'), 0);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
