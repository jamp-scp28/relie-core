import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { handleBrain } from '../src/api/cli/brain-commands.mjs';
import { assembleBrainForTurn, checkBrainGatesForTool, runBrainHook } from '../src/app/brain.mjs';
import { measureTurnContextSources } from '../src/domain/brain/assembler.mjs';
import { estimateTokens } from '../src/domain/brain/nlp.mjs';
import {
  addBrainCase,
  addBrainItem,
  ensureBrainSchema,
  getBrainEffectivenessMetrics,
  listBrainGateEvents,
  recordBrainGateEvent,
  recordBrainInjections,
  recordTurnMetrics,
} from '../src/infra/db/brain.mjs';

describe('brain/assembler measureTurnContextSources', () => {
  it('uses totalNote estimate as totalTokens when totalNote is present while keeping breakdown in bySource', () => {
    const brief = 'Investigate token double-count in assembler';
    const brain = '## Playbook & Brain context\n- [B#1] (rule) Avoid double-counting';
    const totalNote = `${brief}\n\n${brain}`;

    const metrics = measureTurnContextSources({
      brief,
      brain,
      goalContext: '',
      totalNote,
    });

    const expectedTotal = estimateTokens(totalNote);
    const expectedBrief = estimateTokens(brief);
    const expectedBrain = estimateTokens(brain);

    assert.equal(metrics.totalTokens, expectedTotal);
    assert.deepEqual(metrics.bySource, {
      brief: expectedBrief,
      brain: expectedBrain,
      totalNote: expectedTotal,
    });
    assert.ok(metrics.totalTokens < expectedBrief + expectedBrain + expectedTotal);
  });

  it('sums all sources when totalNote is absent or empty', () => {
    const brief = 'Short task brief';
    const brain = 'Short brain block';

    const withoutTotalNote = measureTurnContextSources({ brief, brain });
    const withEmptyTotalNote = measureTurnContextSources({
      brief,
      brain,
      totalNote: '',
      memoriesLegacy: null,
      playbookLegacy: undefined,
    });

    const expectedBrief = estimateTokens(brief);
    const expectedBrain = estimateTokens(brain);
    const expectedSum = expectedBrief + expectedBrain;

    assert.equal(withoutTotalNote.totalTokens, expectedSum);
    assert.deepEqual(withoutTotalNote.bySource, {
      brief: expectedBrief,
      brain: expectedBrain,
    });

    assert.equal(withEmptyTotalNote.totalTokens, expectedSum);
    assert.deepEqual(withEmptyTotalNote.bySource, {
      brief: expectedBrief,
      brain: expectedBrain,
    });
  });
});

function openMemDb() {
  const db = new DatabaseSync(':memory:');
  ensureBrainSchema(db);
  return db;
}

describe('brain_gate_log (recordBrainGateEvent / listBrainGateEvents)', () => {
  it('creates brain_gate_log table and records/lists gate events with filters', () => {
    const db = openMemDb();
    try {
      const cols = db.prepare('PRAGMA table_info(brain_gate_log)').all().map((c) => c.name);
      for (const expected of ['id', 'session_id', 'item_id', 'tool_name', 'blocked', 'reason', 'created_at']) {
        assert.ok(cols.includes(expected), `missing column ${expected}`);
      }

      const item = addBrainItem(db, { title: 'Never force-push main', kind: 'rule', status: 'approved' });

      const e1 = recordBrainGateEvent(db, {
        sessionId: 'sess-1',
        itemId: item.id,
        toolName: 'Bash',
        blocked: true,
        reason: 'git push --force detected',
        now: '2026-12-15T10:00:00.000Z',
      });
      const e2 = recordBrainGateEvent(db, {
        sessionId: 'sess-1',
        itemId: item.id,
        toolName: 'Bash',
        blocked: false,
        reason: 'allowed',
        now: '2026-12-15T10:01:00.000Z',
      });
      const e3 = recordBrainGateEvent(db, {
        sessionId: 'sess-2',
        itemId: null,
        toolName: 'Edit',
        blocked: true,
        reason: 'missing verification',
        now: '2026-12-15T10:02:00.000Z',
      });

      assert.equal(e1.sessionId, 'sess-1');
      assert.equal(e1.itemId, item.id);
      assert.equal(e1.toolName, 'Bash');
      assert.equal(e1.blocked, true);
      assert.equal(e1.reason, 'git push --force detected');
      assert.equal(e1.createdAt, '2026-12-15T10:00:00.000Z');

      const all = listBrainGateEvents(db);
      assert.deepEqual(
        all.map((e) => e.id),
        [e3.id, e2.id, e1.id],
      );

      assert.equal(listBrainGateEvents(db, { sessionId: 'sess-1' }).length, 2);
      assert.equal(listBrainGateEvents(db, { itemId: item.id }).length, 2);
      assert.equal(listBrainGateEvents(db, { toolName: 'Edit' }).length, 1);
      assert.equal(listBrainGateEvents(db, { blocked: true }).length, 2);
      assert.equal(listBrainGateEvents(db, { blocked: false }).length, 1);
      assert.equal(listBrainGateEvents(db, { limit: 2 }).length, 2);
    } finally {
      db.close();
    }
  });
});

describe('getBrainEffectivenessMetrics baselineRate and lift', () => {
  it('computes per-rule baselineRate from brain_turn_metrics sessions without the rule and lift', () => {
    const db = openMemDb();
    try {
      const ruleGood = addBrainItem(db, { title: 'Run tests before commit', kind: 'rule', status: 'approved' });
      const ruleBad = addBrainItem(db, { title: 'Noisy rule', kind: 'rule', status: 'approved' });

      // 4 distinct sessions in brain_turn_metrics (with multiple turns in s-base-1 to verify distinct counting):
      // - s-good: ruleGood injected, 0 corrections -> correctionRate = 0.0
      // - s-bad: ruleBad injected, 1 correction -> correctionRate = 1.0
      // - s-base-1: neither rule injected, 1 correction
      // - s-base-2: neither rule injected, 0 corrections
      recordTurnMetrics(db, { sessionId: 's-good', totalTokens: 100, now: '2026-12-15T09:00:00.000Z' });
      recordTurnMetrics(db, { sessionId: 's-bad', totalTokens: 100, now: '2026-12-15T09:05:00.000Z' });
      recordTurnMetrics(db, { sessionId: 's-base-1', totalTokens: 100, now: '2026-12-15T09:10:00.000Z' });
      recordTurnMetrics(db, { sessionId: 's-base-1', totalTokens: 120, now: '2026-12-15T09:11:00.000Z' });
      recordTurnMetrics(db, { sessionId: 's-base-2', totalTokens: 100, now: '2026-12-15T09:15:00.000Z' });

      recordBrainInjections(db, { sessionId: 's-good', items: [ruleGood], now: '2026-12-15T09:00:00.000Z' });
      recordBrainInjections(db, { sessionId: 's-bad', items: [ruleBad], now: '2026-12-15T09:05:00.000Z' });

      addBrainCase(db, {
        sessionId: 's-bad',
        correctionText: 'stop doing that',
        now: '2026-12-15T09:06:00.000Z',
      });
      addBrainCase(db, {
        sessionId: 's-base-1',
        correctionText: 'that is wrong',
        now: '2026-12-15T09:12:00.000Z',
      });

      const eff = getBrainEffectivenessMetrics(db);
      assert.equal(eff.totalSessions, 4);
      assert.equal(eff.totalCases, 2);
      assert.equal(eff.correctionsPerSession, 0.5);

      const byId = new Map(eff.itemStats.map((s) => [s.itemId, s]));

      // For ruleGood:
      // - injectedSessions = 1 (s-good), correctedSessions = 0 -> correctionRate = 0
      // - baseline sessions in brain_turn_metrics without ruleGood = {s-bad, s-base-1, s-base-2} (3 sessions)
      // - corrected among baseline = {s-bad, s-base-1} (2 sessions) -> baselineRate = 2/3 = 0.67
      // - lift = 0.67 - 0 = 0.67
      const goodStats = byId.get(ruleGood.id);
      assert.equal(goodStats.injectedSessions, 1);
      assert.equal(goodStats.correctedSessions, 0);
      assert.equal(goodStats.correctionRate, 0);
      assert.equal(goodStats.baselineRate, 0.67);
      assert.equal(goodStats.lift, 0.67);

      // For ruleBad:
      // - injectedSessions = 1 (s-bad), correctedSessions = 1 -> correctionRate = 1
      // - baseline sessions without ruleBad = {s-good, s-base-1, s-base-2} (3 sessions)
      // - corrected among baseline = {s-base-1} (1 session) -> baselineRate = 1/3 = 0.33
      // - lift = 0.33 - 1 = -0.67
      const badStats = byId.get(ruleBad.id);
      assert.equal(badStats.injectedSessions, 1);
      assert.equal(badStats.correctedSessions, 1);
      assert.equal(badStats.correctionRate, 1);
      assert.equal(badStats.baselineRate, 0.33);
      assert.equal(badStats.lift, -0.67);
    } finally {
      db.close();
    }
  });

  it('returns baselineRate 0 and lift 0 when no baseline sessions exist in brain_turn_metrics', () => {
    const db = openMemDb();
    try {
      const item = addBrainItem(db, { title: 'Only injected', kind: 'rule', status: 'approved' });
      recordBrainInjections(db, { sessionId: 'sess-only', items: [item], now: '2026-12-15T10:00:00.000Z' });
      addBrainCase(db, { sessionId: 'sess-only', correctionText: 'oops', now: '2026-12-15T10:01:00.000Z' });

      const eff = getBrainEffectivenessMetrics(db);
      assert.equal(eff.itemStats.length, 1);
      assert.equal(eff.itemStats[0].correctionRate, 1);
      assert.equal(eff.itemStats[0].baselineRate, 0);
      assert.equal(eff.itemStats[0].lift, 0);
    } finally {
      db.close();
    }
  });
});

describe('assembleBrainForTurn FTS prompt-only query', () => {
  it('builds the FTS query from prompt only and ignores prevReplyTail for FTS matching', () => {
    const db = openMemDb();
    try {
      const item = addBrainItem(db, {
        title: 'ZephyrMigration protocol',
        body: 'Always snapshot before running zephyrmigration steps.',
        kind: 'rule',
        status: 'approved',
      });

      const fromReplyOnly = assembleBrainForTurn(db, {
        sessionId: 'fts-sess-1',
        prompt: 'Check status',
        prevReplyTail: 'We finished zephyrmigration earlier.',
      });
      assert.equal(fromReplyOnly.items.some((i) => i.id === item.id), false);

      const fromPrompt = assembleBrainForTurn(db, {
        sessionId: 'fts-sess-2',
        prompt: 'Run zephyrmigration now',
        prevReplyTail: '',
      });
      assert.equal(fromPrompt.items.some((i) => i.id === item.id), true);
    } finally {
      db.close();
    }
  });
});

describe('checkBrainGatesForTool / runBrainHook gate logging', () => {
  it('passes sessionId from runBrainHook and calls recordBrainGateEvent on every block', () => {
    const db = openMemDb();
    try {
      const checkItem = addBrainItem(db, {
        title: 'Block force push',
        body: 'Never run git push --force',
        kind: 'check',
        status: 'approved',
        triggers: { tools: ['Bash'], commandPattern: 'git\\s+push\\s+--force' },
      });

      const claudeDeny = runBrainHook(db, {
        engine: 'claude',
        rawInput: {
          hook_event_name: 'PreToolUse',
          session_id: 'claude-gate-sess',
          tool_name: 'Bash',
          tool_input: { command: 'git push --force origin main' },
        },
      });
      assert.equal(claudeDeny.hookSpecificOutput?.permissionDecision, 'deny');

      const agyAllow = runBrainHook(db, {
        engine: 'agy',
        rawInput: {
          hook_event_name: 'PreToolUse',
          conversationId: 'agy-gate-sess',
          toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
        },
      });
      assert.deepEqual(agyAllow, { decision: 'allow' });

      const directBlock = checkBrainGatesForTool(db, {
        sessionId: 'direct-gate-sess',
        toolName: 'Bash',
        input: { command: 'git push --force' },
      });
      assert.equal(directBlock.blocked, true);

      const events = listBrainGateEvents(db);
      assert.equal(events.length, 2);
      assert.equal(events[0].sessionId, 'direct-gate-sess');
      assert.equal(events[0].itemId, checkItem.id);
      assert.equal(events[0].blocked, true);
      assert.equal(events[1].sessionId, 'claude-gate-sess');
      assert.equal(events[1].itemId, checkItem.id);
      assert.equal(events[1].blocked, true);
    } finally {
      db.close();
    }
  });
});

describe('brain stats CLI output', () => {
  it('prints per-rule lift and gate counts in text and json modes', async () => {
    const db = openMemDb();
    try {
      const rule = addBrainItem(db, { title: 'Verify before edit', kind: 'rule', status: 'approved' });
      const check = addBrainItem(db, {
        title: 'Block force push',
        kind: 'check',
        status: 'approved',
        triggers: { tools: ['Bash'], commandPattern: 'git\\s+push\\s+--force' },
      });

      recordTurnMetrics(db, { sessionId: 's1', totalTokens: 100, now: '2026-12-15T09:00:00.000Z' });
      recordTurnMetrics(db, { sessionId: 's2', totalTokens: 100, now: '2026-12-15T09:05:00.000Z' });
      recordBrainInjections(db, { sessionId: 's1', items: [rule], now: '2026-12-15T09:00:00.000Z' });
      addBrainCase(db, { sessionId: 's2', correctionText: 'no, check first', now: '2026-12-15T09:06:00.000Z' });

      checkBrainGatesForTool(db, {
        sessionId: 's1',
        toolName: 'Bash',
        input: { command: 'git push --force' },
      });
      recordBrainGateEvent(db, {
        sessionId: 's1',
        itemId: check.id,
        toolName: 'Bash',
        blocked: false,
        reason: 'allowed',
      });

      const textOut = await handleBrain(db, ['brain', 'stats'], {}, false);
      assert.match(textOut, /Per-rule lift:/);
      assert.match(textOut, new RegExp(`\\[B#${rule.id}\\] Verify before edit: lift \\+1 \\(rate=0, baseline=1, 0\\/1 corrected\\)`));
      assert.match(textOut, /Gates: 1 blocked, 1 allowed \(2 total\)/);
      assert.match(textOut, new RegExp(`\\[B#${check.id}\\] Block force push: 1 blocked / 2 total`));

      const jsonOut = JSON.parse(await handleBrain(db, ['brain', 'stats'], {}, true));
      assert.equal(jsonOut.gates.total, 2);
      assert.equal(jsonOut.gates.blocked, 1);
      assert.equal(jsonOut.gates.allowed, 1);
      assert.equal(jsonOut.gates.byItem[0].itemId, check.id);
      assert.equal(jsonOut.effectiveness.itemStats[0].lift, 1);
    } finally {
      db.close();
    }
  });
});
