import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SCHEMA_SQL, SCHEMA_VERSION } from '../src/infra/db/schema.mjs';
import { createSession, getTurns } from '../src/infra/db/sessions.mjs';
import { addGoal, getGoal } from '../src/infra/db/goals.mjs';
import { createPinsStore } from '../src/app/pins.mjs';
import { createConfirmations, islandTools, registerIslandTools, runIslandTool } from '../web/server/island-hands.mjs';
import { ISLAND_BRAIN_URL, answerIsland } from '../web/server/voice-brain.mjs';
import { updateVoiceSettings, VOICE_ROUTES } from '../web/server/voice.mjs';
import { createIslandActions } from '../web/public/lib/island-actions.mjs';
import { createStore } from '../web/public/lib/store.mjs';

const KEY = 'gsk_test_secret_key_1234567890';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'relie-hands-'));
  const db = new DatabaseSync(join(dir, 'relie.db'));
  db.exec(SCHEMA_SQL);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return { dir, db, close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const call = (name, args, id = `call_${name}`) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

function fakeGroq(script) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    assert.equal(url, ISLAND_BRAIN_URL);
    requests.push(JSON.parse(init.body));
    const next = script.shift();
    return next instanceof Response ? next : Response.json({ choices: [{ message: next }] });
  };
  return { fetchImpl, requests };
}

describe('Island hands registry', () => {
  it('exposes core and ui tools; gated tools get a confirmed flag', () => {
    const tools = Object.fromEntries(islandTools().map((t) => [t.function.name, t.function]));
    for (const name of ['create_goal', 'launch_session', 'send_to_session', 'stop_session', 'close_session', 'update_goal',
      'pause_goal', 'resume_goal', 'pin_goal', 'answer_approval', 'ui_focus_goal', 'ui_open_session', 'ui_open_composer', 'ui_type', 'ui_back']) {
      assert.ok(tools[name], name);
    }
    assert.ok(tools.close_session.parameters.properties.confirmed);
    assert.ok(tools.update_goal.parameters.properties.confirmed);
    assert.equal(tools.send_to_session.parameters.properties.confirmed, undefined);
  });

  it('accepts new surfaces through registerIslandTools', async () => {
    registerIslandTools([{ name: 'test_host_probe', surface: 'host', readOnly: true, description: 'probe', run: () => ({ ok: 1 }) }]);
    assert.ok(islandTools().some((t) => t.function.name === 'test_host_probe'));
    assert.deepEqual(await runIslandTool('test_host_probe', {}, {}), { ok: 1 });
    assert.throws(() => registerIslandTools([{ name: 'bad' }]));
  });

  it('create_goal adds a goal, or starts it through the composer path', async () => {
    const t = setup();
    try {
      const plain = await runIslandTool('create_goal', { title: 'Plan the trip', start: false }, { db: t.db });
      assert.equal(getGoal(t.db, plain.goalId).title, 'Plan the trip');
      const created = [];
      const api = { createSession: async (o) => { created.push(o); createSession(t.db, { id: 's1', title: 'x', engine: 'claude' }); return { id: 's1' }; } };
      const acted = [];
      const out = await runIslandTool('create_goal', { title: 'Ship it', details: 'do the thing', project: 'Eng' }, { db: t.db, api, acted });
      assert.equal(created[0].prompt, 'goal: Ship it\ndo the thing');
      assert.equal(created[0].project, 'Eng');
      assert.equal(out.sessionId, 's1');
      assert.deepEqual(acted, ['create_goal']);
    } finally {
      t.close();
    }
  });

  it('launch_session inside a goal uses startForGoal', async () => {
    const t = setup();
    try {
      const goalId = addGoal(t.db, { title: 'G' });
      const calls = [];
      const api = { startForGoal: async (id, o) => { calls.push([id, o]); return { id: 'gs' }; } };
      const out = await runIslandTool('launch_session', { prompt: 'go', goalId }, { db: t.db, api });
      assert.equal(out.id, 'gs');
      assert.equal(calls[0][0], goalId);
      assert.equal(calls[0][1].prompt, 'go');
      assert.deepEqual(await runIslandTool('launch_session', { prompt: 'go', goalId: 9999 }, { db: t.db, api }), { error: 'goal not found' });
    } finally {
      t.close();
    }
  });

  it('close_session only runs after a confirmation in a later turn', async () => {
    const t = setup();
    try {
      createSession(t.db, { id: 'work', title: 'Login fix', engine: 'claude' });
      const closed = [];
      const api = { closeSession: async (id) => { closed.push(id); return { ok: true }; } };
      const confirmations = createConfirmations();
      const ctx = (turn) => ({ db: t.db, api, confirmations, turn, acted: [] });
      const first = await runIslandTool('close_session', { id: 'work' }, ctx('t1'));
      assert.equal(first.needsConfirmation, true);
      assert.match(first.ask, /Login fix/);
      // Confirming inside the same turn is not the user's answer.
      assert.equal((await runIslandTool('close_session', { id: 'work', confirmed: true }, ctx('t1'))).needsConfirmation, true);
      assert.deepEqual(closed, []);
      assert.equal(confirmations.list().length, 1);
      // A different call is not confirmed by it.
      createSession(t.db, { id: 'other', title: 'Other', engine: 'claude' });
      assert.equal((await runIslandTool('close_session', { id: 'other', confirmed: true }, ctx('t2'))).needsConfirmation, true);
      assert.deepEqual(closed, []);
      const done = await runIslandTool('close_session', { id: 'work', confirmed: true }, ctx('t2'));
      assert.deepEqual(done, { id: 'work', closed: true });
      assert.deepEqual(closed, ['work']);
    } finally {
      t.close();
    }
  });

  it('an unanswered confirmation expires after one turn and run never sees confirmed', async () => {
    const seen = [];
    registerIslandTools([{ name: 'test_gated', surface: 'core', confirm: true, description: 'g', run: (_c, a) => { seen.push(a); return { ok: true }; } }]);
    const confirmations = createConfirmations();
    const ctx = (turn) => { confirmations.begin(turn); return { confirmations, turn }; };
    await runIslandTool('test_gated', { x: { b: 1, a: 2 } }, ctx('t1'));
    ctx('t2'); // user talked about something else
    assert.equal(confirmations.list().length, 1);
    assert.equal((await runIslandTool('test_gated', { x: { a: 2, b: 1 }, confirmed: true }, ctx('t3'))).needsConfirmation, true);
    assert.deepEqual(seen, []);
    // Proposed in t3 (re-asked), confirmed in t4 with keys in another order.
    const out = await runIslandTool('test_gated', { confirmed: true, x: { b: 1, a: 2 } }, ctx('t4'));
    assert.deepEqual(out, { ok: true });
    assert.deepEqual(seen, [{ x: { b: 1, a: 2 } }]);
  });

  it('update_goal gates done/dropped but not autopilot', async () => {
    const t = setup();
    try {
      const goalId = addGoal(t.db, { title: 'G' });
      const patches = [];
      const api = { updateGoal: async (id, p) => { patches.push(p); return { goal: { status: p.status ?? 'open' } }; } };
      const confirmations = createConfirmations();
      await runIslandTool('update_goal', { id: goalId, autopilot: true }, { db: t.db, api, confirmations, turn: 'a' });
      assert.deepEqual(patches, [{ autopilot: true }]);
      const ask = await runIslandTool('update_goal', { id: goalId, status: 'done' }, { db: t.db, api, confirmations, turn: 'a' });
      assert.equal(ask.needsConfirmation, true);
      assert.equal(patches.length, 1);
    } finally {
      t.close();
    }
  });

  it('pin_goal sets the pin state idempotently', async () => {
    const t = setup();
    try {
      const goalId = addGoal(t.db, { title: 'G' });
      const pinsFile = join(t.dir, 'pins.json');
      await runIslandTool('pin_goal', { id: goalId, pinned: true }, { db: t.db, pinsFile });
      await runIslandTool('pin_goal', { id: goalId, pinned: true }, { db: t.db, pinsFile });
      assert.deepEqual(createPinsStore({ file: pinsFile }).ids().map(Number), [goalId]);
      const listed = await runIslandTool('list_goals', {}, { db: t.db, pinsFile });
      assert.equal(listed.goals[0].pinned, true);
      await runIslandTool('pin_goal', { id: goalId, pinned: false }, { db: t.db, pinsFile });
      assert.deepEqual(createPinsStore({ file: pinsFile }).ids(), []);
    } finally {
      t.close();
    }
  });

  it('ui tools push validated actions and report a closed cockpit', async () => {
    const t = setup();
    try {
      createSession(t.db, { id: 'work', title: 'W', engine: 'claude' });
      const sent = [];
      const ui = { send: (a) => { sent.push(a); return 1; } };
      assert.deepEqual(await runIslandTool('ui_open_session', { id: 'work' }, { db: t.db, ui }), { done: true, delivered: 1 });
      await runIslandTool('ui_type', { text: 'hello', submit: true }, { db: t.db, ui });
      assert.deepEqual(sent, [
        { type: 'open_session', sessionId: 'work' },
        { type: 'type', text: 'hello', submit: true, target: 'auto' },
      ]);
      assert.deepEqual(await runIslandTool('ui_open_session', { id: 'nope' }, { db: t.db, ui }), { error: 'session not found' });
      assert.match((await runIslandTool('ui_back', {}, { db: t.db, ui: { send: () => 0 } })).error, /not open/);
    } finally {
      t.close();
    }
  });

  it('ui tools ask the Island to raise Relie Web, or open it at the goal/session', async () => {
    const t = setup();
    try {
      createSession(t.db, { id: 'work', title: 'W', engine: 'claude' });
      const goalId = addGoal(t.db, { title: 'G' });
      const host = [];
      const closed = { send: () => 0 };
      assert.deepEqual(await runIslandTool('ui_focus_goal', { id: goalId }, { db: t.db, ui: closed, host }), { done: true, opening: true });
      assert.deepEqual(host, [{ type: 'show_web', hash: `#g=${goalId}` }]);
      await runIslandTool('ui_open_session', { id: 'work' }, { db: t.db, ui: { send: () => 1 }, host });
      await runIslandTool('ui_type', { text: 'hi' }, { db: t.db, ui: { send: () => 1 }, host });
      // One raise per reply, aimed at the latest destination.
      assert.deepEqual(host, [{ type: 'show_web', hash: '#s=work' }]);
    } finally {
      t.close();
    }
  });
});

describe('Island brain with hands', () => {
  it('a confirmation proposed in one answer is offered and run in the next', async () => {
    const t = setup();
    try {
      createSession(t.db, { id: 'work', title: 'Login fix', engine: 'claude' });
      const closed = [];
      const api = { closeSession: async (id) => { closed.push(id); } };
      const confirmations = createConfirmations();
      const groq = fakeGroq([
        { role: 'assistant', content: null, tool_calls: [call('close_session', { id: 'work' })] },
        { role: 'assistant', content: 'Close the login fix session?' },
        { role: 'assistant', content: null, tool_calls: [call('close_session', { id: 'work', confirmed: true })] },
        { role: 'assistant', content: 'Closed.' },
      ]);
      await answerIsland({ db: t.db, api, groqKey: KEY, prompt: 'close the login session', fetchImpl: groq.fetchImpl, confirmations });
      assert.deepEqual(closed, []);
      const out = await answerIsland({ db: t.db, api, groqKey: KEY, prompt: 'yes', fetchImpl: groq.fetchImpl, confirmations });
      assert.equal(out.text, 'Closed.');
      assert.deepEqual(closed, ['work']);
      assert.ok(groq.requests[2].messages.some((m) => m.role === 'system' && /Login fix/.test(m.content)));
    } finally {
      t.close();
    }
  });

  it('never replays an acted request through the agent fallback', async () => {
    const t = setup();
    try {
      updateVoiceSettings(t.dir, { groqKey: KEY });
      const created = [];
      const sent = [];
      createSession(t.db, { id: 'work', title: 'W', engine: 'claude' });
      const api = {
        createSession: async (o) => { created.push(o); return { id: 'agent' }; },
        sendMessage: async (id, p) => { sent.push([id, p]); },
      };
      const groq = fakeGroq([
        { role: 'assistant', content: null, tool_calls: [call('send_to_session', { id: 'work', prompt: 'continue' })] },
        new Response('down', { status: 503 }),
      ]);
      const handle = VOICE_ROUTES.find(([m, p]) => m === 'POST' && p === '/api/voice/message')[2];
      const out = await handle({
        api, db: t.db, workspace: t.dir, island: { id: null, starting: false }, voice: { fetchImpl: groq.fetchImpl },
        body: { prompt: 'tell work to continue', expected: { sessionId: '', stt: 'groq', tts: 'windows', voice: '' }, standalone: true, island: '' },
      });
      assert.deepEqual(sent, [['work', 'continue']]);
      assert.equal(created.length, 0);
      assert.match(getTurns(t.db, out.id).at(-1).text, /lost my connection/);
    } finally {
      t.close();
    }
  });
});

describe('cockpit island actions', () => {
  function harness({ view = 'map', omniOpen = false } = {}) {
    const calls = [];
    let state = { study: { view }, omniOpen };
    const timers = [];
    const win = { setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {}, Event: class { constructor(t) { this.type = t; } } };
    const input = { value: '', events: [], focus() {}, dispatchEvent(e) { this.events.push(e.type); } };
    let clicked = 0;
    const doc = { querySelector: (sel) => (sel === '.chat-modal-input' ? input : sel === '.chat-modal-send' ? { click: () => clicked++ } : null) };
    const handle = createIslandActions({
      doc, win,
      store: { getState: () => state, setState: (p) => { state = { ...state, ...p }; } },
      selectGoal: (...a) => calls.push(['selectGoal', ...a]),
      openSession: (id) => calls.push(['openSession', id]),
      openOmnibar: (o) => { calls.push(['openOmnibar', o]); state = { ...state, omniOpen: true }; },
      updateDraft: (p) => calls.push(['draft', p.message]),
      submitOmnibar: async () => calls.push(['submit']),
      back: () => calls.push(['back']),
      studyDefault: { view: 'map' },
    });
    const flush = () => { while (timers.length) timers.shift()(); };
    return { handle, calls, flush, input, clicks: () => clicked, state: () => state };
  }

  it('focuses goals, opens sessions and goes back', () => {
    const h = harness({ view: 'chat' });
    h.handle({ type: 'focus_goal', goalId: 7 });
    h.handle({ type: 'open_session', sessionId: 's1' });
    h.handle({ type: 'back' });
    h.handle({ type: 'unknown' });
    assert.deepEqual(h.calls, [['selectGoal', 7, { focus: 'right' }], ['openSession', 's1'], ['back']]);
    assert.equal(h.state().study.view, 'map');
  });

  it('types into the composer progressively and submits', async () => {
    const h = harness();
    const text = 'x'.repeat(200);
    h.handle({ type: 'type', text, submit: true, target: 'auto' });
    h.flush();
    await Promise.resolve();
    assert.equal(h.calls[0][0], 'openOmnibar');
    const drafts = h.calls.filter((c) => c[0] === 'draft');
    assert.ok(drafts.length > 1);
    assert.equal(drafts.at(-1)[1], text);
    assert.deepEqual(h.calls.at(-1), ['submit']);
  });

  it('types into an open session chat and presses send', () => {
    const h = harness({ view: 'chat' });
    h.handle({ type: 'type', text: 'follow up', submit: true, target: 'auto' });
    h.flush();
    assert.equal(h.input.value, 'follow up');
    assert.ok(h.input.events.includes('input'));
    assert.equal(h.clicks(), 1);
  });

  it('store forwards island SSE events to listeners', () => {
    const store = createStore({ fetchImpl: async () => ({}) });
    const seen = [];
    const off = store.onIslandAction((a) => seen.push(a));
    store.handleIslandEvent(JSON.stringify({ type: 'back' }));
    store.handleIslandEvent('not json');
    store.handleIslandEvent(JSON.stringify({ nope: 1 }));
    off();
    store.handleIslandEvent(JSON.stringify({ type: 'back' }));
    assert.deepEqual(seen, [{ type: 'back' }]);
  });
});

describe('Island language handling', () => {
  it('drops silence hallucinations but keeps real requests', async () => {
    const { dropSilenceHallucination } = await import('../web/server/voice-providers.mjs');
    for (const noise of ['you', ' You. ', 'Thank you.', 'Thanks for watching!']) assert.equal(dropSilenceHallucination(noise), '');
    for (const real of ['Open the last session', 'thank you, now close it', '我已經在最後一集了']) assert.equal(dropSilenceHallucination(real), real);
  });

  it('pins Whisper to a language only when asked', async () => {
    const { transcribeWithGroq } = await import('../web/server/voice-providers.mjs');
    const forms = [];
    const fetchImpl = async (_url, init) => { forms.push(init.body); return Response.json({ text: 'hi' }); };
    await transcribeWithGroq({ audioBuffer: Buffer.alloc(4), apiKey: 'k', fetchImpl, language: 'en' });
    await transcribeWithGroq({ audioBuffer: Buffer.alloc(4), apiKey: 'k', fetchImpl });
    assert.equal(forms[0].get('language'), 'en');
    assert.equal(forms[1].get('language'), null);
  });

  it('the brain keeps English after a mis-heard non-English turn', async () => {
    const t = setup();
    try {
      const groq = fakeGroq([{ role: 'assistant', content: 'Sure.' }]);
      await answerIsland({
        db: t.db, api: {}, groqKey: KEY, prompt: 'what is up', fetchImpl: groq.fetchImpl, language: 'en',
        history: [{ role: 'user', content: '我已經在最後一集了' }, { role: 'assistant', content: '已打开最新的会话。' }],
      });
      assert.match(groq.requests[0].messages[0].content, /Always reply in English/);
    } finally {
      t.close();
    }
  });
});
