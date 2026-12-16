import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assembleBrainBlock } from '../src/domain/brain/assembler.mjs';
import { estimateTokens } from '../src/domain/brain/nlp.mjs';

describe('assembleBrainBlock', () => {
  it('emits full 600-character body verbatim with whitespace collapsed and accurate tokenEst', () => {
    const body = 'a'.repeat(600);
    const title = 't'.repeat(150);

    const { block, injectedIds, tokenEst } = assembleBrainBlock([
      {
        id: 7,
        kind: 'rule',
        title,
        body: `  ${body.slice(0, 300)}\n\n\t${body.slice(300)}  `,
      },
    ]);

    assert.deepEqual(injectedIds, [7]);
    assert.ok(block.includes(`${'t'.repeat(119)}…`), 'title should be capped at 120 chars');
    assert.ok(!block.includes('t'.repeat(120)), 'title should not exceed 120 chars');
    assert.ok(block.includes(`${'a'.repeat(300)} ${'a'.repeat(300)}`));
    assert.equal(tokenEst, estimateTokens(block));
  });

  it('includes a contiguous 600-character body verbatim without 240-char truncation', () => {
    const body = Array.from({ length: 60 }, (_, i) => `word${String(i).padStart(2, '0')}____`).join('');
    assert.equal(body.length, 600);

    const { block, injectedIds, tokenEst } = assembleBrainBlock([
      {
        id: 42,
        kind: 'pitfall',
        title: 'Long body item',
        body,
      },
    ]);

    assert.deepEqual(injectedIds, [42]);
    assert.ok(block.includes(`- [B#42] (gotcha) Long body item: ${body}`));
    assert.equal(tokenEst, estimateTokens(block));
  });

  it('collapses internal whitespace across multi-line bodies without truncating', () => {
    const part1 = 'x'.repeat(250);
    const part2 = 'y'.repeat(250);
    const { block, tokenEst } = assembleBrainBlock([
      {
        id: 9,
        kind: 'note',
        title: 'Whitespace test',
        body: `\n  ${part1}   \n\t  ${part2}  \n`,
      },
    ]);

    assert.ok(block.includes(`- [B#9] (note) Whitespace test: ${part1} ${part2}`));
    assert.equal(tokenEst, estimateTokens(block));
  });
});
