import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalizeWindow, normalizeEpochSec, collectLocalUsage, STALE_QUOTA_MS } from './usage-monitor.mjs';
import { upsertUsageWindows } from './db/usage.mjs';

// Keep the latest measured turn separate from estimates and scheduler attempts.
export function saveUsage(db, id, engine, usage) {
  try {
    db.exec('CREATE TABLE IF NOT EXISTS session_usage (session_id TEXT PRIMARY KEY, measurement TEXT NOT NULL)');
    const { inputTokens, outputTokens, totalTokens, cachedTokens, contextTokens, contextCapacity } = usage ?? {};
    const measurement = { engine, inputTokens, outputTokens, totalTokens, cachedTokens, contextTokens, contextCapacity };
    db.prepare('INSERT OR REPLACE INTO session_usage VALUES (?, ?)').run(id, JSON.stringify(measurement));
  } catch { /* Telemetry must never break delivery. */ }
}

export function sessionUsage(db, id) {
  try {
    const row = db.prepare('SELECT measurement FROM session_usage WHERE session_id=?').get(id);
    return row ? JSON.parse(row.measurement) : null;
  } catch { return null; }
}

export function providerWindows(engine, event, accountId = 'default', updatedAt = Math.floor(Date.now()/1000)) {
  const rows = [];
  const add = (pool, win, remaining, resetsAt, models) => {
    if (!Number.isFinite(remaining)) return;
    rows.push(normalizeWindow({ engine, accountId, pool, win, remaining: Math.max(0, Math.min(1, remaining)),
      resetsAt, updatedAt, models, metadata: { displayName: pool }, source: engine + '-usage' }));
  };
  if (engine === 'claude') {
    const info = event.rate_limit_info;
    const spec = { five_hour: ['all','5h'], seven_day: ['all','weekly'], seven_day_overage_included: ['all','weekly'],
      seven_day_opus: ['opus','weekly'], seven_day_sonnet: ['sonnet','weekly'] }[info?.rateLimitType];
    if (Array.isArray(spec) && Number.isFinite(info.utilization)) {
      add(...spec, 1 - info.utilization / (info.utilization > 1 ? 100 : 1), info.resetsAt);
    }
  } else if (engine === 'codex') {
    const limits = event.rate_limits;
    if (limits?.limit_id && limits.limit_id !== 'codex') return [];
    for (const key of ['primary','secondary']) {
      const item = limits?.[key];
      if (!Number.isFinite(item?.used_percent)) continue;
      const minutes = item.window_minutes;
      add('all', minutes === 300 ? '5h' : minutes === 10080 ? 'weekly' : minutes ? minutes + 'm' : key,
        (100 - item.used_percent) / 100, item.resets_at);
    }
  } else if (engine === 'agy') {
    for (const group of event.command?.data?.groups ?? []) {
      const models = group.description?.split('Models within this group:')[1]?.trim().replace(/\.$/, '').split(',').map(x => x.trim());
      for (const b of group.buckets ?? []) add(group.name, b.window, b.remaining_fraction, b.reset_time, models);
    }
  }
  return rows;
}

export function recordProviderLimits(db, engine, event, accountId) {
  try {
    const rows = providerWindows(engine, event, accountId);
    if (rows.length) upsertUsageWindows(db, rows, { syncLegacy: false });
  } catch { /* Never interrupt an agent for an unsupported telemetry event. */ }
}

// Read bounded tails only. Never store transcript lines or refresh the age of old observations.
export async function codexWindows(home, now = Date.now()) {
  let latest = [];
  // Rollout directory names follow local time on some CLI builds.
  const days = new Set();
  for (const ts of [now, now - STALE_QUOTA_MS]) {
    days.add(new Date(ts).toISOString().slice(0,10));
    days.add(new Date(ts - new Date(ts).getTimezoneOffset() * 60000).toISOString().slice(0,10));
  }
  for (const day of days) {
    const dir = join(home, 'sessions', ...day.split('-'));
    const files = await readdir(dir).catch(() => []);
    for (const file of files.filter(f => /^rollout-.*\.jsonl$/.test(f)).sort().slice(-8).reverse()) {
      const fd = await open(join(dir,file), 'r').catch(() => null);
      if (!fd) continue;
      try {
        const { size } = await fd.stat();
        const buffer = Buffer.alloc(Math.min(size, 262144));
        await fd.read(buffer, 0, buffer.length, size - buffer.length);
        for (const line of buffer.toString().split('\n').reverse()) {
          if (!line.includes('"rate_limits"') || line.length > 16384) continue;
          let item;
          try { item = JSON.parse(line); } catch { continue; }
          const at = normalizeEpochSec(item.timestamp);
          if (item.type !== 'event_msg' || item.payload?.type !== 'token_count' || !at ||
              at <= (latest[0]?.updatedAt ?? 0) || now - at*1000 > STALE_QUOTA_MS || at*1000 > now) continue;
          const rows = providerWindows('codex', item.payload, 'default', at);
          if (rows.length) { latest = rows; break; }
        }
      } finally { await fd.close(); }
    }

  }
  return latest;
}

const pending = new WeakMap();
export function refreshProviderUsage(db, workspace, env = process.env, options = {}) {
  if (pending.has(db)) return pending.get(db);
  const work = collectLocalUsage({ db, workspace, env, ...options, syncLegacy: false, collectors: {
    codex: () => codexWindows(env.CODEX_HOME || join(homedir(), '.codex')),
    agy: async () => {
      const { stdout } = await promisify(execFile)(env.RELIE_AGY_BIN || 'agy',
        ['-p','/usage','--output-format','json'], { env, timeout: 8000, maxBuffer: 524288 });
      try { return providerWindows('agy', JSON.parse(stdout)); }
      catch { throw new Error('Unrecognized Antigravity usage response'); }
    },
  }}).finally(() => pending.delete(db));
  pending.set(db, work);
  return work;
}
