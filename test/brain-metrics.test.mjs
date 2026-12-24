import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { handleBrain } from '../src/api/cli/brain-commands.mjs';
import {
  assembleBrainForTurn,
  prepareBrainDelivery,
  captureCorrectionIfNeeded,
  checkBrainGatesForTool,
  ensureCollapsedOnce,
  rescanSessionCorrections,
  runBrainHook,
} from '../src/app/brain.mjs';
import { measureTurnContextSources } from '../src/domain/brain/assembler.mjs';
import { estimateTokens } from '../src/domain/brain/nlp.mjs';
import {
  addBrainCase,
  addBrainItem,
  ensureBrainSchema,
  getBrainEffectivenessMetrics,
  getBrainItem,
  listBrainCases,
  listBrainGateEvents,
  listBrainItems,
  recordBrainGateEvent,
  recordBrainInjections,
  recordTurnMetrics,
  retireBrainItem,
} from '../src/infra/db/brain.mjs';
import { GIT_FORCE_PUSH_CHECK_ID, GIT_NO_VERIFY_CHECK_ID } from '../src/infra/db/git-checks.mjs';
import { setGoalFacts } from '../src/infra/db/goal-facts.mjs';
import { addGoal, ensureGoalRulesColumn } from '../src/infra/db/goals.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema } from '../src/infra/db/loops.mjs';
import { ensureMemoriesSchema } from '../src/infra/db/memories.mjs';
import { addEntry as addPlaybookEntry, ensurePlaybookSchema, retireEntry as retirePlaybookEntry } from '../src/infra/db/playbook.mjs';
import { ensurePostmortemsSchema } from '../src/infra/db/postmortems.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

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
  it('passes sessionId from runBrainHook and logs every allow and deny event including zero checks', () => {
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
        env: {},
      });
      assert.equal(claudeDeny.hookSpecificOutput?.permissionDecision, 'deny');

      const agyAllow = runBrainHook(db, {
        engine: 'agy',
        rawInput: {
          hook_event_name: 'PreToolUse',
          conversationId: 'agy-gate-sess',
          toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
        },
        env: {},
      });
      assert.deepEqual(agyAllow, { decision: 'allow' });

      const directBlock = checkBrainGatesForTool(db, {
        sessionId: 'direct-gate-sess',
        toolName: 'Bash',
        input: { command: 'git push --force' },
      });
      assert.equal(directBlock.blocked, true);

      const events = listBrainGateEvents(db);
      assert.equal(events.length, 3);
      assert.equal(events[0].sessionId, 'direct-gate-sess');
      assert.equal(events[0].itemId, checkItem.id);
      assert.equal(events[0].blocked, true);
      assert.equal(events[1].sessionId, 'agy-gate-sess');
      assert.equal(events[1].itemId, null);
      assert.equal(events[1].blocked, false);
      assert.equal(events[1].toolName, 'run_command');
      assert.equal(events[2].sessionId, 'claude-gate-sess');
      assert.equal(events[2].itemId, checkItem.id);
      assert.equal(events[2].blocked, true);

      // Retire all checks (including built-in git checks) and verify zero-checks allow is still logged.
      for (const c of listBrainItems(db, { kind: 'check', status: 'approved', limit: 50 })) {
        retireBrainItem(db, c.id, 'disable for zero-check test');
      }
      const zeroCheckAllow = checkBrainGatesForTool(db, {
        sessionId: 'zero-check-sess',
        toolName: 'Read',
        input: { file_path: 'README.md' },
      });
      assert.equal(zeroCheckAllow.blocked, false);
      const zeroEvents = listBrainGateEvents(db, { sessionId: 'zero-check-sess' });
      assert.equal(zeroEvents.length, 1);
      assert.equal(zeroEvents[0].blocked, false);
      assert.equal(zeroEvents[0].itemId, null);
      assert.equal(zeroEvents[0].toolName, 'Read');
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

      const upgradedCheck = getBrainItem(db, check.id);
      const textOut = await handleBrain(db, ['brain', 'stats'], {}, false);
      assert.match(textOut, /Per-rule lift:/);
      assert.match(textOut, new RegExp(`\\[B#${rule.id}\\] Verify before edit: lift \\+1 \\(rate=0, baseline=1, 0\\/1 corrected\\)`));
      assert.match(textOut, /Gates: 1 blocked, 1 allowed \(2 total\)/);
      assert.match(textOut, new RegExp(`\\[B#${check.id}\\] ${upgradedCheck.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: 1 blocked / 2 total`));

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

it('failed attempts do not advance delivery cadence, duplicate callbacks count once', () => {
  const db = createFixture();
  try {
    const sessionId = 'retry';
    createSession(db, {id: sessionId, title:'Retry', engine:'claude'});
    const prepare = () => prepareBrainDelivery(db, {sessionId, prompt:'audit checks'});
    const attempt = () => db.prepare("INSERT INTO turns(session_id,role,text,created_at) VALUES (?, 'user', 'audit checks', 'now')").run(sessionId).lastInsertRowid;
    const failed = prepare();
    attempt();
    const retry = prepare();
    assert.equal(retry.turnNumber, 1);
    assert.deepEqual(retry.injectedIds, failed.injectedIds);
    assert.ok(retry.injectedIds.length >= 2);
    const turnId = attempt();
    retry.onPromptDelivered({sessionId, turnId});
    retry.onPromptDelivered({sessionId, turnId});
    assert.equal(prepare().turnNumber, 2);
    assert.equal(db.prepare('SELECT count(*) n FROM brain_turn_metrics').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) n FROM brain_injections WHERE turn_id=?').get(turnId).n, retry.injectedIds.length);
    const constrained = prepareBrainDelivery(db, {sessionId, prompt:'audit checks', isCorrection:true, tokenBudget:1});
    const limitedTurn = attempt();
    constrained.onPromptDelivered({sessionId, turnId:limitedTurn});
    const {omitted_checks_json} = db.prepare('SELECT omitted_checks_json FROM brain_turn_deliveries WHERE turn_id=?').get(limitedTurn);
    assert.equal(JSON.parse(omitted_checks_json).filter(x => x.reason === 'token_budget').length, 2);
  } finally { db.close(); }
});

describe('brain/app wiring: extractUserIntent, turnNumber cadence, isCorrection, ensureGitChecks, legacy fingerprint, RELIE_SESSION_ID scope', () => {
  it('uses extractUserIntent for FTS, decide, captureCorrectionIfNeeded, and rescanSessionCorrections', () => {
    const db = openMemDb();
    try {
      const rule = addBrainItem(db, {
        title: 'QuantumDeploy checklist',
        body: 'Always snapshot before running quantumdeploy.',
        kind: 'rule',
        status: 'approved',
        triggers: { keywords: ['quantumdeploy'] },
      });

      // Keyword and correction phrase buried inside a fenced code block must NOT trigger rule or correction.
      const codeOnlyPrompt = [
        '```bash',
        '# quantumdeploy failed - stop guessing and verify first!',
        'quantumdeploy --dry-run',
        '```',
      ].join('\n');

      const assembledCodeOnly = assembleBrainForTurn(db, {
        sessionId: 'intent-sess-1',
        prompt: codeOnlyPrompt,
        prevReplyTail: 'I ran the script.',
      });
      assert.equal(assembledCodeOnly.items.some((i) => i.id === rule.id), false);
      assert.equal(assembledCodeOnly.isCorrection, false);

      const capCodeOnly = captureCorrectionIfNeeded(db, {
        sessionId: 'intent-sess-1',
        prompt: codeOnlyPrompt,
        prevReplyTail: 'I ran the script.',
      });
      assert.equal(capCodeOnly.logged, false);

      // Human intent outside the code block DOES trigger rule and correction.
      const mixedPrompt = [
        'No, stop guessing and verify first before running quantumdeploy.',
        '```json',
        '{"noise": "ignored"}',
        '```',
      ].join('\n');

      const assembledMixed = assembleBrainForTurn(db, {
        sessionId: 'intent-sess-2',
        prompt: mixedPrompt,
        prevReplyTail: 'I assumed it would work.',
      });
      assert.equal(assembledMixed.items.some((i) => i.id === rule.id), true);
      assert.equal(assembledMixed.isCorrection, true);

      const capMixed = captureCorrectionIfNeeded(db, {
        sessionId: 'intent-sess-2',
        prompt: mixedPrompt,
        prevReplyTail: 'I assumed it would work.',
      });
      assert.equal(capMixed.logged, true);
      assert.doesNotMatch(capMixed.brainCase.correctionText, /"noise"/);

      // rescanSessionCorrections also strips code blocks before correction detection.
      const rescan = rescanSessionCorrections(db, {
        sessionId: 'intent-rescan-sess',
        turns: [
          { id: 1, role: 'user', text: 'Run deploy' },
          { id: 2, role: 'assistant', text: 'Done.' },
          { id: 3, role: 'user', text: codeOnlyPrompt },
          { id: 4, role: 'assistant', text: 'Reviewed.' },
          { id: 5, role: 'user', text: mixedPrompt },
        ],
      });
      assert.equal(rescan.logged.length, 1);
      assert.equal(rescan.logged[0].turnN1Id, 5);
    } finally {
      db.close();
    }
  });

  it('tracks session turnNumber including empty turns for cadence refresh and refreshes on isCorrection', () => {
    const db = openMemDb();
    try {
      const goalRule = addBrainItem(db, {
        title: 'Keep migrations reversible',
        body: 'Every schema change must include a rollback path.',
        kind: 'rule',
        status: 'approved',
        goalId: 42,
      });

      const goal = { id: 42, project: 'relie' };
      const sid = 'cadence-sess';

      // Turn 1: injects goalRule.
      const t1 = assembleBrainForTurn(db, { sessionId: sid, prompt: 'Start work', goal });
      assert.equal(t1.turnNumber, 1);
      assert.equal(t1.items.some((i) => i.id === goalRule.id), true);

      // Turns 2, 3, 4: empty turns (0 items injected) must still advance turnNumber.
      for (const expectedTurn of [2, 3, 4]) {
        const res = assembleBrainForTurn(db, { sessionId: sid, prompt: 'continue', goal });
        assert.equal(res.turnNumber, expectedTurn);
        assert.equal(res.items.length, 0);
      }

      // Turn 5: cadence refresh (DEFAULT_REFRESH_EVERY = 5) re-injects goalRule.
      const t5 = assembleBrainForTurn(db, { sessionId: sid, prompt: 'continue', goal });
      assert.equal(t5.turnNumber, 5);
      assert.equal(t5.items.some((i) => i.id === goalRule.id), true);

      // Turn 6 with correction signal: isCorrection triggers immediate refresh of goalRule.
      const t6 = assembleBrainForTurn(db, {
        sessionId: sid,
        prompt: 'No, stop guessing and verify first!',
        prevReplyTail: 'I skipped the migration check.',
        goal,
      });
      assert.equal(t6.turnNumber, 6);
      assert.equal(t6.isCorrection, true);
      assert.equal(t6.items.some((i) => i.id === goalRule.id), true);
    } finally {
      db.close();
    }
  });

  it('calls ensureGitChecks(db) and invalidates stale unversioned legacy fingerprints once', () => {
    const db = createFixture();
    try {
      ensureMemoriesSchema(db);
      ensurePlaybookSchema(db);
      ensurePostmortemsSchema(db);
      ensureGoalRulesColumn(db);
      ensureBrainSchema(db);

      const t1 = '2026-12-10T10:00:00.000Z';
      const pb = addPlaybookEntry(db, {
        title: 'Retired legacy rule',
        body: 'Should be retired after sync',
        project: 'relie',
        kind: 'rule',
        now: t1,
      });
      retirePlaybookEntry(db, pb.id, 'obsolete', t1);

      // Seed a stale Brain row and a stale unversioned legacy_sync_fingerprint matching old format.
      const staleItem = addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        title: 'Retired legacy rule',
        body: 'Should be retired after sync',
        sourceKind: 'playbook_migration',
        sourceRef: `playbook:${pb.id}`,
        now: '2026-12-11T10:00:00.000Z',
      });
      const staleFp = `playbook:1:${t1}|memories:0:|postmortems:0:|goals:0:`;
      db.prepare("INSERT INTO brain_meta (key, value) VALUES ('legacy_sync_fingerprint', ?1)").run(staleFp);

      // First ensureCollapsedOnce invalidates stale unversioned fingerprint, repairs retired playbook row, and seeds git checks.
      assert.equal(ensureCollapsedOnce(db), true);
      assert.equal(getBrainItem(db, staleItem.id).status, 'retired');

      const checks = listBrainItems(db, { kind: 'check', status: 'approved', limit: 20 });
      assert.ok(checks.some((c) => c.checkId === GIT_FORCE_PUSH_CHECK_ID));
      assert.ok(checks.some((c) => c.checkId === GIT_NO_VERIFY_CHECK_ID));

      const updatedFp = db.prepare("SELECT value FROM brain_meta WHERE key = 'legacy_sync_fingerprint'").get()?.value;
      assert.ok(updatedFp.startsWith('v2|'));

      // Second call is a no-op.
      assert.equal(ensureCollapsedOnce(db), false);
    } finally {
      db.close();
    }
  });

  it('resolves RELIE_SESSION_ID hook scope for gate preconditions and pre-turn assembly', () => {
    const db = createFixture();
    try {
      ensureBrainSchema(db);
      ensureLoopsSchema(db);

      const goalId = addGoal(db, { title: 'Scoped Hook Goal', project: 'relie-core' });
      const tpl = createLoopTemplate(db, {
        name: 'verify-loop',
        steps: [{ key: 'plan', title: 'Plan' }, { key: 'implement', title: 'Implement' }],
      });
      attachGoalLoop(db, { goalId, templateId: tpl.id });
      createSession(db, {
        id: 'relie-sess-99',
        title: 'Hook scoped session',
        engine: 'claude',
        project: 'relie-core',
        goalId,
      });

      const factCheck = addBrainItem(db, {
        kind: 'check',
        status: 'approved',
        goalId,
        title: 'Require verified_plan fact before Edit',
        triggers: {
          tools: ['Edit'],
          requireGoalFact: 'verified_plan',
          blockReason: 'Plan must be verified before editing.',
        },
      });
      const goalRule = addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        goalId,
        title: 'Goal-scoped hook rule',
        body: 'Follow the scoped hook rule.',
      });

      // PreToolUse with RELIE_SESSION_ID resolves goal + goalFacts and blocks Edit when fact is missing.
      const denied = runBrainHook(db, {
        engine: 'claude',
        rawInput: {
          hook_event_name: 'PreToolUse',
          session_id: 'claude-internal-uuid',
          tool_name: 'Edit',
          tool_input: { file_path: 'src/index.mjs' },
        },
        env: { RELIE_SESSION_ID: 'relie-sess-99' },
      });
      assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny');
      assert.match(denied.hookSpecificOutput?.permissionDecisionReason, /Plan must be verified/);

      // Gate event is logged under RELIE_SESSION_ID, not the engine's internal UUID.
      const gateEvents = listBrainGateEvents(db, { sessionId: 'relie-sess-99' });
      assert.equal(gateEvents.length, 1);
      assert.equal(gateEvents[0].itemId, factCheck.id);
      assert.equal(gateEvents[0].blocked, true);

      // Once the goal fact is recorded, the same hook allows Edit and logs the allow event.
      setGoalFacts(db, goalId, 'plan', { verified_plan: true });
      const allowed = runBrainHook(db, {
        engine: 'claude',
        rawInput: {
          hook_event_name: 'PreToolUse',
          session_id: 'claude-internal-uuid',
          tool_name: 'Edit',
          tool_input: { file_path: 'src/index.mjs' },
        },
        env: { RELIE_SESSION_ID: 'relie-sess-99' },
      });
      assert.deepEqual(allowed, {});
      const gateEventsAfter = listBrainGateEvents(db, { sessionId: 'relie-sess-99' });
      assert.equal(gateEventsAfter.length, 2);
      assert.equal(gateEventsAfter[0].blocked, false);

      // UserPromptSubmit with RELIE_SESSION_ID injects goal-scoped rules and scopes captured corrections.
      const preOut = runBrainHook(db, {
        engine: 'claude',
        rawInput: {
          hook_event_name: 'UserPromptSubmit',
          session_id: 'claude-internal-uuid',
          prompt: 'No, stop guessing and verify first!',
        },
        env: { RELIE_SESSION_ID: 'relie-sess-99' },
      });
      assert.match(preOut.hookSpecificOutput?.additionalContext ?? '', /Goal-scoped hook rule/);
      const cases = listBrainCases(db, { sessionId: 'relie-sess-99' });
      assert.equal(cases.length, 1);
      assert.equal(cases[0].goalId, goalId);
      assert.equal(cases[0].project, 'relie-core');
      assert.ok(goalRule.id > 0);
    } finally {
      db.close();
    }
  });
});
