import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';
import { createSession, addTurn } from '../src/infra/db/sessions.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { awaitChild, deliverReturns, pendingDelegates, requestTurn } from '../src/app/delegate-results.mjs';

function setup(t) {
  const db = createFixture();
  t.after(() => db.close());
  const now = new Date().toISOString();
  const goalId = addGoal(db, { project: 'relie', title: 'Research', now });
  const parents = {};
  for (const id of ['p1', 'p2']) {
    createSession(db, { id, title: id, engine: 'codex', project: 'relie', goalId, now });
    addTurn(db, { session: id, role: 'user', text: 'Work ' + id });
    parents[id] = requestTurn(db, id);
  }
  const child = (id, parentId) => {
    createSession(db, { id, title: id, engine: 'claude', parentId, goalId, now });
    addTurn(db, { session: id, role: 'user', text: 'Search' });
    addTurn(db, { session: id, role: 'assistant', text: 'answer-' + id });
  };
  const messages = [];
  const api = { sendMessage: async (...a) => messages.push(a) };
  return { db, goalId, parents, child, api, messages };
}

const standalone = (db, sent = []) => createStandaloneApi({ db, runner: {
  send(id, prompt) { sent.push(id); if (id.startsWith('sess-')) { addTurn(db, { session: id, role: 'user', text: prompt }); addTurn(db, { session: id, role: 'assistant', text: 'ok' }); } },
} });

test('two simultaneous parents on one goal each receive only their own child', async t => {
  const { db, goalId, parents } = setup(t);
  db.exec("UPDATE sessions SET status='running'");
  const api = standalone(db);
  t.after(() => api.shutdown());
  const a = await api.createSession({ prompt: 'a', engine: 'claude', returnRequest: parents.p1, parentId: 'p1', origin: 'agent', goalId });
  const b = await api.createSession({ prompt: 'b', engine: 'claude', returnRequest: parents.p2, parentId: 'p2', origin: 'agent', goalId });
  const owner = (c) => db.prepare('SELECT parent FROM delegate_returns WHERE child=?').get(c).parent;
  assert.equal(owner(a.id), 'p1');
  assert.equal(owner(b.id), 'p2');
  db.exec("UPDATE sessions SET status='idle'");
  const messages = [];
  await deliverReturns(db, { sendMessage: async (...x) => messages.push(x) });
  assert.equal(messages.length, 2);
  for (const [to, text] of messages) {
    const other = to === 'p1' ? b.id : a.id;
    assert.ok(!text.includes(other), 'no sibling leakage');
  }
});

test('mismatched child parent or request turn is quarantined without wedging valid siblings', async t => {
  const { db, parents, child, api, messages } = setup(t);
  child('good', 'p1'); child('wrongparent', 'p2'); child('wrongturn', 'p1');
  awaitChild(db, 'p1', parents.p1, 'good');
  awaitChild(db, 'p1', parents.p1, 'wrongparent');
  awaitChild(db, 'p1', parents.p1, 'wrongturn');
  // Request turn of a different session: separate group for the same parent.
  awaitChild(db, 'p1', parents.p2, 'wrongturn2');
  child('wrongturn2', 'p1');
  assert.deepEqual(pendingDelegates(db, 'p1').map(d => d.id), ['good', 'wrongturn']);
  db.exec("UPDATE sessions SET status='idle'");
  await deliverReturns(db, api);
  assert.equal(messages.length, 1);
  assert.equal(messages[0][0], 'p1');
  assert.match(messages[0][1], /answer-good/);
  assert.doesNotMatch(messages[0][1], /answer-wrongparent/);
  const state = (c) => db.prepare('SELECT state FROM delegate_returns WHERE child=?').get(c).state;
  assert.equal(state('good'), 'delivered');
  assert.equal(state('wrongparent'), 'quarantined');
  assert.equal(state('wrongturn2'), 'quarantined');
});

test('a sibling registered during dispatch still receives its own delivery', async t => {
  const { db, parents, child, api, messages } = setup(t);
  child('first', 'p1');
  child('late', 'p1');
  awaitChild(db, 'p1', parents.p1, 'first');
  await deliverReturns(db, { sendMessage: async (...args) => {
    messages.push(args);
    awaitChild(db, 'p1', parents.p1, 'late');
  } });
  await deliverReturns(db, api);
  assert.equal(messages.length, 2);
  assert.match(messages[0][1], /answer-first/);
  assert.match(messages[1][1], /answer-late/);
  assert.doesNotMatch(messages[1][1], /answer-first/);
});

test('stale registration is rejected at creation', async t => {
  const { db, goalId, parents } = setup(t);
  const api = standalone(db);
  t.after(() => api.shutdown());
  const make = (over) => api.createSession({ prompt: 'x', engine: 'claude', returnRequest: parents.p1, parentId: 'p1', origin: 'agent', goalId, ...over });
  await assert.rejects(make(), /no longer matches/); // parent not running
  db.exec("UPDATE sessions SET status='running'");
  await assert.rejects(make({ returnRequest: parents.p2 }), /no longer matches/); // other parent's turn
  addTurn(db, { session: 'p1', role: 'user', text: 'newer' });
  await assert.rejects(make(), /no longer matches/); // not latest
  const other = addGoal(db, { project: 'relie', title: 'Other', now: new Date().toISOString() });
  await assert.rejects(make({ returnRequest: requestTurn(db, 'p1'), goalId: other }), /no longer matches/);
  assert.equal(db.prepare("SELECT count(*) n FROM sessions WHERE id LIKE 'sess-%'").get().n, 0);
});

test('child reparented while integrating is quarantined and never delivered', async t => {
  const { db, parents, child, messages } = setup(t);
  child('c1', 'p1'); child('c2', 'p1');
  awaitChild(db, 'p1', parents.p1, 'c1');
  awaitChild(db, 'p1', parents.p1, 'c2');
  db.exec("UPDATE sessions SET status='idle'");
  const api = { sendMessage: async (...x) => messages.push(x), stopSession: async () => {} };
  const orig = db.prepare.bind(db);
  // Reparent c2 as soon as the claim has been taken, i.e. during the awaited steps.
  let flipped = false;
  db.prepare = (sql) => {
    if (!flipped && /SELECT text FROM turns WHERE id=\?/.test(sql)) { flipped = true; db.exec("UPDATE sessions SET parent_id='p2' WHERE id='c2'"); }
    return orig(sql);
  };
  await deliverReturns(db, api);
  db.prepare = orig;
  assert.equal(messages.length, 0);
  assert.equal(db.prepare("SELECT state FROM delegate_returns WHERE child='c2'").get().state, 'quarantined');
  await deliverReturns(db, api, Date.now() + 61000); // after the claim lease
  assert.equal(messages.length, 1);
  assert.doesNotMatch(messages[0][1], /answer-c2/);
  assert.match(messages[0][1], /answer-c1/);
});
