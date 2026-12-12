import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyRunOptions,
  buildBatchDraft,
  buildBatchWakePrompt,
  isWaveStep,
  layerBranchName,
  parseReviewResult,
  parseWaveTag,
  REVIEW_RESULT_RULE,
  shouldOfferBatchRun,
  stackLayout,
  stepSummary,
  summarizeBatch,
} from '../src/domain/batches.mjs';

describe('domain/batches: parseWaveTag & isWaveStep', () => {
  it('extracts wave number and cleans leading separators', () => {
    assert.deepEqual(parseWaveTag('[Wave 1] Build parser'), { wave: 1, rest: 'Build parser' });
    assert.deepEqual(parseWaveTag('  [W2]: Wire UI'), { wave: 2, rest: 'Wire UI' });
    assert.deepEqual(parseWaveTag('[wave 3] - Verify'), { wave: 3, rest: 'Verify' });
    assert.deepEqual(parseWaveTag('[Wave 0] Zero clamps to 1'), {
      wave: 1,
      rest: 'Zero clamps to 1',
    });
    assert.deepEqual(parseWaveTag('[Wave 2]'), { wave: 2, rest: '[Wave 2]' });
    assert.deepEqual(parseWaveTag('[Next] Regular step'), {
      wave: null,
      rest: '[Next] Regular step',
    });
    assert.deepEqual(parseWaveTag('Plain step'), { wave: null, rest: 'Plain step' });
    assert.deepEqual(parseWaveTag(''), { wave: null, rest: '' });
  });

  it('detects wave steps for strings and proposal objects', () => {
    assert.equal(isWaveStep('[Wave 1] Task'), true);
    assert.equal(isWaveStep('[w4] Task'), true);
    assert.equal(isWaveStep('[Immediate] Task'), false);
    assert.equal(isWaveStep({ text: '[Wave 2] Task', title: '' }), true);
    assert.equal(isWaveStep({ text: 'Task', title: '[W3] Title' }), true);
    assert.equal(isWaveStep({ text: 'Plain', title: 'Plain' }), false);
    assert.equal(isWaveStep(null), false);
  });
});

describe('domain/batches: shouldOfferBatchRun', () => {
  it('offers batch run for 2+ steps or any single wave-tagged step', () => {
    const waveStep = { id: 1, session: 'sess-1', title: '', text: '[Wave 2] Wire panel' };
    const plainStep = { id: 2, session: 'sess-1', title: '', text: 'Plain single step' };

    assert.equal(shouldOfferBatchRun([]), false);
    assert.equal(shouldOfferBatchRun([plainStep]), false);
    assert.equal(shouldOfferBatchRun([waveStep]), true);
    assert.equal(shouldOfferBatchRun([plainStep, plainStep]), true);
  });
});

describe('domain/batches: buildBatchDraft', () => {
  it('preserves waves, cleans prompts, and uses step headlines instead of session title', () => {
    const sessionTitle = 'goal: fixes in relie\nYes — both have FP16 builds';
    const p1 = {
      id: 1,
      session: 'sess-1',
      title: sessionTitle,
      text: '[Wave 1] [Immediate] Add FP16 Parakeet model. Swap the ONNX file in models.rs.',
    };
    const p2 = {
      id: 2,
      session: 'sess-1',
      title: sessionTitle,
      text: '- [Wave 2] Benchmark Kokoro FP16 vs FP32',
      engine: 'codex',
    };
    const p3 = {
      id: 3,
      session: 'sess-1',
      title: '[W3] Fallback title',
      text: '[Next] Task C',
    };

    const draft = buildBatchDraft({ id: 67, title: 'FP16 support' }, [p1, p2, p3]);
    assert.equal(draft.title, 'Goal #67: FP16 support');
    assert.equal(draft.goalId, 67);
    assert.equal(draft.sourceSessionId, 'sess-1');
    assert.equal(draft.maxConcurrency, 3);
    assert.equal(draft.tasks.length, 3);

    assert.deepEqual(draft.tasks[0], {
      proposalId: 1,
      title: 'Add FP16 Parakeet model. Swap the ONNX file in models.rs.',
      prompt: 'Add FP16 Parakeet model. Swap the ONNX file in models.rs.',
      wave: 1,
      engine: 'claude',
      skip: false,
    });
    assert.deepEqual(draft.tasks[1], {
      proposalId: 2,
      title: 'Benchmark Kokoro FP16 vs FP32',
      prompt: 'Benchmark Kokoro FP16 vs FP32',
      wave: 2,
      engine: 'codex',
      skip: false,
    });
    assert.deepEqual(draft.tasks[2], {
      proposalId: 3,
      title: 'Task C',
      prompt: 'Task C',
      wave: 3,
      engine: 'claude',
      skip: false,
    });
  });

  it('splits long first lines at sentence boundaries in stepSummary', () => {
    const long = `Fix the header. ${'x '.repeat(100)}`;
    const { headline, detail } = stepSummary(`[Next] ${long}\nsecond line`);
    assert.equal(headline, 'Fix the header.');
    assert.ok(detail.startsWith('x x'));
    assert.ok(detail.endsWith('second line'));
    assert.equal(stepSummary('').headline, '');
  });
});

describe('domain/batches: summarizeBatch', () => {
  it('computes wave breakdown, percent, and action flags', () => {
    const batch = {
      id: 12,
      goalId: 58,
      status: 'completed',
      integrationBranch: 'relie/goal-58-b12',
      tasks: [
        { id: 72, wave: 1, status: 'merged' },
        { id: 73, wave: 1, status: 'done' },
        { id: 74, wave: 2, status: 'running' },
        { id: 75, wave: 2, status: 'failed' },
        { id: 76, wave: 2, status: 'skipped' },
      ],
    };

    const s = summarizeBatch(batch);
    assert.equal(s.total, 4);
    assert.equal(s.completed, 2);
    assert.equal(s.running, 1);
    assert.equal(s.failed, 1);
    assert.equal(s.skipped, 1);
    assert.equal(s.percent, 50);
    assert.equal(s.canMerge, true);
    assert.equal(s.canCancel, false);
    assert.equal(s.canResolve, false);
    assert.equal(s.hasIssues, true);
    assert.deepEqual(s.waves, [
      { wave: 1, completed: 2, total: 2 },
      { wave: 2, completed: 0, total: 2 },
    ]);
  });

  it('allows canResolve only when stopped with failures and no running tasks', () => {
    const batch = {
      id: 12,
      status: 'failed',
      tasks: [
        { id: 1, wave: 1, status: 'merged' },
        { id: 2, wave: 1, status: 'conflict' },
      ],
    };

    const s = summarizeBatch(batch);
    assert.equal(s.canResolve, true);
    assert.equal(s.canMerge, false);
    assert.equal(s.canCancel, false);

    assert.equal(summarizeBatch({ ...batch, status: 'running' }).canResolve, false);
    assert.equal(summarizeBatch({ ...batch, status: 'running' }).canCancel, true);
    assert.equal(summarizeBatch({ ...batch, status: 'cancelled' }).canResolve, false);
    assert.equal(summarizeBatch({ ...batch, status: 'merged' }).canResolve, false);
    assert.equal(summarizeBatch({ status: 'completed', tasks: [] }).percent, 100);
    assert.equal(summarizeBatch({ status: 'running', tasks: [] }).percent, 0);
  });
});

describe('applyRunOptions', () => {
  it('sets engine and model on every task, dropping a model from another engine', () => {
    const out = applyRunOptions(
      [{ title: 'a', engine: 'claude', model: 'opus' }, { title: 'b', engine: 'agy' }],
      { engine: 'agy', model: '' },
    );
    assert.deepEqual(out, [{ title: 'a', engine: 'agy' }, { title: 'b', engine: 'agy' }]);
  });

  it('keeps each task choice when no options are given', () => {
    const tasks = [{ title: 'a', engine: 'claude', model: 'opus' }];
    assert.deepEqual(applyRunOptions(tasks, {}), tasks);
    assert.deepEqual(applyRunOptions(tasks, { model: 'haiku' }), [{ title: 'a', engine: 'claude', model: 'haiku' }]);
  });
});

describe('domain/batches: buildBatchWakePrompt', () => {
  it('reports status, counts, failing tasks, branch and the recommendation instruction', () => {
    const longErr = 'x'.repeat(300);
    const text = buildBatchWakePrompt({
      id: 50,
      title: 'Goal #120: Wake prompt',
      status: 'completed',
      integrationBranch: 'relie/batch-50',
      tasks: [
        { id: 1, wave: 1, title: 'A', status: 'merged', error: null },
        { id: 2, wave: 1, title: 'B', status: 'done', error: null },
        { id: 3, wave: 2, title: 'C', status: 'failed', error: longErr },
        { id: 4, wave: 2, title: 'D', status: 'conflict', error: 'merge conflict in x.mjs' },
        { id: 5, wave: 2, title: 'E', status: 'cancelled', error: null },
      ],
    });
    assert.match(text, /^Batch #50 \(Goal #120: Wake prompt\) is completed/);
    assert.match(text, /2 done, 1 failed, 1 conflict, 1 cancelled/);
    assert.match(text, /#3 \[W2\] C \(failed\) — x{160}…/);
    assert.ok(!text.includes('x'.repeat(161)));
    assert.match(text, /#4 \[W2\] D \(conflict\) — merge conflict in x\.mjs/);
    assert.match(text, /Integration branch: relie\/batch-50/);
    assert.match(text, /relie batch merge 50/);
    assert.match(text, /relie batch fix 50/);
    assert.match(text, /ONE of/);
    assert.match(text, /Do not run/);
  });

  it('recommends opening a PR instead of merging for a pr-finish batch', () => {
    const text = buildBatchWakePrompt({ id: 51, title: 'PR batch', status: 'completed', finish: 'pr', tasks: [] });
    assert.match(text, /relie batch pr 51/);
    assert.ok(!text.includes('relie batch merge 51'));
  });

  it('pr_open is a finished state: full progress, nothing to resolve or merge', () => {
    const s = summarizeBatch({ status: 'pr_open', integrationBranch: 'feature/x', tasks: [{ wave: 1, status: 'failed' }] });
    assert.equal(s.canResolve, false);
    assert.equal(s.canMerge, false);
    assert.equal(s.canOpenPr, false);
    assert.equal(summarizeBatch({ status: 'completed', integrationBranch: 'feature/x', tasks: [] }).canOpenPr, true);
  });

  it('lists at most 5 failing tasks and tolerates an empty batch', () => {
    const tasks = Array.from({ length: 7 }, (_, i) => ({
      id: i + 1,
      wave: 1,
      title: `T${i + 1}`,
      status: 'failed',
      error: 'boom',
    }));
    const text = buildBatchWakePrompt({ id: 9, title: 'Many', status: 'failed', tasks });
    assert.equal((text.match(/^- #\d+/gm) ?? []).length, 5);
    assert.match(text, /…and 2 more/);
    assert.match(text, /Integration branch: \(none\)/);

    const empty = buildBatchWakePrompt({ id: 1, title: '', status: 'cancelled', tasks: [] });
    assert.match(empty, /0 done, 0 failed, 0 conflict, 0 cancelled/);
    assert.ok(!empty.includes('Failing tasks'));
  });
});

describe('domain/batches: REVIEW_RESULT_RULE & parseReviewResult', () => {
  it('passes only on APPROVE and APPROVE_WITH_NOTES', () => {
    assert.match(REVIEW_RESULT_RULE, /APPROVE/);
    assert.match(REVIEW_RESULT_RULE, /APPROVE_WITH_NOTES/);
    assert.match(REVIEW_RESULT_RULE, /NEEDS_FIX/);

    assert.deepEqual(parseReviewResult('All good.\nRESULT: APPROVE'), {
      result: 'APPROVE',
      verdict: 'pass',
      pass: true,
    });
    assert.deepEqual(parseReviewResult('Minor nit.\n**RESULT: APPROVE_WITH_NOTES**'), {
      result: 'APPROVE_WITH_NOTES',
      verdict: 'pass',
      pass: true,
    });
    assert.deepEqual(parseReviewResult('Tests fail.\nRESULT: NEEDS_FIX'), {
      result: 'NEEDS_FIX',
      verdict: 'needs_fix',
      pass: false,
    });
    assert.deepEqual(parseReviewResult('RESULT: APPROVE\nActually broken.\nRESULT: NEEDS_FIX'), {
      result: 'NEEDS_FIX',
      verdict: 'needs_fix',
      pass: false,
    });
    assert.deepEqual(parseReviewResult('No explicit result line here'), {
      result: null,
      verdict: 'needs_fix',
      pass: false,
    });
    assert.deepEqual(parseReviewResult(''), {
      result: null,
      verdict: 'needs_fix',
      pass: false,
    });
  });
});

describe('domain/batches: layerBranchName & stackLayout', () => {
  it('formats per-wave layer branch names', () => {
    assert.equal(layerBranchName('feature/stack-test', 1), 'feature/stack-test-w1');
    assert.equal(layerBranchName('feature/stack-test', 3), 'feature/stack-test-w3');
    assert.equal(layerBranchName('', 1), '');
  });

  it('builds stacked wave layers chaining each wave onto the previous wave branch', () => {
    assert.deepEqual(
      stackLayout({
        baseBranch: 'main',
        integrationBranch: 'feature/relie-stack',
        tasks: [
          { id: 1, wave: 2, status: 'done' },
          { id: 2, wave: 1, status: 'done' },
          { id: 3, wave: 1, status: 'merged' },
          { id: 4, wave: 3, status: 'skipped' },
          { id: 5, wave: 4, status: 'queued' },
        ],
      }),
      [
        { wave: 1, branch: 'feature/relie-stack-w1', base: 'main' },
        { wave: 2, branch: 'feature/relie-stack-w2', base: 'feature/relie-stack-w1' },
        { wave: 4, branch: 'feature/relie-stack-w4', base: 'feature/relie-stack-w2' },
      ],
    );

    assert.deepEqual(
      stackLayout({
        base_branch: 'develop',
        integration_branch: 'fix/bug',
        tasks: [{ wave: 1 }],
      }),
      [{ wave: 1, branch: 'fix/bug-w1', base: 'develop' }],
    );

    assert.deepEqual(stackLayout({ baseBranch: 'main', integrationBranch: '', tasks: [{ wave: 1 }] }), []);
    assert.deepEqual(stackLayout({ baseBranch: 'main', integrationBranch: 'feature/x', tasks: [] }), []);
  });

  it('groups waves by declared layers using ${int}-l${n} and skips layers with only skipped tasks', () => {
    assert.deepEqual(
      stackLayout({
        baseBranch: 'main',
        integrationBranch: 'feature/ENG-42-layers',
        layers: [
          { index: 1, name: 'Core', waves: [1] },
          { index: 2, name: 'Skipped Layer', waves: [2] },
          { index: 3, name: 'UI', waves: [3, 4] },
        ],
        tasks: [
          { wave: 1, status: 'done' },
          { wave: 2, status: 'skipped' },
          { wave: 3, status: 'queued' },
          { wave: 4, status: 'queued' },
        ],
      }),
      [
        {
          index: 1,
          name: 'Core',
          waves: [1],
          wave: 1,
          branch: 'feature/ENG-42-layers-l1',
          base: 'main',
        },
        {
          index: 3,
          name: 'UI',
          waves: [3, 4],
          wave: 4,
          branch: 'feature/ENG-42-layers-l3',
          base: 'feature/ENG-42-layers-l1',
        },
      ],
    );
  });
});
