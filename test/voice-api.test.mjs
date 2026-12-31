import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildSettingsItems } from '../src/infra/settings.mjs';
import * as configSections from '../web/public/lib/config-sections.mjs';
import { MAX_VOICE_TRANSCRIBE_BYTES, startWebServer } from '../web/server/http.mjs';
import { createRoutes } from '../web/server/routes.mjs';
import { voiceSecretsPath, voiceSettingsPath } from '../web/server/voice.mjs';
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
  const pcmData = Buffer.alloc(dataSize);
  chunks.push(dataHeader, pcmData);

  const body = Buffer.concat(chunks);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 4, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WAVE', 8, 4, 'ascii');
  return Buffer.concat([riff, body]);
}

async function startVoiceTestServer({ api = {}, fetchImpl, timeoutMs = 5_000, token = 'voice-test-token-123456' } = {}) {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'relie-voice-test-'));
  const routes = createRoutes({
    api,
    db: null,
    workspace,
    voice: { fetchImpl, timeoutMs },
  });
  const server = await startWebServer({
    token,
    handle: ({ req, res, url, body }) => routes(req, res, url, body),
  });
  return {
    workspace,
    token,
    url: server.url,
    close: async () => {
      await server.close();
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
    } finally {
      await ctx.close();
    }
  });
});
