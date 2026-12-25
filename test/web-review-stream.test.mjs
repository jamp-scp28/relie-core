import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractReviewBlocks, summarizeReviewReply } from '../web/public/lib/review-stream.mjs';
import { renderMarkdown } from '../web/public/lib/markdown.mjs';

import { parseReview, REVIEW_EXAMPLE as good } from '../src/domain/review.mjs';
import { buildTurnNote } from '../src/app/turn-note.mjs';
import { buildCoordinatorPrompt } from '../src/domain/coordinator.mjs';

describe('extractReviewBlocks', () => {
  it('uses the same review format in prompts, the domain parser and chat', () => {
    for (const prompt of [buildTurnNote({ prompt: 'hi', includeChatReview: true }), buildCoordinatorPrompt()]) {
      const review = parseReview(prompt);
      assert.ok(review);
      assert.deepEqual(extractReviewBlocks(prompt).blocks, [review]);
    }
  });
  it('accepts fenced JSON within a review while preserving inline examples', () => {
    const wrapped = '<review>\n```json\n' + JSON.stringify(parseReview(good)) + '\n```\n</review>';
    const r = extractReviewBlocks('`' + good + '`\n' + wrapped);
    assert.deepEqual(r.blocks, [parseReview(good)]);
    assert.equal(r.text, '`' + good + '`\n');
  });
  it('keeps incomplete visuals visible as text instead of sending them to the renderer', () => {
    const broken = good.replace('"items"', '"missing"');
    const result = extractReviewBlocks(broken);
    assert.equal(result.malformed, 1);
    assert.deepEqual(result.blocks, []);
    assert.match(result.text, /Start with a pilot/);
  });
  it('preserves plain text', () => {
    const r = extractReviewBlocks('Hello **world**');
    assert.deepEqual(r, { text: 'Hello **world**', blocks: [], pending: false, malformed: 0, reply: null });
  });
  it('extracts a complete v1 block', () => {
    const r = extractReviewBlocks(`Intro\n${good}\nOutro`);
    assert.equal(r.blocks[0].thesis, 'Start with a pilot.');
    assert.match(r.text, /Intro/);
    assert.doesNotMatch(r.text, /review/);
  });
  it('flags partial streaming blocks as pending', () => {
    const r = extractReviewBlocks('Intro\n<review>{"v":1,"the');
    assert.equal(r.pending, true);
    assert.equal(r.text, 'Intro');
    assert.equal(r.blocks.length, 0);
  });
  it('falls back to a code fence for malformed or unsupported blocks', () => {
    for (const body of ['{not json', '{"v":1}', '{"v":2}']) {
      const r = extractReviewBlocks(`<review>${body}</review>`);
      assert.equal(r.malformed, 1);
      assert.equal(r.blocks.length, 0);
      assert.ok(r.text.includes(body));
    }
  });
  it('ignores tags inside code fences and keeps batch tags', () => {
    const src = '```\n' + good + '\n```\n<next-steps>\n- [W1] x\n</next-steps>';
    const r = extractReviewBlocks(src);
    assert.equal(r.blocks.length, 0);
    assert.equal(r.text, src);
  });
  it('hides raw <review-reply> JSON and summarizes it readably (G10)', () => {
    const text = '<review-reply>{"artifact_id":"retry_policy","rev":2,"answers":{"key_header":"Idempotency-Key","areas":["api","ui"]},"accept_defaults":true,"notes":[{"target_id":"t","text":"n"}]}</review-reply>';
    const html = renderMarkdown(text);
    assert.doesNotMatch(html, /review-reply|artifact_id|<em>/);
    assert.equal(
      summarizeReviewReply(text),
      'Review reply · r2 · key_header: Idempotency-Key · areas: api, ui · accepted defaults · 1 note',
    );
    assert.equal(summarizeReviewReply('plain message'), null);
    assert.equal(summarizeReviewReply('<review-reply>not json</review-reply>'), 'Review reply');
  });

  it('extracts a <reply> containing a <sequence> section without marking it malformed', () => {
    const src = [
      '<reply id="seq_test" rev="1" sections="tldr,sequence">',
      '<tldr>Hi</tldr>',
      '<sequence>',
      'User -click-> App',
      'App -render-> View',
      '</sequence>',
      '</reply>',
    ].join('\n');
    const r = extractReviewBlocks(src);
    assert.equal(r.malformed, 0);
    assert.equal(r.pending, false);
    assert.equal(r.blocks.length, 1);
    const seq = r.blocks[0].blocks[0];
    assert.equal(seq.kind, 'sequence');
    assert.equal(seq.participants.length, 3);
    assert.equal(seq.messages.length, 2);
  });

  it('renderMarkdown hides review blocks and batch tags', () => {
    const html = renderMarkdown(`Hi\n${good}\n<next-steps>\n- [W1] x\n</next-steps>`);
    assert.match(html, /Hi/);
    assert.doesNotMatch(html, /review|next-steps|Start with a pilot/);
  });
});
