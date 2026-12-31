import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SCHEMA_SQL, SCHEMA_VERSION } from '../src/infra/db/schema.mjs';
import { addTurn, createSession, getSession, getTurns } from '../src/infra/db/sessions.mjs';
import { updateVoiceSettings, VOICE_ROUTES } from '../web/server/voice.mjs';
import {
  ISLAND_BRAIN_MODEL,
  ISLAND_BRAIN_MODELS,
  ISLAND_BRAIN_URL,
  MAX_TOOL_ROUNDS,
  BRAIN_TIMEOUT_MS,
  answerIsland,
  brainTools,
  isCorrectionPrompt,
  isIncompleteTranscript,
  isReferentialCorrectionPrompt,
  resetBrainModelCooldowns,
} from '../web/server/voice-brain.mjs';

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

// The host reports the current page separately from the focused address bar.
function browserState(window, address, loaded = false, buttons = ['Home']) {
  const controls = [
    { role: 'Edit', name: 'Address and search bar', value: address, enabled: true, focused: !loaded, document: null },
    { role: 'Document', name: window.title, value: loaded ? address : 'chrome://newtab/', document: null },
    ...buttons.map(name => ({ role: 'Button', name, document: 1, enabled: true })),
  ];
  return { window: { ...window }, accessibility: {
    controls, focused_element: loaded ? 'Document' : 'Edit "Address and search bar"',
    tree: controls.map((c, index) => '[' + index + '] ' + c.role + ' "' + c.name + '"').join('\n'),
  } };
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

  it('aborts immediately before tool dispatch and after awaits even when fetch or tools ignore abort', async () => {
    const { dir, db } = setup();
    try {
      // 1. Pre-aborted signal never calls Groq.
      const pre = new AbortController();
      pre.abort();
      let fetchCalls = 0;
      await assert.rejects(
        answerIsland({
          db, api: {}, groqKey: KEY, prompt: 'list goals', signal: pre.signal,
          fetchImpl: async () => { fetchCalls += 1; return chat({ role: 'assistant', content: 'hi' }); },
        }),
        (err) => err.aborted === true && err.name === 'AbortError',
      );
      assert.equal(fetchCalls, 0);

      // 2. Abort during fetch (where fetch ignores abort and still returns a tool call) must NOT dispatch tools.
      const midFetch = new AbortController();
      const created = [];
      const api = { createSession: async (o) => { created.push(o); return { id: 's1' }; } };
      await assert.rejects(
        answerIsland({
          db, api, groqKey: KEY, prompt: 'create a goal', signal: midFetch.signal,
          fetchImpl: async () => {
            midFetch.abort();
            return chat({ role: 'assistant', content: null, tool_calls: [toolCall('create_goal', { title: 'Should not run' })] });
          },
        }),
        (err) => err.aborted === true && err.name === 'AbortError',
      );
      assert.equal(created.length, 0, 'tool must not dispatch after abort');

      // 3. Abort during first tool call (which ignores abort) stops second tool call and next round,
      // while retaining the completed first tool in `acted`.
      const midTool = new AbortController();
      const sent = [];
      const acted = [];
      let roundCalls = 0;
      createSession(db, { id: 'sess-a', title: 'A', engine: 'claude' });
      createSession(db, { id: 'sess-b', title: 'B', engine: 'claude' });
      const apiMulti = {
        sendMessage: async (id, text) => {
          sent.push([id, text]);
          midTool.abort();
          return { ok: true };
        },
      };
      await assert.rejects(
        answerIsland({
          db, api: apiMulti, groqKey: KEY, prompt: 'message both', signal: midTool.signal, acted,
          fetchImpl: async () => {
            roundCalls += 1;
            return chat({
              role: 'assistant',
              content: null,
              tool_calls: [
                toolCall('send_to_session', { id: 'sess-a', prompt: 'first' }, 'tc_1'),
                toolCall('send_to_session', { id: 'sess-b', prompt: 'second' }, 'tc_2'),
              ],
            });
          },
        }),
        (err) => err.aborted === true && err.name === 'AbortError',
      );
      assert.deepEqual(sent, [['sess-a', 'first']], 'second tool call must not dispatch after abort');
      assert.deepEqual(acted, ['send_to_session'], 'completed tool effect must be retained in acted even on abort');
      assert.equal(roundCalls, 1, 'must not start another LLM round after abort');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pauses tool dispatch and nested side effects on waitForSpeech and rechecks abort signal', async () => {
    const { dir, db } = setup();
    try {
      // 1. Speech probe pauses tool dispatch; when probe clears without abort, tool runs normally.
      let releaseProbe;
      let probeActive = new Promise((resolve) => { releaseProbe = resolve; });
      let dispatched = false;
      const api = {
        createSession: async () => {
          dispatched = true;
          return { id: 's-after-probe' };
        },
      };
      const groq1 = fakeGroq([
        { role: 'assistant', content: null, tool_calls: [toolCall('create_goal', { title: 'After Probe' })] },
        { role: 'assistant', content: 'Created.' },
      ]);
      const acted1 = [];
      const pending = answerIsland({
        db, api, groqKey: KEY, prompt: 'create a goal called After Probe',
        fetchImpl: groq1.fetchImpl, acted: acted1,
        waitForSpeech: () => probeActive,
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(dispatched, false, 'tool must pause while waitForSpeech is pending');
      releaseProbe();
      const out1 = await pending;
      assert.equal(out1.text, 'Created.');
      assert.equal(dispatched, true);
      assert.deepEqual(acted1, ['create_goal']);

      // 2. Abort during waitForSpeech (even if waitForSpeech resolves) blocks dispatch and leaves acted empty.
      const abortCtrl = new AbortController();
      let releaseProbe2;
      const probe2 = new Promise((resolve) => { releaseProbe2 = resolve; });
      const created2 = [];
      const acted2 = [];
      const groq2 = fakeGroq([
        { role: 'assistant', content: null, tool_calls: [toolCall('create_goal', { title: 'Never Run' })] },
      ]);
      const pending2 = answerIsland({
        db,
        api: { createSession: async (o) => { created2.push(o); return { id: 's2' }; } },
        groqKey: KEY,
        prompt: 'create a goal called Never Run',
        fetchImpl: groq2.fetchImpl,
        signal: abortCtrl.signal,
        acted: acted2,
        waitForSpeech: () => probe2,
      });
      await new Promise((r) => setTimeout(r, 25));
      abortCtrl.abort();
      releaseProbe2();
      await assert.rejects(pending2, (err) => err.aborted === true && err.name === 'AbortError');
      assert.equal(created2.length, 0);
      assert.deepEqual(acted2, []);

      // 3. waitForSpeech is passed into hands so nested side effects (win_click after get_window) pause and abort cleanly.
      const nestedCtrl = new AbortController();
      let nestedGate = Promise.resolve();
      let releaseNestedGate;
      const hostCalls = [];
      const acted3 = [];
      const windowsHost = {
        async request(method, params) {
          hostCalls.push(method);
          if (method === 'get_window') {
            nestedGate = new Promise((resolve) => { releaseNestedGate = resolve; });
            return { id: params.window.id, app: 'notepad.exe', title: 'Notes', minimized: false, bounds: { x: 0, y: 0, width: 1000, height: 800 } };
          }
          return { ok: true };
        },
      };
      const groq3 = fakeGroq([
        {
          role: 'assistant',
          content: null,
          tool_calls: [toolCall('win_click', {
            windowId: 10, x: 100, y: 100,
            screenshotWidth: 500, screenshotHeight: 400, frameWidth: 1000, frameHeight: 800,
          })],
        },
      ]);
      const pending3 = answerIsland({
        db, api: {}, groqKey: KEY, prompt: 'click the button in Notepad',
        fetchImpl: groq3.fetchImpl,
        signal: nestedCtrl.signal,
        windowsHost,
        acted: acted3,
        waitForSpeech: () => nestedGate,
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.deepEqual(hostCalls, ['get_window'], 'nested click must pause on waitForSpeech after get_window');
      nestedCtrl.abort();
      releaseNestedGate();
      await assert.rejects(pending3, (err) => err.aborted === true && err.name === 'AbortError');
      assert.deepEqual(hostCalls, ['get_window'], 'click must not dispatch after abort during nested waitForSpeech');
      assert.deepEqual(acted3, []);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('avoids stale history replay on corrections, incomplete transcripts, and failed turns', async () => {
    const { dir, db } = setup();
    try {
      // Classifier checks
      assert.equal(isCorrectionPrompt('no, wait, take a screenshot of Chrome'), true);
      assert.equal(isCorrectionPrompt('actually, list my goals'), true);
      assert.equal(isCorrectionPrompt('olvida eso, abre la calculadora'), true);
      assert.equal(isCorrectionPrompt('no, the other one'), true);
      assert.equal(isCorrectionPrompt('and now?'), false);

      assert.equal(isReferentialCorrectionPrompt('no, the other one'), true);
      assert.equal(isReferentialCorrectionPrompt('no, not that one'), true);
      assert.equal(isReferentialCorrectionPrompt('actually, the second one'), true);
      assert.equal(isReferentialCorrectionPrompt('no, el otro'), true);
      assert.equal(isReferentialCorrectionPrompt('no, wait, take a screenshot of Chrome'), false);
      assert.equal(isReferentialCorrectionPrompt('actually, list my goals'), false);

      // Valid unpunctuated spoken prompts must NOT be rejected as incomplete
      for (const complete of [
        'close that',
        'turn autopilot on',
        'what are you working on',
        'open that',
        'switch it on',
        'who are you talking to',
        'Hey Relie, close that',
        'Hey Relie, turn autopilot on',
        'Hey Relie, what are you working on',
        'and now?',
        'list my goals',
        'no, the other one',
      ]) {
        assert.equal(isIncompleteTranscript(complete), false, `should accept complete prompt: ${complete}`);
      }

      // Genuinely incomplete fragments and wake-only utterances MUST be guarded
      for (const incompletePrompt of [
        'open the...',
        'open the',
        'can you',
        'um',
        'abre la',
        'send a message to',
        'create a goal for',
        'tell me about',
        'focus on',
        'Relie',
        'Hey Relie',
        'hey, relie!',
        'Oye Relie',
        'Hey Riley',
        'Hey Relie, open the',
        'Hey Relie, um',
      ]) {
        assert.equal(isIncompleteTranscript(incompletePrompt), true, `should reject incomplete/wake-only: ${incompletePrompt}`);
      }

      const staleHistory = [
        { role: 'user', content: 'create a goal called Old Task' },
        { role: 'assistant', content: 'Created Old Task.' },
      ];

      // 1. Non-referential correction drops stale history and routes tools to the new intent only.
      const groqCorr = fakeGroq([{ role: 'assistant', content: 'Checking Chrome.' }]);
      await answerIsland({
        db, api: {}, groqKey: KEY, history: staleHistory,
        prompt: 'no, wait, take a screenshot of Chrome',
        fetchImpl: groqCorr.fetchImpl,
      });
      assert.deepEqual(
        groqCorr.requests[0].messages.slice(1).map((m) => [m.role, m.content]),
        [['user', 'no, wait, take a screenshot of Chrome']],
      );
      assert.ok(groqCorr.requests[0].tools.every((t) => t.function.name.startsWith('win_')));

      // Quoted background retains its original roles and cannot become a system instruction.
      const refHistory = [
        { role: 'user', content: 'create a goal called Old Task and focus Goal A' },
        { role: 'assistant', content: 'Created Old Task and focused Goal A. You also have Goal B.' },
      ];
      const groqRef = fakeGroq([{ role: 'assistant', content: 'Focusing Goal B.' }]);
      await answerIsland({
        db, api: {}, groqKey: KEY, history: refHistory,
        prompt: 'no, the other one',
        fetchImpl: groqRef.fetchImpl,
      });
      const refMsgs = groqRef.requests[0].messages;
      assert.deepEqual(
        refMsgs.filter((m) => m.role === 'user').map((m) => m.content),
        ['Superseded context: ' + JSON.stringify(refHistory[0].content), 'no, the other one'],
        'must not include stale prior user turns as live conversation messages',
      );
      const refSystem = refMsgs.find((m) => m.role === 'system' && /referential correction/i.test(m.content));
      assert.ok(refSystem, 'must include referential correction background note');
      assert.match(refMsgs.find((m) => m.role === 'assistant').content, /Goal B/);
      for (const m of refMsgs.filter((m) => m.role === 'system')) {
        assert.doesNotMatch(m.content, /Old Task|Goal B/);
      }
      assert.match(refSystem.content, /NEVER replay/i);
      assert.ok(Array.isArray(groqRef.requests[0].tools) && groqRef.requests[0].tools.length > 0);

      // 1c. Unpunctuated valid prompts keep tools enabled in answerIsland; wake-only drops history and tools.
      for (const validSpoken of ['close that', 'turn autopilot on', 'what are you working on']) {
        const groqValid = fakeGroq([{ role: 'assistant', content: 'On it.' }]);
        await answerIsland({ db, api: {}, groqKey: KEY, prompt: validSpoken, fetchImpl: groqValid.fetchImpl });
        assert.ok(Array.isArray(groqValid.requests[0].tools) && groqValid.requests[0].tools.length > 0, `tools should stay enabled for: ${validSpoken}`);
      }
      const groqWake = fakeGroq([{ role: 'assistant', content: 'Yes? How can I help?' }]);
      await answerIsland({ db, api: {}, groqKey: KEY, history: staleHistory, prompt: 'Hey Relie', fetchImpl: groqWake.fetchImpl });
      assert.equal(groqWake.requests[0].tools, undefined, 'wake-only must omit tools');
      assert.deepEqual(groqWake.requests[0].messages.slice(1).map((m) => [m.role, m.content]), [['user', 'Hey Relie']]);

      // 2. Incomplete transcript drops stale history, omits tools, and never dispatches tools even if model emits one.
      const created = [];
      const groqInc = fakeGroq([
        { role: 'assistant', content: 'Could you finish that?', tool_calls: [toolCall('create_goal', { title: 'Old Task' })] },
      ]);
      const out = await answerIsland({
        db,
        api: { createSession: async (o) => { created.push(o); return { id: 's1' }; } },
        groqKey: KEY,
        history: staleHistory,
        prompt: 'open the...',
        fetchImpl: groqInc.fetchImpl,
      });
      assert.equal(out.text, 'Could you finish that?');
      assert.deepEqual(
        groqInc.requests[0].messages.slice(1).map((m) => [m.role, m.content]),
        [['user', 'open the...']],
      );
      assert.equal(groqInc.requests[0].tools, undefined);
      assert.equal(created.length, 0);

      // 3. Stale failed-brain error exchange is pruned when user moves on, but kept if user asks to try again.
      const failedHistory = [
        { role: 'user', content: 'open the composer' },
        { role: 'assistant', content: 'Sorry, I had trouble reaching my brain just now. Try saying that again.' },
      ];
      const groqNew = fakeGroq([{ role: 'assistant', content: 'All good.' }]);
      await answerIsland({ db, api: {}, groqKey: KEY, history: failedHistory, prompt: "what's up", fetchImpl: groqNew.fetchImpl });
      assert.deepEqual(groqNew.requests[0].messages.slice(1).map((m) => [m.role, m.content]), [['user', "what's up"]]);

      const groqRetry = fakeGroq([{ role: 'assistant', content: 'Opening it.' }]);
      await answerIsland({ db, api: {}, groqKey: KEY, history: failedHistory, prompt: 'try again', fetchImpl: groqRetry.fetchImpl });
      assert.equal(groqRetry.requests[0].messages.slice(1).length, 3);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves headroom for the 40-second Island HTTP deadline', () => {
    assert.ok(BRAIN_TIMEOUT_MS <= 30_000);
  });

  for (const [prompt, title] of [
    ['Open GitHub in Edge', 'GitHub · Build software and 3 more pages - Personal - Microsoft Edge'],
    ['Abre Gmail en Edge', 'Inbox (2) - test@example.com - Gmail y 2 páginas más - Personal - Microsoft Edge'],
    ['Open YouTube in Edge', '(3) YouTube and 1 more page - Personal - Microsoft Edge'],
  ]) {
    it('recognizes multi-tab titles for ' + prompt, async () => {
      const { dir, db } = setup();
      let address = '';
      const edge = { id: 7, app: 'msedge.exe', title: 'Relie - Personal - Microsoft Edge' };
      const windowsHost = {
        async request(method, params) {
          if (method === 'list_windows') return [edge];
          if (method === 'get_window') return edge;
          if (method === 'type_text') address = params.text;
          if (method === 'get_window_state') return browserState(edge, address, edge.title === title);
          if (params.key === 'Control+t') edge.title = 'New tab and 3 more pages - Personal - Microsoft Edge';
          if (params.key === 'Return') edge.title = title;
          return { ok: true };
        },
      };
      try {
        const out = await answerIsland({ db, api: {}, groqKey: KEY, prompt, windowsHost, fetchImpl: fakeGroq([]).fetchImpl });
        assert.equal(out.metrics.verified, true);
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it('keeps project and research tools available when a site or filename is mentioned', () => {
    for (const prompt of ['Check approvals for the GitHub PR', 'Pin the GitHub project',
      'Research what Google announced this week', 'Have Claude fix the edge case in voice-brain.mjs',
      'Review voice-brain.mjs', 'Open my GitHub project']) {
      assert.ok(brainTools(prompt).some(t => t.function.name === 'launch_session'), prompt);
    }
    const waiting = [{ summary: 'close the session' }];
    assert.ok(brainTools('Yes, then open YouTube', waiting).some(t => t.function.name === 'close_session'));
    for (const prompt of ['Open YouTube', 'Hey Riley, up on YouTube.', 'Busca vídeos en YouTube', 'Visit example.com']) {
      assert.ok(brainTools(prompt, waiting).every(t => t.function.name.startsWith('win_')), prompt);
    }
  });

  it('blocks misrouted browser calls even if the model ignores its tool list', async () => {
    const ui = [], acted = [];
    const groq = fakeGroq([
      { role: 'assistant', content: null, tool_calls: ['ui_type', 'ui_open_composer', 'send_to_session'].map(name =>
        ({ id: name, type: 'function', function: { name, arguments: JSON.stringify({ text: 'https://www.youtube.com', submit: true, kind: 'chat' }) } })) },
      { role: 'assistant', content: 'Unable to navigate.' },
    ]);
    const out = await answerIsland({ api: {}, groqKey: KEY, prompt: 'Hey Relie, search YouTube for jazz',
      history: [{ role: 'user', content: 'Open my session' }], ui: { send: action => ui.push(action) }, acted, fetchImpl: groq.fetchImpl });
    assert.ok(groq.requests[0].tools.every(t => t.function.name.startsWith('win_')));
    assert.deepEqual(ui, []);
    assert.deepEqual(acted, []);
    assert.equal(out.metrics.tools.filter(t => !t.ok).length, 3);
    assert.equal(out.metrics.verified, false);
  });

  it('requires a send instruction even when the chat tool is available', async () => {
    for (const [prompt, allowed] of [
      ['Read the last session message', false], ['Open my session and read the message', false],
      ['Send hello to the open chat', true], ['Hey Riley, send hello to the chat', true],
      ['Open my last session and tell it to run the tests', true], ['Ask the session to run tests', true],
    ]) {
      const ui = [];
      const groq = fakeGroq([
        { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function',
          function: { name: 'ui_type', arguments: '{"text":"hello","submit":true}' } }] },
        { role: 'assistant', content: 'Sent.' },
      ]);
      const out = await answerIsland({ api: {}, groqKey: KEY, prompt, ui: { send: action => ui.push(action) }, fetchImpl: groq.fetchImpl });
      assert.equal(ui.length, allowed ? 1 : 0);
      assert.equal(out.metrics.verified, allowed);
    }
  });

  it('clarifies the misheard follow-up without touching a window or chat', async () => {
    const out = await answerIsland({ api: {}, groqKey: KEY, prompt: 'Open yourself, open you too.', fetchImpl: fakeGroq([]).fetchImpl });
    assert.match(out.text, /YouTube/);
    assert.deepEqual(out.metrics.tools, []);
  });

  it('skips Chrome profile selection and verifies Brave after Return', async () => {
    const { dir, db } = setup();
    const picker = { id: 1, app: 'chrome.exe', title: "Who's using Chrome? - Google Chrome" };
    const brave = { id: 2, app: 'brave.exe', title: 'Relie - Brave' };
    const inputs = [];
    const windowsHost = {
      async request(method, params) {
        if (method === 'list_windows') return [picker, brave];
        assert.equal(params.window.id, 2);
        if (method === 'get_window') return brave;
        if (method === 'get_window_state') return browserState(brave, inputs.find(s => s.startsWith('https:')) ?? '', brave.title.startsWith('YouTube'));
        inputs.push(params.key ?? params.text);
        if (params.key === 'Control+t') brave.title = 'New Tab - Brave';
        if (params.key === 'Return') brave.title = 'YouTube - Brave';
        return { ok: true };
      },
    };
    try {
      const ask = prompt => answerIsland({ db, api: {}, groqKey: KEY, prompt, windowsHost, fetchImpl: fakeGroq([]).fetchImpl });
      const blocked = await ask('Open YouTube in Chrome');
      assert.equal(blocked.metrics.verified, false);
      assert.match(blocked.text, /profile/);
      assert.match((await ask('Hey Reli, open YouTube in Chrome')).text, /profile/);
      assert.deepEqual(inputs, []);
      const out = await ask('Hey Relie, up on YouTube.');
      assert.deepEqual(inputs, ['Control+t', 'Control+l', 'https://www.youtube.com/', 'Return']);
      assert.equal(out.metrics.verified, true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects success when Return leaves a new tab and another window shows YouTube', async () => {
    const { dir, db } = setup();
    let address = '';
    const tab = { id: 50, app: 'chrome.exe', title: 'New Tab - Google Chrome' };
    const windowsHost = {
      async request(method, params) {
        if (method === 'type_text') address = params.text;
        if (method === 'get_window_state') return browserState(tab, address);
        if (method === 'list_windows') return [tab, { ...tab, id: 51, title: 'YouTube - Google Chrome' }];
        if (method === 'get_window') return tab;
        return { ok: true };
      },
    };
    const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
    const groq = fakeGroq([
      { role: 'assistant', content: null, tool_calls: [
        call('a', 'win_press_key', { windowId: 50, key: 'Control+t' }),
        call('b', 'win_type_text', { windowId: 50, text: 'https://www.youtube.com/' }),
        call('c', 'win_press_key', { windowId: 50, key: 'Return' }),
        call('d', 'win_list_windows', {}),
      ] },
      ...Array(3).fill({ role: 'assistant', content: 'YouTube is open.' }),
    ]);
    try {
      const out = await answerIsland({ db, api: {}, groqKey: KEY, prompt: 'Open YouTube and check the title',
        windowsHost, fetchImpl: groq.fetchImpl });
      assert.equal(out.metrics.verified, false);
      assert.match(out.text, /couldn’t verify navigation/);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces post-action verification for desktop commands and allows recovery of incomplete steps', async () => {
    const { dir, db } = setup();
    let tabOpened = false, address = '';
    const windowsHost = {
      async request(method, params) {
        if (method === 'list_windows') {
          return [{
            id: 50,
            app: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            title: tabOpened ? 'YouTube - Google Chrome' : 'Relie - Google Chrome',
          }];
        }
        if (method === 'get_window') {
          return {
            id: 50,
            app: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            title: tabOpened ? 'YouTube - Google Chrome' : 'Relie - Google Chrome',
          };
        }
        if (method === 'type_text') address = params.text;
        if (method === 'get_window_state') {
          return browserState({ id: 50, app: 'chrome.exe', title: tabOpened ? 'YouTube - Google Chrome' : 'New Tab - Google Chrome' },
            tabOpened ? 'https://www.youtube.com/' : address, tabOpened);
        }
        if (method === 'press_key' && params?.key === 'Return') {
          tabOpened = true;
        }
        return { ok: true };
      },
    };
    const groq = fakeGroq([
      { role: 'assistant', content: null, tool_calls: [
        { id: 'c0', type: 'function', function: { name: 'win_press_key', arguments: '{"windowId":50,"key":"Control+t"}' } },
        { id: 'c1', type: 'function', function: { name: 'win_type_text', arguments: '{"windowId":50,"text":"youtube.com"}' } },
        { id: 'c2', type: 'function', function: { name: 'win_list_windows', arguments: '{}' } },
      ] },
      { role: 'assistant', content: 'YouTube is open in Chrome.' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c3', type: 'function', function: { name: 'win_press_key', arguments: '{"windowId":50,"key":"Return"}' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c4', type: 'function', function: { name: 'win_get_window_state', arguments: '{"windowId":50}' } }] },
      { role: 'assistant', content: 'YouTube is now open in a new Chrome tab.' },
    ]);
    try {
      const out = await answerIsland({
        db,
        api: {},
        groqKey: KEY,
        prompt: 'Open YouTube in Chrome and check the tab title',
        fetchImpl: groq.fetchImpl,
        windowsHost,
      });
      assert.equal(out.text, 'YouTube is now open in a new Chrome tab.');
      assert.equal(out.metrics.verified, true);
      assert.equal(out.metrics.verificationNudges, 1);
      assert.ok(
        groq.requests[2].messages.some((m) => m.role === 'system' && /Verification required before replying/i.test(m.content)),
        'expected verification gate system nudge after unverified host mutation',
      );
      assert.equal(tabOpened, true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips verification gate when a desktop tool asks for confirmation or is already verified', async () => {
    const { dir, db } = setup();
    const windowsHost = {
      async request(method) {
        if (method === 'get_window') {
          return { id: 88, app: 'C:\\Windows\\System32\\cmd.exe', title: 'Command Prompt' };
        }
        return { ok: true };
      },
    };
    const groqConfirm = fakeGroq([
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'win_type_text', arguments: '{"windowId":88,"text":"dir"}' } }] },
      { role: 'assistant', content: 'Should I type into Command Prompt?' },
    ]);
    const groqVerified = fakeGroq([
      { role: 'assistant', content: null, tool_calls: [{ id: 'v1', type: 'function', function: { name: 'win_window_action', arguments: '{"windowId":50,"action":"activate"}' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'v2', type: 'function', function: { name: 'win_list_windows', arguments: '{}' } }] },
      { role: 'assistant', content: 'Chrome is focused.' },
    ]);
    try {
      const confirmOut = await answerIsland({
        db,
        api: {},
        groqKey: KEY,
        prompt: 'Type dir in Command Prompt',
        fetchImpl: groqConfirm.fetchImpl,
        windowsHost,
        confirmations: { begin() {}, propose() {}, take: () => false, list: () => [], clear() {} },
      });
      assert.equal(confirmOut.text, 'Should I type into Command Prompt?');
      assert.equal(confirmOut.metrics.verificationNudges, 0);

      const verifiedOut = await answerIsland({
        db,
        api: {},
        groqKey: KEY,
        prompt: 'Focus Chrome',
        fetchImpl: groqVerified.fetchImpl,
        windowsHost: { async request() { return [{ id: 50, app: 'chrome.exe', title: 'Chrome' }]; } },
      });
      assert.equal(verifiedOut.text, 'Chrome is focused.');
      assert.equal(verifiedOut.metrics.verified, true);
      assert.equal(verifiedOut.metrics.verificationNudges, 0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers gracefully when Groq returns 400 tool_use_failed on the final tool_choice=none round', async () => {
    const { dir, db } = setup();
    let calls = 0;
    const seenBodies = [];
    const acted = [];
    const fetchImpl = async (_url, init) => {
      calls += 1;
      seenBodies.push(JSON.parse(init.body));
      if (calls <= MAX_TOOL_ROUNDS) {
        return Response.json({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: `t${calls}`, type: 'function', function: { name: 'win_window_action', arguments: '{"windowId":50,"action":"activate"}' } }],
            },
          }],
        });
      }
      return new Response(
        JSON.stringify({ error: { message: 'Tool choice is none, but model called a tool', code: 'tool_use_failed' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    };
    try {
      const out = await answerIsland({
        db,
        api: {},
        groqKey: KEY,
        prompt: 'Activate Chrome',
        fetchImpl,
        acted,
        windowsHost: { async request() { return { ok: true }; } },
      });
      assert.match(out.text, /step limit|verify/i);
      assert.equal(out.metrics.verified, false);
      assert.ok(acted.length > 0);
      assert.ok(
        seenBodies[MAX_TOOL_ROUNDS].messages.some((m) => m.role === 'system' && /Tool call limit reached/i.test(m.content)),
        'expected tool-limit system message before final round',
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('qualifies unverified replies when nudges are ignored, rejects win_list_apps as verification, and skips wasted round-11 nudges', async () => {
    const { dir, db } = setup();
    const windowsHost = {
      async request(method) {
        if (method === 'list_apps') return [{ displayName: 'Chrome', isRunning: true }];
        return { ok: true };
      },
    };
    // 1. Model ignores both nudges after win_window_action + win_list_apps (win_list_apps must NOT count as verification).
    const groqIgnored = fakeGroq([
      { role: 'assistant', content: null, tool_calls: [{ id: 'a1', type: 'function', function: { name: 'win_window_action', arguments: '{"windowId":50,"action":"activate"}' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'a2', type: 'function', function: { name: 'win_list_apps', arguments: '{}' } }] },
      { role: 'assistant', content: 'Done.' },
      { role: 'assistant', content: 'Done.' },
      { role: 'assistant', content: 'Done.' },
    ]);
    // 2. Final reply at round MAX_TOOL_ROUNDS - 1 must NOT waste an extra nudge into a tool-less final round.
    let roundCalls = 0;
    const groqLate = fakeGroq(() => {
      roundCalls += 1;
      if (roundCalls < MAX_TOOL_ROUNDS) {
        return {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: `l${roundCalls}`, type: 'function', function: { name: 'win_window_action', arguments: '{"windowId":50,"action":"activate"}' } }],
        };
      }
      return { role: 'assistant', content: 'Done.' };
    });
    // 3. Cut-off (incomplete) transcripts still throw on 400 tool_use_failed instead of masking as a normal reply.
    const fetchIncomplete400 = async () => new Response(
      JSON.stringify({ error: { message: 'Tool choice is none, but model called a tool', code: 'tool_use_failed' } }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    );
    try {
      const ignoredOut = await answerIsland({
        db,
        api: {},
        groqKey: KEY,
        prompt: 'Focus Chrome',
        fetchImpl: groqIgnored.fetchImpl,
        windowsHost,
      });
      assert.equal(ignoredOut.metrics.verified, false);
      assert.equal(ignoredOut.metrics.verificationNudges, 2);
      assert.match(ignoredOut.text, /couldn't confirm that finished/i);

      const lateOut = await answerIsland({
        db,
        api: {},
        groqKey: KEY,
        prompt: 'Focus Chrome',
        fetchImpl: groqLate.fetchImpl,
        windowsHost,
      });
      assert.equal(groqLate.requests.length, MAX_TOOL_ROUNDS);
      assert.equal(lateOut.metrics.verificationNudges, 0);
      assert.equal(lateOut.metrics.verified, false);
      assert.match(lateOut.text, /couldn't confirm that finished/i);

      await assert.rejects(
        () => answerIsland({ db, api: {}, groqKey: KEY, prompt: 'open the...', fetchImpl: fetchIncomplete400 }),
        /HTTP 400/,
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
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
      assert.deepEqual(await send(t.ctx, 'hello'), { id: 'agent-session', pollReply: true });
      assert.equal(t.created.length, 1);
    } finally {
      t.close();
    }
  });
});
