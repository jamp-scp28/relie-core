import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  clearCooldowns,
  DEFAULT_RESERVE_THRESHOLD,
  markEngineCooldown,
  readQuotaSnapshot,
  selectRouteForTask,
  STALE_QUOTA_MS,
} from '../src/infra/quota-router.mjs';
import {
  clearPersistedCooldowns,
  ensureUsageSchema,
  listPersistedCooldowns,
  listReadiness,
  listUsageWindows,
  setPersistedCooldown,
  upsertReadiness,
  upsertUsageWindow,
} from '../src/infra/db/usage.mjs';
import {
  collectLocalUsage,
  computeNextReset,
  inferPoolForModel,
  normalizePoolName,
  normalizeUsagePayload,
} from '../src/infra/usage-monitor.mjs';
import { createFixture } from './fixtures/schema.mjs';

function withDb(fn) {
  const db = createFixture();
  try {
    return fn(db);
  } finally {
    clearCooldowns();
    db.close();
  }
}

async function withDbAsync(fn) {
  const db = createFixture();
  try {
    return await fn(db);
  } finally {
    clearCooldowns();
    db.close();
  }
}

afterEach(() => {
  clearCooldowns();
});

describe('resource-routing: Gemini 0% / Claude 100% row-order independence', () => {
  for (const [label, rows] of [
    [
      'gemini row before claude row',
      [
        ['agy', 'gemini', '5h', 0, 'exhausted', 3600, ['gemini-4-hydrogen-medium', 'gemini-4-neon-medium']],
        ['agy', 'claude', '5h', 1.0, 'ok', 7200, ['claude-opus-5-5-medium']],
      ],
    ],
    [
      'claude row before gemini row',
      [
        ['agy', 'claude', '5h', 1.0, 'ok', 7200, ['claude-opus-5-5-medium']],
        ['agy', 'gemini', '5h', 0, 'exhausted', 3600, ['gemini-4-hydrogen-medium', 'gemini-4-neon-medium']],
      ],
    ],
  ]) {
    it(`retains Claude on agy when Gemini is 0% and Claude is 100% (${label})`, () => {
      withDb((db) => {
        const now = 4_000_000;
        const insert = db.prepare(
          `INSERT INTO usage_limits (engine, pool, win, remaining, status, resets_at, models, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
        );
        for (const [engine, pool, win, remaining, status, resetOffset, models] of rows) {
          insert.run(engine, pool, win, remaining, status, now + resetOffset, JSON.stringify(models), now);
        }

        const snap = readQuotaSnapshot(db, now);
        assert.equal(snap.agy.pools.gemini.exhausted, true);
        assert.equal(snap.agy.pools.gemini.minRemaining, 0);
        assert.equal(snap.agy.pools.claude.exhausted, false);
        assert.equal(snap.agy.pools.claude.minRemaining, 1.0);
        assert.equal(snap.agy.exhausted, false);
        assert.equal(snap.agy.available, true);
        assert.equal(snap.agy.minRemaining, 1.0);
        assert.equal(snap.agy.modelToPool['claude-opus-5-5-medium'], 'claude');
        assert.equal(snap.agy.modelToPool['gemini-4-neon-medium'], 'gemini');

        // Explicit (agy, claude-opus-5-5-medium) without explicit pool retains Claude.
        const explicitClaude = selectRouteForTask({
          db,
          task: { engine: 'agy', model: 'claude-opus-5-5-medium' },
          nowSec: now,
        });
        assert.equal(explicitClaude.engine, 'agy');
        assert.equal(explicitClaude.model, 'claude-opus-5-5-medium');
        assert.equal(explicitClaude.pool, 'claude');
        assert.equal(explicitClaude.fallbackUsed, false);
        assert.equal(explicitClaude.waiting, false);
        assert.equal(explicitClaude.launchWorker, true);

        // Engine-wide agy request stays available because Claude pool is full.
        const engineOnly = selectRouteForTask({ db, task: { engine: 'agy' }, nowSec: now });
        assert.equal(engineOnly.engine, 'agy');
        assert.equal(engineOnly.waiting, false);
        assert.equal(engineOnly.launchWorker, true);

        // When primary claude engine is exhausted, plan role falls back to agy/claude-opus-5-5-medium.
        insert.run('claude', 'default', '5h', 0, 'exhausted', now + 1800, '[]', now);
        const planFallback = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
        assert.equal(planFallback.engine, 'agy');
        assert.equal(planFallback.model, 'claude-opus-5-5-medium');
        assert.equal(planFallback.pool, 'claude');
        assert.equal(planFallback.fallbackUsed, true);
        assert.equal(planFallback.waiting, false);
        assert.equal(planFallback.launchWorker, true);
        assert.equal(planFallback.reason, 'quota_fallback:claude->agy');
      });
    });
  }
});

describe('resource-routing: all-exhausted waiting decision', () => {
  it('returns waiting decision with launchWorker: false and earliest reset time when all routes are spent', () => {
    withDb((db) => {
      const now = 4_100_000;
      const insert = db.prepare(
        `INSERT INTO usage_limits (engine, pool, win, remaining, status, resets_at, models, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      );
      insert.run('claude', 'default', '5h', 0, 'exhausted', now + 3600, '[]', now);
      insert.run('agy', 'claude', '5h', 0, 'exhausted', now + 1200, '["claude-opus-5-5-medium"]', now);
      insert.run('agy', 'gemini', '5h', 0, 'exhausted', now + 2400, '["gemini-4-neon-medium"]', now);

      const decision = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
      assert.equal(decision.waiting, true);
      assert.equal(decision.status, 'waiting');
      assert.equal(decision.launchWorker, false);
      assert.equal(decision.fallbackUsed, false);
      assert.equal(decision.reason, 'all_exhausted_wait');
      assert.equal(decision.nextResetAt, now + 1200);
      assert.ok(decision.rejected.length >= 3);
      assert.ok(decision.rejected.every((r) => r.reason === 'exhausted'));
    });
  });

  it('honors all windows on a pool: exhausted 5h window blocks even when 7d is healthy', () => {
    withDb((db) => {
      const now = 4_200_000;
      upsertUsageWindow(db, {
        engine: 'claude',
        pool: 'default',
        win: '5h',
        remaining: 0,
        status: 'exhausted',
        resetsAt: now + 900,
        updatedAt: now,
      });
      upsertUsageWindow(db, {
        engine: 'claude',
        pool: 'default',
        win: '7d',
        remaining: 0.9,
        status: 'ok',
        resetsAt: now + 86400 * 7,
        updatedAt: now,
      });

      const snap = readQuotaSnapshot(db, now);
      assert.equal(snap.claude.exhausted, true);
      assert.equal(snap.claude.nextResetAt, now + 900);

      const route = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
      assert.equal(route.engine, 'agy');
      assert.equal(route.fallbackUsed, true);
    });
  });
});

describe('resource-routing: 5% reserve and 30m freshness defaults', () => {
  it('enforces the 5% reserve threshold and allows headroom above 5%', () => {
    assert.equal(DEFAULT_RESERVE_THRESHOLD, 0.05);
    withDb((db) => {
      const now = 4_300_000;
      const insert = db.prepare(
        `INSERT INTO usage_limits (engine, pool, win, remaining, status, resets_at, models, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      );
      insert.run('claude', 'default', '5h', 0.05, 'ok', now + 1800, '[]', now);

      const blocked = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
      assert.equal(blocked.engine, 'agy');
      assert.equal(blocked.fallbackUsed, true);
      assert.equal(blocked.rejected[0].reason, 'reserve');

      db.prepare("UPDATE usage_limits SET remaining = 0.06 WHERE engine = 'claude'").run();
      const allowed = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
      assert.equal(allowed.engine, 'claude');
      assert.equal(allowed.fallbackUsed, false);
    });
  });

  it('enforces the 30-minute freshness default and ignores post-reset windows', () => {
    assert.equal(STALE_QUOTA_MS, 30 * 60 * 1000);
    withDb((db) => {
      const now = 4_400_000;
      const insert = db.prepare(
        `INSERT INTO usage_limits (engine, pool, win, remaining, status, resets_at, models, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      );
      // 29 minutes old -> still fresh, triggers fallback.
      insert.run('claude', 'default', '5h', 0, 'exhausted', now + 1800, '[]', now - 29 * 60);
      const fresh = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
      assert.equal(fresh.engine, 'agy');
      assert.equal(fresh.fallbackUsed, true);

      // 31 minutes old -> stale/unknown, retains primary.
      db.prepare("UPDATE usage_limits SET updated_at = ?1 WHERE engine = 'claude'").run(now - 31 * 60);
      const stale = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
      assert.equal(stale.engine, 'claude');
      assert.equal(stale.fallbackUsed, false);

      // Fresh timestamp but resets_at already passed -> unknown, retains primary.
      db.prepare("UPDATE usage_limits SET updated_at = ?1, resets_at = ?2 WHERE engine = 'claude'").run(now, now - 10);
      const postReset = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
      assert.equal(postReset.engine, 'claude');
      assert.equal(postReset.fallbackUsed, false);
    });
  });
});

describe('resource-routing: context scope separation, persistent cooldowns, and readiness', () => {
  it('tracks context windows separately so exhausted context does not block subscription quota', () => {
    withDb((db) => {
      const now = 4_500_000;
      upsertUsageWindow(db, {
        engine: 'claude',
        pool: 'default',
        win: 'context',
        scope: 'context',
        remaining: 0,
        used: 200_000,
        limitValue: 200_000,
        status: 'exhausted',
        updatedAt: now,
      });
      upsertUsageWindow(db, {
        engine: 'claude',
        pool: 'default',
        win: '5h',
        scope: 'subscription',
        remaining: 0.8,
        status: 'ok',
        updatedAt: now,
      });

      const snap = readQuotaSnapshot(db, now);
      assert.equal(snap.claude.exhausted, false);
      assert.equal(snap.claude.minRemaining, 0.8);
      assert.equal(snap.claude.contextWindows.length, 1);
      assert.equal(snap.claude.contextWindows[0].scope, 'context');

      const route = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
      assert.equal(route.engine, 'claude');
      assert.equal(route.fallbackUsed, false);
    });
  });

  it('persists cooldowns in SQLite across in-memory clears and scopes pool cooldowns properly', () => {
    withDb((db) => {
      const now = 4_600_000;
      const nowMs = now * 1000;
      markEngineCooldown('claude', { db, durationMs: 120_000, reason: 'http_429', nowMs });

      // Simulate process restart by clearing only in-memory map.
      clearCooldowns();
      assert.equal(listPersistedCooldowns(db, { nowMs }).length, 1);

      const fallback = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
      assert.equal(fallback.engine, 'agy');
      assert.equal(fallback.fallbackUsed, true);
      assert.equal(fallback.rejected[0].reason, 'cooldown');

      // Pool-scoped cooldown on agy:gemini must NOT block agy:claude.
      markEngineCooldown('agy', { db, pool: 'gemini', durationMs: 120_000, nowMs });
      clearCooldowns();
      const claudeOnAgy = selectRouteForTask({
        db,
        task: { engine: 'agy', model: 'claude-opus-5-5-medium' },
        nowSec: now,
      });
      assert.equal(claudeOnAgy.engine, 'agy');
      assert.equal(claudeOnAgy.pool, 'claude');
      assert.equal(claudeOnAgy.waiting, false);

      // Clearing with db removes persisted cooldowns too.
      clearPersistedCooldowns(db);
      assert.equal(listPersistedCooldowns(db, { nowMs }).length, 0);
      const restored = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
      assert.equal(restored.engine, 'claude');
      assert.equal(restored.fallbackUsed, false);
    });
  });

  it('does not shorten a longer active cooldown when a shorter default cooldown is recorded', () => {
    withDb((db) => {
      const nowMs = 4_650_000 * 1000;
      const longUntil = nowMs + 3_600_000; // 1 hour

      // Direct DB upsert check
      setPersistedCooldown(db, { engine: 'claude', untilMs: longUntil, reason: 'quota_reset', nowMs });
      const shorter = setPersistedCooldown(db, { engine: 'claude', durationMs: 300_000, reason: 'rate_limit', nowMs: nowMs + 1000 });
      assert.equal(shorter.untilMs, longUntil);
      assert.equal(shorter.reason, 'quota_reset');
      assert.equal(listPersistedCooldowns(db, { nowMs })[0].untilMs, longUntil);
      assert.equal(listPersistedCooldowns(db, { nowMs })[0].reason, 'quota_reset');

      // Router wrapper check (both in-memory and DB)
      clearCooldowns({ db });
      markEngineCooldown('codex', { db, untilMs: longUntil, reason: 'quota_reset', nowMs });
      const afterShort = markEngineCooldown('codex', { db, durationMs: 300_000, reason: 'rate_limit', nowMs: nowMs + 1000 });
      assert.equal(afterShort.untilMs, longUntil);
      assert.equal(afterShort.reason, 'quota_reset');
      assert.equal(listPersistedCooldowns(db, { nowMs })[0].untilMs, longUntil);
    });
  });

  it('respects persisted readiness and skips missing/login-required engines', () => {
    withDb((db) => {
      const now = 4_700_000;
      upsertReadiness(db, {
        engine: 'claude',
        status: 'login-required',
        ready: false,
        summary: 'Not logged in',
        checkedAt: now,
      });

      const persisted = listReadiness(db);
      assert.equal(persisted.length, 1);

      const routed = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
      assert.equal(routed.engine, 'agy');
      assert.equal(routed.fallbackUsed, true);
      assert.equal(routed.rejected[0].reason, 'readiness:login-required');

      // If agy is also missing, returns waiting with launchWorker: false.
      const allDown = selectRouteForTask({
        db,
        task: { role: 'plan' },
        nowSec: now,
        readiness: { agy: { status: 'missing', ready: false } },
      });
      assert.equal(allDown.waiting, true);
      assert.equal(allDown.launchWorker, false);
    });
  });
});

describe('usage-monitor: independent local ingestion and normalization', () => {
  it('normalizes pool aliases, percentages, used/limit, and model membership', () => {
    assert.equal(normalizePoolName('google'), 'gemini');
    assert.equal(normalizePoolName('anthropic'), 'claude');
    assert.equal(inferPoolForModel('agy', 'claude-opus-5-5-medium'), 'claude');
    assert.equal(inferPoolForModel('agy', 'gemini-4-neon-medium'), 'gemini');

    const normalized = normalizeUsagePayload(
      {
        agy: {
          pools: {
            google: [{ win: '5h', remainingPercent: 0, resetsAt: '2026-12-25T00:00:00Z', models: ['Gemini-4-Neon-Medium'] }],
            anthropic: [{ win: '5h', used: 20, limit: 100, models: ['claude-opus-5-5-medium'] }],
          },
        },
      },
      { nowSec: 4_800_000 },
    );
    assert.equal(normalized.length, 2);
    const gemini = normalized.find((w) => w.pool === 'gemini');
    const claude = normalized.find((w) => w.pool === 'claude');
    assert.equal(gemini.remaining, 0);
    assert.equal(gemini.status, 'exhausted');
    assert.equal(claude.remaining, 0.8);
    assert.equal(claude.status, 'ok');
    assert.equal(computeNextReset(normalized, { nowSec: 4_800_000 }), gemini.resetsAt);
  });

  it('collects from local files and collectors independently of Desktop and tolerates partial failures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-usage-mon-'));
    try {
      const now = 4_900_000;
      const usageFile = join(dir, 'usage.json');
      const brokenFile = join(dir, 'broken.json');
      writeFileSync(
        usageFile,
        JSON.stringify({
          windows: [
            { engine: 'agy', pool: 'gemini', win: '5h', remaining: 0, resetsAt: now + 600, models: ['gemini-4-neon-medium'] },
            { engine: 'agy', pool: 'claude', win: '5h', remaining: 1, resetsAt: now + 3600, models: ['claude-opus-5-5-medium'] },
          ],
        }),
      );
      writeFileSync(brokenFile, '{not json');

      await withDbAsync(async (db) => {
        ensureUsageSchema(db);
        const result = await collectLocalUsage({
          db,
          usageFiles: [usageFile, brokenFile],
          collectors: {
            claude: async () => ({ win: '5h', remaining: 0, status: 'exhausted', resetsAt: now + 1800 }),
            codex: async () => {
              throw new Error('codex probe failed');
            },
          },
          checkReadiness: true,
          readinessFn: async () => ({
            list: [
              { engine: 'claude', status: 'ready', ready: true, checkedAt: now },
              { engine: 'agy', status: 'ready', ready: true, checkedAt: now },
            ],
          }),
          nowSec: now,
        });

        assert.equal(result.errors.length, 2);
        assert.equal(result.windows.length, 3);
        assert.equal(listUsageWindows(db).length, 3);

        // Mirrored to legacy usage_limits for Desktop/standalone API compatibility.
        const legacyCount = db.prepare('SELECT COUNT(*) AS n FROM usage_limits').get().n;
        assert.equal(legacyCount, 3);

        // End-to-end routing: claude 0%, agy/gemini 0%, agy/claude 100% -> agy/claude.
        const route = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
        assert.equal(route.engine, 'agy');
        assert.equal(route.model, 'claude-opus-5-5-medium');
        assert.equal(route.pool, 'claude');
        assert.equal(route.fallbackUsed, true);
        assert.equal(route.waiting, false);
        assert.equal(route.launchWorker, true);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
