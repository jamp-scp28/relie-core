/**
 * Voice & Island configuration panel for the Settings section of config-modal.
 *
 * Speaks the shared `/api/voice/settings` contract:
 * - GET /api/voice/settings => { stt, tts, voice, groqConfigured, deepseekConfigured, sessionId }
 * - POST /api/voice/settings => partial fields + optional write-only groqKey / deepseekKey
 *   (omit when unchanged, empty string clears)
 *
 * Loads the searchable history via `GET /api/session-index` for Island session binding.
 * Pure browser-safe ESM: no Node built-ins.
 */
import { h } from '../lib/h.mjs';
import {
  VOICE_ISLAND_RELEASE_URL,
  VOICE_SETTINGS_DEFAULTS,
  VOICE_STT_OPTIONS,
  VOICE_TTS_OPTIONS,
  buildVoiceSettingsPatch,
  formatVoiceSessionOption,
  isVoiceSettingsPayload,
  normalizeVoiceSettings,
  voiceHintForProvider,
} from '../lib/config-sections.mjs';

function withDoc(doc, fn) {
  if (!doc || globalThis.document === doc) return fn();
  const prev = globalThis.document;
  globalThis.document = doc;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
}

function renderSelect(props, options, currentValue) {
  const val = String(currentValue ?? '');
  const el = h(
    'select',
    props,
    ...options.map((opt) =>
      h(
        'option',
        {
          value: opt.value,
          ...(opt.value === val ? { selected: true } : {}),
        },
        opt.label,
      ),
    ),
  );
  el.value = val;
  return el;
}

function providerNeedsKey(provider, settings) {
  if (provider === 'groq') return !settings.groqConfigured;
  if (provider === 'deepseek') return !settings.deepseekConfigured;
  return false;
}

/**
 * Creates a stateful controller for the Voice & Island panel embedded inside Settings.
 *
 * @param {object} opts
 * @param {Document} opts.doc
 * @param {{ get: (path: string) => Promise<any>, post: (path: string, body?: any) => Promise<any> }} opts.requester
 * @param {() => void} [opts.onRender]
 * @param {(info: { section: string, action: string, settings: ReturnType<typeof normalizeVoiceSettings> }) => any} [opts.onMutate]
 */
export function createVoiceSettingsSection({ doc, requester, onRender = null, onMutate = null } = {}) {
  if (!doc) throw new Error('createVoiceSettingsSection requires a document');
  if (!requester) throw new Error('createVoiceSettingsSection requires a requester');

  let settings = { ...VOICE_SETTINGS_DEFAULTS };
  let sessions = [];
  let sessionQuery = '';
  let loading = false;
  let loaded = false;
  let loadError = '';
  let notice = '';
  let error = '';
  let destroyed = false;

  let draftVoice = '';
  let draftGroqKey = '';
  let draftDeepseekKey = '';
  let revealGroqKey = false;
  let revealDeepseekKey = false;
  const busy = new Set();

  function triggerRender() {
    if (!destroyed) onRender?.();
  }

  async function fetchOpenSessions() {
    const res = await requester.get('/api/session-index');
    return res.sessions
      .filter((s) => s?.id && s.status !== 'closed')
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  }

  async function loadSessions({ silent = true } = {}) {
    if (destroyed) return sessions;
    busy.add('sessions');
    if (!silent) triggerRender();
    try {
      const rows = await fetchOpenSessions();
      if (destroyed) return sessions;
      sessions = rows;
    } catch {
      if (destroyed) return sessions;
      // Keep previous session list or empty list without breaking Settings.
    } finally {
      busy.delete('sessions');
      if (!destroyed) triggerRender();
    }
    return sessions;
  }

  async function load({ silent = true } = {}) {
    if (destroyed) return settings;
    loading = true;
    if (!silent) {
      loadError = '';
      error = '';
      triggerRender();
    }

    const [voiceRes, sessRes] = await Promise.allSettled([
      requester.get('/api/voice/settings'),
      fetchOpenSessions(),
    ]);

    if (destroyed) return settings;
    loading = false;
    loaded = true;

    if (voiceRes.status === 'fulfilled') {
      if (isVoiceSettingsPayload(voiceRes.value)) {
        settings = normalizeVoiceSettings(voiceRes.value);
        draftVoice = settings.voice;
        loadError = '';
      } else {
        // Legacy test mocks may return non-voice payloads for all GETs; stay on safe defaults.
        loadError = '';
      }
    } else {
      loadError = voiceRes.reason?.message ?? String(voiceRes.reason ?? 'Failed to load voice settings');
    }

    if (sessRes.status === 'fulfilled') {
      sessions = sessRes.value;
    }

    triggerRender();
    return settings;
  }

  async function savePatch(patch, { busyKey = 'save', successLabel = 'Saved voice settings', clearDraft = null } = {}) {
    if (destroyed || busy.has(busyKey)) return null;

    let payload;
    try {
      payload = buildVoiceSettingsPatch(patch);
    } catch (err) {
      error = err?.message ?? String(err);
      notice = '';
      triggerRender();
      return null;
    }

    busy.add(busyKey);
    error = '';
    notice = '';
    triggerRender();

    try {
      const res = await requester.post('/api/voice/settings', payload);
      if (destroyed) return null;
      if (isVoiceSettingsPayload(res)) {
        settings = normalizeVoiceSettings(res);
      } else {
        // Fallback optimistic merge if a mock returns a minimal ack
        const next = { ...settings };
        if (payload.stt !== undefined) next.stt = payload.stt;
        if (payload.tts !== undefined) next.tts = payload.tts;
        if (payload.voice !== undefined) next.voice = payload.voice;
        if (payload.sessionId !== undefined) next.sessionId = payload.sessionId;
        if (payload.listenMode !== undefined) next.listenMode = payload.listenMode;
        if (payload.groqKey !== undefined) next.groqConfigured = payload.groqKey.length > 0;
        if (payload.deepseekKey !== undefined) next.deepseekConfigured = payload.deepseekKey.length > 0;
        settings = normalizeVoiceSettings(next);
      }

      if (payload.voice !== undefined) {
        draftVoice = settings.voice;
      }
      if (clearDraft === 'groqKey') {
        draftGroqKey = '';
        revealGroqKey = false;
      }
      if (clearDraft === 'deepseekKey') {
        draftDeepseekKey = '';
        revealDeepseekKey = false;
      }

      loadError = '';
      notice = successLabel;
      await onMutate?.({ section: 'settings', action: 'voice-update', settings: { ...settings } });
      return settings;
    } catch (err) {
      if (destroyed) return null;
      error = clearDraft ? 'Could not update the provider API key.' : err?.message ?? String(err);
      return null;
    } finally {
      busy.delete(busyKey);
      if (!destroyed) triggerRender();
    }
  }

  function renderKeyRow({
    fieldKey,
    label,
    configured,
    draftValue,
    revealed,
    onDraftChange,
    onToggleReveal,
  }) {
    const isBusy = busy.has(fieldKey);
    const inputEl = h('input', {
      type: revealed ? 'text' : 'password',
      class: 'config-input config-input--secret',
      name: `voice_${fieldKey}`,
      autocomplete: 'off',
      spellcheck: 'false',
      'aria-label': label,
      'data-voice-field': fieldKey,
      placeholder: configured
        ? 'Configured — enter a new key to replace'
        : `Enter ${label} (write-only)`,
      disabled: isBusy,
      onInput: (ev) => {
        onDraftChange(String(ev?.target?.value ?? inputEl.value ?? ''));
      },
      onKeydown: (ev) => {
        if (ev?.key === 'Enter') {
          ev.preventDefault?.();
          void handleSaveKey();
        }
      },
    });
    inputEl.value = draftValue;

    const handleSaveKey = async () => {
      const trimmed = String(inputEl.value ?? draftValue ?? '').trim();
      if (!trimmed) {
        error = `Enter a ${label} to save, or click Clear to remove it.`;
        notice = '';
        triggerRender();
        return;
      }
      await savePatch(
        { [fieldKey]: trimmed },
        {
          busyKey: fieldKey,
          successLabel: `Saved ${label}`,
          clearDraft: fieldKey,
        },
      );
    };

    const revealAction = fieldKey === 'groqKey' ? 'reveal-groq-key' : 'reveal-deepseek-key';
    const saveAction = fieldKey === 'groqKey' ? 'save-groq-key' : 'save-deepseek-key';
    const clearAction = fieldKey === 'groqKey' ? 'clear-groq-key' : 'clear-deepseek-key';

    const revealBtn = h(
      'button',
      {
        type: 'button',
        class: 'config-icon-btn',
        'aria-label': `${revealed ? 'Hide' : 'Show'} ${label}`,
        'data-voice-action': revealAction,
        disabled: isBusy,
        onClick: () => {
          onToggleReveal();
          triggerRender();
        },
      },
      revealed ? '○' : '●',
    );

    const saveBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-small btn-primary',
        'data-voice-action': saveAction,
        disabled: isBusy,
        onClick: () => void handleSaveKey(),
      },
      isBusy ? 'Saving…' : 'Save',
    );

    const clearBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-small',
        'data-voice-action': clearAction,
        disabled: isBusy || !configured,
        onClick: () =>
          void savePatch(
            { [fieldKey]: '' },
            {
              busyKey: fieldKey,
              successLabel: `Cleared ${label}`,
              clearDraft: fieldKey,
            },
          ),
      },
      'Clear',
    );

    return h(
      'div',
      { class: 'config-voice-key-row', 'data-voice-key-row': fieldKey },
      h(
        'div',
        { class: 'config-voice-row-head' },
        h('span', { class: 'config-setting-label' }, label),
        h(
          'span',
          {
            class: ['config-badge', configured ? 'config-badge--done' : 'config-badge--readonly'],
            'data-voice-status': fieldKey,
          },
          configured ? 'Configured' : 'Not set',
        ),
      ),
      h('div', { class: 'config-secret-row' }, inputEl, revealBtn, saveBtn, clearBtn),
    );
  }

  function render() {
    return withDoc(doc, () => {
      const voiceHint = voiceHintForProvider(settings.tts);
      const sttMissingKey = providerNeedsKey(settings.stt, settings);
      const ttsMissingKey = providerNeedsKey(settings.tts, settings);

      const sttSelect = renderSelect(
        {
          class: 'config-select',
          name: 'voice_stt',
          'aria-label': 'Speech-to-Text provider',
          'data-voice-field': 'stt',
          disabled: busy.has('stt'),
          onChange: (ev) => {
            const next = String(ev?.target?.value ?? sttSelect.value ?? '');
            void savePatch({ stt: next }, { busyKey: 'stt', successLabel: `Saved Speech-to-Text provider (${next})` });
          },
        },
        VOICE_STT_OPTIONS,
        settings.stt,
      );

      const ttsSelect = renderSelect(
        {
          class: 'config-select',
          name: 'voice_tts',
          'aria-label': 'Text-to-Speech provider',
          'data-voice-field': 'tts',
          disabled: busy.has('voice'),
          onChange: (ev) => {
            const next = String(ev?.target?.value ?? ttsSelect.value ?? '');
            if (next === settings.tts) return;
            void savePatch({ tts: next, voice: '' }, { busyKey: 'voice', successLabel: `Saved Text-to-Speech provider (${next})` });
          },
        },
        VOICE_TTS_OPTIONS,
        settings.tts,
      );

      const voiceInput = h('input', {
        type: 'text',
        class: 'config-input',
        name: 'voice_name',
        'aria-label': 'Voice name',
        'data-voice-field': 'voice',
        placeholder: voiceHint.placeholder,
        value: draftVoice,
        disabled: busy.has('voice'),
        onInput: (ev) => {
          draftVoice = String(ev?.target?.value ?? voiceInput.value ?? '');
        },
        onKeydown: (ev) => {
          if (ev?.key === 'Enter') {
            ev.preventDefault?.();
            void savePatch(
              { voice: voiceInput.value },
              {
                busyKey: 'voice',
                successLabel: voiceInput.value.trim()
                  ? `Saved voice "${voiceInput.value.trim()}"`
                  : 'Reset voice to provider default',
              },
            );
          }
        },
      });
      voiceInput.value = draftVoice;

      const saveVoiceBtn = h(
        'button',
        {
          type: 'button',
          class: 'btn btn-small btn-primary',
          'data-voice-action': 'save-voice',
          disabled: busy.has('voice'),
          onClick: () =>
            void savePatch(
              { voice: voiceInput.value },
              {
                busyKey: 'voice',
                successLabel: voiceInput.value.trim()
                  ? `Saved voice "${voiceInput.value.trim()}"`
                  : 'Reset voice to provider default',
              },
            ),
        },
        busy.has('voice') ? 'Saving…' : 'Save',
      );

      const defaultVoiceBtn = h(
        'button',
        {
          type: 'button',
          class: 'btn btn-small',
          'data-voice-action': 'clear-voice',
          disabled: busy.has('voice') || (!settings.voice && !draftVoice.trim()),
          onClick: () =>
            void savePatch(
              { voice: '' },
              {
                busyKey: 'voice',
                successLabel: 'Reset voice to provider default',
              },
            ),
        },
        'Use default',
      );

      // Search full titles and IDs even when their displayed labels are clipped.
      const sessionOptions = [{ value: '', label: 'Standalone assistant' }];
      const seenIds = new Set();
      for (const s of sessions) {
        const sid = String(s?.id ?? '').trim();
        if (!sid || seenIds.has(sid)) continue;
        seenIds.add(sid);
        sessionOptions.push({
          value: sid,
          label: formatVoiceSessionOption(s),
          search: [sid, s.title, s.shortTitle, s.project].join(' ').toLowerCase(),
        });
      }
      if (settings.sessionId && !seenIds.has(settings.sessionId)) {
        sessionOptions.splice(1, 0, {
          value: settings.sessionId,
          label: `Bound session (${settings.sessionId})`,
        });
      }

      function matchingSessions() {
        const query = sessionQuery.trim().toLowerCase();
        return sessionOptions.filter((opt) =>
          !query || !opt.value || opt.value === settings.sessionId || opt.search?.includes(query));
      }

      const sessionSelect = renderSelect(
        {
          class: 'config-select',
          name: 'voice_sessionId',
          'aria-label': 'Island bound session',
          'data-voice-field': 'sessionId',
          disabled: busy.has('sessionId'),
          onChange: (ev) => {
            const next = String(ev?.target?.value ?? sessionSelect.value ?? '');
            void savePatch(
              { sessionId: next },
              {
                busyKey: 'sessionId',
                successLabel: next ? `Bound Island to session ${next}` : 'Switched Island to standalone mode',
              },
            );
          },
        },
        matchingSessions(),
        settings.sessionId,
      );

      const sessionSearch = h('input', {
        type: 'search',
        class: 'config-input',
        'aria-label': 'Search Island sessions',
        placeholder: 'Search sessions by title, project or ID',
        'data-voice-field': 'sessionSearch',
        onInput: () => {
          sessionQuery = sessionSearch.value;
          const options = withDoc(doc, () => matchingSessions().map(({ value, label }) =>
            h('option', { value }, label)));
          sessionSelect.replaceChildren(...options);
          sessionSelect.value = settings.sessionId;
        },
      });
      sessionSearch.value = sessionQuery;

      const refreshSessionsBtn = h(
        'button',
        {
          type: 'button',
          class: 'btn btn-small',
          'data-voice-action': 'refresh-sessions',
          disabled: busy.has('sessions'),
          onClick: () => void loadSessions({ silent: false }),
        },
        busy.has('sessions') ? 'Refreshing…' : 'Refresh',
      );

      const unbindSessionBtn = settings.sessionId
        ? h(
            'button',
            {
              type: 'button',
              class: 'btn btn-small',
              'data-voice-action': 'unbind-session',
              disabled: busy.has('sessionId'),
              onClick: () =>
                void savePatch(
                  { sessionId: '' },
                  {
                    busyKey: 'sessionId',
                    successLabel: 'Switched Island to standalone mode',
                  },
                ),
            },
            'Unbind',
          )
        : null;

      const downloadLink = h(
        'a',
        {
          href: VOICE_ISLAND_RELEASE_URL,
          target: '_blank',
          rel: 'noopener noreferrer',
          class: 'btn btn-small',
          'data-voice-action': 'download-island',
          title: 'Open the Relie Core releases page to download Relie Island',
        },
        'Download Island ↗',
      );

      const banners = [];
      if (notice) {
        banners.push(
          h(
            'div',
            { class: 'config-banner config-banner--ok', role: 'status', 'data-voice-notice': 'true' },
            h('span', null, notice),
            h(
              'button',
              {
                type: 'button',
                class: 'config-icon-btn',
                'aria-label': 'Dismiss voice notice',
                onClick: () => {
                  notice = '';
                  triggerRender();
                },
              },
              '✕',
            ),
          ),
        );
      }
      if (error) {
        banners.push(
          h('div', { class: 'config-error', role: 'alert', 'data-voice-error': 'true' }, error),
        );
      }
      if (loadError) {
        banners.push(
          h(
            'div',
            { class: 'config-banner config-banner--warn', role: 'status', 'data-voice-load-error': 'true' },
            h('span', null, `Voice settings unavailable: ${loadError}`),
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-small',
                'data-voice-action': 'retry-voice',
                disabled: loading,
                onClick: () => void load({ silent: false }),
              },
              loading ? 'Retrying…' : 'Retry',
            ),
          ),
        );
      }

      return h(
        'section',
        {
          class: 'config-voice-section',
          'data-voice-section': 'true',
          'aria-label': 'Voice and Island configuration',
        },
        h(
          'div',
          { class: 'config-voice-header' },
          h(
            'div',
            { class: 'config-voice-heading' },
            h(
              'div',
              { class: 'config-item-title-row' },
              h('h5', { class: 'config-voice-title' }, 'Voice & Island'),
              h(
                'span',
                {
                  class: [
                    'config-badge',
                    settings.sessionId ? 'config-badge--active' : 'config-badge--readonly',
                  ],
                  'data-voice-binding-badge': 'true',
                },
                settings.sessionId ? 'Bound' : 'Standalone',
              ),
            ),
            h(
              'p',
              { class: 'config-voice-subtitle' },
              'Configure speech-to-text, text-to-speech, write-only provider keys, and the session bound to the Relie Island companion.',
            ),
          ),
          h('div', { class: 'config-voice-header-actions' }, downloadLink),
        ),
        ...banners,
        h(
          'div',
          { class: 'config-voice-grid' },
          h(
            'div',
            { class: 'config-voice-card' },
            h('h6', { class: 'config-voice-card-title' }, 'Speech providers & voice'),
            h(
              'div',
              { class: 'config-field-grid' },
              h(
                'label',
                { class: 'config-field' },
                h(
                  'span',
                  { class: 'config-field-label' },
                  'Speech-to-Text (STT)',
                  sttMissingKey
                    ? h('span', { class: 'config-badge config-badge--warn' }, 'Key needed')
                    : null,
                ),
                sttSelect,
                h('span', { class: 'config-field-hint' }, 'Transcribes push-to-talk audio (mono 16 kHz WAV, up to 60 s).'),
              ),
              h(
                'label',
                { class: 'config-field' },
                h(
                  'span',
                  { class: 'config-field-label' },
                  'Text-to-Speech (TTS)',
                  ttsMissingKey
                    ? h('span', { class: 'config-badge config-badge--warn' }, 'Key needed')
                    : null,
                ),
                ttsSelect,
                h(
                  'span',
                  { class: 'config-field-hint' },
                  settings.tts === 'windows'
                    ? 'Uses local Windows SAPI voices. Enter part of a voice name or leave blank for the default.'
                    : 'Synthesizes audio in Node using the selected cloud provider.',
                ),
              ),
              h(
                'label',
                { class: 'config-field config-field--full' },
                h(
                  'span',
                  { class: 'config-field-label' },
                  'Island listening mode',
                  h(
                    'span',
                    { class: 'config-badge', 'data-voice-listen-badge': 'true' },
                    settings.listenMode === 'live' ? 'Live (VAD)' : 'Push-to-talk',
                  ),
                ),
                h(
                  'select',
                  {
                    class: 'config-select',
                    name: 'voice_listen_mode',
                    'aria-label': 'Island listening mode',
                    'data-voice-field': 'listenMode',
                    disabled: busy.has('listenMode'),
                    onChange: (ev) => {
                      const val = String(ev?.target?.value ?? 'ptt');
                      void savePatch(
                        { listenMode: val },
                        {
                          busyKey: 'listenMode',
                          successLabel: val === 'live'
                            ? 'Live hands-free listening enabled.'
                            : 'Switched back to push-to-talk (Ctrl+Alt+S).',
                        },
                      );
                    },
                  },
                  h('option', { value: 'ptt', selected: settings.listenMode !== 'live' }, 'Push-to-talk (hold Ctrl+Alt+S)'),
                  h('option', { value: 'live', selected: settings.listenMode === 'live' }, 'Live hands-free (continuous VAD, paused while speaking)'),
                ),
                h(
                  'span',
                  { class: 'config-field-hint' },
                  'Persisted in voice.json. Live mode keeps the mic open with local voice-activity detection and automatically pauses while Relie speaks.',
                ),
              ),
              h(
                'div',
                { class: 'config-field config-field--full' },
                h(
                  'span',
                  { class: 'config-field-label' },
                  'Voice name',
                  h(
                    'span',
                    { class: 'config-badge', 'data-voice-current-badge': 'true' },
                    settings.voice || 'Provider default',
                  ),
                ),
                h('div', { class: 'config-input-group' }, voiceInput, saveVoiceBtn, defaultVoiceBtn),
                h('span', { class: 'config-field-hint', 'data-voice-hint': 'true' }, voiceHint.hint),
              ),
            ),
          ),
          h(
            'div',
            { class: 'config-voice-card' },
            h('h6', { class: 'config-voice-card-title' }, 'Provider API keys (write-only)'),
            h(
              'p',
              { class: 'config-voice-note' },
              'Keys are stored only in Node and are never sent back to the browser or Island. Leave blank to keep unchanged, or click Clear to remove.',
            ),
            renderKeyRow({
              fieldKey: 'groqKey',
              label: 'Groq API key',
              configured: settings.groqConfigured,
              draftValue: draftGroqKey,
              revealed: revealGroqKey,
              onDraftChange: (v) => {
                draftGroqKey = v;
              },
              onToggleReveal: () => {
                revealGroqKey = !revealGroqKey;
              },
            }),
            renderKeyRow({
              fieldKey: 'deepseekKey',
              label: 'DeepSeek API key',
              configured: settings.deepseekConfigured,
              draftValue: draftDeepseekKey,
              revealed: revealDeepseekKey,
              onDraftChange: (v) => {
                draftDeepseekKey = v;
              },
              onToggleReveal: () => {
                revealDeepseekKey = !revealDeepseekKey;
              },
            }),
          ),
        ),
        h(
          'div',
          { class: 'config-voice-card' },
          h('h6', { class: 'config-voice-card-title' }, 'Relie Island session binding'),
          sessionSearch,
          h(
            'div',
            { class: 'config-voice-session-row' },
            sessionSelect,
            refreshSessionsBtn,
            unbindSessionBtn,
          ),
          h(
            'span',
            { class: 'config-field-hint' },
            settings.sessionId
              ? 'Island reads and sends messages to the selected session using your authenticated Relie connection.'
              : 'Island can start its own conversation on your first voice request.',
          ),
        ),
        h(
          'div',
          { class: 'config-voice-guidance', 'data-voice-guidance': 'true' },
          h('h6', { class: 'config-voice-card-title' }, 'Push-to-talk guide'),
          h(
            'ol',
            { class: 'config-voice-steps' },
            h(
              'li',
              null,
              'Choose your STT and TTS providers above and save the required API key (Windows TTS works locally with no key).',
            ),
            h(
              'li',
              null,
              'Use standalone mode or select an existing session to receive voice prompts.',
            ),
            h(
              'li',
              null,
              'Open the Relie releases page via Download Island to install the optional desktop companion manually.',
            ),
            h(
              'li',
              null,
              'Hold Ctrl+Alt+S in Relie Island to record (mono 16 kHz WAV, up to 60 seconds), then release to transcribe, send to the assistant or selected session, and hear the reply.',
            ),
          ),
        ),
      );
    });
  }

  return {
    load,
    loadSessions,
    render,
    getState: () => ({
      settings: { ...settings },
      sessions: [...sessions],
      loading,
      loaded,
      loadError,
      notice,
      error,
    }),
    destroy: () => {
      destroyed = true;
      draftGroqKey = '';
      draftDeepseekKey = '';
    },
  };
}
