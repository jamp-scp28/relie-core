/**
 * Dynamic model discovery for Antigravity (`agy models`).
 *
 * Mirrors Relie Desktop's `domain::models::parse_agy_models` and `app::models::refresh_agy`:
 * runs `agy models` without a shell, parses `<id>\t<label>` lines, omits orchestrator/router
 * entries, orders efforts `XHigh -> High -> Medium -> Low` per family, and caches the list
 * in `<workspace>/models.json` (`agy` + `agyRefreshedAt`) with a 6-hour TTL.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cleanChildEnv } from '../app/windows.mjs';

export const AGY_MODELS_REFRESH_TTL_SEC = 6 * 60 * 60;
const DEFAULT_AGY_MODELS_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;
const FAILURE_COOLDOWN_MS = 60 * 1000;

const inFlightByKey = new Map();
const failureCooldownByKey = new Map();

function effortRank(id) {
  const last = String(id ?? '').split('-').pop()?.toLowerCase() ?? '';
  if (last === 'xhigh') return 0;
  if (last === 'high') return 1;
  if (last === 'medium') return 2;
  if (last === 'low') return 3;
  return 4;
}

function modelFamily(id) {
  const s = String(id ?? '');
  if (effortRank(s) < 4) {
    const idx = s.lastIndexOf('-');
    if (idx > 0) return s.slice(0, idx);
  }
  return s;
}

/**
 * Parses `agy models` stdout (`<id>\t<label>` per line; ignores progress lines without a tab
 * and orchestrator/router entries). Preserves family order from the CLI and orders efforts
 * `xhigh -> high -> medium -> low` within each family.
 */
export function parseAgyModels(stdout) {
  if (typeof stdout !== 'string' || !stdout) return [];
  const raw = [];
  const seen = new Set();

  for (const line of stdout.split(/\r?\n/)) {
    const tabIdx = line.indexOf('\t');
    if (tabIdx < 0) continue;
    const id = line.slice(0, tabIdx).trim();
    const label = line.slice(tabIdx + 1).trim();
    if (!id || /\s/.test(id)) continue;
    if (id.toLowerCase().includes('orchestrator')) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    raw.push({ id, label: label || id });
  }

  const familyOrder = [];
  const familyIndex = new Map();
  for (const item of raw) {
    const fam = modelFamily(item.id);
    if (!familyIndex.has(fam)) {
      familyIndex.set(fam, familyOrder.length);
      familyOrder.push(fam);
    }
  }

  return raw
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const fa = familyIndex.get(modelFamily(a.item.id)) ?? Number.MAX_SAFE_INTEGER;
      const fb = familyIndex.get(modelFamily(b.item.id)) ?? Number.MAX_SAFE_INTEGER;
      if (fa !== fb) return fa - fb;
      const ra = effortRank(a.item.id);
      const rb = effortRank(b.item.id);
      if (ra !== rb) return ra - rb;
      return a.idx - b.idx;
    })
    .map(({ item }) => item);
}

/**
 * Runs `agy models` with bounded timeout/output and returns parsed `[{ id, label }]`,
 * or `null` when `agy` is unavailable, fails, or prints no models.
 */
export async function fetchAgyModels({
  env = process.env,
  timeoutMs = DEFAULT_AGY_MODELS_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  spawn = nodeSpawn,
} = {}) {
  const bin = typeof env?.RELIE_AGY_BIN === 'string' && env.RELIE_AGY_BIN.trim()
    ? env.RELIE_AGY_BIN.trim()
    : 'agy';

  const childEnv = cleanChildEnv(env);
  childEnv.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';

  const result = await new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let mainTimer = null;
    let killTimer = null;
    let child = null;

    const finish = ({ exitCode = null, spawnError = null } = {}) => {
      if (settled) return;
      settled = true;
      if (mainTimer) clearTimeout(mainTimer);
      if (killTimer) clearTimeout(killTimer);
      try { child?.stdout?.destroy?.(); } catch {}
      try { child?.stderr?.destroy?.(); } catch {}
      resolve({ stdout, exitCode, timedOut, spawnError });
    };

    try {
      child = spawn(bin, ['models'], {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: false,
      });
      if (!child) {
        finish({ spawnError: new Error('spawn returned no child process') });
        return;
      }
    } catch (err) {
      finish({ spawnError: err });
      return;
    }

    mainTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try { child.kill?.('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        if (settled) return;
        try { child.kill?.('SIGKILL'); } catch {}
        finish({ exitCode: null });
      }, 200);
    }, timeoutMs);

    child.stdout?.on?.('data', (chunk) => {
      if (stdout.length >= maxOutputBytes) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const remaining = maxOutputBytes - stdout.length;
      stdout += text.length > remaining ? text.slice(0, remaining) : text;
    });
    child.stderr?.on?.('data', () => {});
    child.on?.('error', (err) => finish({ spawnError: err }));
    child.on?.('close', (code) => finish({ exitCode: code }));
  });

  if (result.spawnError || result.timedOut || result.exitCode !== 0) {
    return null;
  }
  const parsed = parseAgyModels(result.stdout);
  return parsed.length > 0 ? parsed : null;
}

function readModelsJson(workspace) {
  if (!workspace) return null;
  const file = join(workspace, 'models.json');
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeModelsJson(workspace, data) {
  if (!workspace) return;
  const file = join(workspace, 'models.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

/**
 * Ensures `agy` models are populated/fresh in `<workspace>/models.json`.
 * - Respects manual `models.json` `agy` overrides (those without `agyRefreshedAt`) unless `force: true`.
 * - Refreshes via `agy models` when `agy` is missing, `agyRefreshedAt` is `0`/stale (> 6h), or `force: true`.
 * - Deduplicates concurrent refreshes and fails open to existing cached models on CLI error.
 */
export async function refreshAgyModelsCache(
  workspace = null,
  {
    force = false,
    ttlSec = AGY_MODELS_REFRESH_TTL_SEC,
    nowSec = () => Math.floor(Date.now() / 1000),
    env = process.env,
    timeoutMs = DEFAULT_AGY_MODELS_TIMEOUT_MS,
    spawn = nodeSpawn,
    fetchModels = fetchAgyModels,
  } = {},
) {
  const existing = readModelsJson(workspace);
  const hasAgy = Boolean(existing && Object.prototype.hasOwnProperty.call(existing, 'agy'));
  const refreshedAt = typeof existing?.agyRefreshedAt === 'number' ? existing.agyRefreshedAt : null;
  const hasManualOverride = hasAgy && refreshedAt === null;

  if (!force && hasManualOverride) {
    return Array.isArray(existing.agy) ? existing.agy : [];
  }

  const now = typeof nowSec === 'function' ? nowSec() : Number(nowSec);
  const isFresh =
    !force &&
    Array.isArray(existing?.agy) &&
    existing.agy.length > 0 &&
    refreshedAt !== null &&
    refreshedAt > 0 &&
    now - refreshedAt < ttlSec;

  if (isFresh) {
    return existing.agy;
  }

  const cacheKey = `${workspace ?? '<no-ws>'}:${env?.RELIE_AGY_BIN ?? ''}`;
  if (!force) {
    const cooldownUntil = failureCooldownByKey.get(cacheKey) ?? 0;
    if (Date.now() < cooldownUntil) {
      return Array.isArray(existing?.agy) ? existing.agy : [];
    }
  }

  if (inFlightByKey.has(cacheKey)) {
    return inFlightByKey.get(cacheKey);
  }

  const promise = (async () => {
    try {
      const found = await fetchModels({ env, timeoutMs, spawn });
      if (Array.isArray(found) && found.length > 0) {
        failureCooldownByKey.delete(cacheKey);
        if (workspace && existsSync(workspace)) {
          const next = {
            ...(existing ?? {}),
            agy: found,
            agyRefreshedAt: now,
          };
          try {
            writeModelsJson(workspace, next);
          } catch {
            // Non-fatal: still return freshly fetched models in memory.
          }
        }
        return found;
      }
      failureCooldownByKey.set(cacheKey, Date.now() + FAILURE_COOLDOWN_MS);
      return Array.isArray(existing?.agy) ? existing.agy : [];
    } catch {
      failureCooldownByKey.set(cacheKey, Date.now() + FAILURE_COOLDOWN_MS);
      return Array.isArray(existing?.agy) ? existing.agy : [];
    } finally {
      inFlightByKey.delete(cacheKey);
    }
  })();

  inFlightByKey.set(cacheKey, promise);
  return promise;
}
