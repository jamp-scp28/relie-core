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
  readLastTurnFromTranscript,
  runBrainHook,
} from '../src/app/brain.mjs';
import { buildTurnNote } from '../src/app/turn-note.mjs';
import { dispatchCommand } from '../src/api/cli/commands.mjs';
import { parseCliArgs } from '../src/api/cli/args.mjs';
import { assembleBrainBlock, measureTurnContextSources } from '../src/domain/brain/assembler.mjs';
import {
  decide,
  DEFAULT_BRAIN_TOKEN_BUDGET,
  DEFAULT_REFRESH_EVERY,
  DEFAULT_SCOPED_TOKEN_BUDGET,
} from '../src/domain/brain/decide.mjs';
import { evaluateBrainGates } from '../src/domain/brain/gates.mjs';
import { buildFtsQuery, detectCorrectionSignal, tokenizeText } from '../src/domain/brain/nlp.mjs';
import {
  addBrainCase,
  addBrainItem,
  approveBrainItem,
  collapseLegacyKnowledge,
  ensureBrainSchema,
  exportBrain,
  getBrainEffectivenessMetrics,
  getTurnMetricsSummary,
  recordBrainInjections,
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

  it('matches keyword/pathGlob triggers only against context.prompt, uses whole-word regex, and drops non-always items with does_not_apply overlap >= 0.5', () => {
    const now = new Date('2026-12-12T12:00:00Z').toISOString();
    const candidates = [
      {
        id: 101,
        kind: 'rule',
        status: 'approved',
        title: 'CI workflow check',
        body: 'Verify CI workflow before merging.',
        triggers: { keywords: ['ci', 'node.js'] },
        updatedAt: now,
      },
      {
        id: 102,
        kind: 'rule',
        status: 'approved',
        title: 'Migration path rule',
        body: 'Check SQL migrations.',
        triggers: { pathGlobs: ['src/infra/db/*'] },
        updatedAt: now,
      },
      {
        id: 103,
        kind: 'rule',
        status: 'approved',
        title: 'iOS simulator rule',
        body: 'Verify iOS simulator builds.',
        doesNotApply: 'database sqlite schema migration',
        triggers: { keywords: ['ios'] },
        updatedAt: now,
      },
      {
        id: 104,
        kind: 'rule',
        status: 'approved',
        title: 'Always core rule with negative text',
        body: 'Always keep this rule.',
        doesNotApply: 'database sqlite schema migration',
        triggers: { always: true },
        updatedAt: now,
      },
    ];

    // 1. Substring in prompt ("specific") must NOT match keyword "ci", and prevReplyTail must NOT trigger keyword/pathGlob.
    const resNoMatch = decide(
      {
        prompt: 'Fix a specific bug in the parser',
        prevReplyTail: 'Previously we ran ci on src/infra/db/schema.sql',
      },
      candidates,
      { nowMs: Date.parse(now) },
    );
    const idsNoMatch = resNoMatch.items.map((i) => i.id);
    assert.ok(!idsNoMatch.includes(101), '"ci" must not hit "specific" or prevReplyTail');
    assert.ok(!idsNoMatch.includes(102), 'pathGlob must ignore prevReplyTail');
    assert.ok(idsNoMatch.includes(104), 'always item should still be included');

    // 2. Whole-word case-insensitive match in prompt ("CI" / "Node.js") and pathGlob in prompt SHOULD match.
    const resMatch = decide(
      {
        prompt: 'Update CI and Node.js config for src/infra/db/brain.mjs',
      },
      candidates,
      { nowMs: Date.parse(now) },
    );
    const idsMatch = resMatch.items.map((i) => i.id);
    assert.ok(idsMatch.includes(101), 'whole-word case-insensitive "CI" should match');
    assert.ok(idsMatch.includes(102), 'pathGlob in prompt should match');

    // 3. Non-always item with does_not_apply overlap >= 0.5 is dropped even when keyword matches; always item is kept.
    const resNegDrop = decide(
      {
        prompt: 'Run ios database sqlite schema migration',
      },
      candidates,
      { nowMs: Date.parse(now) },
    );
    const idsNegDrop = resNegDrop.items.map((i) => i.id);
    assert.ok(!idsNegDrop.includes(103), 'non-always item with does_not_apply overlap >= 0.5 must be dropped');
    assert.ok(idsNegDrop.includes(104), 'always item must not be dropped by does_not_apply');
  });

  it('selects 13 loop rules plus 1 always rule under separate scopedTokenBudget without prompt similarity filtering', () => {
    assert.equal(DEFAULT_BRAIN_TOKEN_BUDGET, 600);
    assert.equal(DEFAULT_SCOPED_TOKEN_BUDGET, 1500);

    const now = new Date('2026-12-12T12:00:00Z').toISOString();
    const candidates = [
      {
        id: 1,
        kind: 'rule',
        status: 'approved',
        title: 'Always core rule',
        body: 'Always follow verification discipline.',
        triggers: { always: true },
        evidenceCount: 2,
        tokenEst: 60,
        updatedAt: now,
      },
      ...Array.from({ length: 13 }, (_, idx) => ({
        id: 100 + idx,
        kind: 'rule',
        status: 'approved',
        loopId: 42,
        title: `Loop rule ${idx + 1}`,
        body: `Unrelated loop guideline number ${idx + 1} about internal workflow.`,
        applies: `obscure workflow topic ${idx + 1}`,
        evidenceCount: 1,
        tokenEst: 80,
        updatedAt: now,
      })),
    ];

    // 13 * 80 = 1040 scoped tokens (> 600 default brain budget, <= 1500 scopedTokenBudget)
    // plus 60 tokens for the always rule. Prompt has zero overlap with loop rules.
    const res = decide(
      { prompt: 'ok', loopId: 42, alreadyInjectedIds: [] },
      candidates,
      { nowMs: Date.parse(now) },
    );

    assert.equal(res.items.length, 14);
    assert.equal(res.items[0].id, 1);
    for (let idx = 0; idx < 13; idx += 1) {
      assert.ok(res.items.some((item) => item.id === 100 + idx), `expected loop rule ${100 + idx} to be selected`);
    }
    assert.equal(res.stats.budgetTokens, 600);
    assert.equal(res.stats.scopedBudgetTokens, 1500);
    assert.equal(res.stats.usedScopedTokens, 1040);
  });

  it('orders scoped items step > goal > loop > repo then by score, while keeping 600 budget for always and triggered items', () => {
    const now = new Date('2026-12-12T12:00:00Z').toISOString();
    const candidates = [
      {
        id: 1,
        kind: 'rule',
        status: 'approved',
        title: 'Always rule',
        body: 'Core rule.',
        triggers: { always: true },
        evidenceCount: 1,
        tokenEst: 400,
        updatedAt: now,
      },
      {
        id: 2,
        kind: 'rule',
        status: 'approved',
        title: 'Triggered rule fitting 600',
        body: 'Matches keyword deploy.',
        triggers: { keywords: ['deploy'] },
        evidenceCount: 10,
        tokenEst: 150,
        updatedAt: now,
      },
      {
        id: 3,
        kind: 'rule',
        status: 'approved',
        title: 'Triggered rule exceeding 600',
        body: 'Matches keyword deploy too.',
        triggers: { keywords: ['deploy'] },
        evidenceCount: 5,
        tokenEst: 100,
        updatedAt: now,
      },
      {
        id: 10,
        kind: 'rule',
        status: 'approved',
        repo: 'my-repo',
        title: 'Repo rule high evidence',
        body: 'Repo rule.',
        evidenceCount: 500,
        tokenEst: 100,
        updatedAt: now,
      },
      {
        id: 11,
        kind: 'rule',
        status: 'approved',
        loopId: 7,
        title: 'Loop rule low evidence',
        body: 'Loop rule A.',
        evidenceCount: 1,
        tokenEst: 100,
        updatedAt: now,
      },
      {
        id: 12,
        kind: 'rule',
        status: 'approved',
        loopId: 7,
        title: 'Loop rule higher evidence',
        body: 'Loop rule B.',
        evidenceCount: 20,
        tokenEst: 100,
        updatedAt: now,
      },
      {
        id: 13,
        kind: 'rule',
        status: 'approved',
        goalId: 99,
        title: 'Goal rule',
        body: 'Goal rule.',
        evidenceCount: 2,
        tokenEst: 100,
        updatedAt: now,
      },
      {
        id: 14,
        kind: 'rule',
        status: 'approved',
        stepKey: 'implement',
        title: 'Step rule',
        body: 'Step rule.',
        evidenceCount: 1,
        tokenEst: 100,
        updatedAt: now,
      },
    ];

    const res = decide(
      { prompt: 'deploy now', stepKey: 'implement', goalId: 99, loopId: 7, repo: 'my-repo' },
      candidates,
      { nowMs: Date.parse(now) },
    );

    // Core (1) first, then scoped ordered step (14) > goal (13) > loop (12 > 11 by score) > repo (10),
    // then triggered (2) fits in 600 (400 + 150 <= 600), while (3) (400 + 150 + 100 > 600) is excluded.
    assert.deepEqual(
      res.items.map((i) => i.id),
      [1, 14, 13, 12, 11, 10, 2],
    );
  });

  it('ignores the previous assistant reply for semantic matching', () => {
    const now = new Date('2026-12-12T12:00:00Z').toISOString();
    const candidates = [
      {
        id: 201,
        title: 'Grow one living document',
        body: 'Add findings to the existing research document instead of starting another file.',
        status: 'approved',
        kind: 'rule',
        triggers: {},
        updatedAt: now,
      },
    ];
    const res = decide(
      {
        prompt: 'ok go ahead',
        prevReplyTail: 'I added the research findings to the existing document instead of another file.',
      },
      candidates,
      { nowMs: Date.parse(now) },
    );
    assert.deepEqual(res.items.map((i) => i.id), []);
  });

  it('injects approved checks by default unless triggers.inject is false', () => {
    const now = new Date('2026-12-12T12:00:00Z').toISOString();
    const candidates = [
      {
        id: 301,
        kind: 'check',
        status: 'approved',
        goalId: 5,
        title: 'Scoped check injected by default',
        body: 'Verify unit tests pass before finishing.',
        triggers: { tools: ['shell'], commandPattern: 'git\\s+commit' },
        tokenEst: 30,
        updatedAt: now,
      },
      {
        id: 302,
        kind: 'check',
        status: 'approved',
        goalId: 5,
        title: 'Opted-out check',
        body: 'Gate-only check.',
        triggers: { inject: false, always: true },
        tokenEst: 30,
        updatedAt: now,
      },
      {
        id: 303,
        kind: 'check',
        status: 'approved',
        title: 'Keyword check injected by default',
        body: 'Check migrations before deploy.',
        triggers: { keywords: ['deploy'] },
        tokenEst: 30,
        updatedAt: now,
      },
      {
        id: 304,
        kind: 'check',
        status: 'inbox',
        goalId: 5,
        title: 'Unapproved check',
        body: 'Should never inject.',
        triggers: { always: true },
        tokenEst: 30,
        updatedAt: now,
      },
    ];

    const res = decide(
      { prompt: 'deploy release', goalId: 5, alreadyInjectedIds: [] },
      candidates,
      { nowMs: Date.parse(now) },
    );
    assert.deepEqual(
      res.items.map((i) => i.id),
      [301, 303],
    );

    // Even on correction or cadence turns, inject:false checks stay excluded.
    const resRefresh = decide(
      { prompt: 'deploy release', goalId: 5, alreadyInjectedIds: [301, 303], isCorrection: true, turnNumber: 5 },
      candidates,
      { nowMs: Date.parse(now) },
    );
    assert.deepEqual(
      resRefresh.items.map((i) => i.id),
      [301],
    );
  });

  it('refreshes matching goal/loop/step rules and checks on corrections and cadence while preserving dedup, repeat, scope, and budgets', () => {
    assert.equal(DEFAULT_REFRESH_EVERY, 5);

    const now = new Date('2026-12-12T12:00:00Z').toISOString();
    const candidates = [
      {
        id: 401,
        kind: 'rule',
        status: 'approved',
        stepKey: 'implement',
        title: 'Step rule',
        body: 'Follow step checklist.',
        tokenEst: 50,
        updatedAt: now,
      },
      {
        id: 402,
        kind: 'check',
        status: 'approved',
        goalId: 10,
        title: 'Goal check',
        body: 'Run test suite.',
        tokenEst: 50,
        updatedAt: now,
      },
      {
        id: 403,
        kind: 'rule',
        status: 'approved',
        loopId: 7,
        title: 'Loop rule',
        body: 'Keep diff focused.',
        tokenEst: 50,
        updatedAt: now,
      },
      {
        id: 404,
        kind: 'rule',
        status: 'approved',
        goalId: 999,
        title: 'Other goal rule',
        body: 'Must not leak across goals.',
        tokenEst: 50,
        updatedAt: now,
      },
      {
        id: 405,
        kind: 'rule',
        status: 'approved',
        repo: 'relie-core',
        title: 'Repo-only rule',
        body: 'Should stay deduped on refresh.',
        tokenEst: 50,
        updatedAt: now,
      },
      {
        id: 406,
        kind: 'note',
        status: 'approved',
        goalId: 10,
        title: 'Goal note',
        body: 'Informational note should stay deduped.',
        tokenEst: 50,
        updatedAt: now,
      },
      {
        id: 407,
        kind: 'rule',
        status: 'approved',
        title: 'Global always rule',
        body: 'Global rule stays deduped.',
        triggers: { always: true },
        tokenEst: 50,
        updatedAt: now,
      },
      {
        id: 408,
        kind: 'rule',
        status: 'approved',
        title: 'Repeat rule',
        body: 'Always repeats every turn.',
        triggers: { always: true, repeat: true },
        tokenEst: 50,
        updatedAt: now,
      },
    ];

    const baseCtx = {
      prompt: 'continue',
      stepKey: 'implement',
      goalId: 10,
      loopId: 7,
      repo: 'relie-core',
    };

    // Turn 1: initial injection selects all matching entries (core first, then step > goal > loop > repo).
    const t1 = decide({ ...baseCtx, turnNumber: 1, alreadyInjectedIds: [] }, candidates, { nowMs: Date.parse(now) });
    assert.deepEqual(
      t1.items.map((i) => i.id),
      [407, 408, 401, 402, 406, 403, 405],
    );
    const injectedIds = t1.items.map((i) => i.id);

    // Turn 2 (ordinary turn): only repeat:true (408) is re-injected; others are deduped.
    const t2 = decide({ ...baseCtx, turnNumber: 2, alreadyInjectedIds: injectedIds }, candidates, { nowMs: Date.parse(now) });
    assert.deepEqual(
      t2.items.map((i) => i.id),
      [408],
    );
    assert.equal(t2.stats.refreshed, 0);
    assert.equal(t2.stats.skippedDedup, 6);

    // Turn 3 with isCorrection: true: matching step/goal/loop rules & checks (401, 402, 403) refresh + repeat (408).
    // Other goal (404), repo-only (405), goal note (406), and global (407) do NOT refresh.
    const t3 = decide(
      { ...baseCtx, turnNumber: 3, isCorrection: true, alreadyInjectedIds: injectedIds },
      candidates,
      { nowMs: Date.parse(now) },
    );
    assert.deepEqual(
      t3.items.map((i) => i.id),
      [408, 401, 402, 403],
    );
    assert.equal(t3.stats.refreshed, 3);
    assert.match(t3.items.find((i) => i.id === 401).triggerReason, /refresh:correction/);
    assert.match(t3.items.find((i) => i.id === 402).triggerReason, /refresh:correction/);

    // Turn 5 (default refreshEvery = 5): cadence refresh re-injects matching step/goal/loop rules & checks.
    const t5 = decide({ ...baseCtx, turnNumber: 5, alreadyInjectedIds: injectedIds }, candidates, { nowMs: Date.parse(now) });
    assert.deepEqual(
      t5.items.map((i) => i.id),
      [408, 401, 402, 403],
    );
    assert.equal(t5.stats.refreshed, 3);
    assert.match(t5.items.find((i) => i.id === 403).triggerReason, /refresh:cadence/);

    // Custom refreshEvery = 3 refreshes on turn 6, not on turn 5.
    const customSkip = decide(
      { ...baseCtx, turnNumber: 5, refreshEvery: 3, alreadyInjectedIds: injectedIds },
      candidates,
      { nowMs: Date.parse(now) },
    );
    assert.deepEqual(
      customSkip.items.map((i) => i.id),
      [408],
    );
    const customHit = decide(
      { ...baseCtx, turnNumber: 6, refreshEvery: 3, alreadyInjectedIds: injectedIds },
      candidates,
      { nowMs: Date.parse(now) },
    );
    assert.deepEqual(
      customHit.items.map((i) => i.id),
      [408, 401, 402, 403],
    );

    // refreshEvery = 0 disables cadence refresh.
    const disabledCadence = decide(
      { ...baseCtx, turnNumber: 5, refreshEvery: 0, alreadyInjectedIds: injectedIds },
      candidates,
      { nowMs: Date.parse(now) },
    );
    assert.deepEqual(
      disabledCadence.items.map((i) => i.id),
      [408],
    );

    // Scoped token budget is still enforced during refresh (100 fits step 401 + goal 402, excludes loop 403).
    const budgeted = decide(
      { ...baseCtx, turnNumber: 5, scopedTokenBudget: 100, alreadyInjectedIds: injectedIds },
      candidates,
      { nowMs: Date.parse(now) },
    );
    assert.deepEqual(
      budgeted.items.map((i) => i.id),
      [408, 401, 402],
    );
    assert.equal(budgeted.stats.usedScopedTokens, 100);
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
      addBrainItem(db1, { title: 'Approved rule', body: 'Keep it clean', status: 'approved' });
      addBrainItem(db1, { title: 'Scoped rule', body: 'Goal-only', status: 'approved', goalId: 99 });
      addBrainItem(db1, { title: 'Inbox draft', body: 'Not approved yet', status: 'inbox' });
      const retired = addBrainItem(db1, { title: 'Old rule', body: 'Retired', status: 'approved' });
      retireBrainItem(db1, retired.id, 'obsolete');
      addBrainCase(db1, { correctionText: 'secret client code here' });

      const exported = exportBrain(db1);
      assert.equal(exported.schemaVersion, 2);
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
      assert.match(distillOut, /distilling HOW this user wants an AI agent to think/);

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
      // 1 user-added approved rule + 2 built-in git safety checks seeded by ensureGitChecks() during hook execution.
      assert.equal(stats.items.approved, 3);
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

describe('brain/review-fixes (hook gates, transcript context, Spanish NLP, default inbox, effectiveness)', () => {
  it('skips precondition checks in hook mode when ledger/goalFacts are null, while enforcing in-process and unconditional gates', () => {
    const db = openMemDb();
    try {
      addBrainItem(db, {
        kind: 'check',
        status: 'approved',
        title: 'Require fact before anything',
        triggers: { requireGoalFact: 'verified_constraints', blockReason: 'Verify constraints first.' },
      });
      addBrainItem(db, {
        kind: 'check',
        status: 'approved',
        title: 'Block force push',
        triggers: { tools: ['shell'], commandPattern: 'git\\s+push\\s+--force', blockReason: 'No force push.' },
      });

      // Hook mode (no goal/ledger/goalFacts): precondition check must NOT block Write.
      const hookWrite = runBrainHook(db, {
        engine: 'claude',
        rawInput: { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'a.js' } },
      });
      assert.deepEqual(hookWrite, {});

      // Hook mode: unconditional commandPattern gate still blocks.
      const hookPush = runBrainHook(db, {
        engine: 'claude',
        rawInput: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push --force' } },
      });
      assert.equal(hookPush.hookSpecificOutput?.permissionDecision, 'deny');

      // In-process with explicit empty goalFacts: precondition check blocks; with fact set: allows.
      const blocked = checkBrainGatesForTool(db, {
        toolName: 'Write',
        input: { file_path: 'a.js' },
        goalFacts: {},
      });
      assert.equal(blocked.blocked, true);

      const allowed = checkBrainGatesForTool(db, {
        toolName: 'Write',
        input: { file_path: 'a.js' },
        goalFacts: { verified_constraints: true },
      });
      assert.equal(allowed.blocked, false);
    } finally {
      db.close();
    }
  });

  it('extracts prevPrompt and prevReplyTail from Claude transcript_path in hook mode', () => {
    const db = openMemDb();
    const dir = mkdtempSync(join(tmpdir(), 'relie-brain-transcript-'));
    try {
      const transcriptPath = join(dir, 'session.jsonl');
      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({ type: 'user', message: { role: 'user', content: 'Check the auth bug' } }),
          JSON.stringify({
            type: 'assistant',
            message: { role: 'assistant', content: [{ type: 'text', text: 'I guessed it is a timeout without reading the file.' }] },
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const parsed = readLastTurnFromTranscript(transcriptPath);
      assert.match(parsed.prevPrompt, /Check the auth bug/);
      assert.match(parsed.prevReplyTail, /guessed it is a timeout/);

      runBrainHook(db, {
        engine: 'claude',
        rawInput: {
          hook_event_name: 'UserPromptSubmit',
          session_id: 'hook-sess-1',
          prompt: 'está muy superficial, investigue más',
          transcript_path: transcriptPath,
        },
      });

      const cases = listBrainCases(db, { status: 'inbox' });
      assert.equal(cases.length, 1);
      assert.match(cases[0].promptNExcerpt, /Check the auth bug/);
      assert.match(cases[0].replyNExcerpt, /guessed it is a timeout/);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects both English and Spanish corrections (and ignores Spanish affirmatives)', () => {
    const mustCatch = [
      "nah, let's do it right",
      'no así no, hágalo bien',
      'está muy superficial, investigue más',
      'eso no es lo que le pedí',
      'you are mixing stuff up, read the context',
    ];
    for (const msg of mustCatch) {
      const sig = detectCorrectionSignal({ prompt: msg });
      assert.equal(sig.isCorrection, true, `Expected correction for: ${msg} (got score=${sig.score})`);
    }

    for (const okMsg of ['sí, dale', 'perfecto, gracias', 'looks good, ship it']) {
      const sig = detectCorrectionSignal({ prompt: okMsg });
      assert.equal(sig.isCorrection, false, `Expected non-correction for: ${okMsg}`);
    }
  });

  it('defaults autoApprove to false, links each case to its own rule via caseIds, and bumps evidenceCount accurately', async () => {
    const db = openMemDb();
    try {
      const approved = addBrainItem(db, {
        title: 'Verify first',
        kind: 'rule',
        status: 'approved',
        body: 'Original approved body.',
      });
      const c1 = addBrainCase(db, { correctionText: 'está muy superficial, investigue más', signalScore: 1 });
      const c2 = addBrainCase(db, { correctionText: 'no revisaste el archivo primero', signalScore: 1 });
      const c3 = addBrainCase(db, { correctionText: 'you are mixing stuff up, read the context', signalScore: 1 });

      // Default autoApprove=false: never overwrites approved rule, creates inbox drafts, links per-case.
      const res = await runAutoDistill(db, {
        runModel: async () =>
          JSON.stringify([
            {
              updateId: approved.id,
              caseIds: [c1.id, c2.id],
              title: 'Verify first',
              kind: 'rule',
              body: 'Proposed deeper verification rule.',
            },
            {
              caseIds: [c3.id],
              title: 'Read full context before answering',
              kind: 'rule',
              body: 'Read the thread and files before mixing topics.',
            },
          ]),
      });

      assert.equal(res.autoApprove, false);
      assert.equal(res.created.length, 2);
      assert.equal(res.updated.length, 0);
      assert.equal(res.created[0].status, 'inbox');
      assert.equal(res.created[0].evidenceCount, 2);
      assert.equal(res.created[1].evidenceCount, 1);

      const allCases = listBrainCases(db, { status: 'distilled' });
      const byId = new Map(allCases.map((c) => [c.id, c]));
      assert.equal(byId.get(c1.id).promotedItemId, res.created[0].id);
      assert.equal(byId.get(c2.id).promotedItemId, res.created[0].id);
      assert.equal(byId.get(c3.id).promotedItemId, res.created[1].id);
    } finally {
      db.close();
    }
  });

  it('computes effectiveness metrics (corrections/session and corrections after injected items)', () => {
    const db = openMemDb();
    try {
      const item = addBrainItem(db, { title: 'Verify before editing', kind: 'rule', status: 'approved' });
      recordBrainInjections(db, { sessionId: 'sess-a', items: [item], now: '2026-12-12T10:00:00.000Z' });
      recordBrainInjections(db, { sessionId: 'sess-b', items: [item], now: '2026-12-12T11:00:00.000Z' });
      addBrainCase(db, {
        sessionId: 'sess-a',
        correctionText: 'eso no es lo que le pedí',
        now: '2026-12-12T10:05:00.000Z',
      });

      const eff = getBrainEffectivenessMetrics(db);
      assert.equal(eff.totalSessions, 2);
      assert.equal(eff.totalCases, 1);
      assert.equal(eff.correctionsPerSession, 0.5);
      assert.equal(eff.itemStats.length, 1);
      assert.equal(eff.itemStats[0].itemId, item.id);
      assert.equal(eff.itemStats[0].injectedSessions, 2);
      assert.equal(eff.itemStats[0].correctedSessions, 1);
      assert.equal(eff.itemStats[0].correctionRate, 0.5);
    } finally {
      db.close();
    }
  });
});
