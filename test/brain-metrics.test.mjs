import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { measureTurnContextSources } from '../src/domain/brain/assembler.mjs';
import { estimateTokens } from '../src/domain/brain/nlp.mjs';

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
