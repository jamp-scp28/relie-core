import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAutoWorker } from '../src/infra/autoworker.mjs';

describe('startAutoWorker', () => {
  it('does nothing unless autoWorker is enabled', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-autoworker-'));
    try {
      const spawn = () => assert.fail('must not spawn');
      assert.equal(startAutoWorker(null, { workspace: ws, goalId: 1, spawn }), false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('enables autopilot and launches a detached worker without a shell', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-autoworker-'));
    try {
      writeFileSync(join(ws, 'settings.json'), '{"autoWorker":true}');
      const updates = [];
      const db = { prepare: () => ({ run: (...args) => (updates.push(args), { changes: 1 }), get: () => ({}) }) };
      let call;
      const spawn = (cmd, args, opts) => {
        call = { cmd, args, opts };
        return {};
      };
      assert.equal(startAutoWorker(db, { workspace: ws, goalId: 7, spawn }), true);
      assert.ok(updates.length > 0);
      assert.equal(call.cmd, process.execPath);
      assert.deepEqual(call.args.slice(1), ['worker', '--workspace', ws]);
      assert.equal(call.opts.detached, true);
      assert.equal(call.opts.shell, undefined);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
