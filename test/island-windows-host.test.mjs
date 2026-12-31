import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { SCHEMA_SQL, SCHEMA_VERSION } from '../src/infra/db/schema.mjs';
import {
  createWindowsHostClient,
  decodeFrame,
  encodeFrame,
  hostDescriptorPath,
} from '../web/server/windows-host.mjs';
import {
  createConfirmations,
  isClosingChord,
  isTerminalApp,
  islandTools,
  runIslandTool,
} from '../web/server/island-hands.mjs';
import { ISLAND_BRAIN_URL, answerIsland } from '../web/server/voice-brain.mjs';
import { getVoiceSettings, updateVoiceSettings, VOICE_ROUTES } from '../web/server/voice.mjs';
import { recordVoiceMetric } from '../web/server/voice-metrics.mjs';

function makePipePath() {
  const id = `relie-test-pipe-${process.pid}-${randomUUID().slice(0, 8)}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${id}` : join(tmpdir(), `${id}.sock`);
}

function startMockPipeServer(pipePath, handler) {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      let rx = Buffer.alloc(0);
      socket.on('data', async (chunk) => {
        rx = Buffer.concat([rx, chunk]);
        while (true) {
          const decoded = decodeFrame(rx);
          if (!decoded) break;
          rx = decoded.rest;
          const reply = await handler(decoded.message);
          if (reply !== undefined) {
            socket.write(encodeFrame(reply));
          }
        }
      });
    });
    server.once('error', reject);
    server.listen(pipePath, () => resolve(server));
  });
}

describe('Windows host named-pipe transport', () => {
  it('encodes and decodes 4-byte LE length-prefixed frames across partial chunks', () => {
    const msg = { jsonrpc: '2.0', id: 42, method: 'list_windows', params: {} };
    const frame = encodeFrame(msg);
    assert.equal(frame.readUInt32LE(0), frame.length - 4);
    assert.equal(decodeFrame(frame.subarray(0, 3)), null);
    assert.equal(decodeFrame(frame.subarray(0, frame.length - 1)), null);
    const decoded = decodeFrame(frame);
    assert.deepEqual(decoded.message, msg);
    assert.equal(decoded.rest.length, 0);
    assert.throws(() => decodeFrame(Buffer.from([0, 0, 0, 0])), /Invalid Windows host frame length/);
  });

  it('round-trips JSON-RPC over a named pipe and enforces token auth', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-winhost-'));
    const pipe = makePipePath();
    const token = 'test-secret-token-abc';
    const seen = [];
    const server = await startMockPipeServer(pipe, (req) => {
      seen.push(req);
      if (req.token !== token) {
        return { jsonrpc: '2.0', id: req.id, error: { code: -32001, message: 'unauthorized' } };
      }
      if (req.method === 'list_windows') {
        return {
          jsonrpc: '2.0',
          id: req.id,
          result: [{ id: 101, app: 'C:\\Windows\\notepad.exe', title: 'Notes - Notepad', minimized: false, maximized: false, bounds: { x: 0, y: 0, width: 800, height: 600 } }],
        };
      }
      return { jsonrpc: '2.0', id: req.id, result: { ok: true } };
    });

    try {
      mkdirSync(join(dir, '.relie-core'), { recursive: true });
      writeFileSync(hostDescriptorPath(dir), JSON.stringify({ pid: process.pid, pipe, token }));

      const client = createWindowsHostClient({ workspace: dir, timeoutMs: 3000 });
      const wins = await client.request('list_windows');
      assert.equal(wins.length, 1);
      assert.equal(wins[0].id, 101);
      assert.equal(seen[0].token, token);

      writeFileSync(hostDescriptorPath(dir), JSON.stringify({ pid: process.pid, pipe, token: 'bad' }));
      await assert.rejects(() => client.request('list_windows'), /unauthorized/);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a clear error when island-host.json is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-winhost-empty-'));
    try {
      const client = createWindowsHostClient({ workspace: dir, timeoutMs: 1000 });
      await assert.rejects(() => client.request('list_windows'), /not running/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Island Windows host tools', () => {
  it('registers all Skydive-modeled win_* tools and gates window close behind confirmation', async () => {
    const tools = Object.fromEntries(islandTools().map((t) => [t.function.name, t.function]));
    for (const name of [
      'win_list_windows',
      'win_list_apps',
      'win_launch_app',
      'win_window_action',
      'win_get_window_state',
      'win_click',
      'win_set_value',
      'win_perform_action',
      'win_type_text',
      'win_press_key',
      'win_scroll',
      'win_drag',
      'win_paste',
    ]) {
      assert.ok(tools[name], `missing tool ${name}`);
    }
    assert.ok(tools.win_window_action.parameters.properties.confirmed);
    assert.equal(tools.win_list_windows.parameters.properties.confirmed, undefined);

    const calls = [];
    const windowsHost = {
      async request(method, params) {
        calls.push([method, params]);
        return { ok: true };
      },
    };
    const confirmations = createConfirmations();

    // Activate runs immediately without confirmation.
    const act = await runIslandTool(
      'win_window_action',
      { windowId: 55, action: 'activate' },
      { windowsHost, confirmations, turn: 't1', acted: [] },
    );
    assert.deepEqual(act, { ok: true });
    assert.deepEqual(calls.pop(), ['activate_window', { window: { id: 55 } }]);

    // Close requires confirmation in a subsequent turn and names the window title & app.
    const metaHost = {
      async request(method, params) {
        if (method === 'get_window') {
          return { id: params.window.id, app: 'C:\\Windows\\notepad.exe', title: 'Notes - Notepad' };
        }
        calls.push([method, params]);
        return { ok: true };
      },
    };
    const first = await runIslandTool(
      'win_window_action',
      { windowId: 55, action: 'close' },
      { windowsHost: metaHost, confirmations, turn: 't1', acted: [] },
    );
    assert.equal(first.needsConfirmation, true);
    assert.match(first.ask, /Notes - Notepad/);
    assert.match(first.ask, /notepad/);
    assert.equal(calls.length, 0);

    const confirmed = await runIslandTool(
      'win_window_action',
      { windowId: 55, action: 'close', confirmed: true },
      { windowsHost: metaHost, confirmations, turn: 't2', acted: [] },
    );
    assert.deepEqual(confirmed, { ok: true });
    assert.deepEqual(calls.pop(), ['window_action', { window: { id: 55 }, action: 'close' }]);
  });

  it('gates Win-key chords, closing chords, terminal/IDE/Explorer/unknown windows across input tools', async () => {
    assert.equal(isClosingChord('Alt+F4'), true);
    assert.equal(isClosingChord('Control_L+w'), true);
    assert.equal(isClosingChord('Ctrl+F4'), true);
    assert.equal(isClosingChord('Win+r'), true);
    assert.equal(isClosingChord('Meta_L+l'), true);
    assert.equal(isClosingChord('Command+l'), true);
    assert.equal(isClosingChord('Ctrl+s'), false);
    assert.equal(isTerminalApp('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'), true);
    assert.equal(isTerminalApp('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell_ise.exe'), true);
    assert.equal(isTerminalApp('C:\\Program Files\\WindowsApps\\WindowsTerminal.exe'), true);
    assert.equal(isTerminalApp('C:\\Windows\\explorer.exe'), true);
    assert.equal(isTerminalApp('C:\\Windows\\System32\\taskmgr.exe'), true);
    assert.equal(isTerminalApp('C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe'), true);
    assert.equal(isTerminalApp('C:\\Python312\\pythonw.exe'), true);
    assert.equal(isTerminalApp('C:\\Python312\\python3.12.exe'), true);
    assert.equal(isTerminalApp('C:\\Program Files\\nodejs\\node.exe'), true);
    assert.equal(isTerminalApp('C:\\Program Files\\Git\\git-cmd.exe'), true);
    assert.equal(isTerminalApp('C:\\Windows\\notepad.exe'), false);

    const calls = [];
    const windowsHost = {
      async request(method, params) {
        if (method === 'get_window') {
          if (params.window.id === 99) return { id: 99, app: 'C:\\Windows\\System32\\cmd.exe', title: 'Command Prompt' };
          if (params.window.id === 98) return { id: 98, app: 'C:\\Windows\\explorer.exe', title: 'Run' };
          if (params.window.id === 404) throw new Error('window not found');
          return { id: params.window.id, app: 'C:\\Windows\\notepad.exe', title: 'Notes - Notepad' };
        }
        calls.push([method, params]);
        return { ok: true };
      },
    };
    const confirmations = createConfirmations();

    // Win+R and Alt+F4 in Notepad both require confirmation.
    assert.equal(
      (await runIslandTool('win_press_key', { windowId: 12, key: 'Alt+F4' }, { windowsHost, confirmations, turn: 't1', acted: [] })).needsConfirmation,
      true,
    );
    assert.equal(
      (await runIslandTool('win_press_key', { windowId: 12, key: 'Win+R' }, { windowsHost, confirmations, turn: 't1', acted: [] })).needsConfirmation,
      true,
    );
    assert.equal(calls.length, 0);

    // Typing, clicking, and pasting in cmd.exe, explorer.exe (Run), and unknown windows all require confirmation.
    const termType = await runIslandTool('win_type_text', { windowId: 99, text: 'dir' }, { windowsHost, confirmations, turn: 't1', acted: [] });
    assert.equal(termType.needsConfirmation, true);
    assert.match(termType.ask, /Command Prompt/);

    assert.equal(
      (await runIslandTool('win_click', { windowId: 99, x: 10, y: 10, mouseButton: 'right' }, { windowsHost, confirmations, turn: 't1', acted: [] })).needsConfirmation,
      true,
    );
    assert.equal(
      (await runIslandTool('win_type_text', { windowId: 98, text: 'cmd' }, { windowsHost, confirmations, turn: 't1', acted: [] })).needsConfirmation,
      true,
    );
    assert.equal(
      (await runIslandTool('win_type_text', { windowId: 404, text: 'hi' }, { windowsHost, confirmations, turn: 't1', acted: [] })).needsConfirmation,
      true,
    );
    assert.equal(
      (await runIslandTool('win_paste', { windowId: 99, text: 'whoami' }, { windowsHost, confirmations, turn: 't1', acted: [] })).needsConfirmation,
      true,
    );

    // Safe Notepad typing runs without confirmation.
    const notepadType = await runIslandTool(
      'win_type_text',
      { windowId: 12, text: 'hello' },
      { windowsHost, confirmations, turn: 't1', acted: [] },
    );
    assert.deepEqual(notepadType, { ok: true });
    assert.deepEqual(calls.pop(), ['type_text', { window: { id: 12 }, text: 'hello' }]);
  });

  it('routes win_click by elementIndex vs coordinates and forwards other Windows ops', async () => {
    const calls = [];
    const windowsHost = {
      async request(method, params) {
        if (method === 'get_window') {
          return { id: params.window.id, app: 'C:\\Windows\\notepad.exe', title: 'Notes - Notepad' };
        }
        calls.push([method, params]);
        return { ok: true };
      },
    };
    const ctx = { windowsHost, confirmations: createConfirmations(), turn: 't1', acted: [] };

    await runIslandTool('win_click', { windowId: 10, elementIndex: 3 }, ctx);
    assert.deepEqual(calls.pop(), ['click_element', { window: { id: 10 }, element_index: 3, mouse_button: 'left', click_count: 1 }]);

    await runIslandTool('win_click', { windowId: 10, x: 40, y: 60, mouseButton: 'right', clickCount: 2 }, ctx);
    assert.deepEqual(calls.pop(), ['click', { window: { id: 10 }, x: 40, y: 60, mouse_button: 'right', click_count: 2 }]);

    await runIslandTool('win_set_value', { windowId: 10, elementIndex: 1, value: 'hello' }, ctx);
    assert.deepEqual(calls.pop(), ['set_value', { window: { id: 10 }, element_index: 1, value: 'hello' }]);

    await runIslandTool('win_perform_action', { windowId: 10, elementIndex: 2, action: 'Expand' }, ctx);
    assert.deepEqual(calls.pop(), ['perform_secondary_action', { window: { id: 10 }, element_index: 2, action: 'Expand' }]);

    await runIslandTool('win_press_key', { windowId: 10, key: 'Control+s' }, ctx);
    assert.deepEqual(calls.pop(), ['press_key', { window: { id: 10 }, key: 'Control+s' }]);

    await runIslandTool('win_scroll', { windowId: 10, x: 50, y: 50, scrollY: 3 }, ctx);
    assert.deepEqual(calls.pop(), ['scroll', { window: { id: 10 }, x: 50, y: 50, scrollX: 0, scrollY: 3 }]);

    await runIslandTool('win_drag', { windowId: 10, fromX: 1, fromY: 2, toX: 30, toY: 40 }, ctx);
    assert.deepEqual(calls.pop(), ['drag', { window: { id: 10 }, from_x: 1, from_y: 2, to_x: 30, to_y: 40 }]);

    await runIslandTool('win_paste', { windowId: 10, text: 'pasted' }, ctx);
    assert.deepEqual(calls.pop(), ['paste', { window: { id: 10 }, text: 'pasted' }]);
  });

  it('lets the Island brain inspect a window via UIA and click an element in one turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-brain-win-'));
    const db = new DatabaseSync(join(dir, 'relie.db'));
    db.exec(SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    const hostCalls = [];
    const windowsHost = {
      async request(method, params) {
        hostCalls.push([method, params]);
        if (method === 'list_windows') {
          return [{ id: 777, app: 'notepad.exe', title: 'Untitled - Notepad', minimized: false, maximized: false, bounds: { x: 0, y: 0, width: 600, height: 400 } }];
        }
        if (method === 'get_window') {
          return { id: 777, app: 'notepad.exe', title: 'Untitled - Notepad' };
        }
        if (method === 'get_window_state') {
          const title = hostCalls.some(([name]) => name === 'click_element') ? 'Saved - Notepad' : 'Untitled - Notepad';
          return { window: { id: 777, app: 'notepad.exe', title }, accessibility: { tree: '[0] Button "Save"', element_count: 1 } };
        }
        return { ok: true };
      },
    };
    const script = [
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'win_list_windows', arguments: '{}' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'win_get_window_state', arguments: '{"windowId":777}' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c3', type: 'function', function: { name: 'win_click', arguments: '{"windowId":777,"elementIndex":0}' } }] },
      { role: 'assistant', content: 'I clicked Save in Notepad.' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c4', type: 'function', function: { name: 'win_get_window_state', arguments: '{"windowId":777}' } }] },
      { role: 'assistant', content: 'I clicked Save in Notepad and verified it completed.' },
    ];
    const fetchImpl = async (url) => {
      assert.equal(url, ISLAND_BRAIN_URL);
      return Response.json({ choices: [{ message: script.shift() }] });
    };
    try {
      const res = await answerIsland({
        db,
        groqKey: 'gsk_test_1234567890',
        prompt: 'Click Save in Notepad',
        fetchImpl,
        windowsHost,
      });
      assert.equal(res.text, 'I clicked Save in Notepad and verified it completed.');
      assert.equal(res.metrics.verified, true);
      assert.equal(res.metrics.verificationNudges, 1);
      assert.deepEqual(
        hostCalls.map(([m]) => m),
        ['list_windows', 'get_window_state', 'get_window', 'click_element', 'get_window_state'],
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('win_see_screen captures a screenshot and analyzes it with Groq Vision', async () => {
    const visionCalls = [];
    const windowsHost = {
      async request(method, params) {
        assert.equal(method, 'capture_screenshot');
        assert.deepEqual(params, {});
        return {
          window: { id: 42, app: 'C:\\Program Files\\Brave\\brave.exe', title: 'Relie - Brave' },
          width: 1024,
          height: 640,
          data_url: 'data:image/png;base64,iVBORw0KGgo=',
        };
      },
    };
    const fetchImpl = async (url, init) => {
      visionCalls.push({ url, body: JSON.parse(init.body) });
      return Response.json({
        choices: [{ message: { content: 'You have the Relie settings modal open. Click Save to apply.' } }],
      });
    };
    const res = await runIslandTool(
      'win_see_screen',
      { question: 'What button should I click?' },
      { windowsHost, groqKey: 'gsk_test_vision_1234', fetchImpl },
    );
    assert.equal(visionCalls.length, 1);
    assert.equal(visionCalls[0].body.model, 'qwen/qwen3.8-27b');
    assert.equal(res.guidance, 'You have the Relie settings modal open. Click Save to apply.');
    assert.equal(res.window.title, 'Relie - Brave');
    assert.equal(res.windowId, 42);
    assert.equal(res.imageWidth, 1024);
    assert.equal(res.imageHeight, 640);
  });

  it('win_see_screen supports optional windowId, rejects wrong targets, and exposes PNG dimensions, physical bounds, and coordinate guidance', async () => {
    // Minimal PNG header + IHDR chunk (width=1024, height=576).
    const pngBuf = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngBuf, 0);
    pngBuf.writeUInt32BE(13, 8);
    pngBuf.write('IHDR', 12, 'ascii');
    pngBuf.writeUInt32BE(1024, 16);
    pngBuf.writeUInt32BE(576, 20);
    const pngDataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`;

    const captureCalls = [];
    const visionCalls = [];
    const windowsHost = {
      async request(method, params) {
        assert.equal(method, 'capture_screenshot');
        captureCalls.push(params);
        if (params?.window?.id === 88) {
          // Simulate host returning a different window than requested.
          return {
            window: { id: 99, app: 'notepad.exe', title: 'Wrong Window', bounds: { x: 0, y: 0, width: 800, height: 600 } },
            width: 800,
            height: 600,
            data_url: pngDataUrl,
          };
        }
        return {
          window: {
            id: params?.window?.id ?? 42,
            app: 'C:\\Windows\\System32\\calc.exe',
            title: 'Calculator',
            bounds: { x: 100, y: 50, width: 1920, height: 1080 },
          },
          width: 1024,
          height: 576,
          data_url: pngDataUrl,
        };
      },
    };
    const fetchImpl = async (_url, init) => {
      visionCalls.push(JSON.parse(init.body));
      return Response.json({ choices: [{ message: { content: 'Click the equals button near (800, 500).' } }] });
    };

    const targeted = await runIslandTool(
      'win_see_screen',
      { question: 'Where is equals?', windowId: 77 },
      { windowsHost, groqKey: 'gsk_test_vision_1234', fetchImpl },
    );
    assert.deepEqual(captureCalls.pop(), { window: { id: 77 } });
    assert.equal(targeted.windowId, 77);
    assert.equal(targeted.imageWidth, 1024);
    assert.equal(targeted.imageHeight, 576);
    assert.equal(targeted.width, 1024);
    assert.equal(targeted.height, 576);
    assert.equal(targeted.frameWidth, 1920);
    assert.equal(targeted.frameHeight, 1080);
    assert.deepEqual(targeted.physicalBounds, { x: 100, y: 50, width: 1920, height: 1080 });
    assert.match(targeted.guidance, /equals button/i);
    assert.equal(visionCalls.length, 1);
    assert.match(visionCalls[0].messages[0].content, /image-relative/i);
    assert.match(visionCalls[0].messages[1].content[0].text, /1024x576px/);
    assert.match(visionCalls[0].messages[1].content[0].text, /1920x1080px/);

    // Invalid windowId must never silently fall back to foreground capture.
    for (const badId of [0, -5, 1.5, 'abc']) {
      const bad = await runIslandTool(
        'win_see_screen',
        { question: 'What is shown?', windowId: badId },
        { windowsHost, groqKey: 'gsk_test_vision_1234', fetchImpl },
      );
      assert.match(bad.error, /windowId must be a positive integer/i);
    }
    assert.equal(captureCalls.length, 0);

    // Host returning a different window id than requested must be rejected before vision.
    const wrongTarget = await runIslandTool(
      'win_see_screen',
      { question: 'What is shown?', windowId: 88 },
      { windowsHost, groqKey: 'gsk_test_vision_1234', fetchImpl },
    );
    assert.match(wrongTarget.error, /requested screenshot for window 88, but host returned 99/i);
    assert.equal(visionCalls.length, 1);

    // Compact schemas expose windowId and screenshot+frame scaling parameters + coordinate convention.
    const compact = Object.fromEntries(
      islandTools({ surfaces: ['host'], compact: true }).map((t) => [t.function.name, t.function]),
    );
    assert.ok(compact.win_see_screen.parameters.properties.windowId);
    assert.match(compact.win_see_screen.description, /windowId/i);
    assert.match(compact.win_see_screen.description, /frameWidth/i);
    assert.match(compact.win_see_screen.description, /physicalBounds/i);
    assert.ok(!compact.win_see_screen.description.endsWith('…'), 'win_see_screen compact description should not be truncated');
    for (const name of ['win_click', 'win_scroll', 'win_drag']) {
      assert.ok(compact[name].parameters.properties.screenshotWidth, `${name} missing screenshotWidth`);
      assert.ok(compact[name].parameters.properties.screenshotHeight, `${name} missing screenshotHeight`);
      assert.ok(compact[name].parameters.properties.frameWidth, `${name} missing frameWidth`);
      assert.ok(compact[name].parameters.properties.frameHeight, `${name} missing frameHeight`);
      assert.match(compact[name].description, /screenshotWidth/i);
      assert.match(compact[name].description, /frameWidth/i);
      assert.match(compact[name].description, /physical/i);
      assert.ok(!compact[name].description.endsWith('…'), `${name} compact description should not be truncated`);
    }
  });

  it('scales screenshot-relative coordinates to physical pixels for win_click, win_scroll, and win_drag and rejects unsafe/stale inputs', async () => {
    const calls = [];
    let windowState = {
      id: 10,
      app: 'C:\\Windows\\notepad.exe',
      title: 'Notes - Notepad',
      minimized: false,
      bounds: { x: 100, y: 50, width: 1920, height: 1080 },
    };
    const windowsHost = {
      async request(method, params) {
        if (method === 'get_window') {
          if (params.window.id === 99) {
            return {
              id: 99,
              app: 'C:\\Windows\\System32\\cmd.exe',
              title: 'Command Prompt',
              minimized: false,
              bounds: { x: 0, y: 0, width: 1920, height: 1080 },
            };
          }
          return { ...windowState, id: params.window.id };
        }
        calls.push([method, params]);
        return { ok: true };
      },
    };
    const confirmations = createConfirmations();
    const ctx = { windowsHost, confirmations, turn: 't1', acted: [] };
    const shotDims = { screenshotWidth: 1024, screenshotHeight: 576, frameWidth: 1920, frameHeight: 1080 };

    // 1024x576 screenshot of a 1920x1080 frame -> physical full-frame window-relative pixels.
    assert.deepEqual(
      await runIslandTool('win_click', { windowId: 10, x: 512, y: 288, ...shotDims }, ctx),
      { ok: true },
    );
    assert.deepEqual(calls.pop(), ['click', { window: { id: 10 }, x: 960, y: 540, mouse_button: 'left', click_count: 1 }]);

    assert.deepEqual(
      await runIslandTool('win_scroll', { windowId: 10, x: 256, y: 144, scrollY: -2, ...shotDims }, ctx),
      { ok: true },
    );
    assert.deepEqual(calls.pop(), ['scroll', { window: { id: 10 }, x: 480, y: 270, scrollX: 0, scrollY: -2 }]);

    assert.deepEqual(
      await runIslandTool('win_drag', { windowId: 10, fromX: 100, fromY: 200, toX: 600, toY: 400, ...shotDims }, ctx),
      { ok: true },
    );
    assert.deepEqual(calls.pop(), ['drag', { window: { id: 10 }, from_x: 188, from_y: 375, to_x: 1125, to_y: 750 }]);

    // Physical coordinate callers and indexed clicks remain compatible.
    assert.deepEqual(
      await runIslandTool('win_click', { windowId: 10, x: 300, y: 200 }, ctx),
      { ok: true },
    );
    assert.deepEqual(calls.pop(), ['click', { window: { id: 10 }, x: 300, y: 200, mouse_button: 'left', click_count: 1 }]);

    assert.deepEqual(
      await runIslandTool('win_click', { windowId: 10, elementIndex: 2 }, ctx),
      { ok: true },
    );
    assert.deepEqual(calls.pop(), ['click_element', { window: { id: 10 }, element_index: 2, mouse_button: 'left', click_count: 1 }]);

    // Confirmation protection still gates terminal windows with screenshot scaling.
    const gated = await runIslandTool(
      'win_click',
      { windowId: 99, x: 512, y: 288, ...shotDims },
      { windowsHost, confirmations, turn: 't1', acted: [] },
    );
    assert.equal(gated.needsConfirmation, true);
    assert.equal(calls.length, 0);
    const confirmed = await runIslandTool(
      'win_click',
      { windowId: 99, x: 512, y: 288, ...shotDims, confirmed: true },
      { windowsHost, confirmations, turn: 't2', acted: [] },
    );
    assert.deepEqual(confirmed, { ok: true });
    assert.deepEqual(calls.pop(), ['click', { window: { id: 99 }, x: 960, y: 540, mouse_button: 'left', click_count: 1 }]);

    // Reject missing frameWidth/frameHeight, partial dimensions, invalid dimensions, out-of-bounds, and negative coordinates.
    assert.match(
      (await runIslandTool('win_click', { windowId: 10, x: 10, y: 10, screenshotWidth: 1024, screenshotHeight: 576 }, ctx)).error,
      /all be provided together/i,
    );
    assert.match(
      (await runIslandTool('win_scroll', { windowId: 10, x: 10, y: 10, screenshotWidth: 1024, screenshotHeight: 576 }, ctx)).error,
      /all be provided together/i,
    );
    assert.match(
      (await runIslandTool('win_drag', { windowId: 10, fromX: 10, fromY: 10, toX: 20, toY: 20, frameWidth: 1920, frameHeight: 1080 }, ctx)).error,
      /all be provided together/i,
    );
    assert.match(
      (await runIslandTool('win_click', { windowId: 10, x: 10, y: 10, screenshotWidth: 1024 }, ctx)).error,
      /all be provided together/i,
    );
    assert.match(
      (await runIslandTool('win_click', { windowId: 10, x: 10, y: 10, screenshotWidth: 0, screenshotHeight: 576, frameWidth: 1920, frameHeight: 1080 }, ctx)).error,
      /positive integers/i,
    );
    assert.match(
      (await runIslandTool('win_click', { windowId: 10, x: 10, y: 10, screenshotWidth: 1024, screenshotHeight: 576, frameWidth: 1920.5, frameHeight: 1080 }, ctx)).error,
      /positive integers/i,
    );
    assert.match(
      (await runIslandTool('win_click', { windowId: 10, x: 1024, y: 100, ...shotDims }, ctx)).error,
      /outside screenshot bounds/i,
    );
    assert.match(
      (await runIslandTool('win_drag', { windowId: 10, fromX: 10, fromY: 10, toX: 1024, toY: 100, ...shotDims }, ctx)).error,
      /outside screenshot bounds/i,
    );
    assert.match(
      (await runIslandTool('win_click', { windowId: 10, x: -5, y: 10 }, ctx)).error,
      /non-negative/i,
    );

    // Reject mismatched screenshot vs captured frame aspect ratio (4:3 screenshot vs 16:9 frame).
    assert.match(
      (await runIslandTool('win_click', { windowId: 10, x: 100, y: 100, screenshotWidth: 800, screenshotHeight: 600, frameWidth: 1920, frameHeight: 1080 }, ctx)).error,
      /aspect ratio/i,
    );

    // Reject screenshot larger than captured frame.
    assert.match(
      (await runIslandTool('win_click', { windowId: 10, x: 100, y: 100, screenshotWidth: 1024, screenshotHeight: 576, frameWidth: 640, frameHeight: 360 }, ctx)).error,
      /exceed captured frame/i,
    );

    // Reject same-aspect resized stale frames (shrunk 1920x1080 -> 1280x720, both 16:9).
    windowState = { ...windowState, bounds: { x: 100, y: 50, width: 1280, height: 720 } };
    assert.match(
      (await runIslandTool('win_click', { windowId: 10, x: 100, y: 100, ...shotDims }, ctx)).error,
      /window frame changed from 1920x1080 to 1280x720/i,
    );
    assert.match(
      (await runIslandTool('win_scroll', { windowId: 10, x: 100, y: 100, scrollY: -1, ...shotDims }, ctx)).error,
      /window frame changed from 1920x1080 to 1280x720/i,
    );
    assert.match(
      (await runIslandTool('win_drag', { windowId: 10, fromX: 10, fromY: 10, toX: 200, toY: 200, ...shotDims }, ctx)).error,
      /window frame changed from 1920x1080 to 1280x720/i,
    );

    // Reject same-aspect resized stale frames (grown 1280x720 -> 1920x1080, both 16:9).
    windowState = { ...windowState, bounds: { x: 100, y: 50, width: 1920, height: 1080 } };
    assert.match(
      (await runIslandTool('win_click', { windowId: 10, x: 100, y: 100, screenshotWidth: 1024, screenshotHeight: 576, frameWidth: 1280, frameHeight: 720 }, ctx)).error,
      /window frame changed from 1280x720 to 1920x1080/i,
    );

    // Reject minimized window and missing bounds.
    windowState = { ...windowState, minimized: true, bounds: { x: 100, y: 50, width: 1920, height: 1080 } };
    assert.match(
      (await runIslandTool('win_click', { windowId: 10, x: 100, y: 100, ...shotDims }, ctx)).error,
      /minimized/i,
    );
    windowState = { ...windowState, minimized: false, bounds: null };
    assert.match(
      (await runIslandTool('win_click', { windowId: 10, x: 100, y: 100, ...shotDims }, ctx)).error,
      /bounds are unavailable/i,
    );
    assert.equal(calls.length, 0);
  });

  it('persists listenMode in voice.json and summarizes /api/voice/metrics', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-voice-live-'));
    try {
      assert.equal(getVoiceSettings(dir).listenMode, 'ptt');
      const updated = updateVoiceSettings(dir, { listenMode: 'live' });
      assert.equal(updated.listenMode, 'live');
      assert.equal(getVoiceSettings(dir).listenMode, 'live');
      assert.throws(() => updateVoiceSettings(dir, { listenMode: 'invalid' }), /Invalid listenMode/);

      recordVoiceMetric(dir, { kind: 'stt', provider: 'groq', ms: 180 });
      recordVoiceMetric(dir, { kind: 'message', engine: 'groq', brainMs: 620, totalMs: 650, retried: false });
      recordVoiceMetric(dir, { kind: 'tts', provider: 'groq', ms: 210 });
      const metricsHandler = VOICE_ROUTES.find(([m, p]) => m === 'GET' && p === '/api/voice/metrics')[2];
      const summary = await metricsHandler({ workspace: dir });
      assert.equal(summary.count, 3);
      assert.equal(summary.avgSttMs, 180);
      assert.equal(summary.avgBrainMs, 620);
      assert.equal(summary.avgTtsMs, 210);
      assert.equal(summary.errorCount, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
