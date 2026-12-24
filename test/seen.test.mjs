import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSeenStore } from '../src/app/seen.mjs';

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

describe('seen store', () => {
  it('flags sessions that finished after tracking started until they are opened', () => {
    let clock = Date.parse('2026-01-01T10:00:00Z');
    const seen = createSeenStore({ now: () => clock });
    const old = { id: 'a', status: 'idle', updatedAt: '2026-01-01T09:00:00Z' };
    const fresh = { id: 'b', status: 'idle', updatedAt: '2026-01-01T10:05:00Z' };
    const running = { id: 'c', status: 'running', updatedAt: '2026-01-01T10:05:00Z' };
    const closed = { id: 'd', status: 'closed', updatedAt: '2026-01-01T10:05:00Z' };

    assert.equal(seen.isUnseen(old), false, 'activity before tracking started counts as seen');
    assert.equal(seen.isUnseen(fresh), true);
    assert.equal(seen.isUnseen(running), false);
    assert.equal(seen.isUnseen(closed), false);

    clock = Date.parse('2026-01-01T10:06:00Z');
    seen.markSeen(fresh);
    assert.equal(seen.isUnseen(fresh), false);

    // A new turn finishing later makes it new again
    assert.equal(seen.isUnseen({ ...fresh, updatedAt: '2026-01-01T10:30:00Z' }), true);
  });

  it('persists to a file and survives a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-seen-'));
    try {
      const file = join(dir, 'nested', 'seen.json');
      const now = () => Date.parse('2026-01-01T10:00:00Z');
      const first = createSeenStore({ file, now });
      const s = { id: 'x', status: 'idle', updatedAt: '2026-01-01T11:00:00Z' };
      assert.equal(first.isUnseen(s), true);
      first.markSeen(s);
      assert.ok(JSON.parse(readFileSync(file, 'utf8')).seen.x);

      const second = createSeenStore({ file, now: () => Date.parse('2026-02-01T00:00:00Z') });
      assert.equal(second.isUnseen(s), false);
      assert.equal(second.isUnseen({ id: 'y', status: 'idle', updatedAt: '2026-01-01T10:30:00Z' }), true, 'keeps the original start time');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
