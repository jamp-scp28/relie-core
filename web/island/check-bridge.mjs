import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startWebServer } from '../server/http.mjs';
import { createRoutes } from '../server/routes.mjs';
import { updateVoiceSettings } from '../server/voice.mjs';
import { DEEPSEEK_TTS_URL, GROQ_TRANSCRIBE_URL, GROQ_SPEECH_URL } from '../server/voice-providers.mjs';

const workspace = mkdtempSync(join(tmpdir(), 'relie-bridge-'));
const token = randomUUID();
const sessionId = 'test-session';
const sent = [];
const launches = [];
const messages = [];
const messageStatuses = [];
const calls = [];
const clips = [];
let server;
let wav;
try {
  updateVoiceSettings(workspace, { sessionId, groqKey: 'fixture-key', stt: 'groq', tts: 'groq' });
  const routes = createRoutes({
    workspace, db: null,
    api: { createSession(opts) { launches.push(opts); return { id: 'island-test' }; }, sendMessage(id, text) { sent.push([id, text]); return { ok: true }; } },
    voice: { async fetchImpl(url, { body }) {
      calls.push(url);
      if (url === GROQ_TRANSCRIBE_URL) {
        wav = await body.get('file').arrayBuffer();
        return Response.json({ text: messages.length ? 'stale transcript' : 'test prompt' });
      }
      if (url === DEEPSEEK_TTS_URL) {
        clips.push(JSON.parse(body).text);
        if (clips.length === 2) updateVoiceSettings(workspace, { sessionId: '' });
        return new Response(wav, { headers: { "content-type": "audio/wav" } });
      }
      assert.equal(url, GROQ_SPEECH_URL);
      assert.equal(JSON.parse(body).input, 'test reply');
      return new Response(wav, { headers: { 'content-type': 'audio/wav' } });
    } },
  });
  server = await startWebServer({ token, handle: ({ req, res, url, body }) => {
    if (url.pathname === '/api/sessions/island-test') {
      return { session: { id: 'island-test', status: 'idle' }, turns: [{ id: 7, role: 'assistant', text: 'Ready' }] };
    }
    if (url.pathname === '/api/sessions/test-session') {
      return { session: { id: sessionId, status: 'idle' }, turns: [] };
    }
    if (req.method === 'POST' && url.pathname === '/api/voice/message') {
      messages.push(body);
      res.once('finish', () => messageStatuses.push(res.statusCode));
      if (messages.length === 2) {
        updateVoiceSettings(workspace, { sessionId: 'other-session', tts: 'deepseek', deepseekKey: 'fixture-key' });
      }
    }
    return routes(req, res, url, body);
  } });
  const file = join(workspace, 'web.json');
  writeFileSync(file, JSON.stringify({ port: Number(new URL(server.url).port), token }));
  const { stdout } = await promisify(execFile)('cargo', [
    'test', '--release', '--locked', '--offline', 'node_voice_bridge', '--', '--ignored',
  ], { cwd: new URL('./', import.meta.url), env: { ...process.env, RELIE_TEST_ACCESS: file }, timeout: 260000 });
  assert.match(stdout, /1 passed/);
  const expected = { sessionId, stt: 'groq', tts: 'groq', voice: '' };
  assert.equal(launches.length, 1);
  assert.ok(launches[0].engine && launches[0].model);
  assert.ok(launches[0].prompt.endsWith('show goals'));
  assert.deepEqual(messages.slice(0, 2), [
    { prompt: 'test prompt', expected, standalone: false, island: sessionId },
    { prompt: 'stale transcript', expected, standalone: false, island: sessionId },
  ]);
  assert.deepEqual(
    [messages[3].island, messages[4].prompt, messages[4].standalone, messages[4].island],
    ['island-test', 'stale', true, ''],
  );
  assert.deepEqual(messageStatuses, [200, 409, 200, 200, 409]);
  assert.deepEqual(sent, [[sessionId, 'test prompt'], ['island-test', 'follow up']]);
  assert.deepEqual(calls, [GROQ_TRANSCRIBE_URL, GROQ_SPEECH_URL, GROQ_TRANSCRIBE_URL, DEEPSEEK_TTS_URL, DEEPSEEK_TTS_URL]);
  assert.deepEqual(clips, ['漢'.repeat(4998) + '時々', '。']);
  console.log('Rust to Node voice bridge passed');
} finally {
  await server?.close();
  rmSync(workspace, { recursive: true, force: true });
}
