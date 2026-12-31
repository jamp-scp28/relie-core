/**
 * Bounded HTTP clients for cloud voice providers:
 * - Groq Whisper Turbo (`whisper-large-v3-turbo`) for STT
 * - Groq Orpheus (`canopylabs/orpheus-v1-english` / `canopylabs/orpheus-arabic-saudi`) for TTS
 * - DeepSeek ASR (`/v1/tools/asr`) for STT
 * - DeepSeek TTS (`/v1/tools/tts`) for TTS
 */

// Shared inclusive Unicode 17 Script=Han ranges, also embedded in the island.
import { readFileSync } from "node:fs";
const hanRanges = JSON.parse(readFileSync(new URL("./han-17.json", import.meta.url), "utf8"));

export const GROQ_TRANSCRIBE_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
export const GROQ_SPEECH_URL = 'https://api.groq.com/openai/v1/audio/speech';
export const GROQ_STT_MODEL = 'whisper-large-v3-turbo';
export const GROQ_STT_HINT = 'Relie, Relie Island, Relie Core, Relie Web, goal, session, autopilot.';

/** Phrases Whisper invents for silence or noise; never send them as a request. */
const SILENCE_HALLUCINATIONS = new Set([
  'you', 'thank you', 'thanks', 'thank you very much', 'thanks for watching', 'thank you for watching',
  'bye', 'okay', 'so', 'uh', 'um', 'hmm',
]);

/** Empties a transcript that is punctuation-only or a known silence hallucination. */
export function dropSilenceHallucination(text) {
  const key = String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!key || SILENCE_HALLUCINATIONS.has(key)) return '';
  return String(text ?? '');
}
export const GROQ_TTS_ENGLISH_MODEL = 'canopylabs/orpheus-v1-english';
export const GROQ_TTS_ARABIC_MODEL = 'canopylabs/orpheus-arabic-saudi';
export const GROQ_TTS_DEFAULT_VOICE = 'autumn';
export const GROQ_TTS_ARABIC_VOICES = Object.freeze([
  'fahad',
  'sultan',
  'abdullah',
  'lulwa',
  'noura',
  'aisha',
]);

export const DEEPSEEK_ASR_URL = 'https://api.deepseek.com/v1/tools/asr';
export const DEEPSEEK_TTS_URL = 'https://api.deepseek.com/v1/tools/tts';
export const DEEPSEEK_TTS_DEFAULT_VOICE = 'stella';

export const MAX_GROQ_TTS_CHARS = 200;
export const MAX_DEEPSEEK_TTS_CHARS = 10_000;

export const DEFAULT_PROVIDER_TIMEOUT_MS = 30_000;
export const MAX_JSON_RESPONSE_BYTES = 256 * 1024; // 256 KiB
export const MAX_ERROR_RESPONSE_BYTES = 16 * 1024; // 16 KiB
export const MAX_AUDIO_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB

const GROQ_ARABIC_VOICE_SET = new Set(GROQ_TTS_ARABIC_VOICES);

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/**
 * Redacts explicit secret values and common API key / bearer token patterns from error strings.
 */
export function redactSecrets(input, secrets = []) {
  let text = String(input ?? '');
  const uniqueSecrets = [...new Set((secrets || []).filter((s) => typeof s === 'string' && s.trim().length > 0))]
    .map((s) => s.trim())
    .sort((a, b) => b.length - a.length);
  for (const secret of uniqueSecrets) {
    text = text.split(secret).join('[REDACTED]');
  }
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bgsk_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/(api[_-]?key\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]');
  return text;
}

function sanitizeErrorSnippet(raw, secrets = [], maxLen = 200) {
  const redacted = redactSecrets(raw, secrets)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (redacted.length <= maxLen) return redacted;
  return `${redacted.slice(0, maxLen - 3)}...`;
}

function normalizeAudioMime(contentTypeHeader, fallback = 'audio/wav') {
  if (typeof contentTypeHeader !== 'string' || !contentTypeHeader.trim()) return fallback;
  const base = contentTypeHeader.split(';')[0].trim().toLowerCase();
  if (!base || base === 'application/octet-stream') return fallback;
  if (base === 'audio/x-wav' || base === 'audio/wave' || base === 'audio/vnd.wave') return 'audio/wav';
  if (base.startsWith('audio/')) return base;
  return fallback;
}

async function fetchWithTimeout(fetchImpl, url, init, { timeoutMs, secrets, providerLabel, signal }, consume) {
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_PROVIDER_TIMEOUT_MS;
  const cancelledError = () => {
    const err = httpError(499, `${providerLabel} request cancelled`);
    err.name = 'AbortError';
    err.aborted = true;
    return err;
  };
  if (signal?.aborted) {
    throw cancelledError();
  }

  const controller = new AbortController();
  let timer;
  let timedOut = false;
  let cancelled = false;
  let onExternalAbort = null;

  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(httpError(504, providerLabel + ' request timed out'));
    }, effectiveTimeout);
  });

  const externalAbort = signal
    ? new Promise((_, reject) => {
        onExternalAbort = () => {
          cancelled = true;
          controller.abort(signal.reason);
          reject(cancelledError());
        };
        signal.addEventListener('abort', onExternalAbort, { once: true });
      })
    : null;

  async function request() {
    const response = await fetchImpl(url, {
      ...init,
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) await throwUpstreamError(response, { providerLabel, secrets });
    return consume(response, { providerLabel, secrets });
  }

  try {
    // Some transports ignore abort, including during body reads.
    const racers = externalAbort ? [request(), deadline, externalAbort] : [request(), deadline];
    return await Promise.race(racers);
  } catch (err) {
    if (cancelled || signal?.aborted) {
      throw cancelledError();
    }
    if (timedOut) {
      throw httpError(504, `${providerLabel} request timed out`);
    }
    if (Number.isInteger(err?.status)) throw err;
    const detail = sanitizeErrorSnippet(err?.message || 'network error', secrets);
    throw httpError(502, `${providerLabel} request failed: ${detail}`);
  } finally {
    clearTimeout(timer);
    if (signal && onExternalAbort) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function readBoundedBytes(response, maxBytes, providerLabel) {
  const contentLengthHeader = response?.headers?.get?.('content-length');
  if (contentLengthHeader != null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw httpError(502, `${providerLabel} response exceeded size limit`);
    }
  }

  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw httpError(502, `${providerLabel} response exceeded size limit`);
        }
        chunks.push(buf);
      }
      return Buffer.concat(chunks, total);
    } finally {
      reader.releaseLock?.();
    }
  }

  if (typeof response?.arrayBuffer === 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw httpError(502, `${providerLabel} response exceeded size limit`);
    }
    return buf;
  }

  if (typeof response?.text === 'function') {
    const buf = Buffer.from(await response.text(), 'utf8');
    if (buf.length > maxBytes) {
      throw httpError(502, `${providerLabel} response exceeded size limit`);
    }
    return buf;
  }

  throw httpError(502, `${providerLabel} returned an unreadable response`);
}

async function extractUpstreamErrorDetail(response, secrets) {
  try {
    const raw = (await readBoundedBytes(response, MAX_ERROR_RESPONSE_BYTES, 'Voice provider')).toString('utf8');
    if (!raw.trim()) return '';
    try {
      const parsed = JSON.parse(raw);
      const candidate =
        (typeof parsed?.error?.message === 'string' && parsed.error.message) ||
        (typeof parsed?.message === 'string' && parsed.message) ||
        (typeof parsed?.error === 'string' && parsed.error) ||
        raw;
      return sanitizeErrorSnippet(candidate, secrets);
    } catch {
      return sanitizeErrorSnippet(raw, secrets);
    }
  } catch {
    return '';
  }
}

async function throwUpstreamError(response, { providerLabel, secrets }) {
  const status = Number(response?.status) || 502;
  if (status === 401 || status === 403) {
    await response?.body?.cancel?.().catch(() => {});
    throw httpError(502, `${providerLabel} authentication failed`);
  }
  if (status === 429) {
    await response?.body?.cancel?.().catch(() => {});
    throw httpError(429, `${providerLabel} rate limit exceeded`);
  }
  if (status === 504) {
    await response?.body?.cancel?.().catch(() => {});
    throw httpError(504, `${providerLabel} request timed out`);
  }
  const detail = await extractUpstreamErrorDetail(response, secrets);
  throw httpError(
    502,
    detail ? `${providerLabel} error (${status}): ${detail}` : `${providerLabel} error (${status})`,
  );
}

async function parseAudioResponse(response, { providerLabel }) {
  return {
    audioBytes: await readBoundedBytes(response, MAX_AUDIO_RESPONSE_BYTES, providerLabel),
    mime: normalizeAudioMime(response.headers?.get?.('content-type')),
  };
}

async function parseJsonResponse(response, { providerLabel }) {
  const buf = await readBoundedBytes(response, MAX_JSON_RESPONSE_BYTES, providerLabel);
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw httpError(502, `${providerLabel} returned invalid JSON`);
  }
}

/**
 * Transcribes a mono 16kHz 16-bit WAV buffer using Groq Whisper Large v3 Turbo.
 */
export async function transcribeWithGroq({
  audioBuffer,
  apiKey,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
  language = '',
  signal,
} = {}) {
  const form = new FormData();
  form.append('file', new Blob([audioBuffer], { type: 'audio/wav' }), 'audio.wav');
  form.append('model', GROQ_STT_MODEL);
  form.append('response_format', 'json');
  // Auto-detection guesses wildly on short clips (English heard as Chinese).
  // The vocabulary hint also spells the assistant's name right ("Relie", not "Riley").
  form.append('temperature', '0');
  form.append('prompt', GROQ_STT_HINT);
  if (language) form.append('language', language);

  const data = await fetchWithTimeout(
    fetchImpl,
    GROQ_TRANSCRIBE_URL,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
      },
      body: form,
    },
    { timeoutMs, secrets: [apiKey], providerLabel: 'Groq STT', signal },
    parseJsonResponse,
  );
  if (typeof data?.text !== 'string') {
    throw httpError(502, 'Groq STT returned an unexpected response');
  }
  return { text: data.text.replaceAll(apiKey, '[REDACTED]') };
}

/**
 * Transcribes a mono 16kHz 16-bit WAV buffer using DeepSeek ASR (`/v1/tools/asr`).
 */
export async function transcribeWithDeepSeek({
  audioBuffer,
  apiKey,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
  signal,
} = {}) {
  const form = new FormData();
  form.append('file', new Blob([audioBuffer], { type: 'audio/wav' }), 'audio.wav');

  const data = await fetchWithTimeout(
    fetchImpl,
    DEEPSEEK_ASR_URL,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
      },
      body: form,
    },
    { timeoutMs, secrets: [apiKey], providerLabel: 'DeepSeek ASR', signal },
    parseJsonResponse,
  );
  if (typeof data?.text !== 'string') {
    throw httpError(502, 'DeepSeek ASR returned an unexpected response');
  }
  return { text: data.text.replaceAll(apiKey, '[REDACTED]') };
}

/**
 * Synthesizes speech using Groq Orpheus TTS (`canopylabs/orpheus-v1-english` or `orpheus-arabic-saudi`).
 */
export async function speakWithGroq({
  text,
  voice = '',
  apiKey,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
  signal,
} = {}) {
  if (text.length > MAX_GROQ_TTS_CHARS) {
    throw httpError(400, `Groq Orpheus supports at most ${MAX_GROQ_TTS_CHARS} characters per request`);
  }
  const resolvedVoice = voice || GROQ_TTS_DEFAULT_VOICE;
  const model = GROQ_ARABIC_VOICE_SET.has(resolvedVoice.toLowerCase())
    ? GROQ_TTS_ARABIC_MODEL
    : GROQ_TTS_ENGLISH_MODEL;

  const { audioBytes, mime } = await fetchWithTimeout(
    fetchImpl,
    GROQ_SPEECH_URL,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'audio/wav',
      },
      body: JSON.stringify({
        model,
        input: text,
        voice: resolvedVoice,
        response_format: 'wav',
      }),
    },
    { timeoutMs, secrets: [apiKey], providerLabel: 'Groq TTS', signal },
    parseAudioResponse,
  );
  if (audioBytes.includes(apiKey)) throw httpError(502, 'Groq TTS returned invalid audio');
  if (audioBytes.length === 0) {
    throw httpError(502, 'Groq TTS returned empty audio');
  }
  return {
    audio: audioBytes.toString('base64'),
    mime,
  };
}

/**
 * Synthesizes speech using DeepSeek TTS (`/v1/tools/tts`).
 */
export async function speakWithDeepSeek({
  text,
  voice = '',
  apiKey,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
  signal,
} = {}) {
  let billedChars = 0;
  for (const point of text) {
    const code = point.codePointAt(0);
    billedChars += hanRanges.some(([lo, hi]) => lo <= code && code <= hi) ? 2 : 1;
    if (billedChars > MAX_DEEPSEEK_TTS_CHARS) {
      throw httpError(400, `DeepSeek TTS supports at most ${MAX_DEEPSEEK_TTS_CHARS} billed characters per request`);
    }
  }
  const resolvedVoice = voice || DEEPSEEK_TTS_DEFAULT_VOICE;

  const { audioBytes, mime } = await fetchWithTimeout(
    fetchImpl,
    DEEPSEEK_TTS_URL,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'audio/wav',
      },
      body: JSON.stringify({
        text,
        voice_id: resolvedVoice,
        format: 'wav',
      }),
    },
    { timeoutMs, secrets: [apiKey], providerLabel: 'DeepSeek TTS', signal },
    parseAudioResponse,
  );
  if (audioBytes.includes(apiKey)) throw httpError(502, 'DeepSeek TTS returned invalid audio');
  if (audioBytes.length === 0) {
    throw httpError(502, 'DeepSeek TTS returned empty audio');
  }
  return {
    audio: audioBytes.toString('base64'),
    mime,
  };
}
