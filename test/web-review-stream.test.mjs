import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractReviewBlocks } from '../web/public/lib/review-stream.mjs';
import { renderMarkdown } from '../web/public/lib/markdown.mjs';

const good = '<relie-review>{"v":1,"thesis":"Ship it"}</relie-review>';

describe('extractReviewBlocks', () => {
  it('preserves plain text', () => {
    const r = extractReviewBlocks('Hello **world**');
    assert.deepEqual(r, { text: 'Hello **world**', blocks: [], pending: false, malformed: 0 });
  });
  it('extracts a complete v1 block', () => {
    const r = extractReviewBlocks(`Intro\n${good}\nOutro`);
    assert.equal(r.blocks[0].thesis, 'Ship it');
    assert.match(r.text, /Intro/);
    assert.doesNotMatch(r.text, /relie-review/);
  });
  it('flags partial streaming blocks as pending', () => {
    const r = extractReviewBlocks('Intro\n<relie-review>{"v":1,"the');
    assert.equal(r.pending, true);
    assert.equal(r.text, 'Intro');
    assert.equal(r.blocks.length, 0);
  });
  it('falls back to a code fence for malformed or unsupported blocks', () => {
    for (const body of ['{not json', '{"v":2}']) {
      const r = extractReviewBlocks(`<relie-review>${body}</relie-review>`);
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
  it('renderMarkdown hides review blocks and batch tags', () => {
    const html = renderMarkdown(`Hi\n${good}\n<next-steps>\n- [W1] x\n</next-steps>`);
    assert.match(html, /Hi/);
    assert.doesNotMatch(html, /relie-review|next-steps|Ship it/);
  });
});
