import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseCliArgs } from '../src/api/cli/args.mjs';
import { dispatchCommand } from '../src/api/cli/commands.mjs';
import { recordAttempt, setAdaptivePolicy } from '../src/app/adaptive-brain.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import { clearCooldowns } from '../src/infra/quota-router.mjs';
import { upsertUsageWindow } from '../src/infra/db/usage.mjs';
import { createFixture } from './fixtures/schema.mjs';

function setup() {
  const db = createFixture();
  const ws = mkdtempSync(join(tmpdir(), 'relie-adaptive-delegate-'));
  const calls = [];
  const api = {
    createSession: async (req) => {
      calls.push(req);
      const id = `del-${calls.length}`;
      createSession(db, { id, title: req.prompt, engine: req.engine });
      return { id, engine: req.engine, model: req.model ?? null };
    },
  };
  const run = async (...argv) =>
    JSON.parse(await dispatchCommand(db, parseCliArgs(['delegate', '--role', 'search', '--json', ...argv, 'Find things']), {
      workspace: ws, api, env: { RELIE_DELEGATE_DEPTH: '0' },
    }));
  return { db, ws, calls, run };
}

function learn(db, engine, model, effort, pool, outcome, n) {
  for (let i = 0; i < n; i++) {
    recordAttempt(db, { role: 'search', difficulty: 'medium', engine, model, effort, pool, outcome, accepted: outcome === 'accepted', routeKey: `${engine}:${model}:${effort}` });
  }
}

describe('adaptive delegate routing', () => {
  it('learned outcomes change the eligible unpinned choice; pins and disabled policy are preserved', async () => {
    const { db, ws, calls, run } = setup();
    clearCooldowns({ db });
    try {
      const updatedAt = Math.floor(Date.now() / 1000);
      const usage = { win: '5h', scope: 'subscription', remaining: 0.8, status: 'ok', updatedAt };
      upsertUsageWindow(db, { ...usage, engine: 'agy', pool: 'gemini' });
      upsertUsageWindow(db, { ...usage, engine: 'claude', pool: 'default' });
      const cold = await run();
      assert.equal(cold.ok, true);
      const coldKey = `${cold.effective.engine}/${cold.effective.model}`;

      const max = await run('--effort', 'max');
      assert.equal(max.effective.engine, 'claude');
      assert.equal(max.effective.effort, 'max');

      // Make a different eligible candidate clearly the best learned route.
      const target = coldKey === 'claude/haiku'
        ? { engine: 'claude', model: 'sonnet', effort: 'medium', pool: null }
        : { engine: 'claude', model: 'haiku', effort: 'low', pool: null };
      learn(db, target.engine, target.model, target.effort, target.pool, 'accepted', 30);
      learn(db, cold.effective.engine, cold.effective.model, 'medium', cold.route.pool ?? null, 'failed', 30);

      const learned = await run();
      assert.equal(learned.effective.engine, target.engine);
      assert.equal(learned.effective.model, target.model);
      assert.notEqual(`${learned.effective.engine}/${learned.effective.model}`, coldKey);
      assert.equal(calls.at(-1).routingRole, 'search');
      assert.equal(calls.at(-1).model, target.model);

      // Explicit pin is never overridden.
      const pinned = await run('--engine', 'claude', '--model', 'opus', '--pin-engine', '--pin-model');
      assert.equal(pinned.effective.model, 'opus');

      // Older upserts are ignored. Age the stored snapshot to simulate elapsed time.
      db.prepare("UPDATE usage_windows SET updated_at=? WHERE engine='claude'").run(updatedAt - 86400);
      db.prepare("UPDATE usage_limits SET updated_at=? WHERE engine='claude'").run(updatedAt - 86400);
      assert.equal((await run()).effective.engine, 'agy');
      upsertUsageWindow(db, { ...usage, engine: 'claude', pool: 'default', remaining: 0, status: 'exhausted' });
      assert.equal((await run()).effective.engine, 'agy');

      // Disabled policy keeps the quota route.
      setAdaptivePolicy(db, { enabled: false });
      const disabled = await run();
      assert.equal(`${disabled.effective.engine}/${disabled.effective.model}`, coldKey);
    } finally {
      clearCooldowns({ db });
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
