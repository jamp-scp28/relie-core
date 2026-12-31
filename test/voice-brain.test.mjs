import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SCHEMA_SQL, SCHEMA_VERSION } from '../src/infra/db/schema.mjs';
import { addTurn, createSession, getSession, getTurns } from '../src/infra/db/sessions.mjs';
import { updateVoiceSettings, VOICE_ROUTES } from '../web/server/voice.mjs';
import { ISLAND_BRAIN_MODEL, ISLAND_BRAIN_MODELS, ISLAND_BRAIN_URL, MAX_TOOL_ROUNDS, answerIsland, brainTools, resetBrainModelCooldowns } from '../web/server/voice-brain.mjs';

const KEY = 'gsk_test_secret_key_1234567890';
const handleMessage = VOICE_ROUTES.find(([method, path]) => method === 'POST' && path === '/api/voice/message')[2];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'relie-brain-'));
  const db = new DatabaseSync(join(dir, 'relie.db'));
  db.exec(SCHEMA_SQL);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return { dir, db };
}

function chat(message) {
  return Response.json({ choices: [{ message }] });
}

function toolCall(name, args, id = `call_${name}`) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

/** Fake Groq: pops scripted responses and records every request body. */
function fakeGroq(script) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    assert.equal(url, ISLAND_BRAIN_URL);
    assert.equal(init.headers.authorization, `Bearer ${KEY}`);
    requests.push(JSON.parse(init.body));
    const next = typeof script === 'function' ? script(requests.length) : script.shift();
    return next instanceof Response ? next : chat(next);
  };
  return { fetchImpl, requests };
}

describe('answerIsland', () => {
  it('returns a plain answer without tools', async () => {
    const { dir, db } = setup();
    try {
      const groq = fakeGroq([{ role: 'assistant', content: "**Not much**, `all quiet`." }]);
      const out = await answerIsland({ db, api: {}, groqKey: KEY, prompt: "what's up", fetchImpl: groq.fetchImpl });
      assert.equal(out.text, 'Not much, all quiet.');
      assert.equal(groq.requests.length, 1);
      assert.equal(groq.requests[0].model, ISLAND_BRAIN_MODEL);
      assert.equal(groq.requests[0].messages[0].role, 'system');
      assert.equal(groq.requests[0].messages.at(-1).content, "what's up");
      const names = groq.requests[0].tools.map((t) => t.function.name);
      for (const name of ['get_session', 'launch_session', 'list_goals', 'list_sessions', 'send_to_session', 'create_goal', 'close_session', 'ui_open_session', 'ui_type']) {
        assert.ok(names.includes(name), name);
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs one list_sessions tool round then answers', async () => {
    const { dir, db } = setup();
    try {
      createSession(db, { id: 'sess-1', title: 'Fix the login bug', engine: 'claude' });
      createSession(db, { id: 'sess-island', title: 'Relie Island', engine: 'groq' });
      const groq = fakeGroq([
        { role: 'assistant', content: null, tool_calls: [toolCall('list_sessions', { status: 'open', limit: 3 })] },
        { role: 'assistant', content: 'You have one session about the login bug.' },
      ]);
      const out = await answerIsland({ db, api: {}, groqKey: KEY, prompt: 'what sessions are open', fetchImpl: groq.fetchImpl });
      assert.equal(out.text, 'You have one session about the login bug.');
      assert.equal(groq.requests.length, 2);
      const toolMsg = groq.requests[1].messages.find((m) => m.role === 'tool');
      assert.equal(toolMsg.tool_call_id, 'call_list_sessions');
      const result = JSON.parse(toolMsg.content);
      assert.deepEqual(result.sessions.map((s) => s.id), ['sess-1']);
      assert.deepEqual(Object.keys(result.sessions[0]).sort(), ['engine', 'goalId', 'id', 'status', 'title', 'updatedAt']);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('get_session returns the last three truncated turns', async () => {
    const { dir, db } = setup();
    try {
      createSession(db, { id: 'sess-1', title: 'Work', engine: 'claude' });
      for (let i = 0; i < 5; i++) addTurn(db, { session: 'sess-1', role: i % 2 ? 'assistant' : 'user', text: `${i}`.repeat(1000) });
      const groq = fakeGroq([
        { role: 'assistant', content: null, tool_calls: [toolCall('get_session', { id: 'sess-1' })] },
        { role: 'assistant', content: 'Done.' },
      ]);
      await answerIsland({ db, api: {}, groqKey: KEY, prompt: 'status of sess-1', fetchImpl: groq.fetchImpl });
      const result = JSON.parse(groq.requests[1].messages.find((m) => m.role === 'tool').content);
      assert.equal(result.turns.length, 3);
      assert.ok(result.turns.every((t) => t.text.length <= 400));
      assert.equal(result.turns[0].text[0], '2');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('launch_session starts a session through api.createSession', async () => {
    const { dir, db } = setup();
    try {
      const launches = [];
      const api = { createSession: async (opts) => { launches.push(opts); return { id: 'new-session' }; } };
      const groq = fakeGroq([
        { role: 'assistant', content: null, tool_calls: [toolCall('launch_session', { prompt: 'refactor the parser', project: 'Engineering' })] },
        { role: 'assistant', content: 'I started a session for that.' },
      ]);
      const out = await answerIsland({ db, api, groqKey: KEY, prompt: 'refactor the parser', fetchImpl: groq.fetchImpl });
      assert.equal(out.text, 'I started a session for that.');
      assert.equal(launches.length, 1);
      assert.equal(launches[0].prompt, 'refactor the parser');
      assert.equal(launches[0].project, 'Engineering');
      assert.equal(launches[0].origin, 'user');
      assert.equal(launches[0].author, 'human');
      assert.ok(launches[0].engine && launches[0].model);
      assert.equal(JSON.parse(groq.requests[1].messages.find((m) => m.role === 'tool').content).id, 'new-session');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops after MAX_TOOL_ROUNDS tool rounds and forces a text answer', async () => {
    const { dir, db } = setup();
    try {
      const groq = fakeGroq((n) => (n <= MAX_TOOL_ROUNDS
        ? { role: 'assistant', content: null, tool_calls: [toolCall('list_goals', {}, `call_${n}`)] }
        : { role: 'assistant', content: 'Here is what I found.' }));
      const out = await answerIsland({ db, api: {}, groqKey: KEY, prompt: 'loop forever', fetchImpl: groq.fetchImpl });
      assert.equal(out.text, 'Here is what I found.');
      assert.equal(groq.requests.length, MAX_TOOL_ROUNDS + 1);
      assert.equal(groq.requests.at(-1).tools, undefined);
      assert.equal(groq.requests.at(-1).tool_choice, undefined);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never leaks the key in errors', async () => {
    const { dir, db } = setup();
    try {
      const fetchImpl = async () => new Response(`bad key ${KEY}`, { status: 500 });
      await assert.rejects(
        answerIsland({ db, api: {}, groqKey: KEY, prompt: 'hi', fetchImpl }),
        (err) => err.status === 500 && !err.message.includes(KEY),
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back across active Groq models on 429 and 404, honoring retry-after cooldowns', async () => {
    resetBrainModelCooldowns();
    const { dir, db } = setup();
    try {
      const seen = [];
      const fetchImpl = async (_url, init) => {
        const body = JSON.parse(init.body);
        seen.push(body);
        if (body.model === ISLAND_BRAIN_MODELS[0]) {
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '120' } });
        }
        if (body.model === ISLAND_BRAIN_MODELS[1]) {
          return new Response('model decommissioned', { status: 400 });
        }
        return chat({ role: 'assistant', content: 'Handled by third model.' });
      };
      const out = await answerIsland({ db, api: {}, groqKey: KEY, prompt: 'hi', fetchImpl });
      assert.equal(out.text, 'Handled by third model.');
      assert.equal(out.metrics.model, ISLAND_BRAIN_MODELS[2]);
      assert.deepEqual(seen.map((b) => b.model), [...ISLAND_BRAIN_MODELS]);
      assert.equal(seen[0].reasoning_effort, 'low');
      assert.equal(seen[1].reasoning_effort, 'low');

      // Next turn should start with the cooling-free third model first.
      const nextSeen = [];
      const out2 = await answerIsland({
        db, api: {}, groqKey: KEY, prompt: 'again',
        fetchImpl: async (_url, init) => {
          nextSeen.push(JSON.parse(init.body).model);
          return chat({ role: 'assistant', content: 'Still fast.' });
        },
      });
      assert.equal(out2.text, 'Still fast.');
      assert.deepEqual(nextSeen, [ISLAND_BRAIN_MODELS[2]]);
    } finally {
      resetBrainModelCooldowns();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes tool surfaces accurately for English/Spanish prompts and preserves core tools on ambiguous prompts', () => {
    const winEn = brainTools('take a screenshot of Chrome');
    assert.ok(winEn.every((t) => t.function.name.startsWith('win_')));
    const winEs = brainTools('qué hay en mi pantalla');
    assert.ok(winEs.every((t) => t.function.name.startsWith('win_')));
    const coreEs = brainTools('crea una meta nueva');
    assert.ok(coreEs.some((t) => t.function.name === 'create_goal'));
    assert.ok(coreEs.every((t) => !t.function.name.startsWith('win_')));

    // Ambiguous prompts or topic switches after history must keep the full tool set.
    const openGoalByName = brainTools('open the apartment search');
    assert.ok(openGoalByName.some((t) => t.function.name === 'list_goals'));
    assert.ok(openGoalByName.some((t) => t.function.name === 'win_list_windows'));

    const closeFollowup = brainTools('close it', [], [{ role: 'assistant', content: 'Your session is idle.' }]);
    assert.ok(closeFollowup.some((t) => t.function.name === 'close_session'));
    assert.ok(closeFollowup.some((t) => t.function.name === 'win_window_action'));

    const topicSwitch = brainTools('play some music', [], [{ role: 'assistant', content: 'You have 3 goals open.' }]);
    assert.ok(topicSwitch.some((t) => t.function.name === 'win_launch_app'));
    assert.ok(topicSwitch.some((t) => t.function.name === 'list_goals'));

    // Mixed prompts (English and Spanish) must keep both Windows and Core/UI tools.
    for (const mixed of [
      'restore Calculator for this project',
      'focus Relie Web',
      'restaura la calculadora para este proyecto',
      'enfoca Relie Web',
      'trae al frente Relie Web',
    ]) {
      const tools = brainTools(mixed);
      assert.ok(tools.some((t) => t.function.name === 'win_window_action'), `missing win_window_action for: ${mixed}`);
      assert.ok(tools.some((t) => t.function.name === 'win_list_windows'), `missing win_list_windows for: ${mixed}`);
      assert.ok(tools.some((t) => t.function.name === 'list_goals'), `missing list_goals for: ${mixed}`);
      assert.ok(tools.some((t) => t.function.name === 'ui_focus_goal'), `missing ui_focus_goal for: ${mixed}`);
    }

    // Ambiguous phrases alone must never exclude core/UI tools.
    for (const ambiguous of [
      'focus on the roadmap',
      "in a word what's next",
      'switch to the other item',
      'activate the new plan',
      'cambia a la otra tarea',
      'activa el modo nuevo',
    ]) {
      const tools = brainTools(ambiguous);
      assert.ok(tools.some((t) => t.function.name === 'list_goals'), `missing list_goals for: ${ambiguous}`);
      assert.ok(tools.some((t) => t.function.name === 'ui_focus_goal'), `missing ui_focus_goal for: ${ambiguous}`);
      assert.ok(tools.some((t) => t.function.name === 'win_list_windows'), `missing win_list_windows for: ${ambiguous}`);
    }

    // Pure Windows restore/focus/switch/activate prompts with unambiguous desktop targets narrow to win_* tools;
    // pure core prompts keep core/ui only.
    for (const desktopOnly of [
      'restore Calculator',
      'restaura la calculadora',
      'switch to Chrome',
      'activate Notepad',
      'focus the Firefox window',
      'enfoca la ventana',
      'open Microsoft Word',
    ]) {
      const tools = brainTools(desktopOnly);
      assert.ok(tools.length > 0 && tools.every((t) => t.function.name.startsWith('win_')), `expected win_* only for: ${desktopOnly}`);
    }
    const pureCore = brainTools('list my goals for this project');
    assert.ok(pureCore.some((t) => t.function.name === 'list_goals'));
    assert.ok(pureCore.every((t) => !t.function.name.startsWith('win_')));
  });
});

describe('handleVoiceMessage standalone brain', () => {
  const binding = { sessionId: '', stt: 'groq', tts: 'windows', voice: '' };

  async function send(ctx, prompt, island = '') {
    return handleMessage({ ...ctx, body: { prompt, expected: binding, standalone: true, island } });
  }

  function context(extra = {}) {
    const { dir, db } = setup();
    updateVoiceSettings(dir, { groqKey: KEY });
    const created = [];
    const sent = [];
    const api = {
      createSession: async (opts) => { created.push(opts); return { id: 'agent-session' }; },
      sendMessage: async (id, text) => { sent.push([id, text]); return { ok: true }; },
    };
    const ctx = { api, db, workspace: dir, island: { id: null, starting: false }, ...extra };
    return { ctx, created, sent, close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
  }

  it('stores the exchange in a plain groq session record and reuses it with history', async () => {
    const t = context();
    try {
      const groq = fakeGroq([
        { role: 'assistant', content: 'All good.' },
        { role: 'assistant', content: 'Still good.' },
      ]);
      t.ctx.voice = { fetchImpl: groq.fetchImpl };
      const first = await send(t.ctx, "what's up");
      assert.ok(first.id);
      assert.equal(t.ctx.island.id, first.id);
      const record = getSession(t.ctx.db, first.id);
      assert.equal(record.engine, 'groq');
      assert.equal(record.model, ISLAND_BRAIN_MODEL);
      assert.equal(record.status, 'idle');
      assert.equal(record.title, 'Relie Island');
      assert.deepEqual(getTurns(t.ctx.db, first.id).map((x) => [x.role, x.text]), [['user', "what's up"], ['assistant', 'All good.']]);
      const authors = t.ctx.db.prepare('SELECT author FROM turn_authors ORDER BY turn_id').all().map((r) => r.author);
      assert.deepEqual(authors, ['human', 'agent']);

      const second = await send(t.ctx, 'and now?', first.id);
      assert.equal(second.id, first.id);
      assert.deepEqual(groq.requests[1].messages.slice(1).map((m) => [m.role, m.content]), [
        ['user', "what's up"], ['assistant', 'All good.'], ['user', 'and now?'],
      ]);
      assert.equal(getTurns(t.ctx.db, first.id).length, 4);
      assert.equal(t.created.length, 0);
      assert.equal(t.sent.length, 0);
    } finally {
      t.close();
    }
  });

  it('still rejects a stale island expectation with 409', async () => {
    const t = context();
    try {
      t.ctx.voice = { fetchImpl: fakeGroq([{ role: 'assistant', content: 'Hi.' }]).fetchImpl };
      await assert.rejects(send(t.ctx, 'hello', 'old-island'), (err) => err.status === 409);
    } finally {
      t.close();
    }
  });

  it('retries Groq once on 500, then speaks a short error and stays on Groq (never traps in agy)', async () => {
    const t = context();
    try {
      let calls = 0;
      t.ctx.voice = {
        fetchImpl: async () => {
          calls += 1;
          return new Response('boom', { status: 500 });
        },
      };
      const out = await send(t.ctx, 'hello');
      assert.equal(calls, 2, 'should retry Groq once');
      assert.ok(out.id);
      assert.match(out.reply, /trouble reaching my brain/i);
      assert.equal(t.created.length, 0, 'must never fall back to coding-agent session');
      assert.equal(getSession(t.ctx.db, out.id).engine, 'groq');
      assert.equal(t.ctx.island.id, out.id);
      assert.equal(t.ctx.island.starting, false);
    } finally {
      t.close();
    }
  });

  it('recovers cleanly on the Groq retry when the second attempt succeeds', async () => {
    const t = context();
    try {
      let calls = 0;
      t.ctx.voice = {
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) return chat({ role: 'assistant', content: 'Hello.' });
          if (calls === 2) return new Response('down', { status: 503 });
          return chat({ role: 'assistant', content: 'Back online.' });
        },
      };
      const first = await send(t.ctx, 'hi');
      const second = await send(t.ctx, 'again', first.id);
      assert.equal(second.id, first.id);
      assert.equal(second.reply, 'Back online.');
      assert.equal(t.created.length, 0);
      assert.equal(t.sent.length, 0);
    } finally {
      t.close();
    }
  });

  it('does not retry permanent 401 errors', async () => {
    const t = context();
    try {
      let calls = 0;
      t.ctx.voice = {
        fetchImpl: async () => {
          calls += 1;
          return new Response('unauthorized', { status: 401 });
        },
      };
      const out = await send(t.ctx, 'hello');
      assert.equal(calls, 1, 'must not retry permanent 401');
      assert.match(out.reply, /trouble reaching my brain/i);
      assert.equal(t.created.length, 0);
    } finally {
      t.close();
    }
  });

  it('skips outer retry when all Groq models return 429 and speaks a clear rate-limit message', async () => {
    resetBrainModelCooldowns();
    const t = context();
    try {
      let calls = 0;
      t.ctx.voice = {
        fetchImpl: async () => {
          calls += 1;
          return new Response('rate limited', { status: 429 });
        },
      };
      const out = await send(t.ctx, 'hello');
      assert.equal(calls, ISLAND_BRAIN_MODELS.length, 'should try each model once without outer retry');
      assert.match(out.reply, /rate limit/i);
    } finally {
      resetBrainModelCooldowns();
      t.close();
    }
  });

  it('reports partial progress on mid-turn 429 and records already-ran tools in history', async () => {
    resetBrainModelCooldowns();
    const t = context();
    try {
      let calls = 0;
      t.ctx.voice = {
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) {
            return chat({
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'create_goal', arguments: JSON.stringify({ title: 'Ship v2' }) } }],
            });
          }
          return new Response('rate limited', { status: 429 });
        },
      };
      const out = await send(t.ctx, 'create a goal called Ship v2');
      assert.equal(calls, 1 + ISLAND_BRAIN_MODELS.length, 'should not run outer retry after partial action');
      assert.match(out.reply, /part of that.*rate limit/i);
      assert.doesNotMatch(out.reply, /already ran/i, 'spoken reply must stay clean for TTS');
      const turns = getTurns(t.ctx.db, out.id);
      const savedAssistant = turns.find((x) => x.role === 'assistant');
      assert.match(savedAssistant.text, /\[already ran: create_goal\]/);
    } finally {
      resetBrainModelCooldowns();
      t.close();
    }
  });

  it('uses the agent path without a Groq key', async () => {
    const t = context();
    try {
      updateVoiceSettings(t.ctx.workspace, { groqKey: '' });
      t.ctx.voice = { fetchImpl: async () => { throw new Error('Groq must not be called'); } };
      assert.deepEqual(await send(t.ctx, 'hello'), { id: 'agent-session' });
      assert.equal(t.created.length, 1);
    } finally {
      t.close();
    }
  });
});
