import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AGY_MODELS_REFRESH_TTL_SEC,
  fetchAgyModels,
  parseAgyModels,
  refreshAgyModelsCache,
} from '../src/infra/agy-models.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createRoutes } from '../web/server/routes.mjs';
import { createFixture } from './fixtures/schema.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'relie-agy-models-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
}

function createFakeSpawn(handler) {
  return (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      const res = handler(cmd, args, opts);
      if (!res || res.enoent) {
        child.emit('error', Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' }));
        return;
      }
      if (res.stdout) child.stdout.emit('data', Buffer.from(res.stdout, 'utf8'));
      if (res.stderr) child.stderr.emit('data', Buffer.from(res.stderr, 'utf8'));
      child.emit('close', res.exitCode ?? 0);
    });
    return child;
  };
}

describe('infra/agy-models dynamic discovery', () => {
  it('parses agy models output, omits orchestrators, deduplicates, and orders efforts XHigh -> Low', () => {
    const sample = [
      'Fetching available models...',
      'gemini-4-neon-medium\tGemini Neon (Medium)',
      'gemini-4-neon-high\tGemini Neon (High)',
      'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
      'gemini-helium-low\tGemini Helium (Low)',
      'gemini-helium-high\tGemini Helium (High)',
      'gemini-helium-xhigh\tGemini Helium (XHigh)',
      'gemini-helium-medium\tGemini Helium (Medium)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
      'gemini-helium-high\tDuplicate Helium (High)',
      'Error: trailing noise without tab',
    ].join('\n');

    const parsed = parseAgyModels(sample);
    assert.deepEqual(
      parsed.map((m) => m.id),
      [
        'gemini-4-neon-xhigh',
        'gemini-4-neon-high',
        'gemini-4-neon-medium',
        'gemini-helium-xhigh',
        'gemini-helium-high',
        'gemini-helium-medium',
        'gemini-helium-low',
        'claude-opus-5-5-high',
      ],
    );
    assert.equal(parsed.find((m) => m.id === 'gemini-helium-high')?.label, 'Gemini Helium (High)');
  });

  it('fetches models via agy CLI without shell and fails open on ENOENT or timeout', async () => {
    let seen = null;
    const found = await fetchAgyModels({
      env: { RELIE_AGY_BIN: 'custom-agy' },
      spawn: createFakeSpawn((cmd, args, opts) => {
        seen = { cmd, args, opts };
        return {
          exitCode: 0,
          stdout: 'Fetching available models...\ngemini-helium-high\tGemini Helium (High)\n',
        };
      }),
    });

    assert.equal(seen.cmd, 'custom-agy');
    assert.deepEqual(seen.args, ['models']);
    assert.equal(seen.opts.shell, false);
    assert.equal(seen.opts.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.deepEqual(found, [{ id: 'gemini-helium-high', label: 'Gemini Helium (High)' }]);

    const missing = await fetchAgyModels({
      spawn: createFakeSpawn(() => ({ enoent: true })),
    });
    assert.equal(missing, null);

    const hanging = await fetchAgyModels({
      timeoutMs: 30,
      spawn: () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        return child;
      },
    });
    assert.equal(hanging, null);
  });

  it('refreshes stale models.json caches, respects fresh caches and manual overrides, and persists helium', async () => {
    await withTempDir(async (ws) => {
      let fetchCount = 0;
      const liveModels = [
        { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
        { id: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)' },
        { id: 'gemini-helium-high', label: 'Gemini Helium (High)' },
      ];
      const fetchModels = async () => {
        fetchCount += 1;
        return liveModels;
      };

      // 1. Stale Desktop cache (old agyRefreshedAt) -> refreshes and writes models.json preserving claude
      writeFileSync(
        join(ws, 'models.json'),
        JSON.stringify({
          claude: [{ id: 'opus', label: 'Opus 5.5' }],
          agy: [{ id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' }],
          agyRefreshedAt: 1_797_000_000,
        }),
      );

      const now = 1_797_000_000 + AGY_MODELS_REFRESH_TTL_SEC + 60;
      const refreshed = await refreshAgyModelsCache(ws, { nowSec: now, fetchModels });
      assert.equal(fetchCount, 1);
      assert.ok(refreshed.some((m) => m.id === 'gemini-helium-high'));

      const saved = JSON.parse(readFileSync(join(ws, 'models.json'), 'utf8'));
      assert.deepEqual(saved.claude, [{ id: 'opus', label: 'Opus 5.5' }]);
      assert.equal(saved.agyRefreshedAt, now);
      assert.ok(saved.agy.some((m) => m.id === 'gemini-helium-high'));

      // 2. Subsequent call within TTL uses cache without spawning
      const cached = await refreshAgyModelsCache(ws, { nowSec: now + 300, fetchModels });
      assert.equal(fetchCount, 1);
      assert.ok(cached.some((m) => m.id === 'gemini-helium-high'));

      // 3. Manual models.json override without agyRefreshedAt is respected unless force: true
      writeFileSync(
        join(ws, 'models.json'),
        JSON.stringify({
          agy: [{ id: 'custom-agy-model', label: 'Custom AGY' }],
        }),
      );
      const manual = await refreshAgyModelsCache(ws, { nowSec: now + 400, fetchModels });
      assert.equal(fetchCount, 1);
      assert.deepEqual(manual, [{ id: 'custom-agy-model', label: 'Custom AGY' }]);

      const forced = await refreshAgyModelsCache(ws, { force: true, nowSec: now + 500, fetchModels });
      assert.equal(fetchCount, 2);
      assert.ok(forced.some((m) => m.id === 'gemini-helium-high'));
    });
  });

  it('wires api.models() and POST /api/models/refresh through standaloneApi', async () => {
    await withTempDir(async (ws) => {
      const db = createFixture();
      try {
        writeFileSync(
          join(ws, 'models.json'),
          JSON.stringify({
            agy: [{ id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' }],
            agyRefreshedAt: 100,
          }),
        );

        let version = 1;
        const api = createStandaloneApi({
          db,
          workspace: ws,
          refreshAgyModels: async (_w, { force }) => {
            if (force) version = 2;
            const list =
              version === 1
                ? [{ id: 'gemini-helium-high', label: 'Gemini Helium (High)' }]
                : [
                    { id: 'gemini-helium-high', label: 'Gemini Helium (High)' },
                    { id: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)' },
                  ];
            writeFileSync(join(ws, 'models.json'), JSON.stringify({ agy: list, agyRefreshedAt: 9_999_999_999 }));
            return list;
          },
        });

        const initial = await api.models();
        assert.deepEqual(initial.agy.map((m) => m.id), ['gemini-helium-high']);

        const routes = createRoutes({ api, db, workspace: ws });
        let rawBody = '';
        const handled = await routes(
          { method: 'POST', headers: {} },
          {
            writableEnded: false,
            writeHead() {},
            end(chunk) {
              rawBody += String(chunk ?? '');
            },
          },
          new URL('http://127.0.0.1/api/models/refresh'),
          {},
        );
        assert.equal(handled, true);
        const refreshed = JSON.parse(rawBody);
        assert.deepEqual(refreshed.agy.map((m) => m.id), ['gemini-helium-high', 'gemini-helium-xhigh']);
      } finally {
        db.close();
      }
    });
  });

  it('discovers live agy models (including helium when available on host)', async (t) => {
    const live = await fetchAgyModels({ timeoutMs: 8_000 });
    if (!live) {
      t.skip('agy CLI unavailable or returned no models in this environment');
      return;
    }
    assert.ok(live.length > 0);
    assert.equal(live.some((m) => m.id.includes('orchestrator')), false);
    if (live.some((m) => m.id.includes('helium'))) {
      assert.ok(live.some((m) => m.id === 'gemini-helium-high'));
    }
    t.diagnostic(`[live-agy-models] count=${live.length} helium=${live.filter((m) => m.id.includes('helium')).map((m) => m.id).join(',')}`);
  });
});
