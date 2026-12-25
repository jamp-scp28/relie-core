import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReview, validateReview, validateReviewDelta } from '../src/domain/review.mjs';

const comparison = {
  kind: 'comparison', target_id: 'strategies', criteria: ['Safety'],
  options: [
    { id: 'keys', label: 'Idempotency keys', values: [{ target_id: 'keys.safety', value: 'High' }] },
    { id: 'disable', label: 'Disable retries', values: ['Medium'] },
  ],
  recommended: 'keys',
};
const flow = {
  kind: 'flow', target_id: 'path',
  nodes: [{ target_id: 'request', label: 'Request' }, { target_id: 'retry', label: 'Retry' }],
  edges: [{ from: 'request', to: 'retry' }],
};
const choice = {
  id: 'strategy', kind: 'single_choice', target_id: 'strategies', text: 'Which strategy?',
  impact: 'Changes write recovery.', options: ['keys', 'disable'], recommended: 'keys', allowOther: true,
};
const confirm = {
  id: 'proceed', kind: 'confirm', target_id: 'duplicate', text: 'Continue?',
  impact: 'Enables retries.', default: false,
};
const multi = { ...choice, id: 'scope', kind: 'multi_choice', recommended: ['keys'] };
const review = {
  v: 1, id: 'retry_review', rev: 2, provenance: 'worker.mjs:40', thesis: 'Add keys first.',
  blocks: [comparison, flow],
  risks: [{ target_id: 'duplicate', severity: 'high', text: 'A write could run twice.' }],
  disclosures: [{ target_id: 'trace', title: 'Retry trace', summary: 'Inspect the duplicate request.' }],
  questions: [choice, confirm, multi],
};
const delta = { artifact_id: review.id, rev: review.rev };
const wrap = obj => '<review>' + JSON.stringify(obj) + '</review>';

test('last complete v1 review, including fenced JSON, preserves stable targets', () => {
  const block = '<review>\n```json\n' + JSON.stringify(review) + '\n```\n</review>';
  assert.deepEqual(parseReview(wrap({ ...review, rev: 1 }) + ' revised ' + block), review);
  for (const input of [null, 'ordinary Markdown', JSON.stringify(review), '<review>{}</review>',
    block + '<review>{', block + '<review>bad</review>', wrap({ ...review, v: 2 })]) {
    assert.equal(parseReview(input), null);
  }
});

test('validates compact diff, metrics, bullets and zero questions', () => {
  for (const block of [
    { kind: 'diff', before: 'retry()', after: 'retry(key)' },
    { kind: 'metrics', items: [{ label: 'Lost writes', value: 0 }] },
    { kind: 'bullets', items: ['One', 'Two', 'Three', 'Four'] },
    {
      kind: 'sequence',
      participants: [{ target_id: 'client', label: 'Client' }, { target_id: 'api', label: 'API' }],
      messages: [
        { target_id: 'msg_1', from: 'client', to: 'api', label: 'POST /retry' },
        { from: 'api', to: 'client' },
      ],
    },
    { kind: 'sequence', participants: [{ target_id: 'solo', label: 'Worker' }] },
    {
      kind: 'flow',
      nodes: [{ target_id: 'a', label: 'A' }, { target_id: 'b', label: 'B' }],
      edges: [{ target_id: 'edge_1', from: 'a', to: 'b', label: 'next' }],
    },
  ]) {
    const minimal = { v: 1, id: 'test', rev: 1, thesis: 'Result', blocks: [{ ...block, target_id: 'result' }] };
    assert.deepEqual(validateReview(minimal), minimal);
  }
});

test('validates sequence target references and rejects invalid sequence blocks', () => {
  const sequence = {
    kind: 'sequence',
    target_id: 'seq',
    participants: [{ target_id: 'p1', label: 'Client' }, { target_id: 'p2', label: 'API' }],
    messages: [{ target_id: 'm1', from: 'p1', to: 'p2', label: 'Send' }],
  };
  const valid = {
    v: 1, id: 'seq_test', rev: 1, thesis: 'Sequence check.',
    blocks: [sequence],
    notes: [{ target_id: 'p1', text: 'Sender' }, { target_id: 'm1', text: 'Retryable' }],
    questions: [{ ...confirm, target_id: 'm1' }],
  };
  assert.deepEqual(validateReview(valid), valid);

  const make = (patch) => ({ v: 1, id: 'seq_test', rev: 1, thesis: 'Bad', blocks: [{ ...sequence, ...patch }] });
  for (const patch of [
    { participants: [] },
    { participants: Array.from({ length: 13 }, (_, i) => ({ target_id: `p${i}`, label: `P${i}` })) },
    { participants: [{ target_id: 'p1', label: 'A' }, { target_id: 'p1', label: 'B' }] },
    { participants: [{ target_id: 'p1', label: ' ' }] },
    { participants: [{ target_id: 'p1', label: 'A', extra: true }] },
    { messages: [{ target_id: 'm1', from: 'p1', to: 'missing' }] },
    { messages: [{ target_id: 'p1', from: 'p1', to: 'p2' }] },
    { messages: [{ target_id: 'm1', from: 'p1', to: 'p2', label: '   ' }] },
    { messages: [{ target_id: 'm1', from: 'p1', to: 'p2', extra: true }] },
    { messages: Array.from({ length: 21 }, (_, i) => ({ target_id: `m${i}`, from: 'p1', to: 'p2' })) },
    { extra: 'nope' },
  ]) {
    assert.throws(() => validateReview(make(patch)), TypeError);
  }
});

test('rejects overflow, hidden evidence, duplicate targets and stale references', () => {
  for (const patch of [
    { rev: 0 }, { thesis: 'a\nb\nc\nd' }, { thesis: 'a'.repeat(481) },
    { blocks: [] }, { blocks: [comparison, flow, flow] },
    { blocks: [{ kind: 'bullets', target_id: 'strategies', items: Array(5).fill('x') }] },
    { questions: [...review.questions, { ...choice, id: 'four' }] },
    { questions: [choice, choice] }, { questions: [{ ...choice, target_id: 'gone' }] },
    { questions: [{ ...choice, kind: 'unknown' }] },
    { blocks: [comparison, { ...flow, edges: [{ from: 'retry', to: 'missing' }] }] },
    { blocks: [{ ...comparison, recommended: 'unknown' }] },
    { blocks: [{ ...comparison, body: 'hidden' }] },
    { blocks: [{ ...comparison, criteria: ['Safety', 'Cost'] }] },
    { risks: [{ ...review.risks[0], target_id: 'keys.safety' }] },
    { disclosures: [{ ...review.disclosures[0], body: 'eager' }] },
    { disclosures: [{ ...review.disclosures[0], summary: 'first\nsecond' }] },
    { notes: [{ target_id: 'gone', text: 'note' }] },
  ]) assert.throws(() => validateReview({ ...review, ...patch }), TypeError);
});

test('rejects invalid recommendations and defaults before rendering', () => {
  for (const question of [
    { ...choice, recommended: 'other' }, { ...multi, default: ['keys', 'keys'] },
    { ...multi, recommended: ['unknown'] }, { ...confirm, default: 'yes' },
  ]) assert.throws(() => validateReview({ ...review, questions: [question] }), /default|recommended/);
});

test('minimal delta supports custom, false, multiple, anchored notes and override', () => {
  const submission = {
    ...delta, answers: { strategy: { other: 'Queue' }, proceed: false, scope: ['keys', 'disable'] },
    notes: ['keys.safety', 'retry', 'duplicate', 'trace'].map(target_id => ({ target_id, text: 'Check' })),
    override: 'Keep compatibility.',
  };
  assert.deepEqual(validateReviewDelta(review, submission), submission);
  const short = { ...confirm, kind: 'short_text', default: 'later' };
  const artifact = { ...review, questions: [short] };
  validateReviewDelta(artifact, { ...delta, answers: { proceed: 'tomorrow' } });
  assert.throws(() => validateReviewDelta(artifact, { ...delta, answers: { proceed: ' ' } }));
});

test('rejects stale IDs, wrong types, empty deltas and artifact echoes', () => {
  assert.throws(() => validateReviewDelta({ ...review, questions: [{ ...choice, allowOther: false }] },
    { ...delta, answers: { strategy: { other: 'Queue' } } }), /answer/);
  for (const patch of [
    {}, { rev: 1, override: 'stale' }, { artifact_id: 'old', accept_defaults: true },
    { answers: { old: 'keys' } }, { answers: { strategy: 'missing' } },
    { answers: { proceed: 'false' } }, { answers: { scope: 'keys' } },
    { notes: [{ target_id: 'missing', text: 'Check' }] }, { blocks: review.blocks, override: 'echo' },
  ]) assert.throws(() => validateReviewDelta(review, { ...delta, ...patch }), TypeError);
});

test('bulk defaults require valid fallbacks and explicit consent answers', () => {
  const accept = { ...delta, accept_defaults: true };
  assert.deepEqual(validateReviewDelta(review, accept), accept);
  const { recommended, ...noDefault } = choice;
  assert.throws(() => validateReviewDelta({ ...review, questions: [noDefault] }, accept), /default/);
  for (const patch of [
    { questions: [choice, { ...confirm, requires_consent: true }] },
    { risks: [{ ...review.risks[0], requires_consent: true }] },
  ]) {
    const artifact = { ...review, ...patch };
    assert.throws(() => validateReviewDelta(artifact, accept), /consent/);
    validateReviewDelta(artifact, { ...accept, answers: { proceed: false } });
  }
});
