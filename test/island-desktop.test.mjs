import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { answerIsland } from '../web/server/voice-brain.mjs';
import { openSite, siteRequest } from '../web/server/island-navigation.mjs';
import { compactWindowState } from '../web/server/island-hands.mjs';

function state(window, controls, focused_element = '') {
  return { window: { ...window }, accessibility: {
    controls, focused_element,
    tree: controls.map((c, i) => '[' + i + '] ' + c.role + ' "' + c.name + '"').join('\n'),
  } };
}

function browser({ wrongFocus, wrongValue, wrongPage, ambiguous, unchanged } = {}) {
  const w = { id: 12, app: 'brave', title: 'Relie - Brave' };
  const inputs = [];
  let address = '', submitted = false, reads = 0, clicked = false;
  const run = async (name, args) => {
    if (name === 'win_list_windows') return { windows: [w] };
    assert.equal(args.windowId, 12);
    if (name === 'win_get_window_state') {
      const bar = { role: 'Edit', name: 'Barra de direcciones y de búsqueda', focused: !wrongFocus,
        enabled: true, document: null, value: wrongValue ? 'https://other.test/' : address };
      if (!submitted) return state(w, [bar], wrongFocus ? 'Edit "Chat"' : 'Edit "' + bar.name + '"');
      reads++;
      // A toolbar Home, nested frame Home and a page button with the same
      // accessible name must not be interchangeable.
      const home = { role: 'Link', name: 'Inicio', enabled: true, value: 'https://www.facebook.com/' };
      const page = wrongPage ? 'https://facebook.com.other.test/' : clicked && !unchanged
        ? 'https://www.facebook.com/' : 'https://www.facebook.com/groups/';
      return state(w, [
        { ...home, document: null },
        { role: 'Document', name: 'Facebook', value: page, document: null },
        { role: 'Document', name: 'Other', value: 'https://other.test/', document: 1 },
        { ...home, document: 2 },
        ...(reads >= 3 ? [{ ...home, document: 1 }] : []),
        ...(reads >= 3 && ambiguous ? [{ ...home, document: 1 }] : []),
      ]);
    }
    inputs.push(args.key ?? args.text ?? args.elementIndex);
    if (args.key === 'Control+t') w.title = 'Nueva pestaña - Brave';
    if (name === 'win_type_text') address = args.text;
    if (args.key === 'Return') { submitted = true; w.title = '(3) Facebook - Brave'; }
    if (name === 'win_click') {
      assert.ok(reads >= 3);
      assert.equal(args.elementIndex, 4);
      clicked = true;
    }
    return { ok: true };
  };
  const request = siteRequest('in Facebook, open Facebook and click the home button.');
  return { run: () => openSite(request, run, 'en', async () => {}), inputs };
}

describe('browser navigation and targeted click', () => {
  it('handles the spoken combined command, waits for the page control and checks its result', async () => {
    const b = browser();
    const result = await b.run();
    assert.equal(result.verified, true);
    assert.deepEqual(b.inputs, ['Control+t', 'Control+l', 'https://www.facebook.com/', 'Return', 4]);
  });

  for (const [reason, count] of [['wrongFocus', 2], ['wrongValue', 3], ['wrongPage', 4], ['ambiguous', 4], ['unchanged', 5]]) {
    it('stops without replaying inputs for ' + reason, async () => {
      const b = browser({ [reason]: true });
      assert.equal((await b.run()).verified, false);
      assert.equal(b.inputs.length, count);
    });
  }

  it('uses recent context only to resolve the site of a requested click', () => {
    const next = siteRequest("It's fine, now click the home button.", 'please open Facebook.');
    assert.equal(next.open, false);
    assert.equal(next.home, true);
    assert.equal(next.name, 'Facebook');
    assert.equal(siteRequest('click the home button in Facebook.').open, false);
    assert.equal(siteRequest('Abre YouTube y haz clic en Inicio.').spanish, true);
    for (const prompt of ['Open Facebook and click Home on YouTube', 'Open YouTube and close the tab',
      'Open YouTube and send this', 'Do not open YouTube', 'Click Home']) {
      assert.equal(siteRequest(prompt), null, prompt);
    }
  });

  it('keeps late page control indices without exposing the local records', () => {
    const toolbar = Array.from({ length: 100 }, (_, i) => ({ role: 'Button', name: 'Browser toolbar command ' + i }));
    const full = state({ id: 4 }, [...toolbar, { role: 'Document', name: 'Page' },
      { role: 'Link', name: 'Home', value: 'private value', document: 100 }]);
    const compact = compactWindowState(full);
    assert.match(compact.accessibility.tree, /\[101\] Link "Home"/);
    assert.ok(compact.accessibility.tree.length <= 2400);
    assert.doesNotMatch(JSON.stringify(compact), /private value/);
    assert.equal(full.accessibility.controls.length, 102);
  });
});

function call(name, args) {
  return { id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

async function replay({ calls, fail = false, vision = '', delaySave = false, prompt = 'Click Save in Notepad' }) {
  const sent = [];
  let reads = 0;
  const windowsHost = {
    async request(method, params) {
      const id = params.window?.id;
      if (method === 'get_window_state') reads++;
      const window = { id, title: delaySave && reads >= 3 ? 'Document saved' : 'Document', app: 'notepad.exe' };
      if (method === 'get_window') return window;
      if (method === 'get_window_state') return state(window, [
        { role: 'Button', name: 'Save', enabled: true }, { role: 'Button', name: 'Close', enabled: true },
      ]);
      if (method === 'list_windows') return [{ ...window, id: 5 }];
      if (method === 'capture_screenshot') return { window, data_url: 'data:image/png;base64,iVBORw0KGgo=' };
      sent.push(method);
      return { ok: !fail };
    },
  };
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    const image = Array.isArray(body.messages.at(-1).content);
    const message = image ? { content: vision } : calls.length
      ? { tool_calls: [calls.shift()] } : { content: 'All done.' };
    return Response.json({ choices: [{ message: { role: 'assistant', ...message } }] });
  };
  const out = await answerIsland({ prompt, groqKey: 'fixture', windowsHost, fetchImpl });
  return { ...out, sent };
}

describe('desktop evidence', () => {
  const read = id => call('win_get_window_state', { windowId: id });
  const click = () => call('win_click', { windowId: 5, elementIndex: 0 });
  const see = () => call('win_see_screen', { windowId: 5, question: 'Is it saved?' });
  for (const [name, check] of [
    ['same-window listing', call('win_list_windows', {})], ['different window', read(6)], ['unchanged control', read(5)],
    ['loading screenshot', see()],
  ]) {
    it('rejects ' + name + ' as proof of a click outcome', async () => {
      const out = await replay({ calls: [read(5), click(), check], vision: 'INCOMPLETE: The page is still loading.' });
      assert.deepEqual(out.sent, ['click_element']);
      assert.equal(out.metrics.verified, false);
      assert.doesNotMatch(out.text, /done/i);
    });
  }

  it('accepts an explicit positive visual check for the same target', async () => {
    const out = await replay({ calls: [read(5), click(), see()], vision: 'VERIFIED: Saved status is visible.' });
    assert.equal(out.metrics.verified, true);
  });

  it('rejects stale indices and a failed host action, even after a successful read', async () => {
    const stale = await replay({ calls: [read(6), click(), read(5)] });
    assert.equal(stale.metrics.verified, false);
    assert.deepEqual(stale.sent, []);
    const failure = await replay({ calls: [read(5), click(), read(5)], fail: true });
    assert.equal(failure.metrics.verified, false);
    assert.deepEqual(failure.sent, ['click_element']);
    assert.equal(failure.metrics.tools.find(t => t.name === 'win_click').ok, false);
  });

  it('rereads delayed state without asking the model to repeat a click', async () => {
    const out = await replay({ calls: [read(5), click(), read(5)], delaySave: true });
    assert.deepEqual(out.sent, ['click_element']);
    assert.equal(out.metrics.verified, true);
    assert.equal(out.metrics.verificationNudges, 0);
    assert.equal(out.metrics.tools.filter(t => t.name === 'win_get_window_state').length, 3);
  });

  it('does not click another control, guess coordinates or report a skipped action', async () => {
    for (const calls of [
      [read(5), call('win_click', { windowId: 5, elementIndex: 1 })],
      [call('win_click', { windowId: 5, x: 123, y: 80 })],
      [],
    ]) {
      const out = await replay({ calls });
      assert.deepEqual(out.sent, []);
      assert.equal(out.metrics.verified, false);
    }
  });

  it('does not turn prohibitions or questions into an action on a later round', async () => {
    for (const prompt of ["Don't open YouTube", 'How do I click Save in Notepad?']) {
      const out = await replay({ prompt, calls: [read(5), click()] });
      assert.deepEqual(out.sent, []);
      assert.equal(out.metrics.verificationNudges, 0);
    }
  });

  it('blocks URL typing and Return in a page or chat input', async () => {
    const out = await replay({ prompt: 'Visit example.com and check the title', calls: [
      call('win_type_text', { windowId: 5, text: 'https://example.com/' }),
      call('win_press_key', { windowId: 5, key: 'Return' }),
    ] });
    assert.deepEqual(out.sent, []);
    assert.equal(out.metrics.verified, false);
  });
});
