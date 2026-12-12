import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  assembleBrainForTurn,
  captureCorrectionIfNeeded,
  checkBrainGatesForTool,
  runAutoDistill,
  runBrainHook,
} from '../src/app/brain.mjs';
import { buildTurnNote } from '../src/app/turn-note.mjs';
import { dispatchCommand } from '../src/api/cli/commands.mjs';
import { parseCliArgs } from '../src/api/cli/args.mjs';
import { assembleBrainBlock, measureTurnContextSources } from '../src/domain/brain/assembler.mjs';
import { decide } from '../src/domain/brain/decide.mjs';
import { evaluateBrainGates } from '../src/domain/brain/gates.mjs';
import { buildFtsQuery, detectCorrectionSignal, tokenizeText } from '../src/domain/brain/nlp.mjs';
import {
  addBrainCase,
  addBrainItem,
  approveBrainItem,
  collapseLegacyKnowledge,
  ensureBrainSchema,
  exportBrain,
  getTurnMetricsSummary,
  importBrain,
  listBrainCases,
  listBrainItems,
  listSessionInjectedIds,
  deleteBrainCase,
  deleteBrainItem,
  retireBrainItem,
  searchBrainFts,
} from '../src/infra/db/brain.mjs';
import { ensureMemoriesSchema, upsertMemory } from '../src/infra/db/memories.mjs';
import { ensurePlaybookSchema, addEntry as addPlaybookEntry } from '../src/infra/db/playbook.mjs';
import { ensurePostmortemsSchema, createPostmortem } from '../src/infra/db/postmortems.mjs';
import { addGoal, ensureGoalRulesColumn, getGoal } from '../src/infra/db/goals.mjs';
import { createFixture } from './fixtures/schema.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';

function openMemDb() {
  const db = new DatabaseSync(':memory:');
  ensureBrainSchema(db);
  return db;
}

describe('brain/nlp (wink-nlp)', () => {
  it('lemmatizes text and builds safe FTS5 queries', () => {
    const tok = tokenizeText('Deploying iOS builds without verifying constraints');
    assert.ok(tok.lemmas.includes('deploy') || tok.tokens.includes('deploying'));
    assert.ok(tok.tokens.includes('ios'));
    const q = buildFtsQuery('Deploying iOS builds without verifying constraints');
    assert.ok(q.includes('"ios"'));
    assert.ok(q.includes(' OR '));
  });

  it('detects turn-N+1 correction pushback and ignores affirmative replies', () => {
    const pushbacks = [
      "nah, let's do it right instead of patching",
      "you're being shallow, verify first before claiming it works on iOS",
      'no, you skipped validating constraints before building',
      "stop patching and rethink this properly",
    ];
    for (const p of pushbacks) {
      const res = detectCorrectionSignal({ prompt: p, prevReplyTail: 'Done! This works on iOS.' });
      assert.equal(res.isCorrection, true, `expected correction for: ${p}`);
      assert.ok(res.score >= 0.45);
    }

    const neutrals = ['ok', 'sounds good', 'lgtm', 'go ahead', 'continue', 'thanks!'];
    for (const p of neutrals) {
      const res = detectCorrectionSignal({ prompt: p, prevReplyTail: 'Ready to proceed.' });
      assert.equal(res.isCorrection, false, `did not expect correction for: ${p}`);
    }
  });
});

describe('brain/decide & assembler', () => {
  it('ranks by relevance, evidence, recency, respects session dedup and token budget', () => {
    const now = new Date('2026-12-12T12:00:00Z').toISOString();
    const candidates = [
      {
        id: 1,
        kind: 'rule',
        status: 'approved',
        title: 'Verify iOS claims before stating',
        body: 'Run simulator or check docs before claiming iOS support.',
        applies: 'claiming something works on iOS or mobile',
        doesNotApply: 'database SQLite schema migrations',
        triggers: { keywords: ['ios'] },
        evidenceCount: 5,
        tokenEst: 30,
        updatedAt: now,
      },
      {
        id: 2,
        kind: 'gotcha',
        status: 'approved',
        title: 'Always core rule',
        body: 'Never fabricate test results.',
        triggers: { always: true },
        evidenceCount: 3,
        tokenEst: 25,
        updatedAt: now,
      },
      {
        id: 3,
        kind: 'rule',
        status: 'inbox',
        title: 'Unapproved rule should never inject',
        body: 'Draft only.',
        triggers: { always: true },
        evidenceCount: 10,
        tokenEst: 20,
        updatedAt: now,
      },
    ];

    const res1 = decide(
      { prompt: 'Check if push notifications work on iOS', alreadyInjectedIds: [], tokenBudget: 200 },
      candidates,
      { nowMs: Date.parse(now) },
    );
    const ids1 = res1.items.map((i) => i.id);
    assert.deepEqual(ids1, [2, 1]);
    assert.ok(!ids1.includes(3), 'inbox items must not be injected');

    const { block, injectedIds } = assembleBrainBlock(res1.items);
    assert.match(block, /\[B#2\]/);
    assert.match(block, /\[B#1\]/);
    assert.deepEqual(injectedIds, [2, 1]);

    // Once-per-session dedup skips already-injected IDs.
    const res2 = decide(
      { prompt: 'Check if push notifications work on iOS', alreadyInjectedIds: ids1, tokenBudget: 200 },
      candidates,
      { nowMs: Date.parse(now) },
    );
    assert.equal(res2.items.length, 0);
    assert.equal(res2.stats.skippedDedup, 2);
  });

  it('supports swappable custom scorer and fails open on errors', () => {
    const custom = decide(
      { prompt: 'hello' },
      [{ id: 9, kind: 'rule', status: 'approved', title: 'X' }],
      { scorer: () => ({ items: [{ id: 9 }], confidence: 0.99, stats: { custom: true } }) },
    );
    assert.equal(custom.confidence, 0.99);

    const failOpen = decide(
      { prompt: 'hello' },
      [{ id: 9, kind: 'rule', status: 'approved', title: 'X' }],
      {
        scorer: () => {
          throw new Error('boom');
        },
      },
    );
    assert.deepEqual(failOpen.items, []);
    assert.equal(failOpen.confidence, 0);
  });

  it('suppresses legacy memoriesBlock and playbookBlock in buildTurnNote when brainBlock is present', () => {
    const note = buildTurnNote({
      memoriesBlock: '## Memories\n- old memory',
      playbookBlock: '## Playbook\n- old playbook',
      brainBlock: '## Brain context (triggered rules & lessons)\n- [B#1] (rule) New brain rule',
    });
    assert.match(note, /\[B#1\]/);
    assert.doesNotMatch(note, /old memory/);
    assert.doesNotMatch(note, /old playbook/);

    const metrics = measureTurnContextSources({ brain: note });
    assert.ok(metrics.totalTokens > 0);
  });
});

describe('brain/gates (Claude & agy deterministic checks)', () => {
  const checks = [
    {
      id: 10,
      kind: 'check',
      status: 'approved',
      title: 'Validate constraints before writing code',
      body: 'Complete validate-constraints step first.',
      triggers: {
        tools: ['write'],
        pathPattern: '^src/',
        requireStepCompleted: 'validate-constraints',
      },
    },
    {
      id: 11,
      kind: 'check',
      status: 'approved',
      title: 'Block force push',
      triggers: {
        tools: ['shell'],
        commandPattern: 'git\\s+push\\s+--force',
        blockReason: 'Force push is blocked by brain gate.',
      },
    },
  ];

  it('blocks both Claude Write and agy write_to_file until required step is done', () => {
    const claudeBlocked = evaluateBrainGates({
      entries: checks,
      toolName: 'Write',
      input: { file_path: 'src/index.mjs' },
      ledger: [{ stepKey: 'validate-constraints', status: 'pending' }],
    });
    assert.equal(claudeBlocked.blocked, true);
    assert.equal(claudeBlocked.entryId, 10);

    const agyBlocked = evaluateBrainGates({
      entries: checks,
      toolName: 'write_to_file',
      input: { TargetFile: 'src/app.mjs' },
      ledger: [{ stepKey: 'validate-constraints', status: 'pending' }],
    });
    assert.equal(agyBlocked.blocked, true);
    assert.equal(agyBlocked.entryId, 10);

    const allowed = evaluateBrainGates({
      entries: checks,
      toolName: 'write_to_file',
      input: { TargetFile: 'src/app.mjs' },
      ledger: [{ stepKey: 'validate-constraints', status: 'done' }],
    });
    assert.equal(allowed.blocked, false);
  });

  it('blocks shell force-push for both Claude Bash and agy run_command', () => {
    const claudeRes = evaluateBrainGates({
      entries: checks,
      toolName: 'Bash',
      input: { command: 'git push --force origin main' },
    });
    assert.equal(claudeRes.blocked, true);
    assert.match(claudeRes.reason, /Force push is blocked/);

    const agyRes = evaluateBrainGates({
      entries: checks,
      toolName: 'run_command',
      input: { CommandLine: 'git push --force origin main' },
    });
    assert.equal(agyRes.blocked, true);
    assert.equal(agyRes.entryId, 11);
  });
});

describe('brain/db & collapseLegacyKnowledge', () => {
  it('collapses playbook, memories, postmortems, and goals.rules while preserving goals, sessions, and loops', () => {
    const db = createFixture();
    try {
      ensureMemoriesSchema(db);
      ensurePlaybookSchema(db);
      ensurePostmortemsSchema(db);
      ensureGoalRulesColumn(db);
      ensureBrainSchema(db);

      const goalId = addGoal(db, {
        title: 'Keep this goal safe',
        project: 'relie',
        rules: 'Always run tests before done',
      });
      db.prepare(
        "INSERT INTO sessions (id, title, engine, project, goal_id, status, created_at, updated_at) VALUES ('s-keep', 'Keep session', 'claude', 'relie', ?1, 'idle', '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')",
      ).run(goalId);

      upsertMemory(db, { key: 'ios-sim', content: 'Verify iOS in simulator', project: 'relie' });
      createPostmortem(db, { title: 'Flaky lock', summary: 'Lock leaked', lesson: 'Use finally', project: 'relie' });
      addPlaybookEntry(db, { title: 'No silent fallback', body: 'Surface errors', project: 'relie', kind: 'rule' });

      const result = collapseLegacyKnowledge(db, { dropLegacyContent: true });
      assert.equal(result.playbook, 1);
      assert.equal(result.memories, 1);
      assert.equal(result.postmortems, 1);
      assert.equal(result.goalRules, 1);
      assert.equal(result.clearedLegacy, true);

      // Legacy memories & postmortems cleared, goals & sessions 100% preserved.
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM postmortems').get().n, 0);
      assert.equal(getGoal(db, goalId).title, 'Keep this goal safe');
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE id = 's-keep'").get().n, 1);

      // FTS5 search finds collapsed knowledge immediately.
      const fts = searchBrainFts(db, 'Verify iOS simulator');
      assert.ok(fts.size >= 1);
    } finally {
      db.close();
    }
  });

  it('exports ONLY approved items (never inbox/retired/cases) and deduplicates on import', () => {
    const db1 = openMemDb();
    const db2 = openMemDb();
    try {
      addBrainItem(db1, { title: 'Approved rule', body: 'Keep it clean', status: 'approved', goalId: 99 });
      addBrainItem(db1, { title: 'Inbox draft', body: 'Not approved yet', status: 'inbox' });
      const retired = addBrainItem(db1, { title: 'Old rule', body: 'Retired', status: 'approved' });
      retireBrainItem(db1, retired.id, 'obsolete');
      addBrainCase(db1, { correctionText: 'secret client code here' });

      const exported = exportBrain(db1);
      assert.equal(exported.schemaVersion, 1);
      assert.equal(exported.entries.length, 1);
      assert.equal(exported.entries[0].title, 'Approved rule');
      assert.equal('goalId' in exported.entries[0], false);
      assert.doesNotMatch(JSON.stringify(exported), /secret client code/);

      const imp1 = importBrain(db2, exported);
      assert.equal(imp1.imported, 1);
      assert.equal(imp1.skipped, 0);

      const imp2 = importBrain(db2, exported);
      assert.equal(imp2.imported, 0);
      assert.equal(imp2.skipped, 1);
    } finally {
      db1.close();
      db2.close();
    }
  });
});

describe('brain/app hooks & CLI (Claude + agy)', () => {
  it('handles Claude and agy PreInvocation/UserPromptSubmit and PreToolUse with correct schemas', () => {
    const db = openMemDb();
    try {
      addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        title: 'Verify iOS before claiming',
        body: 'Test on simulator first.',
        triggers: { keywords: ['ios'] },
      });
      addBrainItem(db, {
        kind: 'check',
        status: 'approved',
        title: 'No rm -rf',
        triggers: { tools: ['shell'], commandPattern: 'rm\\s+-rf' },
      });

      // Claude PRE
      const claudePre = runBrainHook(db, {
        engine: 'claude',
        rawInput: { hook_event_name: 'UserPromptSubmit', session_id: 'c-1', prompt: 'Deploy iOS app' },
      });
      assert.match(claudePre.hookSpecificOutput.additionalContext, /Verify iOS before claiming/);

      // agy PRE — turn 1 injects systemMessage, turn 2 dedups to {} to avoid history bloat
      const agyPre1 = runBrainHook(db, {
        engine: 'agy',
        rawInput: { hook_event_name: 'PreInvocation', conversationId: 'a-1', prompt: 'Deploy iOS app' },
      });
      assert.match(agyPre1.systemMessage, /Verify iOS before claiming/);
      assert.equal(listSessionInjectedIds(db, 'a-1').length, 1);

      const agyPre2 = runBrainHook(db, {
        engine: 'agy',
        rawInput: { hook_event_name: 'PreInvocation', conversationId: 'a-1', prompt: 'Deploy iOS app' },
      });
      assert.deepEqual(agyPre2, {});

      // agy GATE — explicit allow on safe command, explicit deny on blocked command
      const agyAllow = runBrainHook(db, {
        engine: 'agy',
        rawInput: { hook_event_name: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } } },
      });
      assert.deepEqual(agyAllow, { decision: 'allow' });

      const agyDeny = runBrainHook(db, {
        engine: 'agy',
        rawInput: { hook_event_name: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf /tmp/x' } } },
      });
      assert.equal(agyDeny.decision, 'deny');
      assert.match(agyDeny.reason, /No rm -rf/);

      // Claude GATE — permissionDecision: 'deny'
      const claudeDeny = runBrainHook(db, {
        engine: 'claude',
        rawInput: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /tmp/x' } },
      });
      assert.equal(claudeDeny.hookSpecificOutput.permissionDecision, 'deny');
    } finally {
      db.close();
    }
  });

  it('executes relie brain CLI subcommands end-to-end', async () => {
    const db = openMemDb();
    const dir = mkdtempSync(join(tmpdir(), 'relie-brain-cli-'));
    try {
      const addOut = await dispatchCommand(
        db,
        parseCliArgs(['brain', 'add', 'Validate constraints first', '--kind', 'rule', '--status', 'inbox', '--keywords', 'scaffold,init', '--json']),
      );
      const added = JSON.parse(addOut);
      assert.equal(added.status, 'inbox');

      const approveOut = await dispatchCommand(db, parseCliArgs(['brain', 'approve', String(added.id), '--json']));
      assert.equal(JSON.parse(approveOut).status, 'approved');

      await dispatchCommand(db, parseCliArgs(['brain', 'log', "nah, you skipped validating constraints"]));
      const inboxOut = await dispatchCommand(db, parseCliArgs(['brain', 'inbox', '--json']));
      assert.equal(JSON.parse(inboxOut).length, 1);

      const distillOut = await dispatchCommand(db, parseCliArgs(['brain', 'distill']));
      assert.match(distillOut, /Distill the following user correction cases/);

      const exportPath = join(dir, 'brain.json');
      await dispatchCommand(db, parseCliArgs(['brain', 'export', exportPath]));
      const importOut = await dispatchCommand(db, parseCliArgs(['brain', 'import', exportPath, '--json']));
      assert.equal(JSON.parse(importOut).skipped, 1);

      const hookOut = await dispatchCommand(
        db,
        parseCliArgs(['hook', '--engine', 'agy']),
        { stdinText: JSON.stringify({ hook_event_name: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } }) },
      );
      assert.deepEqual(JSON.parse(hookOut), { decision: 'allow' });

      const statsOut = await dispatchCommand(db, parseCliArgs(['brain', 'stats', '--json']));
      const stats = JSON.parse(statsOut);
      assert.equal(stats.items.approved, 1);
      assert.equal(stats.inboxCases, 1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('brain/standalone-api end-to-end integration', () => {
  it('injects [B#id] once per session, records turn metrics, and captures async turn-N+1 corrections', async () => {
    const db = createFixture();
    const sent = [];
    const runner = {
      send(id, prompt, opts) {
        sent.push({ id, prompt, opts });
        db.prepare(
          "INSERT INTO turns (session_id, role, text, created_at) VALUES (?1, 'user', ?2, '2026-12-12T12:00:00Z')",
        ).run(id, prompt);
        db.prepare(
          "INSERT INTO turns (session_id, role, text, created_at) VALUES (?1, 'assistant', ?2, '2026-12-12T12:00:01Z')",
        ).run(id, 'Done! This works on iOS.');
      },
      stop() { return true; },
      sessionIds() { return []; },
      shutdown() {},
    };
    const ws = mkdtempSync(join(tmpdir(), 'relie-brain-api-'));
    try {
      ensureBrainSchema(db);
      addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        title: 'Verify iOS claims in simulator',
        body: 'Never claim iOS works without running a check.',
        triggers: { keywords: ['ios'] },
      });

      const api = createStandaloneApi({ db, workspace: ws, runner });
      const created = await api.createSession({ prompt: 'Build iOS widget', engine: 'claude' });
      assert.equal(sent.length, 1);
      assert.match(sent[0].opts.note, /Verify iOS claims in simulator/);

      // Turn N+1: human pushes back -> rule is deduped for this session, and correction is logged async.
      await api.sendMessage(created.id, "nah, you're being shallow, verify iOS first instead of guessing");
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(sent.length, 2);
      assert.doesNotMatch(sent[1].opts.note ?? '', /Verify iOS claims in simulator/);

      const cases = listBrainCases(db, { status: 'inbox', sessionId: created.id });
      assert.equal(cases.length, 1);
      assert.match(cases[0].correctionText, /being shallow/);

      const metrics = getTurnMetricsSummary(db);
      assert.ok(metrics.turns >= 2);
      assert.ok(metrics.avgTotalTokens > 0);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('brain/auto-distill & delete', () => {
  it('auto-distills inbox cases, improves existing rules, saves new ones, and supports deletion', async () => {
    const db = openMemDb();
    try {
      const existing = addBrainItem(db, {
        title: 'Verify first',
        kind: 'rule',
        status: 'approved',
        body: 'Verify files before responding.',
        keywords: ['verify'],
      });
      const c1 = addBrainCase(db, {
        correctionText: 'nah, stop being shallow, check the actual file',
        category: 'steering',
        signalScore: 2,
      });
      const c2 = addBrainCase(db, {
        correctionText: 'throwaway case',
        category: 'steering',
        signalScore: 1,
      });
      assert.equal(deleteBrainCase(db, c2.id), true);

      const res = await runAutoDistill(db, {
        engine: 'claude',
        autoApprove: true,
        runModel: async () =>
          '```json\n' +
          JSON.stringify([
            {
              updateId: existing.id,
              title: 'Verify first',
              kind: 'rule',
              body: 'Read the actual file and verify behavior before answering.',
              keywords: ['verify', 'shallow'],
            },
            {
              title: 'Never guess PowerShell quoting',
              kind: 'gotcha',
              body: 'Use ConvertTo-Json or stdin instead of manual escaping.',
              keywords: ['powershell', 'json'],
            },
          ]) +
          '\n```',
      });

      assert.equal(res.distilledCases, 1);
      assert.equal(res.updated.length, 1);
      assert.equal(res.created.length, 1);
      assert.equal(res.created[0].status, 'approved');
      assert.equal(listBrainCases(db, { status: 'inbox' }).length, 0);
      assert.equal(deleteBrainItem(db, res.created[0].id), true);
      assert.ok(c1.id > 0);
    } finally {
      db.close();
    }
  });
});

describe('brain/parseDistillResponse resilience', () => {
  it('accepts wrapped { entries: [...] } and single-object JSON responses', async () => {
    const { parseDistillResponse } = await import('../src/domain/brain/hooks.mjs');
    const wrapped = parseDistillResponse('Here you go:\n```json\n{"entries":[{"title":"Verify first","kind":"rule","body":"Check files."}]}\n```');
    assert.equal(wrapped.length, 1);
    assert.equal(wrapped[0].title, 'Verify first');

    const single = parseDistillResponse('{"title":"One rule","kind":"gotcha","body":"Be careful."}');
    assert.equal(single.length, 1);
    assert.equal(single[0].kind, 'gotcha');
  });
});
