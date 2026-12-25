import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createReviewActions, detailFromTurn } from '../src/app/review-actions.mjs';
import { createSession, addTurn } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';

function review(rev = 1, extra = {}) {
  return {
    v: 1, id: 'r1', rev, thesis: 'Use keys.',
    blocks: [{ kind: 'bullets', target_id: 'plan', items: ['a'] }],
    risks: [{ target_id: 'dup', severity: 'high', text: 'Twice.' }],
    disclosures: [
      { target_id: 'trace', title: 'Trace', summary: 'Lazy one.' },
      { target_id: 'inl', title: 'Inline', summary: 'Has detail.', },
    ],
    questions: [{ id: 'mode', target_id: 'plan', kind: 'single_choice', text: 'Mode?', impact: 'x', options: ['a', 'b'], recommended: 'a' }],
    ...extra,
  };
}
const wrap = (r) => `Text\n<review>${JSON.stringify(r)}</review>`;

function setup(opts = {}) {
  const db = createFixture();
  const id = 's1'; createSession(db, { id, title: 'T', engine: 'claude', project: 'core' });
  addTurn(db, { session: id, role: 'assistant', text: wrap(review(1)) });
  const sent = [];
  const gen = [];
  const actions = createReviewActions({
    db,
    sendMessage: async (sid, text, o) => { sent.push({ sid, text, o }); return { ok: true }; },
    generateDetail: async ({ targetId }) => { gen.push(targetId); return `detail for ${targetId}`; },
    ...opts,
  });
  return { db, id, sent, gen, actions };
}
const rejects = (p, status) => assert.rejects(p, (e) => e.status === status);

describe('review actions', () => {
  it('expands lazily, caches, and rejects unknown/stale targets', async () => {
    const { db, id, gen, actions } = setup();
    try {
      assert.equal(gen.length, 0);
      const a = await actions.expand(id, { artifact_id: 'r1', rev: 1, target_id: 'trace' });
      assert.equal(a.text, 'detail for trace');
      assert.equal(a.cached, false);
      const b = await actions.expand(id, { artifact_id: 'r1', rev: 1, target_id: 'trace' });
      assert.equal(b.cached, true);
      assert.deepEqual(gen, ['trace']);
      await rejects(actions.expand(id, { artifact_id: 'r1', rev: 1, target_id: 'nope' }), 404);
      await rejects(actions.expand(id, { artifact_id: 'r1', rev: 2, target_id: 'trace' }), 409);
      await rejects(actions.expand(id, { artifact_id: 'r1', rev: 1, target_id: 'trace', turn_id: 9999 }), 409);
    } finally { db.close(); }
  });

  it('expands flow edges, sequence participants, and sequence messages by target_id', async () => {
    const seqReview = review(1, {
      blocks: [
        {
          kind: 'flow',
          target_id: 'f1',
          nodes: [{ target_id: 'n1', label: 'A' }, { target_id: 'n2', label: 'B' }],
          edges: [{ target_id: 'e1', from: 'n1', to: 'n2', label: 'call' }],
        },
        {
          kind: 'sequence',
          target_id: 's1b',
          participants: [{ target_id: 'p1', label: 'Client' }, { target_id: 'p2', label: 'Server' }],
          messages: [{ target_id: 'm1', from: 'p1', to: 'p2', label: 'ping' }],
        },
      ],
      questions: [{ id: 'mode', target_id: 'f1', kind: 'single_choice', text: 'Mode?', impact: 'x', options: ['a', 'b'], recommended: 'a' }],
    });
    const { db, id, actions } = setup();
    try {
      addTurn(db, { session: id, role: 'assistant', text: wrap(seqReview) });
      assert.equal((await actions.expand(id, { artifact_id: 'r1', rev: 1, target_id: 'e1' })).text, 'detail for e1');
      assert.equal((await actions.expand(id, { artifact_id: 'r1', rev: 1, target_id: 'p1' })).text, 'detail for p1');
      assert.equal((await actions.expand(id, { artifact_id: 'r1', rev: 1, target_id: 'm1' })).text, 'detail for m1');
    } finally { db.close(); }
  });

  it('shares one generation between concurrent expands', async () => {
    const { db, id, gen, actions } = setup();
    try {
      await Promise.all([1, 2, 3].map(() => actions.expand(id, { artifact_id: 'r1', rev: 1, target_id: 'trace' })));
      assert.equal(gen.length, 1);
    } finally { db.close(); }
  });

  it('submits a valid delta once and rejects duplicates', async () => {
    const { db, id, sent, actions } = setup();
    try {
      const body = { action: 'submit', artifact_id: 'r1', rev: 1, answers: { mode: 'b' } };
      const r = await actions.handle(id, body);
      assert.equal(r.ok, true);
      assert.equal(sent.length, 1);
      assert.match(sent[0].text, /<review-reply>.*"mode":"b"/);
      await rejects(actions.handle(id, body), 409);
      assert.equal(sent.length, 1);
    } finally { db.close(); }
  });

  it('rejects stale revision, newer turns, invalid answers and requires consent for defaults', async () => {
    const { db, id, sent, actions } = setup();
    try {
      await rejects(actions.submit(id, { artifact_id: 'r1', rev: 0, answers: { mode: 'a' } }), 409);
      await rejects(actions.submit(id, { artifact_id: 'r1', rev: 1, answers: { mode: 'zzz' } }), 400);
      await rejects(actions.submit(id, { artifact_id: 'r1', rev: 1, answers: { ghost: 'a' } }), 400);
      addTurn(db, { session: id, role: 'user', text: 'moved on' });
      await rejects(actions.submit(id, { artifact_id: 'r1', rev: 1, answers: { mode: 'a' } }), 409);
      assert.equal(sent.length, 0);
    } finally { db.close(); }
  });

  it('releases the duplicate lock when delivery fails and rev 2 is accepted after new turn', async () => {
    let fail = true;
    const { db, id, actions } = setup({ sendMessage: async () => { if (fail) throw new Error('boom'); return {}; } });
    try {
      const body = { artifact_id: 'r1', rev: 1, answers: { mode: 'a' } };
      await assert.rejects(actions.submit(id, body), /boom/);
      fail = false;
      await actions.submit(id, body);
      addTurn(db, { session: id, role: 'assistant', text: wrap(review(2)) });
      await actions.submit(id, { ...body, rev: 2 });
    } finally { db.close(); }
  });

  it('routes through answerApproval only for AskUserQuestion cards', async () => {
    const calls = [];
    const { db, id, actions } = setup({
      listApprovals: async () => [{ id: 'a1', tool: 'AskUserQuestion' }, { id: 'a2', tool: 'Bash' }],
      answerApproval: async (aid, o) => { calls.push({ aid, o }); return { ok: true }; },
    });
    try {
      await rejects(actions.submit(id, { artifact_id: 'r1', rev: 1, answers: { mode: 'a' }, approval_id: 'a2' }), 400);
      await actions.submit(id, { artifact_id: 'r1', rev: 1, answers: { mode: 'a' }, approval_id: 'a1' });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].o.answers, { mode: 'a' });
    } finally { db.close(); }
  });

  it('detailFromTurn expands a disclosure into the matching prose of the agent turn', () => {
    const turnText = [
      'Intro paragraph about the overall plan.',
      'The timeout trace shows request 42 stalled for 30s on the upstream retry.',
      'Unrelated note about styling.',
      `<review>${JSON.stringify(review(1))}</review>`,
    ].join('\n\n');
    const text = detailFromTurn({ turnText, target: { target_id: 'trace', title: 'Timeout trace', summary: 'Why it stalled.' } });
    assert.match(text, /request 42 stalled/);
    assert.doesNotMatch(text, /styling|"v":1/);
    // Nothing relevant in the prose: fall back to the target's own summary.
    assert.equal(detailFromTurn({ turnText: 'Hi.', target: { title: 'Zzz', summary: 'Only summary.' } }), 'Only summary.');
  });

  it('standalone api expands lazy disclosures from the turn prose (no 404)', async () => {
    const db = createFixture();
    try {
      const id = 's1'; createSession(db, { id, title: 'T', engine: 'claude', project: 'core' });
      addTurn(db, { session: id, role: 'assistant', text: `The Trace shows the retry loop.\n\n${wrap(review(1))}` });
      const api = createStandaloneApi({ db, runner: { sessionIds: () => [], stop: () => true, send: async () => ({}), getQueue: () => [], removeQueueItem: () => [] } });
      const res = await api.reviewAction(id, { action: 'expand', artifact_id: 'r1', rev: 1, target_id: 'trace' });
      assert.equal(res.source, 'generated');
      assert.match(res.text, /retry loop/);
    } finally { db.close(); }
  });

  it('standalone api exposes reviewAction', async () => {
    const db = createFixture();
    try {
      const id = 's1'; createSession(db, { id, title: 'T', engine: 'claude', project: 'core' });
      addTurn(db, { session: id, role: 'assistant', text: wrap(review(1, { risks: [], disclosures: [{ target_id: 'd', title: 'D', summary: 's', }] })) });
      const api = createStandaloneApi({ db, runner: { sessionIds: () => [], stop: () => true, send: async () => ({}), getQueue: () => [], removeQueueItem: () => [] } });
      await rejects(api.reviewAction(id, { action: 'bogus' }), 400);
      await assert.rejects(api.reviewAction('missing', { action: 'expand' }), (e) => e.status === 404);
    } finally { db.close(); }
  });
});
