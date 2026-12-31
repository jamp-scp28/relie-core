/**
 * Lightweight JSONL telemetry for Relie Island voice turns (`stt`, `message`, `tts`).
 * Stored at `<workspace>/.relie-core/island-metrics.jsonl` and capped at 200 entries.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_RECORDS = 200;
const TRIM_THRESHOLD = 260;

export function voiceMetricsPath(workspace) {
  return join(workspace, '.relie-core', 'island-metrics.jsonl');
}

export function recordVoiceMetric(workspace, entry) {
  if (typeof workspace !== 'string' || !workspace.trim()) return;
  const file = voiceMetricsPath(workspace.trim());
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const record = { ts: new Date().toISOString(), ...entry };
    appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (lines.length > TRIM_THRESHOLD) {
      writeFileSync(file, `${lines.slice(-MAX_RECORDS).join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
    }
  } catch {
    // Metrics are best-effort and must never break voice turns.
  }
}

export function readVoiceMetrics(workspace, limit = 40) {
  if (typeof workspace !== 'string' || !workspace.trim()) return [];
  const file = voiceMetricsPath(workspace.trim());
  if (!existsSync(file)) return [];
  try {
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const out = [];
    for (const line of lines.slice(-Math.max(1, Math.min(limit, MAX_RECORDS)))) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') out.push(parsed);
      } catch { /* skip malformed line */ }
    }
    return out;
  } catch {
    return [];
  }
}

function avg(nums) {
  if (!nums.length) return null;
  return Math.round(nums.reduce((a, b) => a + b, 0) / nums.length);
}

export function summarizeVoiceMetrics(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const stt = list.filter((e) => e.kind === 'stt' && Number.isFinite(e.ms)).map((e) => e.ms);
  const msg = list.filter((e) => e.kind === 'message');
  const tts = list.filter((e) => e.kind === 'tts' && Number.isFinite(e.ms)).map((e) => e.ms);
  const errors = list.filter((e) => Boolean(e.error));
  return {
    count: list.length,
    avgSttMs: avg(stt),
    avgBrainMs: avg(msg.filter((e) => Number.isFinite(e.brainMs)).map((e) => e.brainMs)),
    avgTotalMs: avg(msg.filter((e) => Number.isFinite(e.totalMs)).map((e) => e.totalMs)),
    avgTtsMs: avg(tts),
    retryCount: msg.filter((e) => e.retried === true).length,
    errorCount: errors.length,
    lastError: errors.at(-1)?.error ?? null,
    recent: list.slice(-15).reverse(),
  };
}
