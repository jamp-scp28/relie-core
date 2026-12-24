#!/usr/bin/env node
/**
 * Live diagnostic for Codex Computer Use approval behavior.
 *
 * Runs `probeDesk()` and, unless `--dry-run` is passed, executes one real
 * look-only Codex turn through `createRunner` (`src/infra/runner.mjs`),
 * recording what Codex emits (including permission/approval/elicitation events)
 * when an app requires approval.
 *
 * Usage:
 *   node scripts/desk-live-check.mjs [--dry-run] [--app <name>] [--prompt <text>] [--model <id>] [--permission-mode <mode>] [--timeout-ms <ms>] [--out <file>]
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deskNote } from '../src/domain/desk.mjs';
import { createSession, getTurns } from '../src/infra/db/sessions.mjs';
import { SCHEMA_SQL } from '../src/infra/db/schema.mjs';
import { probeDesk } from '../src/infra/desk-probe.mjs';
import { createRunner } from '../src/infra/runner.mjs';

const MAX_TIMEOUT_MS = 300_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_RECORDED_EVENTS = 80;
const MAX_TEXT_CHARS = 2_000;

const APPROVAL_HINT_RE = /approv|elicit|permission|consent|denied|unavailable|blocked/i;

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    app: null,
    prompt: null,
    model: null,
    permissionMode: 'plan',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--app' && argv[i + 1]) {
      opts.app = argv[i + 1];
      i += 1;
    } else if (arg === '--prompt' && argv[i + 1]) {
      opts.prompt = argv[i + 1];
      i += 1;
    } else if (arg === '--model' && argv[i + 1]) {
      opts.model = argv[i + 1];
      i += 1;
    } else if (arg === '--permission-mode' && argv[i + 1]) {
      opts.permissionMode = argv[i + 1];
      i += 1;
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        opts.timeoutMs = Math.min(Math.round(parsed), MAX_TIMEOUT_MS);
      }
      i += 1;
    } else if (arg === '--out' && argv[i + 1]) {
      opts.out = argv[i + 1];
      i += 1;
    }
  }
  return opts;
}

function truncate(text, max = MAX_TEXT_CHARS) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

function buildDeskLivePrompt({ prompt = null, app = null, approvedApps = [] } = {}) {
  const userPrompt = typeof prompt === 'string' && prompt.trim()
    ? prompt.trim()
    : buildLookOnlyPrompt(app);
  return `${deskNote({ mode: 'look', approvedApps })}\n\n${userPrompt}`;
}

function buildLookOnlyPrompt(appName) {
  const target = appName
    ? `read the window state (text only, no clicks or typing) of "${appName}" if it is open`
    : 'list open apps/windows and attempt one look-only window state read on a non-terminal app (no clicks, no typing, no launching)';
  return [
    'This is a look-only Computer Use diagnostic turn.',
    `Use computer-use / sky tools to ${target}.`,
    'Do NOT click, type, paste, scroll, press keys, or modify any app or file.',
    'Report verbatim what tool result or approval/elicitation message you received.',
  ].join(' ');
}

function createRecordingSpawn(record) {
  return (cmd, args, spawnOpts) => {
    record.spawnCommand = cmd;
    record.spawnArgs = args;
    const child = nodeSpawn(cmd, args, spawnOpts);

    let outBuf = '';
    child.stdout?.on('data', (chunk) => {
      outBuf += String(chunk);
      let idx;
      while ((idx = outBuf.indexOf('\n')) !== -1) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line);
          if (record.events.length < MAX_RECORDED_EVENTS) {
            record.events.push({
              type: ev.type || null,
              itemType: ev.item?.type || null,
              summary: truncate(JSON.stringify(ev), 800),
            });
          }
          if (APPROVAL_HINT_RE.test(line)) {
            record.approvalObservations.push({
              source: 'stdout',
              eventType: ev.type || null,
              detail: truncate(line, 1_000),
            });
          }
        } catch {
          if (APPROVAL_HINT_RE.test(line)) {
            record.approvalObservations.push({
              source: 'stdout_raw',
              eventType: null,
              detail: truncate(line, 1_000),
            });
          }
        }
      }
    });

    child.stderr?.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (!text) return;
      record.stderrLines.push(truncate(text, 600));
      if (APPROVAL_HINT_RE.test(text)) {
        record.approvalObservations.push({
          source: 'stderr',
          eventType: null,
          detail: truncate(text, 1_000),
        });
      }
    });

    return child;
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const probe = await probeDesk();

  const report = {
    checkedAt: new Date().toISOString(),
    dryRun: opts.dryRun,
    probe,
    turn: null,
  };

  if (opts.dryRun) {
    console.log(JSON.stringify(report, null, 2));
    if (opts.out) writeFileSync(opts.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
    return;
  }

  const record = {
    prompt: buildDeskLivePrompt({ prompt: opts.prompt, app: opts.app }),
    permissionMode: opts.permissionMode,
    timeoutMs: opts.timeoutMs,
    spawnCommand: null,
    spawnArgs: [],
    permissionCallbacks: [],
    approvalObservations: [],
    events: [],
    stderrLines: [],
    runnerResult: null,
    assistantReply: null,
    timedOut: false,
    error: null,
  };

  const ws = mkdtempSync(join(tmpdir(), 'relie-desk-live-'));
  const db = new DatabaseSync(':memory:');
  let timer = null;

  try {
    db.exec(SCHEMA_SQL);
    const sessionId = 'desk-live-check';
    createSession(db, {
      id: sessionId,
      title: 'Desk live approval check',
      engine: 'codex',
      model: opts.model,
    });

    const runner = createRunner({
      db,
      workspace: ws,
      spawn: createRecordingSpawn(record),
      onPermissionRequest: async (req) => {
        record.permissionCallbacks.push({
          at: new Date().toISOString(),
          request: req,
        });
        return { allow: false, reason: 'desk-live-check never auto-approves' };
      },
    });

    timer = setTimeout(() => {
      record.timedOut = true;
      try {
        runner.stop(sessionId);
      } catch {
        // Ignore stop errors on timeout.
      }
    }, opts.timeoutMs);
    timer.unref?.();

    const result = await runner.send(sessionId, record.prompt, {
      permissionMode: opts.permissionMode,
      model: opts.model,
    });
    record.runnerResult = {
      status: result?.status ?? null,
      cliId: result?.cliId ?? null,
      usage: result?.usage ?? null,
    };

    const turns = getTurns(db, sessionId);
    const lastAssistant = [...turns].reverse().find((t) => t.role === 'assistant');
    record.assistantReply = lastAssistant ? truncate(lastAssistant.text, 4_000) : null;
  } catch (err) {
    record.error = truncate(err?.message || String(err), 1_000);
  } finally {
    if (timer) clearTimeout(timer);
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
    try {
      rmSync(ws, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup errors.
    }
  }

  report.turn = record;
  const output = JSON.stringify(report, null, 2);
  console.log(output);
  if (opts.out) writeFileSync(opts.out, output + '\n', 'utf8');
}

main().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exitCode = 1;
});
