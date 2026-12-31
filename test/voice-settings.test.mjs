import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  VOICE_ISLAND_RELEASE_URL,
  VOICE_SETTINGS_DEFAULTS,
  VOICE_STT_OPTIONS,
  VOICE_TTS_OPTIONS,
  buildVoiceSettingsPatch,
  formatVoiceSessionOption,
  isVoiceSettingsPayload,
  matchesVoiceSettingsQuery,
  normalizeVoiceSettings,
  voiceHintForProvider,
} from '../web/public/lib/config-sections.mjs';
import { openConfigModal } from '../web/public/components/config-modal.mjs';
import { createFixture } from './fixtures/schema.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import { createRoutes } from '../web/server/routes.mjs';

function createMockDocument() {
  class MockNode {
    constructor(nodeType, tagName = null) {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.parentNode = null;
      this.childNodes = [];
      this.attributes = {};
      this.style = {};
      this.dataset = {};
      this.listeners = {};
      this.className = '';
      this.innerHTML = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.autofocus = false;
      this.type = '';
    }
    appendChild(child) {
      if (child.nodeType === 11) {
        for (const c of [...child.childNodes]) {
          c.parentNode = this;
          this.childNodes.push(c);
        }
      } else {
        child.parentNode = this;
        this.childNodes.push(child);
      }
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      this.parentNode?.removeChild(this);
    }
    replaceChildren(...nodes) {
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === 'type') this.type = String(v);
      if (k === 'disabled') this.disabled = true;
    }
    removeAttribute(k) {
      delete this.attributes[k];
      if (k === 'disabled') this.disabled = false;
    }
    getAttribute(k) {
      return this.attributes[k] ?? null;
    }
    addEventListener(type, fn) {
      this.listeners[type] = this.listeners[type] ?? [];
      this.listeners[type].push(fn);
    }
    removeEventListener(type, fn) {
      if (!this.listeners[type]) return;
      this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
    }
    dispatch(type, event = {}) {
      const ev = {
        target: this,
        preventDefault() {},
        stopPropagation() {},
        ...event,
      };
      for (const fn of [...(this.listeners[type] ?? [])]) {
        fn(ev);
      }
      return ev;
    }
    click() {
      if (this.disabled) return;
      return this.dispatch('click');
    }
    focus() {
      doc.activeElement = this;
    }
    contains(other) {
      if (other === this) return true;
      return this.childNodes.some((c) => c.contains?.(other));
    }
  }

  const doc = {
    activeElement: null,
    listeners: {},
    body: null,
    addEventListener(type, fn) {
      this.listeners[type] = this.listeners[type] ?? [];
      this.listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!this.listeners[type]) return;
      this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
    },
    createElement: (tag) => new MockNode(1, tag.toUpperCase()),
    createTextNode: (text) => {
      const n = new MockNode(3);
      n.textContent = String(text);
      return n;
    },
    createDocumentFragment: () => new MockNode(11),
  };
  doc.body = new MockNode(1, 'BODY');
  return doc;
}

function collectText(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent ?? '';
  if (node.innerHTML) return node.innerHTML;
  return (node.childNodes ?? []).map(collectText).join(' ');
}

function findAll(root, pred, out = []) {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const c of root.childNodes ?? []) findAll(c, pred, out);
  return out;
}

function findOne(root, pred) {
  return findAll(root, pred)[0] ?? null;
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

function sampleConfigPayload() {
  return {
    links: [],
    projects: [],
    loops: [],
    jobs: [],
    settings: [
      {
        key: 'permissionMode',
        label: 'Permission mode',
        kind: 'enum',
        value: 'auto',
        options: ['auto', 'acceptEdits', 'bypassPermissions', 'plan'],
        hint: 'default for claude & agy sessions',
      },
      {
        key: 'claudeModel',
        label: 'Claude model',
        kind: 'string',
        value: 'sonnet',
        hint: 'default model for new claude sessions',
      },
    ],
    notes: [],
    reminders: [],
    playbook: [],
    memories: [],
    brain: [],
    plans: [],
  };
}

function createVoiceHarness({
  initialVoice = {},
  initialSessions = [
    { id: 'sess-alpha-1234', title: 'Implement Voice Settings', project: 'Engineering', status: 'running' },
    { id: 'sess-beta-5678', shortTitle: 'Docs cleanup', title: 'Long docs cleanup title', status: 'idle' },
  ],
  voiceGetError = null,
  voicePostError = null,
} = {}) {
  const configState = sampleConfigPayload();
  let voiceState = {
    ...VOICE_SETTINGS_DEFAULTS,
    ...initialVoice,
  };
  let sessions = structuredClone(initialSessions);
  const gets = [];
  const calls = [];

  const fetchJson = async (path, opts = {}) => {
    const method = opts.method || 'GET';
    if (method === 'GET') {
      gets.push(path);
      if (path === '/api/config') return structuredClone(configState);
      if (path === '/api/voice/settings') {
        if (voiceGetError) throw new Error(voiceGetError);
        return structuredClone(voiceState);
      }
      if (path === '/api/session-index') {
        return { sessions: structuredClone(sessions) };
      }
      throw new Error(`Unexpected GET ${path}`);
    }
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    return call(path, body, method);
  };

  const call = async (path, body, method = 'POST') => {
    calls.push({ method, path, body: structuredClone(body) });
    if (path === '/api/voice/settings' && method === 'POST') {
      if (voicePostError) throw new Error(voicePostError);
      const next = { ...voiceState };
      if (body.stt !== undefined) next.stt = body.stt;
      if (body.tts !== undefined) next.tts = body.tts;
      if (body.voice !== undefined) next.voice = body.voice;
      if (body.sessionId !== undefined) next.sessionId = body.sessionId;
      if (body.groqKey !== undefined) next.groqConfigured = body.groqKey.length > 0;
      if (body.deepseekKey !== undefined) next.deepseekConfigured = body.deepseekKey.length > 0;
      voiceState = next;
      return structuredClone(voiceState);
    }
    if (path.startsWith('/api/config/settings/') && method === 'PATCH') {
      const key = path.split('/').pop();
      const item = configState.settings.find((s) => s.key === key);
      if (item && body[key] !== undefined) item.value = body[key];
      return { ok: true, item };
    }
    throw new Error(`Unexpected ${method} ${path}`);
  };

  return {
    fetchJson,
    call,
    gets,
    calls,
    getVoiceState: () => structuredClone(voiceState),
    setSessions: (next) => {
      sessions = structuredClone(next);
    },
  };
}

describe('Voice & Island pure helpers (config-sections.mjs)', () => {
  it('exports the expected release URL, provider options, and defaults', () => {
    assert.equal(
      VOICE_ISLAND_RELEASE_URL,
      'https://github.com/jamp-scp28/relie-core/releases/latest',
    );
    assert.deepEqual(
      VOICE_STT_OPTIONS.map((o) => o.value),
      ['groq', 'deepseek'],
    );
    assert.deepEqual(
      VOICE_TTS_OPTIONS.map((o) => o.value),
      ['windows', 'groq', 'deepseek'],
    );
    assert.deepEqual(VOICE_SETTINGS_DEFAULTS, {
      stt: 'groq',
      tts: 'windows',
      voice: '',
      groqConfigured: false,
      deepseekConfigured: false,
      sessionId: '',
      listenMode: 'ptt',
    });
  });

  it('normalizes voice settings safely and strips any key properties', () => {
    assert.deepEqual(normalizeVoiceSettings(null), VOICE_SETTINGS_DEFAULTS);
    assert.deepEqual(
      normalizeVoiceSettings({
        stt: 'invalid',
        tts: 'unknown',
        voice: '  Microsoft Zira Desktop  ',
        groqConfigured: 1,
        deepseekConfigured: 0,
        sessionId: '  sess-1  ',
        groqKey: 'gsk_secret_should_not_pass',
        deepseekKey: 'sk_secret_should_not_pass',
      }),
      {
        stt: 'groq',
        tts: 'windows',
        voice: 'Microsoft Zira Desktop',
        groqConfigured: true,
        deepseekConfigured: false,
        sessionId: 'sess-1',
        listenMode: 'ptt',
      },
    );
    assert.equal(isVoiceSettingsPayload({ stt: 'groq' }), true);
    assert.equal(isVoiceSettingsPayload({ links: [], settings: [] }), false);
  });

  it('builds partial voice patches, omits undefined keys, allows empty clear, and validates providers', () => {
    assert.deepEqual(buildVoiceSettingsPatch({ stt: 'deepseek' }), { stt: 'deepseek' });
    assert.deepEqual(buildVoiceSettingsPatch({ tts: 'groq', voice: '  Fritz-PlayAI  ' }), {
      tts: 'groq',
      voice: 'Fritz-PlayAI',
    });
    assert.deepEqual(buildVoiceSettingsPatch({ groqKey: '' }), { groqKey: '' });
    assert.deepEqual(buildVoiceSettingsPatch({ deepseekKey: '  sk-123  ' }), { deepseekKey: 'sk-123' });
    assert.equal('groqKey' in buildVoiceSettingsPatch({ stt: 'groq' }), false);
    assert.throws(() => buildVoiceSettingsPatch({ stt: 'windows' }), /Invalid STT provider/i);
    assert.throws(() => buildVoiceSettingsPatch({ tts: 'openai' }), /Invalid TTS provider/i);
  });

  it('provides provider-specific voice hints, session formatting, and query matching', () => {
    assert.match(voiceHintForProvider('windows').hint, /Windows/i);
    assert.match(voiceHintForProvider('groq').hint, /Groq/i);
    assert.match(voiceHintForProvider('deepseek').hint, /DeepSeek/i);

    const formatted = formatVoiceSessionOption({
      id: 'sess-alpha-1234',
      title: 'Implement Voice Settings',
      project: 'Engineering',
      status: 'running',
    });
    assert.match(formatted, /Implement Voice Settings/);
    assert.match(formatted, /@Engineering/);
    assert.match(formatted, /running/);

    assert.equal(matchesVoiceSettingsQuery(''), true);
    assert.equal(matchesVoiceSettingsQuery('island'), true);
    assert.equal(matchesVoiceSettingsQuery('push-to-talk'), true);
    assert.equal(matchesVoiceSettingsQuery('groq'), true);
    assert.equal(matchesVoiceSettingsQuery('claudeModel'), false);
  });
});

describe('Voice & Island Settings UI (voice-settings.mjs + config-modal.mjs)', () => {
  it('stays browser-safe with no node: built-in imports', () => {
    const src = readFileSync(
      join(process.cwd(), 'web', 'public', 'components', 'voice-settings.mjs'),
      'utf8',
    );
    assert.doesNotMatch(src, /from\s+['"]node:/);
  });

  it('loads /api/voice/settings and /api/session-index in Settings, renders all controls, and keeps existing settings behavior', async () => {
    const doc = createMockDocument();
    const harness = createVoiceHarness();
    let modal = null;

    try {
      modal = openConfigModal({
        doc,
        initialSection: 'settings',
        fetchJson: harness.fetchJson,
        call: harness.call,
      });

      await modal.ready;
      await flush();

      assert.ok(harness.gets.includes('/api/config'));
      assert.ok(harness.gets.includes('/api/voice/settings'));
      assert.ok(harness.gets.includes('/api/session-index'));

      // Existing settings rows still render and work
      const permSelect = findOne(
        modal.elements.paneBody,
        (n) => n.tagName === 'SELECT' && n.getAttribute('data-setting-key') === 'permissionMode',
      );
      assert.ok(permSelect, 'existing permissionMode setting is rendered');
      permSelect.value = 'plan';
      permSelect.dispatch('change');
      await flush();
      assert.deepEqual(harness.calls[0], {
        method: 'PATCH',
        path: '/api/config/settings/permissionMode',
        body: { permissionMode: 'plan' },
      });

      // Voice & Island section renders with defaults
      const voiceSection = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-section') === 'true',
      );
      assert.ok(voiceSection, 'Voice & Island section renders inside Settings');

      const sttSelect = findOne(voiceSection, (n) => n.getAttribute('data-voice-field') === 'stt');
      const ttsSelect = findOne(voiceSection, (n) => n.getAttribute('data-voice-field') === 'tts');
      assert.equal(sttSelect.value, 'groq');
      assert.equal(ttsSelect.value, 'windows');

      // Download Island button points to the GitHub releases page without auto-execution or download attr
      const downloadLink = findOne(
        voiceSection,
        (n) => n.tagName === 'A' && n.getAttribute('data-voice-action') === 'download-island',
      );
      assert.ok(downloadLink, 'Download Island link is rendered');
      assert.equal(downloadLink.getAttribute('href'), VOICE_ISLAND_RELEASE_URL);
      assert.equal(downloadLink.getAttribute('target'), '_blank');
      assert.equal(downloadLink.getAttribute('rel'), 'noopener noreferrer');
      assert.equal(downloadLink.getAttribute('download'), null);

      // Push-to-talk guidance is visible
      const guidance = findOne(voiceSection, (n) => n.getAttribute('data-voice-guidance') === 'true');
      assert.ok(guidance, 'Push-to-talk guidance renders');
      const guideText = collectText(guidance);
      assert.match(guideText, /push-to-talk/i);
      assert.match(guideText, /16 kHz WAV/i);
      assert.match(guideText, /60 seconds/i);
    } finally {
      modal?.close();
    }
  });

  it('does not fetch /api/voice/settings when opening a non-settings section until switching to Settings', async () => {
    const doc = createMockDocument();
    const harness = createVoiceHarness();
    let modal = null;

    try {
      modal = openConfigModal({
        doc,
        initialSection: 'reminders',
        fetchJson: harness.fetchJson,
        call: harness.call,
      });

      await modal.ready;
      await flush();
      assert.deepEqual(harness.gets, ['/api/config']);

      modal.selectSection('settings');
      await flush();
      assert.ok(harness.gets.includes('/api/voice/settings'));
      assert.ok(harness.gets.includes('/api/session-index'));
    } finally {
      modal?.close();
    }
  });

  it('updates STT/TTS providers, voice name, and provider-specific hints via POST /api/voice/settings', async () => {
    const doc = createMockDocument();
    const harness = createVoiceHarness({ initialVoice: { voice: 'Microsoft Zira Desktop' } });
    let modal = null;

    try {
      modal = openConfigModal({
        doc,
        initialSection: 'settings',
        fetchJson: harness.fetchJson,
        call: harness.call,
      });
      await modal.ready;
      await flush();

      // Switch STT to deepseek
      const sttSelect = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-field') === 'stt',
      );
      sttSelect.value = 'deepseek';
      sttSelect.dispatch('change');
      await flush();
      assert.deepEqual(harness.calls[0], {
        method: 'POST',
        path: '/api/voice/settings',
        body: { stt: 'deepseek' },
      });

      const voiceField = () => findOne(modal.elements.paneBody, (n) => n.getAttribute('data-voice-field') === 'voice');
      assert.equal(voiceField().value, 'Microsoft Zira Desktop');
      voiceField().value = 'Unsaved Windows voice';
      voiceField().dispatch('input');

      // A single provider change clears both the persisted voice and the draft.
      const ttsSelect = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-field') === 'tts',
      );
      ttsSelect.value = 'groq';
      ttsSelect.dispatch('change');
      await flush();
      assert.deepEqual(harness.calls[1], {
        method: 'POST',
        path: '/api/voice/settings',
        body: { tts: 'groq', voice: '' },
      });
      assert.equal(harness.calls.length, 2);
      assert.equal(harness.getVoiceState().voice, '');
      assert.equal(voiceField().value, '');
      const hintAfterGroq = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-hint') === 'true',
      );
      assert.match(collectText(hintAfterGroq), /Groq/i);

      // Save custom voice name
      const voiceInput = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-field') === 'voice',
      );
      voiceInput.value = 'Fritz-PlayAI';
      voiceInput.dispatch('input');
      findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-action') === 'save-voice',
      ).click();
      await flush();
      assert.deepEqual(harness.calls[2], {
        method: 'POST',
        path: '/api/voice/settings',
        body: { voice: 'Fritz-PlayAI' },
      });

      // Reset to provider default
      findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-action') === 'clear-voice',
      ).click();
      await flush();
      assert.deepEqual(harness.calls[3], {
        method: 'POST',
        path: '/api/voice/settings',
        body: { voice: '' },
      });
      assert.equal(harness.getVoiceState().voice, '');
    } finally {
      modal?.close();
    }
  });

  it('handles write-only Groq and DeepSeek API keys with reveal, save, empty guard, and clear actions', async () => {
    const doc = createMockDocument();
    const harness = createVoiceHarness({ initialVoice: { groqConfigured: false, deepseekConfigured: true } });
    let modal = null;

    try {
      modal = openConfigModal({
        doc,
        initialSection: 'settings',
        fetchJson: harness.fetchJson,
        call: harness.call,
      });
      await modal.ready;
      await flush();

      // Initially Groq is Not set (Clear disabled) and DeepSeek is Configured (Clear enabled)
      const groqStatus = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-status') === 'groqKey',
      );
      const deepseekStatus = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-status') === 'deepseekKey',
      );
      assert.equal(collectText(groqStatus).trim(), 'Not set');
      assert.equal(collectText(deepseekStatus).trim(), 'Configured');

      const groqClearDisabled = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-action') === 'clear-groq-key',
      );
      assert.equal(groqClearDisabled.disabled, true);

      // Clicking Save with empty Groq input shows validation error and does NOT call POST
      findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-action') === 'save-groq-key',
      ).click();
      await flush();
      assert.equal(harness.calls.length, 0);
      assert.match(
        collectText(findOne(modal.elements.paneBody, (n) => n.getAttribute('data-voice-error') === 'true')),
        /Enter a Groq API key/i,
      );

      // Reveal toggle switches password <-> text
      let groqInput = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-field') === 'groqKey',
      );
      assert.equal(groqInput.getAttribute('type'), 'password');
      findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-action') === 'reveal-groq-key',
      ).click();
      groqInput = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-field') === 'groqKey',
      );
      assert.equal(groqInput.getAttribute('type'), 'text');

      // Save Groq key -> sends { groqKey }, clears write-only input, updates status badge to Configured
      groqInput.value = 'gsk_test_key_12345';
      groqInput.dispatch('input');
      findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-action') === 'save-groq-key',
      ).click();
      await flush();
      assert.deepEqual(harness.calls[0], {
        method: 'POST',
        path: '/api/voice/settings',
        body: { groqKey: 'gsk_test_key_12345' },
      });
      const groqInputAfter = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-field') === 'groqKey',
      );
      assert.equal(groqInputAfter.value, '');
      assert.equal(groqInputAfter.getAttribute('type'), 'password');
      assert.equal(
        collectText(
          findOne(modal.elements.paneBody, (n) => n.getAttribute('data-voice-status') === 'groqKey'),
        ).trim(),
        'Configured',
      );

      // Clear DeepSeek key -> sends { deepseekKey: '' } and updates badge to Not set
      findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-action') === 'clear-deepseek-key',
      ).click();
      await flush();
      assert.deepEqual(harness.calls[1], {
        method: 'POST',
        path: '/api/voice/settings',
        body: { deepseekKey: '' },
      });
      assert.equal(
        collectText(
          findOne(modal.elements.paneBody, (n) => n.getAttribute('data-voice-status') === 'deepseekKey'),
        ).trim(),
        'Not set',
      );
    } finally {
      modal?.close();
    }
  });

  it('searches and binds an older open session beyond the default 50 using the real session index', async () => {
    const db = createFixture();
    let modal;
    try {
      createSession(db, { id: 'old', title: 'Older Island work', engine: 'claude', now: '2020-01-01T00:00:00Z' });
      for (let i = 0; i < 51; i++) {
        createSession(db, { id: String(i), title: 'Recent work', engine: 'claude' });
      }
      db.prepare("UPDATE sessions SET status = 'closed' WHERE id = '0'").run();
      const route = createRoutes({ db, api: {} });
      async function getSessions(path) {
        let status, data;
        await route({ method: 'GET' }, {
          writeHead(code) { status = code; },
          end(body) { data = JSON.parse(body); },
        }, path);
        assert.equal(status, 200);
        return data;
      }
      const recent = await getSessions('/api/sessions');
      assert.equal(recent.sessions.length, 50);
      assert.ok(!recent.sessions.some((s) => s.id === 'old'));
      const index = await getSessions('/api/session-index');
      assert.equal(index.sessions.length, 52);
      const harness = createVoiceHarness({ initialSessions: index.sessions });
      modal = openConfigModal({
        doc: createMockDocument(), initialSection: 'settings',
        fetchJson: harness.fetchJson, call: harness.call,
      });
      await modal.ready;
      await flush();
      const field = (name) => findOne(modal.elements.paneBody, (n) => n.getAttribute('data-voice-field') === name);
      const select = field('sessionId');
      const ids = () => findAll(select, (n) => n.tagName === 'OPTION').map((n) => n.getAttribute('value'));
      assert.ok(!ids().includes('0'));
      const search = field('sessionSearch');
      search.value = 'OLDER island';
      search.dispatch('input');
      assert.deepEqual(ids(), ['', 'old']);
      select.value = 'old';
      select.dispatch('change');
      await flush();
      assert.deepEqual(harness.calls[0].body, { sessionId: 'old' });
      assert.equal(field('sessionId').value, 'old');
    } finally {
      modal?.close();
      db.close();
    }
  });

  it('binds, refreshes, preserves archived, and unbinds Island sessions from /api/session-index', async () => {
    const doc = createMockDocument();
    const harness = createVoiceHarness({ initialVoice: { sessionId: 'sess-archived-99' } });
    let modal = null;

    try {
      modal = openConfigModal({
        doc,
        initialSection: 'settings',
        fetchJson: harness.fetchJson,
        call: harness.call,
      });
      await modal.ready;
      await flush();

      let sessionSelect = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-field') === 'sessionId',
      );
      const optionValues = findAll(sessionSelect, (n) => n.tagName === 'OPTION').map((o) =>
        o.getAttribute('value'),
      );
      assert.deepEqual(optionValues, ['', 'sess-archived-99', 'sess-alpha-1234', 'sess-beta-5678']);
      assert.equal(sessionSelect.value, 'sess-archived-99');

      // Select an open session from the list
      sessionSelect.value = 'sess-alpha-1234';
      sessionSelect.dispatch('change');
      await flush();
      assert.deepEqual(harness.calls[0], {
        method: 'POST',
        path: '/api/voice/settings',
        body: { sessionId: 'sess-alpha-1234' },
      });
      assert.equal(
        collectText(
          findOne(modal.elements.paneBody, (n) => n.getAttribute('data-voice-binding-badge') === 'true'),
        ).trim(),
        'Bound',
      );

      // Refresh sessions pulls newly created sessions
      harness.setSessions([
        { id: 'sess-gamma-0001', title: 'Brand new session', status: 'idle' },
      ]);
      findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-action') === 'refresh-sessions',
      ).click();
      await flush();
      sessionSelect = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-field') === 'sessionId',
      );
      const refreshedValues = findAll(sessionSelect, (n) => n.tagName === 'OPTION').map((o) =>
        o.getAttribute('value'),
      );
      assert.ok(refreshedValues.includes('sess-gamma-0001'));

      // Unbind clears sessionId
      findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-action') === 'unbind-session',
      ).click();
      await flush();
      assert.deepEqual(harness.calls[1], {
        method: 'POST',
        path: '/api/voice/settings',
        body: { sessionId: '' },
      });
      assert.equal(
        collectText(
          findOne(modal.elements.paneBody, (n) => n.getAttribute('data-voice-binding-badge') === 'true'),
        ).trim(),
        'Standalone',
      );
    } finally {
      modal?.close();
    }
  });

  it('filters Voice & Island with Settings search and degrades gracefully when voice endpoints fail', async () => {
    const doc = createMockDocument();
    const harness = createVoiceHarness({ voiceGetError: 'Voice API offline', voicePostError: 'Save rejected' });
    let modal = null;

    try {
      modal = openConfigModal({
        doc,
        initialSection: 'settings',
        fetchJson: harness.fetchJson,
        call: harness.call,
      });
      await modal.ready;
      await flush();

      // Load error stays local to Voice & Island; existing settings remain usable
      const loadWarn = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-load-error') === 'true',
      );
      assert.ok(loadWarn);
      assert.match(collectText(loadWarn), /Voice API offline/);
      assert.ok(
        findOne(modal.elements.paneBody, (n) => n.getAttribute('data-setting-key') === 'permissionMode'),
        'existing settings still render when voice endpoint fails',
      );

      // Failed POST shows local error
      const sttSelect = findOne(
        modal.elements.paneBody,
        (n) => n.getAttribute('data-voice-field') === 'stt',
      );
      sttSelect.value = 'deepseek';
      sttSelect.dispatch('change');
      await flush();
      assert.match(
        collectText(findOne(modal.elements.paneBody, (n) => n.getAttribute('data-voice-error') === 'true')),
        /Save rejected/,
      );

      // Search for "island" keeps Voice & Island visible even though no regular setting matches
      const searchInput = findOne(modal.elements.paneHeader, (n) => n.getAttribute('type') === 'search');
      searchInput.value = 'island';
      searchInput.dispatch('input');
      assert.ok(
        findOne(modal.elements.paneBody, (n) => n.getAttribute('data-voice-section') === 'true'),
        'Voice & Island remains visible for "island" query',
      );
      assert.equal(
        findOne(modal.elements.paneBody, (n) => n.getAttribute('data-setting-key') === 'permissionMode'),
        null,
      );

      // Search for an unrelated term hides Voice & Island
      searchInput.value = 'claudeModel';
      searchInput.dispatch('input');
      assert.equal(
        findOne(modal.elements.paneBody, (n) => n.getAttribute('data-voice-section') === 'true'),
        null,
      );
      assert.ok(
        findOne(modal.elements.paneBody, (n) => n.getAttribute('data-setting-key') === 'claudeModel'),
      );
    } finally {
      modal?.close();
    }
  });
});
