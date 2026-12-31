import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SCHEMA_SQL, SCHEMA_VERSION } from '../src/infra/db/schema.mjs';
import { createSession, getTurns } from '../src/infra/db/sessions.mjs';
import { buildSettingsItems } from '../src/infra/settings.mjs';
import * as configSections from '../web/public/lib/config-sections.mjs';
import { MAX_VOICE_TRANSCRIBE_BYTES, startWebServer } from '../web/server/http.mjs';
import { createRoutes } from '../web/server/routes.mjs';
import { voiceSecretsPath, voiceSettingsPath } from '../web/server/voice.mjs';
import { ISLAND_BRAIN_URL } from '../web/server/voice-brain.mjs';
import {
  DEEPSEEK_ASR_URL,
  DEEPSEEK_TTS_URL,
  GROQ_SPEECH_URL,
  GROQ_STT_MODEL,
  GROQ_TRANSCRIBE_URL,
  GROQ_TTS_ARABIC_MODEL,
  GROQ_TTS_ENGLISH_MODEL,
  MAX_AUDIO_RESPONSE_BYTES,
  MAX_GROQ_TTS_CHARS,
  redactSecrets,
  transcribeWithGroq,
} from '../web/server/voice-providers.mjs';

const defaults = { sessionId: '', stt: 'groq', tts: 'windows', voice: '' };
const groqBinding = { ...defaults, tts: 'groq' };

function buildWav({
  sampleRate = 16_000,
  channels = 1,
  bitsPerSample = 16,
  audioFormat = 1,
  durationMs = 100,
  extraChunk = null,
  fillByte = 0,
} = {}) {
  const bytesPerSample = bitsPerSample / 8;
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const dataSize = numSamples * channels * bytesPerSample;
  const fmtChunk = Buffer.alloc(24);
  fmtChunk.write('fmt ', 0, 4, 'ascii');
  fmtChunk.writeUInt32LE(16, 4);
  fmtChunk.writeUInt16LE(audioFormat, 8);
  fmtChunk.writeUInt16LE(channels, 10);
  fmtChunk.writeUInt32LE(sampleRate, 12);
  fmtChunk.writeUInt32LE(sampleRate * channels * bytesPerSample, 16);
  fmtChunk.writeUInt16LE(channels * bytesPerSample, 20);
  fmtChunk.writeUInt16LE(bitsPerSample, 22);

  const chunks = [fmtChunk];
  if (extraChunk) {
    const pad = extraChunk.length % 2;
    const hdr = Buffer.alloc(8);
    hdr.write('JUNK', 0, 4, 'ascii');
    hdr.writeUInt32LE(extraChunk.length, 4);
    chunks.push(hdr, extraChunk, ...(pad ? [Buffer.alloc(1)] : []));
  }

  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 4, 'ascii');
  dataHeader.writeUInt32LE(dataSize, 4);
  const pcmData = Buffer.alloc(dataSize, fillByte);
  chunks.push(dataHeader, pcmData);

  const body = Buffer.concat(chunks);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 4, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WAVE', 8, 4, 'ascii');
  return Buffer.concat([riff, body]);
}

async function startVoiceTestServer({
  api = {},
  db = null,
  fetchImpl,
  timeoutMs = 5_000,
  streamTtlMs,
  probeTtlMs,
  maxFinalCache,
  answerIsland,
  now,
  token = 'voice-test-token-123456',
} = {}) {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'relie-voice-test-'));
  let ownedDb = null;
  if (db === true) {
    ownedDb = new DatabaseSync(path.join(workspace, 'relie.db'));
    ownedDb.exec(SCHEMA_SQL);
    ownedDb.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }
  const activeDb = ownedDb ?? db;
  const routes = createRoutes({
    api,
    db: activeDb,
    workspace,
    voice: {
      fetchImpl,
      timeoutMs,
      ...(streamTtlMs !== undefined ? { streamTtlMs } : {}),
      ...(probeTtlMs !== undefined ? { probeTtlMs } : {}),
      ...(maxFinalCache !== undefined ? { maxFinalCache } : {}),
      ...(answerIsland ? { answerIsland } : {}),
      ...(now ? { now } : {}),
    },
  });
  const server = await startWebServer({
    token,
    handle: ({ req, res, url, body }) => routes(req, res, url, body),
  });
  return {
    workspace,
    db: activeDb,
    token,
    url: server.url,
    close: async () => {
      await server.close();
      ownedDb?.close();
      rmSync(workspace, { recursive: true, force: true });
    },
  };
}

describe('Voice API (/api/voice/*)', () => {
  it('enforces authentication and Origin checks on all voice endpoints', async () => {
    const ctx = await startVoiceTestServer({ fetchImpl: async () => new Response('{}') });
    try {
      for (const [method, endpoint, body] of [
        ['GET', '/api/voice/settings', undefined],
        ['POST', '/api/voice/settings', { stt: 'groq' }],
        ['POST', '/api/voice/transcribe', { expected: defaults, audio: buildWav().toString('base64') }],
        ['POST', '/api/voice/speak', { expected: defaults, text: 'hello' }],
        ['POST', '/api/voice/message', { expected: defaults, prompt: 'hello' }],
        ['POST', '/api/voice/interrupt', { expected: defaults, epoch: 1_000 }],
      ]) {
        const noAuth = await fetch(`${ctx.url}${endpoint}`, {
          method,
          headers: body ? { 'content-type': 'application/json' } : {},
          body: body ? JSON.stringify(body) : undefined,
        });
        assert.equal(noAuth.status, 401, `expected 401 for unauthenticated ${method} ${endpoint}`);

        const wrongToken = await fetch(`${ctx.url}${endpoint}`, {
          method,
          headers: {
            'x-relie-token': 'wrong-token',
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
        assert.equal(wrongToken.status, 401, `expected 401 for bad token ${method} ${endpoint}`);
      }

      const foreignOrigin = await fetch(`${ctx.url}/api/voice/settings`, {
        headers: {
          'x-relie-token': ctx.token,
          origin: 'http://evil.example',
        },
      });
      assert.equal(foreignOrigin.status, 403);
    } finally {
      await ctx.close();
    }
  });

  it('persists voice settings roundtrip, encrypts keys outside config exports, and handles omit vs clear', async () => {
    const ctx = await startVoiceTestServer();
    const headers = {
      'x-relie-token': ctx.token,
      'content-type': 'application/json',
    };
    const groqSecret = 'gsk_super_secret_groq_key_123456';
    const deepseekSecret = 'sk-super-secret-deepseek-key-789012';

    try {
      // Defaults on a fresh workspace
      const initialRes = await fetch(`${ctx.url}/api/voice/settings`, {
        headers: { 'x-relie-token': ctx.token },
      });
      assert.equal(initialRes.status, 200);
      assert.equal(initialRes.headers.get('cache-control'), 'no-store');
      const initial = await initialRes.json();
      if (configSections.VOICE_SETTINGS_DEFAULTS) assert.deepEqual(initial, configSections.VOICE_SETTINGS_DEFAULTS);
      assert.deepEqual(initial, {
        stt: 'groq',
        tts: 'windows',
        voice: '',
        groqConfigured: false,
        deepseekConfigured: false,
        sessionId: '',
        listenMode: 'ptt',
      });

      // Set partial fields + both keys
      const patch = {
        stt: 'deepseek',
        tts: 'groq',
        voice: 'troy',
        sessionId: 'sess-voice-42',
        groqKey: groqSecret,
        deepseekKey: deepseekSecret,
      };
      const saveRes = await fetch(`${ctx.url}/api/voice/settings`, {
        method: 'POST',
        headers,
        body: JSON.stringify(configSections.buildVoiceSettingsPatch ? configSections.buildVoiceSettingsPatch(patch) : patch),
      });
      assert.equal(saveRes.status, 200);
      const saveRaw = await saveRes.text();
      assert.ok(!saveRaw.includes(groqSecret), 'response must never contain groqKey');
      assert.ok(!saveRaw.includes(deepseekSecret), 'response must never contain deepseekKey');
      if (configSections.normalizeVoiceSettings) {
        assert.deepEqual(configSections.normalizeVoiceSettings(JSON.parse(saveRaw)), JSON.parse(saveRaw));
      }
      assert.deepEqual(JSON.parse(saveRaw), {
        stt: 'deepseek',
        tts: 'groq',
        voice: 'troy',
        groqConfigured: true,
        deepseekConfigured: true,
        sessionId: 'sess-voice-42',
        listenMode: 'ptt',
      });

      // Encrypted on disk inside <workspace>/.relie-core/ and NOT in settings.json / config exports
      const encFile = voiceSecretsPath(ctx.workspace);
      assert.ok(existsSync(encFile), 'encrypted voice secrets file should exist');
      const diskCiphertext = readFileSync(encFile, 'utf8');
      assert.ok(!diskCiphertext.includes(groqSecret), 'plaintext groqKey must not appear on disk');
      assert.ok(!diskCiphertext.includes(deepseekSecret), 'plaintext deepseekKey must not appear on disk');

      const prefsDisk = readFileSync(voiceSettingsPath(ctx.workspace), 'utf8');
      assert.ok(!prefsDisk.includes(groqSecret));
      assert.ok(!prefsDisk.includes(deepseekSecret));
      assert.ok(!existsSync(path.join(ctx.workspace, 'settings.json')), 'must not write to settings.json');

      const configExport = JSON.stringify(buildSettingsItems(ctx.workspace));
      assert.ok(!configExport.includes(groqSecret), 'config export must not contain groqKey');
      assert.ok(!configExport.includes(deepseekSecret), 'config export must not contain deepseekKey');

      // Partial update omitting keys preserves both configured keys
      const partialRes = await fetch(`${ctx.url}/api/voice/settings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ voice: '' }),
      });
      assert.equal(partialRes.status, 200);
      assert.deepEqual(await partialRes.json(), {
        stt: 'deepseek',
        tts: 'groq',
        voice: '',
        groqConfigured: true,
        deepseekConfigured: true,
        sessionId: 'sess-voice-42',
        listenMode: 'ptt',
      });

      // Empty string clears only the specified key
      const clearGroq = await fetch(`${ctx.url}/api/voice/settings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ groqKey: '', sessionId: '' }),
      });
      assert.equal(clearGroq.status, 200);
      assert.deepEqual(await clearGroq.json(), {
        stt: 'deepseek',
        tts: 'groq',
        voice: '',
        groqConfigured: false,
        deepseekConfigured: true,
        sessionId: '',
        listenMode: 'ptt',
      });

      // Clearing the last key removes the encrypted secrets file
      const clearDeepSeek = await fetch(`${ctx.url}/api/voice/settings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ deepseekKey: '' }),
      });
      assert.equal(clearDeepSeek.status, 200);
      assert.deepEqual(await clearDeepSeek.json(), {
        stt: 'deepseek',
        tts: 'groq',
        voice: '',
        groqConfigured: false,
        deepseekConfigured: false,
        sessionId: '',
        listenMode: 'ptt',
      });
      assert.ok(!existsSync(encFile), 'encrypted secrets file should be removed when all keys are cleared');

      // Validation rejects invalid settings
      for (const badBody of [
        { stt: 'openai' },
        { tts: 'elevenlabs' },
        { voice: 123 },
        { sessionId: 'bad\nline' },
        { groqKey: ['not-a-string'] },
      ]) {
        const badRes = await fetch(`${ctx.url}/api/voice/settings`, {
          method: 'POST',
          headers,
          body: JSON.stringify(badBody),
        });
        assert.equal(badRes.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
      }
    } finally {
      await ctx.close();
    }
  });

  it('preserves damaged credentials and preferences when reading, updating or clearing fails', async () => {
    const ctx = await startVoiceTestServer();
    const headers = { 'x-relie-token': ctx.token, 'content-type': 'application/json' };
    const url = ctx.url + '/api/voice/settings';
    const save = patch => fetch(url, { method: 'POST', headers, body: JSON.stringify(patch) });
    try {
      assert.equal((await save({ groqKey: 'original-key', voice: 'original' })).status, 200);
      const file = voiceSecretsPath(ctx.workspace);
      const master = path.join(path.dirname(file), '.voice-master.key');
      const original = readFileSync(file, 'utf8');
      const key = readFileSync(master, 'utf8');
      const prefs = readFileSync(voiceSettingsPath(ctx.workspace), 'utf8');
      for (const [contents, masterKey] of [
        ['{', key],
        ['{}', key],
        [JSON.stringify({ ...JSON.parse(original), tag: 'AAAA' }), key],
        [original, '0'.repeat(64)],
        [original, 'invalid'],
        [original, null],
      ]) {
        writeFileSync(file, contents);
        if (masterKey === null) rmSync(master);
        else writeFileSync(master, masterKey);
        assert.equal((await fetch(url, { headers })).status, 503);
        for (const patch of [{ deepseekKey: 'replacement', voice: 'changed' }, { groqKey: '' }]) {
          const response = await save(patch);
          assert.equal(response.status, 503);
          assert.doesNotMatch(await response.text(), /original-key|replacement/);
          assert.equal(readFileSync(file, 'utf8'), contents);
          assert.equal(existsSync(master) ? readFileSync(master, 'utf8') : null, masterKey);
          assert.equal(readFileSync(voiceSettingsPath(ctx.workspace), 'utf8'), prefs);
        }
      }
      writeFileSync(master, key);
      assert.equal((await (await fetch(url, { headers })).json()).groqConfigured, true);
    } finally {
      await ctx.close();
    }
  });

  it('rejects missing, malformed and stale bindings before provider calls or message delivery', async () => {
    let calls = 0;
    const api = { sendMessage() { calls++; return {}; } };
    const ctx = await startVoiceTestServer({ api, fetchImpl: async () => {
      calls++;
      return Response.json({ text: 'unexpected' });
    } });
    const post = (route, body) => fetch(ctx.url + '/api/voice/' + route, {
      method: 'POST',
      headers: { 'x-relie-token': ctx.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    try {
      const current = { ...groqBinding, sessionId: 'active', voice: 'troy' };
      assert.equal((await post('settings', { ...current, groqKey: 'test-key' })).status, 200);
      assert.equal((await (await post('settings', { tts: 'groq' })).json()).voice, 'troy');
      for (const [route, payload] of [
        ['speak', { text: 'hello' }],
        ['transcribe', { audio: buildWav().toString('base64') }],
        ['message', { prompt: 'hello' }],
        ['interrupt', { epoch: 1_000 }],
      ]) {
        assert.equal((await post(route, payload)).status, 400);
        for (const field of Object.keys(current)) {
          for (const invalid of [undefined, null, 42]) {
            const expected = { ...current, [field]: invalid };
            assert.equal((await post(route, { ...payload, expected })).status, 400);
          }
          const expected = { ...current, [field]: field === 'voice' ? '' : 'deepseek' };
          assert.equal((await post(route, { ...payload, expected })).status, 409);
        }
      }
      assert.equal(calls, 0);
    } finally {
      await ctx.close();
    }
  });

  it('delivers human prompts only to the currently bound voice session', async () => {
    const deliveries = [];
    const api = { async sendMessage(...args) {
      deliveries.push(args);
      return { queued: true };
    } };
    const ctx = await startVoiceTestServer({ api });
    const post = (route, body) => fetch(ctx.url + '/api/voice/' + route, {
      method: 'POST',
      headers: { 'x-relie-token': ctx.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    try {
      const expected = { ...defaults, sessionId: 'active' };
      const message = { expected, prompt: ' hello ', sessionId: 'other', author: 'bot', queue: false };
      assert.equal((await post('message', { ...message, expected: defaults })).status, 400);
      assert.equal((await post('settings', expected)).status, 200);
      for (const prompt of [undefined, null, 42, {}, '', '  ']) {
        assert.equal((await post('message', { expected, prompt })).status, 400);
      }
      assert.deepEqual(deliveries, []);
      const response = await post('message', message);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { queued: true });
      assert.equal((await post('settings', { sessionId: 'other' })).status, 200);
      assert.equal((await post('message', message)).status, 409);
      assert.deepEqual(deliveries, [['active', message.prompt, { author: 'human' }]]);
    } finally {
      await ctx.close();
    }
  });

  it('transcribes via Groq Whisper Turbo and DeepSeek ASR with expected multipart request formats', async () => {
    const calls = [];
    const mockFetch = async (url, init) => {
      const formEntries = {};
      if (init.body instanceof FormData) {
        for (const [k, v] of init.body.entries()) {
          if (v instanceof Blob) {
            formEntries[k] = {
              name: v.name,
              type: v.type,
              bytes: Buffer.from(await v.arrayBuffer()),
            };
          } else {
            formEntries[k] = v;
          }
        }
      }
      calls.push({ url, method: init.method, headers: init.headers, formEntries, redirect: init.redirect });
      if (url === GROQ_TRANSCRIBE_URL) {
        return new Response(JSON.stringify({ text: 'hello from groq' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === DEEPSEEK_ASR_URL) {
        return new Response(JSON.stringify({ request_id: 'req-1', text: 'hello from deepseek', duration_ms: 100 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('unexpected url', { status: 404 });
    };

    const ctx = await startVoiceTestServer({ fetchImpl: mockFetch });
    const headers = { 'x-relie-token': ctx.token, 'content-type': 'application/json' };
    const wav = buildWav({ durationMs: 250, extraChunk: Buffer.from('metadata') });

    try {
      // Missing key -> 400
      const noKey = await fetch(`${ctx.url}/api/voice/transcribe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: defaults, audio: wav.toString('base64') }),
      });
      assert.equal(noKey.status, 400);

      // Configure Groq + DeepSeek keys
      await fetch(`${ctx.url}/api/voice/settings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          stt: 'groq',
          groqKey: 'gsk_test_groq_11111111',
          deepseekKey: 'sk-test-deepseek-22222222',
        }),
      });

      // Groq Whisper Turbo
      const groqRes = await fetch(`${ctx.url}/api/voice/transcribe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: defaults, audio: wav.toString('base64') }),
      });
      assert.equal(groqRes.status, 200);
      assert.deepEqual(await groqRes.json(), { text: 'hello from groq' });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, GROQ_TRANSCRIBE_URL);
      assert.equal(calls[0].method, 'POST');
      assert.equal(calls[0].redirect, 'error');
      assert.equal(calls[0].headers.authorization, 'Bearer gsk_test_groq_11111111');
      assert.equal(calls[0].formEntries.model, GROQ_STT_MODEL);
      assert.equal(calls[0].formEntries.response_format, 'json');
      assert.equal(calls[0].formEntries.temperature, '0');
      assert.match(calls[0].formEntries.prompt, /Relie Island/);
      // The default Windows voice can speak any language, so detection stays automatic.
      assert.equal(calls[0].formEntries.language, undefined);
      assert.equal(calls[0].formEntries.file.name, 'audio.wav');
      assert.deepEqual(calls[0].formEntries.file.bytes, wav);

      // Switch to DeepSeek ASR
      await fetch(`${ctx.url}/api/voice/settings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ stt: 'deepseek' }),
      });

      const dsRes = await fetch(`${ctx.url}/api/voice/transcribe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: { ...defaults, stt: 'deepseek' }, audio: wav.toString('base64') }),
      });
      assert.equal(dsRes.status, 200);
      assert.deepEqual(await dsRes.json(), { text: 'hello from deepseek' });
      assert.equal(calls.length, 2);
      assert.equal(calls[1].url, DEEPSEEK_ASR_URL);
      assert.equal(calls[1].headers.authorization, 'Bearer sk-test-deepseek-22222222');
      assert.equal(calls[1].formEntries.file.name, 'audio.wav');
      assert.deepEqual(calls[1].formEntries.file.bytes, wav);
    } finally {
      await ctx.close();
    }
  });

  it('validates WAV format/duration and enforces route-specific upload limits', async () => {
    const ctx = await startVoiceTestServer({
      fetchImpl: async () =>
        new Response(JSON.stringify({ text: 'ok 60s' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const headers = { 'x-relie-token': ctx.token, 'content-type': 'application/json' };

    try {
      await fetch(`${ctx.url}/api/voice/settings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ stt: 'groq', groqKey: 'gsk_test_wav_12345678' }),
      });

      // Exact 60s mono 16kHz 16-bit WAV (~2.56 MiB base64) passes the 4 MiB route-specific limit
      const wav60s = buildWav({ durationMs: 60_000 });
      const ok60 = await fetch(`${ctx.url}/api/voice/transcribe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: defaults, audio: wav60s.toString('base64') }),
      });
      assert.equal(ok60.status, 200);
      assert.deepEqual(await ok60.json(), { text: 'ok 60s' });

      // > 60s WAV rejected with 400
      const wav61s = buildWav({ durationMs: 60_100 });
      const tooLong = await fetch(`${ctx.url}/api/voice/transcribe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: defaults, audio: wav61s.toString('base64') }),
      });
      assert.equal(tooLong.status, 400);

      // Invalid WAV formats -> 400
      const wav = buildWav();
      const duplicates = [wav.subarray(12, 36), wav.subarray(36)].map(chunk => {
        const duplicate = Buffer.concat([wav, chunk]);
        duplicate.writeUInt32LE(duplicate.length - 8, 4);
        return { audio: duplicate.toString('base64') };
      });
      const badPayloads = [
        ...duplicates,
        { audio: '' },
        { audio: `data:audio/wav;base64,${buildWav().toString('base64')}` },
        { audio: 'not-valid-base64!!!' },
        { audio: Buffer.from('NOT_A_WAV_FILE_AT_ALL_0000000000000000000000000').toString('base64') },
        { audio: buildWav({ sampleRate: 44_100 }).toString('base64') },
        { audio: buildWav({ channels: 2 }).toString('base64') },
        { audio: buildWav({ bitsPerSample: 8 }).toString('base64') },
        { audio: buildWav({ audioFormat: 3 }).toString('base64') },
        { audio: buildWav({ durationMs: 0 }).toString('base64') },
      ];
      for (const payload of badPayloads) {
        const res = await fetch(`${ctx.url}/api/voice/transcribe`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ expected: defaults, ...payload }),
        });
        assert.equal(res.status, 400, `expected 400 for invalid audio payload`);
      }

      // > MAX_VOICE_TRANSCRIBE_BYTES on /api/voice/transcribe -> 413
      const hugeTranscribe = JSON.stringify({ expected: defaults, audio: 'A'.repeat(MAX_VOICE_TRANSCRIBE_BYTES + 128) });
      const res413 = await fetch(`${ctx.url}/api/voice/transcribe`, {
        method: 'POST',
        headers,
        body: hugeTranscribe,
      });
      assert.equal(res413.status, 413);
      assert.deepEqual(await res413.json(), { error: 'Payload too large' });

      const chunked = await fetch(`${ctx.url}/api/voice/transcribe`, {
        method: 'POST',
        headers,
        duplex: 'half',
        body: new Blob([hugeTranscribe, ' '.repeat(128 * 1024)]).stream(),
      });
      assert.equal(chunked.status, 413);
      assert.deepEqual(await chunked.json(), { error: 'Payload too large' });

      // Other voice routes stay capped at 1 MiB -> 413
      const bigSettings = JSON.stringify({ voice: 'x'.repeat(1024 * 1024 + 128) });
      const settings413 = await fetch(`${ctx.url}/api/voice/settings`, {
        method: 'POST',
        headers,
        body: bigSettings,
      });
      assert.equal(settings413.status, 413);
    } finally {
      await ctx.close();
    }
  });

  it('synthesizes speech via Groq Orpheus and DeepSeek TTS, and rejects windows TTS on /api/voice/speak', async () => {
    const calls = [];
    const fakeWav = buildWav({ durationMs: 50 });
    const mockFetch = async (url, init) => {
      calls.push({
        url,
        method: init.method,
        headers: init.headers,
        body: JSON.parse(init.body),
      });
      return new Response(fakeWav, {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      });
    };

    const ctx = await startVoiceTestServer({ fetchImpl: mockFetch });
    const headers = { 'x-relie-token': ctx.token, 'content-type': 'application/json' };

    try {
      // Default tts is windows -> 400
      const winRes = await fetch(`${ctx.url}/api/voice/speak`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: defaults, text: 'Hello' }),
      });
      assert.equal(winRes.status, 400);

      // Groq Orpheus with default voice ('autumn')
      await fetch(`${ctx.url}/api/voice/settings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          tts: 'groq',
          voice: '',
          groqKey: 'gsk_tts_key_12345678',
          deepseekKey: 'sk-tts-key-87654321',
        }),
      });

      const groqDefault = await fetch(`${ctx.url}/api/voice/speak`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: groqBinding, text: 'Hello from Orpheus' }),
      });
      assert.equal(groqDefault.status, 200);
      assert.deepEqual(await groqDefault.json(), {
        audio: fakeWav.toString('base64'),
        mime: 'audio/wav',
      });
      assert.equal(calls[0].url, GROQ_SPEECH_URL);
      assert.equal(calls[0].headers.authorization, 'Bearer gsk_tts_key_12345678');
      assert.deepEqual(calls[0].body, {
        model: GROQ_TTS_ENGLISH_MODEL,
        input: 'Hello from Orpheus',
        voice: 'autumn',
        response_format: 'wav',
      });

      // Groq Orpheus Arabic voice selects arabic model
      await fetch(`${ctx.url}/api/voice/settings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ voice: 'fahad' }),
      });
      const groqArabic = await fetch(`${ctx.url}/api/voice/speak`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: { ...groqBinding, voice: 'fahad' }, text: 'Marhaba' }),
      });
      assert.equal(groqArabic.status, 200);
      assert.equal(calls[1].body.model, GROQ_TTS_ARABIC_MODEL);
      assert.equal(calls[1].body.voice, 'fahad');

      // Groq Orpheus > 200 chars -> 400
      const groqTooLong = await fetch(`${ctx.url}/api/voice/speak`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: { ...groqBinding, voice: 'fahad' }, text: 'a'.repeat(MAX_GROQ_TTS_CHARS + 1) }),
      });
      assert.equal(groqTooLong.status, 400);

      // DeepSeek TTS with default voice ('stella') and custom voice ('tide')
      await fetch(`${ctx.url}/api/voice/settings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ tts: 'deepseek' }),
      });
      const dsDefault = await fetch(`${ctx.url}/api/voice/speak`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: { ...defaults, tts: 'deepseek' }, text: 'Hello from DeepSeek' }),
      });
      assert.equal(dsDefault.status, 200);
      assert.deepEqual(await dsDefault.json(), {
        audio: fakeWav.toString('base64'),
        mime: 'audio/wav',
      });
      assert.equal(calls[2].url, DEEPSEEK_TTS_URL);
      assert.equal(calls[2].headers.authorization, 'Bearer sk-tts-key-87654321');
      assert.deepEqual(calls[2].body, {
        text: 'Hello from DeepSeek',
        voice_id: 'stella',
        format: 'wav',
      });

      await fetch(`${ctx.url}/api/voice/settings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ voice: 'tide' }),
      });
      const dsTide = await fetch(`${ctx.url}/api/voice/speak`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: { ...defaults, tts: 'deepseek', voice: 'tide' }, text: 'Second line' }),
      });
      assert.equal(dsTide.status, 200);
      assert.equal(calls[3].body.voice_id, 'tide');

      const speak = text => fetch(ctx.url + '/api/voice/speak', {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: { ...defaults, tts: 'deepseek', voice: 'tide' }, text }),
      });
      for (const text of ['汉'.repeat(5000), '😀'.repeat(10000), '𠀀'.repeat(4999) + '😀a']) {
        assert.equal((await speak(text)).status, 200);
        assert.equal(calls.at(-1).body.text, text);
      }
      for (const text of ['汉'.repeat(5001), '😀'.repeat(10001), '𠀀'.repeat(5000) + 'a']) {
        assert.equal((await speak(text)).status, 400);
      }
      assert.equal(calls.length, 7);
    } finally {
      await ctx.close();
    }
  });

  it('redacts secrets in upstream errors, enforces timeouts, and bounds upstream response sizes', async () => {
    const groqSecret = 'gsk_leak_test_secret_99999999';
    let mode = 'auth-fail';

    const mockFetch = async (_url, init) => {
      if (mode === 'auth-fail') {
        return new Response(`invalid key ${groqSecret}`, { status: 401 });
      }
      if (mode === 'rate-limit') {
        return new Response('slow down', { status: 429 });
      }
      if (mode === 'echo') {
        return Response.json({ text: `echo ${groqSecret}` });
      }
      if (mode === 'server-leak') {
        return new Response(
          JSON.stringify({ error: { message: `Upstream rejected Bearer ${groqSecret} and sk-other_secret_123456` } }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        );
      }
      if (mode === 'slow-body') {
        // Headers arrive immediately. The body deliberately ignores the abort signal.
        return new Response(new ReadableStream({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(Buffer.from('{"text":"late"}'));
              controller.close();
            }, 160);
          },
        }));
      }
      if (mode === 'timeout') {
        return await new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (mode === 'oversized-header') {
        return new Response('ok', {
          status: 200,
          headers: { 'content-length': String(MAX_AUDIO_RESPONSE_BYTES + 1) },
        });
      }
      return new Response('{}', { status: 200 });
    };

    const ctx = await startVoiceTestServer({ fetchImpl: mockFetch, timeoutMs: 40 });
    const headers = { 'x-relie-token': ctx.token, 'content-type': 'application/json' };
    const wavBase64 = buildWav().toString('base64');

    try {
      await fetch(`${ctx.url}/api/voice/settings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ stt: 'groq', tts: 'groq', groqKey: groqSecret }),
      });

      // Upstream 401 -> 502 without leaking key
      mode = 'auth-fail';
      const authRes = await fetch(`${ctx.url}/api/voice/transcribe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: groqBinding, audio: wavBase64 }),
      });
      assert.equal(authRes.status, 502);
      const authBody = await authRes.text();
      assert.ok(!authBody.includes(groqSecret));

      // Upstream 429 -> 429
      mode = 'rate-limit';
      const rlRes = await fetch(`${ctx.url}/api/voice/transcribe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: groqBinding, audio: wavBase64 }),
      });
      assert.equal(rlRes.status, 429);

      // Upstream 500 echoing secrets -> 502 with [REDACTED]
      mode = 'server-leak';
      const leakRes = await fetch(`${ctx.url}/api/voice/transcribe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: groqBinding, audio: wavBase64 }),
      });
      assert.equal(leakRes.status, 502);
      const leakBody = await leakRes.text();
      assert.ok(!leakBody.includes(groqSecret), 'groqKey must be redacted');
      assert.ok(!leakBody.includes('sk-other_secret_123456'), 'sk- pattern must be redacted');
      assert.match(leakBody, /\[REDACTED\]/);

      mode = 'echo';
      const echo = await fetch(`${ctx.url}/api/voice/transcribe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: groqBinding, audio: wavBase64 }),
      });
      assert.deepEqual(await echo.json(), { text: 'echo [REDACTED]' });
      const echoAudio = await fetch(`${ctx.url}/api/voice/speak`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: groqBinding, text: 'hello' }),
      });
      assert.equal(echoAudio.status, 502);
      assert.ok(!(await echoAudio.text()).includes(groqSecret));

      // Timeout -> 504
      mode = 'timeout';
      const timeoutRes = await fetch(`${ctx.url}/api/voice/transcribe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: groqBinding, audio: wavBase64 }),
      });
      assert.equal(timeoutRes.status, 504);

      mode = 'slow-body';
      for (const [route, payload] of [['transcribe', { audio: wavBase64 }], ['speak', { text: 'hello' }]]) {
        const late = await fetch(ctx.url + '/api/voice/' + route, {
          method: 'POST',
          headers,
          body: JSON.stringify({ expected: groqBinding, ...payload }),
        });
        assert.equal(late.status, 504);
      }

      // Oversized response -> 502
      mode = 'oversized-header';
      const bigRes = await fetch(`${ctx.url}/api/voice/speak`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expected: groqBinding, text: 'hello' }),
      });
      assert.equal(bigRes.status, 502);

      // Unit check on redactSecrets
      assert.equal(
        redactSecrets('Authorization: Bearer abc.def.ghi api_key=secret123456', ['my-key']),
        'Authorization: Bearer [REDACTED] api_key=[REDACTED]',
      );

      // Accurate provider errors (no double-wrapping, external abort distinct from 504 timeout)
      assert.equal(JSON.parse(authBody).error, 'Groq STT authentication failed');
      assert.match(JSON.parse(leakBody).error, /^Groq STT error \(500\):/);
      const externalAc = new AbortController();
      externalAc.abort();
      await assert.rejects(
        () => transcribeWithGroq({
          audioBuffer: buildWav(),
          apiKey: groqSecret,
          fetchImpl: async () => new Response('{}'),
          signal: externalAc.signal,
        }),
        (err) => err.aborted === true && err.status !== 504 && /cancelled/i.test(err.message),
      );
    } finally {
      await ctx.close();
    }
  });

  it('assembles sequential live PCM16 WAV chunks, enforces bounds/TTL/ordering, and preserves legacy single WAV', async () => {
    let clock = 10_000;
    const sttInputs = [];
    const mockFetch = async (url, init) => {
      assert.equal(url, GROQ_TRANSCRIBE_URL);
      const file = init.body.get('file');
      sttInputs.push(Buffer.from(await file.arrayBuffer()));
      return Response.json({ text: `assembled ${sttInputs.length}` });
    };

    const ctx = await startVoiceTestServer({
      fetchImpl: mockFetch,
      streamTtlMs: 500,
      now: () => clock,
    });
    const post = (route, body) => fetch(`${ctx.url}/api/voice/${route}`, {
      method: 'POST',
      headers: { 'x-relie-token': ctx.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    try {
      assert.equal((await post('settings', { stt: 'groq', groqKey: 'gsk_live_stream_12345678' })).status, 200);

      // Chunked sequential live assembly (0 -> 1 -> 2 final)
      const c0 = buildWav({ durationMs: 100, fillByte: 0x11 });
      const c1 = buildWav({ durationMs: 100, fillByte: 0x22 });
      const c2 = buildWav({ durationMs: 100, fillByte: 0x33 });
      const epoch1 = 1_700_000_000_000_001;

      assert.equal((await post('interrupt', { expected: defaults, epoch: epoch1 })).status, 200);
      const r0 = await post('transcribe', { expected: defaults, epoch: epoch1, seq: 0, final: false, audio: c0.toString('base64') });
      assert.equal(r0.status, 200);
      assert.deepEqual(await r0.json(), { ok: true });
      assert.equal(sttInputs.length, 0, 'non-final chunk must never invoke STT');

      const r1 = await post('transcribe', { expected: defaults, epoch: epoch1, seq: 1, final: false, audio: c1.toString('base64') });
      assert.equal(r1.status, 200);
      assert.deepEqual(await r1.json(), { ok: true });
      assert.equal(sttInputs.length, 0, 'non-final chunk must never invoke STT');

      // Identical duplicate non-final chunk is idempotent (200), while conflicting replay and gap return 409
      const dupOk = await post('transcribe', { expected: defaults, epoch: epoch1, seq: 1, final: false, audio: c1.toString('base64') });
      assert.equal(dupOk.status, 200);
      assert.deepEqual(await dupOk.json(), { ok: true });
      assert.equal((await post('transcribe', { expected: defaults, epoch: epoch1, seq: 1, final: false, audio: c0.toString('base64') })).status, 409);
      assert.equal((await post('transcribe', { expected: defaults, epoch: epoch1, seq: 1, final: true, audio: c1.toString('base64') })).status, 409);
      assert.equal((await post('transcribe', { expected: defaults, epoch: epoch1, seq: 3, final: true, audio: c2.toString('base64') })).status, 409);

      const r2 = await post('transcribe', { expected: defaults, epoch: epoch1, seq: 2, final: true, audio: c2.toString('base64') });
      assert.equal(r2.status, 200);
      assert.deepEqual(await r2.json(), { text: 'assembled 1' });
      assert.equal(sttInputs.length, 1);

      // Identical final replay returns cached transcript without re-invoking STT; conflicting replay returns 409
      const r2Replay = await post('transcribe', { expected: defaults, epoch: epoch1, seq: 2, final: true, audio: c2.toString('base64') });
      assert.equal(r2Replay.status, 200);
      assert.deepEqual(await r2Replay.json(), { text: 'assembled 1' });
      assert.equal(sttInputs.length, 1, 'cached final replay must not re-invoke STT');
      assert.equal((await post('transcribe', { expected: defaults, epoch: epoch1, seq: 2, final: true, audio: c0.toString('base64') })).status, 409);
      assert.equal((await post('transcribe', { expected: defaults, epoch: epoch1, seq: 2, final: false, audio: c2.toString('base64') })).status, 409);

      // Verify assembled WAV header and exact concatenated PCM bytes
      const assembled = sttInputs[0];
      assert.equal(assembled.toString('ascii', 0, 4), 'RIFF');
      assert.equal(assembled.toString('ascii', 8, 12), 'WAVE');
      const expectedPcm = Buffer.concat([c0.subarray(44), c1.subarray(44), c2.subarray(44)]);
      assert.equal(assembled.readUInt32LE(40), expectedPcm.length);
      assert.deepEqual(assembled.subarray(44), expectedPcm);

      // Late packet for already-finalized epoch -> 409
      assert.equal((await post('transcribe', { expected: defaults, epoch: epoch1, seq: 3, final: true, audio: c2.toString('base64') })).status, 409);

      // Buffer TTL expiration
      const epoch2 = epoch1 + 100;
      assert.equal((await post('transcribe', { expected: defaults, epoch: epoch2, seq: 0, final: false, audio: c0.toString('base64') })).status, 200);
      clock += 600;
      assert.equal((await post('transcribe', { expected: defaults, epoch: epoch2, seq: 1, final: true, audio: c1.toString('base64') })).status, 409);

      // Bounded total duration (> 60s across chunks rejected with 400)
      const epoch3 = epoch2 + 100;
      const big40s = buildWav({ durationMs: 40_000, fillByte: 0x01 }).toString('base64');
      assert.equal((await post('transcribe', { expected: defaults, epoch: epoch3, seq: 0, final: false, audio: big40s })).status, 200);
      assert.equal((await post('transcribe', { expected: defaults, epoch: epoch3, seq: 1, final: true, audio: big40s })).status, 400);

      // Invalid epoch/seq/final rejected with 400
      for (const bad of [
        { epoch: 0, seq: 0, final: true },
        { epoch: -1, seq: 0, final: true },
        { epoch: 1.5, seq: 0, final: true },
        { epoch: Number.MAX_SAFE_INTEGER + 1, seq: 0, final: true },
        { epoch: epoch3 + 10, seq: -1, final: true },
        { epoch: epoch3 + 10, seq: 0, final: 'yes' },
      ]) {
        assert.equal((await post('transcribe', { expected: defaults, audio: c0.toString('base64'), ...bad })).status, 400);
      }

      // Legacy single WAV (no epoch/seq/final) still works
      const legacy = await post('transcribe', { expected: defaults, audio: c0.toString('base64') });
      assert.equal(legacy.status, 200);
      assert.deepEqual(await legacy.json(), { text: 'assembled 2' });

      // Bound session rejects live chunks (standalone Island only) while preserving legacy single WAV
      const bound = { ...defaults, sessionId: 'sess-bound-1' };
      assert.equal((await post('settings', { sessionId: 'sess-bound-1' })).status, 200);
      assert.equal((await post('transcribe', { expected: bound, epoch: epoch3 + 20, seq: 0, final: true, audio: c0.toString('base64') })).status, 400);
      const boundLegacy = await post('transcribe', { expected: bound, audio: c0.toString('base64') });
      assert.equal(boundLegacy.status, 200);
      assert.deepEqual(await boundLegacy.json(), { text: 'assembled 3' });
    } finally {
      await ctx.close();
    }
  });

  it('aborts superseded and disconnected STT, validates binding before interrupt, and handles reordered epochs', async () => {
    const signals = [];
    let callCount = 0;
    const mockFetch = async (_url, init) => {
      callCount += 1;
      const idx = callCount;
      signals.push(init.signal);
      if (idx === 1 || idx === 3) {
        return await new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return Response.json({ text: `ok-${idx}` });
    };

    const ctx = await startVoiceTestServer({ fetchImpl: mockFetch, timeoutMs: 5_000 });
    const post = (route, body, extra = {}) => fetch(`${ctx.url}/api/voice/${route}`, {
      method: 'POST',
      headers: { 'x-relie-token': ctx.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...extra,
    });
    const wavBase64 = buildWav({ durationMs: 100 }).toString('base64');

    try {
      assert.equal((await post('settings', { stt: 'groq', groqKey: 'gsk_race_stt_12345678' })).status, 200);

      // Start STT for epoch 1000
      const epoch1 = 1_700_000_000_001_000;
      const req1 = post('transcribe', { expected: defaults, epoch: epoch1, seq: 0, final: true, audio: wavBase64 });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(signals.length, 1);
      assert.equal(signals[0].aborted, false);

      // Stale binding on /api/voice/interrupt must fail (409) BEFORE interrupting epoch 1000
      const badInterrupt = await post('interrupt', { expected: { ...defaults, stt: 'deepseek' }, epoch: epoch1 + 500 });
      assert.equal(badInterrupt.status, 409);
      assert.equal(signals[0].aborted, false, 'stale binding must not abort in-flight STT');

      // Reordered packet: live transcribe for epoch 2000 arrives BEFORE interrupt(2000)
      const epoch2 = epoch1 + 1_000;
      const req2 = post('transcribe', { expected: defaults, epoch: epoch2, seq: 0, final: true, audio: wavBase64 });
      const [res1, res2] = await Promise.all([req1, req2]);
      assert.equal(signals[0].aborted, true, 'newer epoch must abort old STT');
      assert.equal(res1.status, 409);
      assert.equal(res2.status, 200);
      assert.deepEqual(await res2.json(), { text: 'ok-2' });

      // Delayed interrupt for epoch 1000 or same epoch 2000 returns {ok:true} and does not downgrade epoch
      const lateInterrupt = await post('interrupt', { expected: defaults, epoch: epoch1 });
      assert.equal(lateInterrupt.status, 200);
      assert.deepEqual(await lateInterrupt.json(), { ok: true });
      assert.equal((await post('transcribe', { expected: defaults, epoch: epoch1 + 1, seq: 0, final: true, audio: wavBase64 })).status, 409);

      // Client disconnect aborts upstream STT fetch
      const epoch3 = epoch2 + 1_000;
      const clientAc = new AbortController();
      const req3 = post(
        'transcribe',
        { expected: defaults, epoch: epoch3, seq: 0, final: true, audio: wavBase64 },
        { signal: clientAc.signal },
      ).catch((err) => err);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(signals.length, 3);
      assert.equal(signals[2].aborted, false);
      clientAc.abort();
      await req3;
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(signals[2].aborted, true, 'client disconnect must abort upstream STT');
    } finally {
      await ctx.close();
    }
  });

  it('aborts superseded brain turns/retries, guards writes/lock ownership, and prevents stale confirmations', async () => {
    const brainCalls = [];
    let mode = 'supersede-hang';
    const mockFetch = async (url, init) => {
      assert.equal(url, ISLAND_BRAIN_URL);
      const body = JSON.parse(init.body);
      const prompt = body.messages.at(-1)?.content ?? '';
      const entry = { body, signal: init.signal, prompt };
      brainCalls.push(entry);

      if (mode === 'supersede-hang' && prompt === 'first turn') {
        return await new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (mode === 'retry-abort' && prompt === 'retry me') {
        return new Response('temporary outage', { status: 500 });
      }
      if (mode === 'stale-confirm') {
        const hasToolMsg = body.messages.some((m) => m.role === 'tool');
        if (!hasToolMsg) {
          return Response.json({
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'tc-close',
                  type: 'function',
                  function: { name: 'close_session', arguments: JSON.stringify({ id: 'work-1' }) },
                }],
              },
            }],
          });
        }
        // Hang on the second round so epoch2 can supersede before the confirmation is spoken
        return await new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return Response.json({
        choices: [{ message: { role: 'assistant', content: `Reply to ${prompt}` } }],
      });
    };

    const ctx = await startVoiceTestServer({
      db: true,
      api: { closeSession: () => ({ closed: true }) },
      fetchImpl: mockFetch,
    });
    const post = (route, body) => fetch(`${ctx.url}/api/voice/${route}`, {
      method: 'POST',
      headers: { 'x-relie-token': ctx.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    try {
      assert.equal((await post('settings', { stt: 'groq', groqKey: 'gsk_brain_race_12345678' })).status, 200);
      createSession(ctx.db, { id: 'work-1', title: 'Work session', engine: 'claude' });

      // 1. Supersede in-flight brain turn: old turn aborts, never writes DB, never clears new turn's lock
      const e1 = 1_700_000_000_100_000;
      const e2 = e1 + 1_000;
      const p1 = post('message', { expected: defaults, standalone: true, epoch: e1, prompt: 'first turn' });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(brainCalls.length, 1);
      assert.equal(brainCalls[0].signal.aborted, false);

      assert.equal((await post('interrupt', { expected: defaults, epoch: e2 })).status, 200);
      const p2 = post('message', { expected: defaults, standalone: true, epoch: e2, prompt: 'second turn' });
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(brainCalls[0].signal.aborted, true, 'superseded brain call must receive abort signal');
      assert.equal(r1.status, 409);
      assert.equal(r2.status, 200);
      const body2 = await r2.json();
      assert.equal(body2.reply, 'Reply to second turn');

      const turnsAfterRace = getTurns(ctx.db, body2.id);
      assert.equal(turnsAfterRace.length, 2, 'only winning turn exchange may be persisted');
      assert.equal(turnsAfterRace[0].text, 'second turn');

      // 2. Abort retry backoff on supersession (must not perform second Groq attempt)
      mode = 'retry-abort';
      const e3 = e2 + 1_000;
      const e4 = e3 + 1_000;
      const callsBeforeRetry = brainCalls.length;
      const p3 = post('message', { expected: defaults, standalone: true, island: body2.id, epoch: e3, prompt: 'retry me' });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(brainCalls.length, callsBeforeRetry + 1);
      assert.equal((await post('interrupt', { expected: defaults, epoch: e4 })).status, 200);
      const r3 = await p3;
      assert.equal(r3.status, 409);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(brainCalls.length, callsBeforeRetry + 1, 'aborted retry must never issue second request');

      // 3. Stale confirmation from an aborted turn must never leak into the next turn
      mode = 'stale-confirm';
      const e5 = e4 + 1_000;
      const e6 = e5 + 1_000;
      const p5 = post('message', { expected: defaults, standalone: true, island: body2.id, epoch: e5, prompt: 'close work session' });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal((await post('interrupt', { expected: defaults, epoch: e6 })).status, 200);
      assert.equal((await p5).status, 409);

      mode = 'normal';
      const r6 = await post('message', { expected: defaults, standalone: true, island: body2.id, epoch: e6, prompt: 'yes' });
      assert.equal(r6.status, 200);
      const lastSystemMsgs = brainCalls.at(-1).body.messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n');
      assert.doesNotMatch(lastSystemMsgs, /Waiting for the user's yes or no/i, 'unheard confirmation must not leak');
    } finally {
      await ctx.close();
    }
  });

  it('ignores punctuation and wake-only transcripts, allows continuation, and cancels on explicit stop', async () => {
    let brainCalls = 0;
    const mockFetch = async (url, init) => {
      if (url === GROQ_TRANSCRIBE_URL) {
        return Response.json({ text: '...' });
      }
      brainCalls += 1;
      const body = JSON.parse(init.body);
      const prompt = body.messages.at(-1)?.content ?? '';
      return Response.json({
        choices: [{ message: { role: 'assistant', content: `Answered: ${prompt}` } }],
      });
    };

    const ctx = await startVoiceTestServer({ db: true, fetchImpl: mockFetch });
    const post = (route, body) => fetch(`${ctx.url}/api/voice/${route}`, {
      method: 'POST',
      headers: { 'x-relie-token': ctx.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    try {
      assert.equal((await post('settings', { stt: 'groq', groqKey: 'gsk_wake_only_12345678' })).status, 200);

      // Punctuation-only STT returns empty text
      const sttRes = await post('transcribe', { expected: defaults, audio: buildWav().toString('base64') });
      assert.equal(sttRes.status, 200);
      assert.deepEqual(await sttRes.json(), { text: '' });

      // Punctuation-only and wake-only (including repeated Hey Relie) never call brain and allow continuation
      let epoch = 1_700_000_000_200_000;
      for (const prompt of ['...', '?!', 'Hey Relie', 'Hey, Relie!', 'Hey Relie, hey Relie.', 'Relie', 'Okay Relie']) {
        epoch += 100;
        const res = await post('message', { expected: defaults, standalone: true, epoch, prompt });
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.reply, '');
        assert.equal(data.ignored, true);
        assert.equal(data.continueListening, true);
      }
      assert.equal(brainCalls, 0, 'punctuation and wake-only transcripts must never invoke brain');

      // Continuation works seamlessly
      epoch += 100;
      const realRes = await post('message', { expected: defaults, standalone: true, epoch, prompt: 'Hey Relie, check my goals' });
      assert.equal(realRes.status, 200);
      const realData = await realRes.json();
      assert.equal(realData.reply, 'Answered: Hey Relie, check my goals');
      assert.equal(brainCalls, 1);

      // Explicit stop cancels without invoking brain
      for (const stopPrompt of ['stop', 'Hey Relie, stop', 'never mind']) {
        epoch += 100;
        const stopRes = await post('message', { expected: defaults, standalone: true, island: realData.id, epoch, prompt: stopPrompt });
        assert.equal(stopRes.status, 200);
        const stopData = await stopRes.json();
        assert.equal(stopData.reply, '');
        assert.equal(stopData.cancelled, true);
        assert.equal(stopData.continueListening, false);
      }
      assert.equal(brainCalls, 1, 'explicit stop must never invoke brain');
    } finally {
      await ctx.close();
    }
  });

  it('supports probe/resume/commit/stop protocol, waitForSpeech gate, wake-only empty final, and probe expiry', async () => {
    const sttCalls = [];
    let sttResponse = 'Hey Relie';
    let hangSttForEpoch = null;
    const mockFetch = async (url, init) => {
      assert.equal(url, GROQ_TRANSCRIBE_URL);
      sttCalls.push({ signal: init.signal });
      if (hangSttForEpoch) {
        hangSttForEpoch = null;
        return await new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return Response.json({ text: sttResponse });
    };

    let gateEnteredResolve = null;
    let waitForSpeechObservations = [];
    let holdBrainUntil = null;
    const stubAnswerIsland = async ({ prompt, signal, waitForSpeech }) => {
      assert.equal(typeof waitForSpeech, 'function', 'answerIsland must receive waitForSpeech async function');
      if (holdBrainUntil) {
        const ready = holdBrainUntil;
        holdBrainUntil = null;
        await ready;
      }
      if (gateEnteredResolve) {
        const notify = gateEnteredResolve;
        gateEnteredResolve = null;
        notify();
      }
      await waitForSpeech();
      waitForSpeechObservations.push({ prompt, abortedAfterWait: signal.aborted });
      if (signal.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      return { text: `Done: ${prompt}`, metrics: { model: 'stub', toolRounds: 0, tools: [] } };
    };

    const ctx = await startVoiceTestServer({
      db: true,
      fetchImpl: mockFetch,
      probeTtlMs: 120,
      answerIsland: stubAnswerIsland,
    });
    const post = (route, body) => fetch(`${ctx.url}/api/voice/${route}`, {
      method: 'POST',
      headers: { 'x-relie-token': ctx.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const wavBase64 = buildWav({ durationMs: 100 }).toString('base64');

    try {
      assert.equal((await post('settings', { stt: 'groq', groqKey: 'gsk_probe_proto_12345678' })).status, 200);

      // Invalid interrupt mode rejected with 400
      assert.equal((await post('interrupt', { expected: defaults, epoch: 100, mode: 'bogus' })).status, 400);

      // 1. Probe pauses old run without aborting; newer probe replaces old probe; wake-only final -> {text:''}; resume releases old run
      const e1 = 1_700_000_001_000_000;
      const p1 = e1 + 100;
      const p2 = e1 + 200;

      let releaseHold1;
      holdBrainUntil = new Promise((r) => { releaseHold1 = r; });
      const entered1 = new Promise((r) => { gateEnteredResolve = r; });

      const msg1 = post('message', { expected: defaults, standalone: true, epoch: e1, prompt: 'long task 1' });
      await new Promise((r) => setTimeout(r, 25));

      // Start probe p1 on VAD start (pauses waitForSpeech, does not abort e1)
      assert.equal((await post('interrupt', { expected: defaults, epoch: p1, mode: 'probe' })).status, 200);
      releaseHold1();
      await entered1;
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(waitForSpeechObservations.length, 0, 'old run must remain paused at waitForSpeech while probing');

      // Start tentative STT on p1 that hangs, then replace with newer probe p2
      hangSttForEpoch = p1;
      const staleProbeStt = post('transcribe', {
        expected: defaults, epoch: p1, seq: 0, final: true, tentative: true, audio: wavBase64,
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(sttCalls.at(-1).signal.aborted, false);

      assert.equal((await post('interrupt', { expected: defaults, epoch: p2, mode: 'probe' })).status, 200);
      assert.equal((await staleProbeStt).status, 409, 'newer probe must replace and abort old probe STT');
      assert.equal(sttCalls.at(-1).signal.aborted, true);
      assert.equal(waitForSpeechObservations.length, 0, 'old run must remain paused across probe replacement');

      // Delayed resume for old probe p1 must NOT release active probe p2
      assert.equal((await post('interrupt', { expected: defaults, epoch: p1, mode: 'resume' })).status, 200);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(waitForSpeechObservations.length, 0, 'stale resume must not release newer probe');

      // Probe p2 final wake-only transcript returns {text:''} without aborting e1
      sttResponse = 'Hey, Relie!';
      const p2Res = await post('transcribe', {
        expected: defaults, epoch: p2, seq: 0, final: true, tentative: true, audio: wavBase64,
      });
      assert.equal(p2Res.status, 200);
      assert.deepEqual(await p2Res.json(), { text: '' });

      // Resume p2 releases old run cleanly (not aborted)
      assert.equal((await post('interrupt', { expected: defaults, epoch: p2, mode: 'resume' })).status, 200);
      const r1 = await msg1;
      assert.equal(r1.status, 200);
      const d1 = await r1.json();
      assert.equal(d1.reply, 'Done: long task 1');
      assert.deepEqual(waitForSpeechObservations.at(-1), { prompt: 'long task 1', abortedAfterWait: false });

      // 2. Bounded probe expiry releases paused run without deadlock
      const e2 = e1 + 1_000;
      const p3 = e2 + 100;
      let releaseHold2;
      holdBrainUntil = new Promise((r) => { releaseHold2 = r; });
      const entered2 = new Promise((r) => { gateEnteredResolve = r; });

      const msg2 = post('message', { expected: defaults, standalone: true, island: d1.id, epoch: e2, prompt: 'expiry task' });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal((await post('interrupt', { expected: defaults, epoch: p3, mode: 'probe' })).status, 200);
      releaseHold2();
      await entered2;
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(waitForSpeechObservations.length, 1, 'paused before probeTtlMs expiry');

      // Wait for bounded expiry (probeTtlMs = 120ms)
      const r2 = await msg2;
      assert.equal(r2.status, 200);
      assert.equal((await r2.json()).reply, 'Done: expiry task');
      assert.deepEqual(waitForSpeechObservations.at(-1), { prompt: 'expiry task', abortedAfterWait: false });

      // 3. Commit aborts old run BEFORE releasing waitForSpeech
      const e3 = e2 + 1_000;
      const p4 = e3 + 100;
      let releaseHold3;
      holdBrainUntil = new Promise((r) => { releaseHold3 = r; });
      const entered3 = new Promise((r) => { gateEnteredResolve = r; });

      const msg3 = post('message', { expected: defaults, standalone: true, island: d1.id, epoch: e3, prompt: 'commit-abort task' });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal((await post('interrupt', { expected: defaults, epoch: p4, mode: 'probe' })).status, 200);
      releaseHold3();
      await entered3;
      await new Promise((r) => setTimeout(r, 25));

      assert.equal((await post('interrupt', { expected: defaults, epoch: p4, mode: 'commit' })).status, 200);
      const r3 = await msg3;
      assert.equal(r3.status, 409);
      assert.deepEqual(waitForSpeechObservations.at(-1), { prompt: 'commit-abort task', abortedAfterWait: true });
    } finally {
      await ctx.close();
    }
  });

  it('allows transient final STT retry and enforces bounded final transcript cache', async () => {
    let sttAttempts = 0;
    let failNext = true;
    const mockFetch = async (url) => {
      assert.equal(url, GROQ_TRANSCRIBE_URL);
      sttAttempts += 1;
      if (failNext) {
        failNext = false;
        return new Response('temporary upstream error', { status: 503 });
      }
      return Response.json({ text: `transcribed-${sttAttempts}` });
    };

    const ctx = await startVoiceTestServer({ fetchImpl: mockFetch, maxFinalCache: 2 });
    const post = (route, body) => fetch(`${ctx.url}/api/voice/${route}`, {
      method: 'POST',
      headers: { 'x-relie-token': ctx.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    try {
      assert.equal((await post('settings', { stt: 'groq', groqKey: 'gsk_retry_cache_12345678' })).status, 200);

      const c0 = buildWav({ durationMs: 100, fillByte: 0x41 }).toString('base64');
      const c1 = buildWav({ durationMs: 100, fillByte: 0x42 }).toString('base64');
      const e1 = 1_700_000_002_000_000;

      assert.equal((await post('transcribe', { expected: defaults, epoch: e1, seq: 0, final: false, audio: c0 })).status, 200);
      // First final attempt fails transiently (502/503) — stream must remain retryable
      const failRes = await post('transcribe', { expected: defaults, epoch: e1, seq: 1, final: true, audio: c1 });
      assert.equal(failRes.status, 502);
      assert.equal(sttAttempts, 1);

      // Conflicting final retry is rejected with 409
      assert.equal((await post('transcribe', { expected: defaults, epoch: e1, seq: 1, final: true, audio: c0 })).status, 409);

      // Identical final retry succeeds without re-uploading chunk 0
      const okRes = await post('transcribe', { expected: defaults, epoch: e1, seq: 1, final: true, audio: c1 });
      assert.equal(okRes.status, 200);
      assert.deepEqual(await okRes.json(), { text: 'transcribed-2' });
      assert.equal(sttAttempts, 2);

      // Identical replay after success hits final transcript cache
      const cachedRes = await post('transcribe', { expected: defaults, epoch: e1, seq: 1, final: true, audio: c1 });
      assert.equal(cachedRes.status, 200);
      assert.deepEqual(await cachedRes.json(), { text: 'transcribed-2' });
      assert.equal(sttAttempts, 2);

      // Bounded cache (maxFinalCache: 2) accepts newer epochs without unbounded growth
      const e2 = e1 + 100;
      const e3 = e1 + 200;
      assert.equal((await post('transcribe', { expected: defaults, epoch: e2, seq: 0, final: true, audio: c0 })).status, 200);
      assert.equal((await post('transcribe', { expected: defaults, epoch: e3, seq: 0, final: true, audio: c0 })).status, 200);
      assert.equal((await post('transcribe', { expected: defaults, epoch: e3, seq: 0, final: true, audio: c0 })).status, 200);
      assert.equal(sttAttempts, 4, 'latest epoch remains cached');
    } finally {
      await ctx.close();
    }
  });

  it('preserves system-authored audit on abort after tools and clears confirmations on stop only', async () => {
    let seenWaiting = [];
    let toolRunDone = null;
    const stubAnswerIsland = async ({ prompt, confirmations, acted, signal }) => {
      seenWaiting.push(confirmations.list().map((w) => w.summary));
      if (prompt === 'propose close') {
        confirmations.propose('close_session', { id: 'w1' }, 't1', 'close work session');
        return { text: 'Should I close work session?', metrics: { model: 'stub', toolRounds: 1, tools: [] } };
      }
      if (prompt === 'act then abort') {
        acted.push('created goal Alpha');
        if (toolRunDone) toolRunDone();
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      }
      return { text: `Handled: ${prompt}`, metrics: { model: 'stub', toolRounds: 0, tools: [] } };
    };

    const ctx = await startVoiceTestServer({
      db: true,
      api: { getActivity: async () => null },
      answerIsland: stubAnswerIsland,
    });
    const post = (route, body) => fetch(`${ctx.url}/api/voice/${route}`, {
      method: 'POST',
      headers: { 'x-relie-token': ctx.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    try {
      assert.equal((await post('settings', { stt: 'groq', groqKey: 'gsk_audit_confirm_12345678' })).status, 200);

      // 1. Propose a confirmation, then verify probe/resume/commit do NOT clear it
      const e1 = 1_700_000_003_000_000;
      const r1 = await post('message', { expected: defaults, standalone: true, epoch: e1, prompt: 'propose close' });
      assert.equal(r1.status, 200);
      const { id: islandId } = await r1.json();

      assert.equal((await post('interrupt', { expected: defaults, epoch: e1 + 50, mode: 'probe' })).status, 200);
      assert.equal((await post('interrupt', { expected: defaults, epoch: e1 + 50, mode: 'resume' })).status, 200);
      assert.equal((await post('interrupt', { expected: defaults, epoch: e1 + 100, mode: 'commit' })).status, 200);

      const r2 = await post('message', { expected: defaults, standalone: true, island: islandId, epoch: e1 + 100, prompt: 'yes' });
      assert.equal(r2.status, 200);
      assert.deepEqual(seenWaiting.at(-1), ['close work session'], 'commit must NOT clear pending confirmations');

      // 2. Propose again, then verify mode='stop' DOES clear confirmations
      const e3 = e1 + 200;
      assert.equal((await post('message', { expected: defaults, standalone: true, island: islandId, epoch: e3, prompt: 'propose close' })).status, 200);
      assert.equal((await post('interrupt', { expected: defaults, epoch: e3 + 100, mode: 'stop' })).status, 200);
      assert.equal((await post('message', { expected: defaults, standalone: true, island: islandId, epoch: e3 + 200, prompt: 'yes' })).status, 200);
      assert.deepEqual(seenWaiting.at(-1), [], 'stop MUST clear pending confirmations');

      // 3. Abort after tool acted preserves audit turn with author='system' (no stale poll speech)
      const e4 = e3 + 300;
      const toolRan = new Promise((r) => { toolRunDone = r; });
      const pAct = post('message', { expected: defaults, standalone: true, island: islandId, epoch: e4, prompt: 'act then abort' });
      await toolRan;
      assert.equal((await post('interrupt', { expected: defaults, epoch: e4 + 100, mode: 'commit' })).status, 200);
      assert.equal((await pAct).status, 409);

      const sessionRes = await fetch(`${ctx.url}/api/sessions/${islandId}`, {
        headers: { 'x-relie-token': ctx.token },
      });
      assert.equal(sessionRes.status, 200);
      const sessionData = await sessionRes.json();
      const auditTurn = sessionData.turns.at(-1);
      assert.equal(auditTurn.role, 'assistant');
      assert.equal(auditTurn.author, 'system', 'audit turn must be system-authored so poller does not speak it');
      assert.match(auditTurn.text, /already ran: created goal Alpha/);
    } finally {
      await ctx.close();
    }
  });

  it('returns pollReply:true for agent-backed standalone, stops only owned superseded agent, and cleans orphans', async () => {
    const stopped = [];
    const closed = [];
    const sent = [];
    let createCount = 0;
    let resolveSlowCreate = null;

    let ctx;
    const api = {
      async createSession(opts) {
        createCount += 1;
        const id = `agent-standalone-${createCount}`;
        if (createCount === 2) {
          await new Promise((r) => { resolveSlowCreate = r; });
        }
        createSession(ctx.db, { id, title: 'Island Agent', engine: 'claude' });
        return { id, status: 'running', echoPrompt: opts.prompt.slice(-10) };
      },
      async sendMessage(id, prompt, opts) {
        sent.push({ id, prompt, opts });
        return { id, queued: false, replyPreview: 'ack' };
      },
      async stopSession(id) {
        stopped.push(id);
        return { ok: true };
      },
      async closeSession(id) {
        closed.push(id);
        return { ok: true };
      },
    };

    ctx = await startVoiceTestServer({ db: true, api });
    const post = (route, body) => fetch(`${ctx.url}/api/voice/${route}`, {
      method: 'POST',
      headers: { 'x-relie-token': ctx.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    try {
      // No Groq key configured -> agent-backed standalone path
      const e1 = 1_700_000_004_000_000;
      const r1 = await post('message', { expected: defaults, standalone: true, epoch: e1, prompt: 'start agent task' });
      assert.equal(r1.status, 200);
      const d1 = await r1.json();
      assert.equal(d1.id, 'agent-standalone-1');
      assert.equal(d1.pollReply, true);
      assert.equal(d1.status, 'running', 'agent reply fields must be preserved');

      // Probe must NOT stop the owned standalone agent
      assert.equal((await post('interrupt', { expected: defaults, epoch: e1 + 50, mode: 'probe' })).status, 200);
      assert.deepEqual(stopped, []);

      // Commit with newer epoch stops ONLY the owned superseded standalone agent
      assert.equal((await post('interrupt', { expected: defaults, epoch: e1 + 100, mode: 'commit' })).status, 200);
      assert.deepEqual(stopped, ['agent-standalone-1']);

      // Follow-up message to existing standalone agent returns pollReply:true and preserves reply fields
      const r2 = await post('message', { expected: defaults, standalone: true, island: 'agent-standalone-1', epoch: e1 + 100, prompt: 'follow up' });
      assert.equal(r2.status, 200);
      const d2 = await r2.json();
      assert.equal(d2.id, 'agent-standalone-1');
      assert.equal(d2.pollReply, true);
      assert.equal(d2.replyPreview, 'ack');

      // Stop mode stops owned standalone agent
      assert.equal((await post('interrupt', { expected: defaults, epoch: e1 + 200, mode: 'stop' })).status, 200);
      assert.deepEqual(stopped, ['agent-standalone-1', 'agent-standalone-1']);

      // Bound session interrupt must NEVER stop bound session
      const bound = { ...defaults, sessionId: 'user-bound-session' };
      assert.equal((await post('settings', { sessionId: 'user-bound-session' })).status, 200);
      assert.equal((await post('interrupt', { expected: bound, epoch: e1 + 300, mode: 'stop' })).status, 200);
      assert.deepEqual(stopped, ['agent-standalone-1', 'agent-standalone-1']);

      // Orphan cleanup when slow createSession resolves AFTER supersession
      assert.equal((await post('settings', { sessionId: '' })).status, 200);
      // Mark agent-standalone-1 closed in DB so standalone starts a fresh session
      ctx.db.prepare("UPDATE sessions SET status = 'closed' WHERE id = 'agent-standalone-1'").run();

      const eOrphan = e1 + 400;
      const pSlow = post('message', { expected: defaults, standalone: true, epoch: eOrphan, prompt: 'slow start' });
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(resolveSlowCreate, 'second createSession must be in flight');

      assert.equal((await post('interrupt', { expected: defaults, epoch: eOrphan + 100, mode: 'commit' })).status, 200);
      resolveSlowCreate();
      const orphanRes = await pSlow;
      assert.equal(orphanRes.status, 409);
      assert.ok(stopped.includes('agent-standalone-2'), 'orphan agent must be stopped');
      assert.ok(closed.includes('agent-standalone-2'), 'orphan agent must be closed');
    } finally {
      await ctx.close();
    }
  });
});
