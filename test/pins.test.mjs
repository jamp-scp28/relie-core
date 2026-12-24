import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createPinsStore } from '../src/app/pins.mjs';

describe('src/app/pins.mjs', () => {
  it('supports pin, unpin, toggle, unlimited pins, and JSON persistence', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-pins-store-'));
    const file = join(dir, 'pins.json');
    try {
      let clock = 1_700_000_000_000;
      const store = createPinsStore({ file, now: () => (clock += 1000) });
      assert.deepStrictEqual(store.ids(), []);

      assert.equal(store.toggle(10).action, 'pinned');
      assert.equal(store.toggle(20).action, 'pinned');
      assert.equal(store.toggle(30).action, 'pinned');
      assert.equal(store.toggle(40).action, 'pinned');
      assert.deepStrictEqual(store.ids(), [10, 20, 30, 40]);

      const beforeVisit = store.get(20).lastVisitedAt;
      assert.equal(store.markVisited(20), true);
      assert.notEqual(store.get(20).lastVisitedAt, beforeVisit);

      // Reload from disk
      const reloaded = createPinsStore({ file });
      assert.deepStrictEqual(reloaded.ids(), [10, 20, 30, 40]);
      assert.equal(reloaded.toggle(20).action, 'unpinned');
      assert.deepStrictEqual(reloaded.ids(), [10, 30, 40]);

      // Prune closed goals
      const pruned = reloaded.pruneClosed([
        { id: 10, status: 'done' },
        { id: 30, status: 'working' },
      ]);
      assert.equal(pruned, true);
      assert.deepStrictEqual(reloaded.ids(), [30, 40]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
