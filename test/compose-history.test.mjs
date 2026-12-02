import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { composeKey, newComposer, renderComposer } from '../src/app/compose.mjs';
import { renderChat, runChat } from '../src/app/chat.mjs';
import { createHistoryStore, historyPicker } from '../src/app/history.mjs';
import { stripAnsi } from '../src/app/term/width.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

function k(name, opts = {}) {
  return { name, ctrl: false, meta: false, shift: false, ...opts };
}

describe('composer Ctrl+R history picker', () => {
  it('opens on Ctrl+R, filters, picks into c.input.text, and renders above input with hint', () => {
    const sources = { history: ['fix login bug', 'refactor api routes', 'add dark mode'] };
    let c = newComposer({ text: 'draft' });

    // Hint is always shown
    assert.match(stripAnsi(renderComposer(c, { sources })), /Ctrl\+R history/);

    // Ctrl+R opens history picker
    c = composeKey(c, undefined, k('r', { ctrl: true }), sources).state;
    assert.ok(c.history);
    assert.deepEqual(c.history.entries, sources.history);

    // Render shows history picker above the input
    const frame = stripAnsi(renderComposer(c, { sources }));
    const historyIdx = frame.indexOf('History (3)');
    const inputIdx = frame.indexOf('draft');
    assert.ok(historyIdx >= 0, 'history picker should be rendered');
    assert.ok(inputIdx > historyIdx, 'history picker should appear above the input');

    // Type to filter and pick with Enter
    c = composeKey(c, 'r', k('r'), sources).state;
    c = composeKey(c, 'o', k('o'), sources).state;
    c = composeKey(c, 'u', k('u'), sources).state;
    assert.equal(c.history.query, 'rou');

    const picked = composeKey(c, undefined, k('return'), sources);
    assert.equal(picked.state.history, null);
    assert.equal(picked.state.input.text, 'refactor api routes');
    assert.equal(picked.launch, undefined);
  });

  it('cancels on Esc without overwriting c.input.text', () => {
    const sources = { history: ['first prompt', 'second prompt'] };
    let c = newComposer({ text: 'keep me' });
    c = composeKey(c, undefined, k('r', { ctrl: true }), sources).state;
    assert.ok(c.history);

    c = composeKey(c, undefined, k('down'), sources).state;
    const cancelled = composeKey(c, undefined, k('escape'), sources);
    assert.equal(cancelled.cancel, undefined);
    assert.equal(cancelled.state.history, null);
    assert.equal(cancelled.state.input.text, 'keep me');
  });
});

describe('chat Ctrl+R history picker and store', () => {
  it('renderChat shows history picker above the input when open', () => {
    const frame = stripAnsi(
      renderChat({
        session: { id: 's1', title: 'Test', engine: 'claude', status: 'idle' },
        input: { text: 'current draft', sel: 0 },
        history: historyPicker(['older prompt', 'newer prompt']),
      }),
    );
    const historyIdx = frame.indexOf('History (2)');
    const inputIdx = frame.indexOf('current draft');
    assert.ok(historyIdx >= 0, 'history picker should be rendered in chat');
    assert.ok(inputIdx > historyIdx, 'history picker should appear above the chat input');
  });

  it('runChat pushes non-command submits, recalls via Ctrl+R, and ignores Ctrl+R in approvalMode', async () => {
    const db = createFixture();
    createSession(db, { id: 's1', title: 'Chat', engine: 'claude', status: 'idle' });

    const store = createHistoryStore({ file: null });
    store.push('previous prompt');

    const sent = [];
    const approvals = [{ id: 'a1', sessionId: 's1', tool: 'Bash', summary: 'run ls' }];
    const api = {
      available: () => true,
      sendMessage: async (_id, text) => {
        sent.push(text);
      },
      stopSession: async () => {},
      listApprovals: async () => approvals,
    };

    const stdin = new EventEmitter();
    stdin.isTTY = false;
    const chunks = [];
    const stdout = {
      isTTY: false,
      columns: 80,
      rows: 24,
      write: (s) => chunks.push(String(s)),
    };

    const chatPromise = runChat({
      db,
      id: 's1',
      api,
      stdin,
      stdout,
      refreshMs: 0,
      spinnerMs: 0,
      historyStore: store,
    });

    await new Promise((r) => setTimeout(r, 20));

    // Submit a normal prompt -> pushed to historyStore
    for (const ch of 'hello world') stdin.emit('keypress', ch, k(ch));
    stdin.emit('keypress', '\r', k('return'));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sent, ['hello world']);
    assert.deepEqual(store.list(), ['hello world', 'previous prompt']);

    // Submit a control command -> NOT pushed to historyStore
    for (const ch of '/stop') stdin.emit('keypress', ch, k(ch));
    stdin.emit('keypress', '\r', k('return'));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(store.list(), ['hello world', 'previous prompt']);

    // Enter approval mode -> Ctrl+R should NOT open history picker
    stdin.emit('keypress', undefined, k('a', { ctrl: true }));
    await new Promise((r) => setTimeout(r, 10));
    chunks.length = 0;
    stdin.emit('keypress', undefined, k('r', { ctrl: true }));
    await new Promise((r) => setTimeout(r, 10));
    assert.doesNotMatch(stripAnsi(chunks.join('')), /History \(2\)/);

    // Exit approval mode, then Ctrl+R opens history picker, Down selects 'previous prompt', Enter picks it
    stdin.emit('keypress', undefined, k('escape'));
    await new Promise((r) => setTimeout(r, 10));
    chunks.length = 0;
    stdin.emit('keypress', undefined, k('r', { ctrl: true }));
    await new Promise((r) => setTimeout(r, 10));
    assert.match(stripAnsi(chunks.join('')), /History \(2\)/);

    stdin.emit('keypress', undefined, k('down'));
    stdin.emit('keypress', '\r', k('return'));
    await new Promise((r) => setTimeout(r, 10));

    // Submit the recalled prompt
    stdin.emit('keypress', '\r', k('return'));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sent, ['hello world', 'previous prompt']);

    // Exit chat
    stdin.emit('keypress', undefined, k('escape'));
    await chatPromise;
  });
});
