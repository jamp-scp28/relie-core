import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { detectCorrectionSignal, tokenizeText } from '../src/domain/brain/nlp.mjs';

describe('brain/nlp correction false-positive filtering', () => {
  it('does not treat para, sin, or nada as negation cues', () => {
    for (const word of ['para', 'sin', 'nada']) {
      const tok = tokenizeText(`hazlo ${word} probar`);
      assert.equal(tok.hasNegation, false, `did not expect negation for "${word}"`);
    }
  });

  it('flags genuine corrections in English and Spanish', () => {
    const mustFlag = [
      'no, eso no es lo que te pedí',
      'stop, you are guessing, verify first',
      'mmm así no, hagalo bien desde cero',
      "no, that's a hacky workaround",
    ];

    for (const prompt of mustFlag) {
      const res = detectCorrectionSignal({ prompt });
      assert.equal(res.isCorrection, true, `expected correction for: ${prompt} (score=${res.score})`);
      assert.ok(res.score >= 0.45, `expected score >= 0.45 for: ${prompt} (got ${res.score})`);
    }
  });

  it('does not flag neutral openers, questions, or non-negation Spanish prepositions', () => {
    const mustNotFlag = [
      'no sé, qué opinas?',
      'no worries, continue with the next step',
      'no problem, keep going',
      'no te preocupes, sigue adelante',
      'wait, also add the docs',
      'wait, and check the readme',
      'hazlo para el repo sin tocar los tests',
      'use a workaround for the proxy',
      'use X instead of Y',
    ];

    for (const prompt of mustNotFlag) {
      for (const prevReplyTail of ['', 'Done with the previous step.']) {
        const res = detectCorrectionSignal({ prompt, prevReplyTail });
        assert.equal(
          res.isCorrection,
          false,
          `did not expect correction for: ${prompt} (prevReplyTail=${JSON.stringify(prevReplyTail)}, score=${res.score}, reasons=${res.reasons.join(',')})`,
        );
        assert.ok(res.score < 0.45, `expected score < 0.45 for: ${prompt} (got ${res.score})`);
      }
    }
  });

  it('scores a lone opener or lone negation below 0.45 without a second signal', () => {
    const loneOpener = detectCorrectionSignal({ prompt: 'wait, let me check something' });
    assert.equal(loneOpener.isCorrection, false);
    assert.ok(loneOpener.score < 0.45, `expected lone opener < 0.45, got ${loneOpener.score}`);

    const loneNegation = detectCorrectionSignal({ prompt: 'I cannot tell yet' });
    assert.equal(loneNegation.isCorrection, false);
    assert.ok(loneNegation.score < 0.45, `expected lone negation < 0.45, got ${loneNegation.score}`);
  });
});
