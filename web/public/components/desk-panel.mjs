/**
 * Desk panel component: compact composer, engine/model selects (from GET /api/models,
 * matching batch-modal.mjs), live status, pending approval cards (reusing approval-card.mjs),
 * Stop (POST /api/sessions/:id/stop), and Pop out via documentPictureInPicture.requestWindow()
 * with an inline-panel fallback.
 *
 * Pure browser-safe ESM: no Node built-ins.
 */

import { h } from '../lib/h.mjs';
import { renderApprovalCard } from './approval-card.mjs';
import { normalizeModelsCatalog } from './batch-modal.mjs';

const DEFAULT_PIP_WIDTH = 420;
const DEFAULT_PIP_HEIGHT = 640;

const ACTIVE_STATUSES = new Set(['starting', 'running', 'working', 'waiting', 'queued']);

const STATUS_LABELS = Object.freeze({
  idle: 'Idle',
  starting: 'Starting…',
  running: 'Running',
  working: 'Running',
  waiting: 'Waiting for approval',
  queued: 'Queued',
  stopped: 'Stopped',
  completed: 'Completed',
  done: 'Done',
  error: 'Error',
  failed: 'Failed',
});

function cleanStr(val) {
  return typeof val === 'string' ? val.trim() : '';
}

function renderSelect(props, options, selectedValue) {
  const current = cleanStr(selectedValue);
  return h(
    'select',
    props,
    options.map((opt) =>
      h(
        'option',
        {
          value: opt.value,
          ...(opt.value === current ? { selected: true } : {}),
          ...(opt.disabled ? { disabled: true } : {}),
          ...(opt.title ? { title: opt.title } : {}),
        },
        opt.label,
      ),
    ),
  );
}

function isEngineDisabled(deskStatus, eng) {
  if (!deskStatus || typeof deskStatus !== 'object') return false;
  const info = deskStatus.engines?.[eng];
  return Boolean(info && typeof info === 'object' && info.supported === false);
}

function isPipeMissing(deskStatus) {
  if (!deskStatus || typeof deskStatus !== 'object') return false;
  if (deskStatus.pipeMissing === true) return true;
  if (deskStatus.pipe && deskStatus.pipe.reachable === false) return true;
  const reason = cleanStr(deskStatus.engine?.codex?.reason);
  return reason === 'pipe_missing' || reason === 'pipe_unreachable' || reason === 'pipe_timeout';
}

function defaultStatusLabel(status, pendingCount) {
  const key = cleanStr(status).toLowerCase() || 'idle';
  if (pendingCount > 0 && key !== 'stopped' && key !== 'error' && key !== 'failed') {
    return `Waiting for approval (${pendingCount})`;
  }
  return STATUS_LABELS[key] ?? status;
}

function defaultStatusTone(status, pendingCount) {
  const key = cleanStr(status).toLowerCase() || 'idle';
  if (key === 'error' || key === 'failed') return 'error';
  if (pendingCount > 0 || key === 'waiting' || key === 'queued') return 'waiting';
  if (key === 'running' || key === 'working' || key === 'starting') return 'running';
  if (key === 'stopped') return 'stopped';
  if (key === 'completed' || key === 'done') return 'done';
  return 'idle';
}

function defaultApiClient(fetchImpl) {
  const doFetch = fetchImpl ?? globalThis.fetch;
  async function request(method, url, body) {
    if (typeof doFetch !== 'function') {
      throw new Error('fetch is not available');
    }
    const init = {
      method,
      headers: { Accept: 'application/json' },
    };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await doFetch(url, init);
    const data = res && typeof res.json === 'function' ? await res.json().catch(() => null) : null;
    if (res && res.ok === false) {
      const msg = cleanStr(data?.error) || cleanStr(data?.message) || `Request failed (${res.status})`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return data;
  }
  return {
    get: (url) => request('GET', url),
    post: (url, body) => request('POST', url, body),
  };
}

function copyStylesToPip(sourceDoc, pipDoc) {
  if (!sourceDoc || !pipDoc?.head || typeof pipDoc.createElement !== 'function') return;
  const links = typeof sourceDoc.querySelectorAll === 'function'
    ? sourceDoc.querySelectorAll('link[rel="stylesheet"]')
    : [];
  const copied = new Set();
  for (const link of links) {
    const href = cleanStr(link?.href || link?.getAttribute?.('href'));
    if (!href || copied.has(href)) continue;
    copied.add(href);
    const cloned = pipDoc.createElement('link');
    cloned.rel = 'stylesheet';
    cloned.href = href;
    pipDoc.head.appendChild(cloned);
  }
  if (!copied.has('./desk.css') && !copied.has('/desk.css') && ![...copied].some((h) => h.endsWith('/desk.css'))) {
    const deskLink = pipDoc.createElement('link');
    deskLink.rel = 'stylesheet';
    deskLink.href = './desk.css';
    pipDoc.head.appendChild(deskLink);
  }
}

function replaceChildrenCompat(container, child) {
  if (!container) return;
  if (typeof container.replaceChildren === 'function') {
    if (child) container.replaceChildren(child);
    else container.replaceChildren();
    return;
  }
  if (Array.isArray(container.childNodes)) {
    container.childNodes.length = 0;
  }
  if (child && typeof container.appendChild === 'function') {
    container.appendChild(child);
  }
}

function appendChildCompat(parent, child) {
  if (!parent || !child) return;
  if (typeof parent.appendChild === 'function') {
    parent.appendChild(child);
  }
}

function removeChildCompat(parent, child) {
  if (!parent || !child) return;
  if (typeof parent.removeChild === 'function') {
    parent.removeChild(child);
    return;
  }
  if (Array.isArray(parent.childNodes)) {
    const idx = parent.childNodes.indexOf(child);
    if (idx !== -1) parent.childNodes.splice(idx, 1);
  }
}

/**
 * Create an interactive Desk panel instance.
 *
 * @param {object} [opts]
 * @param {{ get: (url: string) => Promise<any>, post: (url: string, body?: any) => Promise<any> }} [opts.api]
 * @param {typeof fetch} [opts.fetch]
 * @param {Window} [opts.window]
 * @param {string} [opts.sessionId]
 * @param {string} [opts.sessionLabel]
 * @param {string} [opts.status]
 * @param {string} [opts.statusDetail]
 * @param {string} [opts.engine]
 * @param {string} [opts.model]
 * @param {object} [opts.models]
 * @param {Array<object>} [opts.approvals]
 * @param {boolean} [opts.autoLoadModels=true]
 * @param {number} [opts.pipWidth=420]
 * @param {number} [opts.pipHeight=640]
 * @param {(session: object) => void} [opts.onSessionChange]
 * @param {(approval: object) => void} [opts.onOpenApproval]
 * @param {(mode: 'docked' | 'pip' | 'inline') => void} [opts.onPopoutChange]
 */
export function createDeskPanel(opts = {}) {
  const win = opts.window ?? globalThis.window;
  const req = opts.api ?? defaultApiClient(opts.fetch);
  const autoLoadModels = opts.autoLoadModels !== false;
  const pipWidth = Number.isFinite(opts.pipWidth) ? opts.pipWidth : DEFAULT_PIP_WIDTH;
  const pipHeight = Number.isFinite(opts.pipHeight) ? opts.pipHeight : DEFAULT_PIP_HEIGHT;

  let destroyed = false;
  let pipWin = null;
  let pipPageHideHandler = null;
  let composerEl = null;

  const state = {
    sessionId: cleanStr(opts.sessionId),
    sessionLabel: cleanStr(opts.sessionLabel),
    status: cleanStr(opts.status) || 'idle',
    statusDetail: cleanStr(opts.statusDetail),
    engine: cleanStr(opts.engine),
    model: cleanStr(opts.model),
    prompt: cleanStr(opts.prompt),
    models: opts.models && typeof opts.models === 'object' ? opts.models : null,
    modelsLoading: autoLoadModels && !opts.models,
    deskStatus: opts.deskStatus && typeof opts.deskStatus === 'object' ? opts.deskStatus : null,
    approvals: Array.isArray(opts.approvals) ? [...opts.approvals] : [],
    busy: false,
    stopping: false,
    error: '',
    popoutMode: 'docked', // 'docked' | 'pip' | 'inline'
    popoutHint: '',
  };

  const hostEl = h('div', { class: 'desk-panel-host', dataset: { mode: 'docked' } });
  const panelEl = h('section', {
    class: 'desk-panel',
    'aria-label': 'Desk control panel',
    dataset: { mode: 'docked', status: state.status },
  });
  appendChildCompat(hostEl, panelEl);

  function setClassFlag(el, cls, on) {
    if (!el) return;
    if (el.classList && typeof el.classList.toggle === 'function') {
      el.classList.toggle(cls, Boolean(on));
      return;
    }
    const parts = String(el.className ?? '').split(/\s+/).filter(Boolean);
    const set = new Set(parts);
    if (on) set.add(cls);
    else set.delete(cls);
    el.className = [...set].join(' ');
  }

  function syncPopoutClasses() {
    const mode = state.popoutMode;
    setClassFlag(panelEl, 'is-popped-out', mode !== 'docked');
    setClassFlag(panelEl, 'is-pip', mode === 'pip');
    setClassFlag(panelEl, 'is-inline-fallback', mode === 'inline');
    if (panelEl.dataset) panelEl.dataset.mode = mode;
    if (hostEl.dataset) hostEl.dataset.mode = mode;
  }

  function getCatalog() {
    return normalizeModelsCatalog(state.models, {
      engine: state.engine,
      model: state.model,
    });
  }

  function getModelListEngine(catalog) {
    return state.engine || catalog.engines[0] || '';
  }

  function onEngineChange(nextEngine) {
    const engine = cleanStr(nextEngine);
    const catalog = getCatalog();
    const validEngine = engine || catalog.engines[0] || '';
    const available = validEngine ? (catalog.models[validEngine] ?? []) : [];
    const keepModel = state.model && available.some((m) => m.id === state.model);
    state.engine = engine;
    if (!keepModel) state.model = '';
    render();
  }

  function onModelChange(nextModel) {
    state.model = cleanStr(nextModel);
    render();
  }

  async function loadModels() {
    if (destroyed) return state.models;
    state.modelsLoading = true;
    render();
    try {
      const res = await req.get('/api/models');
      if (destroyed) return state.models;
      state.models = res && typeof res === 'object' ? res : {};
    } catch (err) {
      if (destroyed) return state.models;
      if (!state.error) {
        state.popoutHint = '';
      }
      state.models = state.models ?? {};
    } finally {
      state.modelsLoading = false;
      if (!destroyed) render();
    }
    return state.models;
  }

  async function submit(promptOverride) {
    if (destroyed || state.busy) return null;
    const rawPrompt = promptOverride !== undefined ? String(promptOverride) : (composerEl?.value ?? state.prompt);
    const prompt = rawPrompt.trim();
    if (!prompt) return null;

    state.busy = true;
    state.error = '';
    const wasIdle = !state.sessionId;
    if (wasIdle) state.status = 'starting';
    render();

    try {
      let res;
      if (state.sessionId) {
        res = await req.post(`/api/sessions/${encodeURIComponent(state.sessionId)}/messages`, {
          prompt,
        });
        if (destroyed) return res;
        state.status = cleanStr(res?.status || res?.session?.status) || 'running';
      } else {
        const payload = { prompt, origin: 'desk' };
        if (state.engine) payload.engine = state.engine;
        if (state.model) payload.model = state.model;
        res = await req.post('/api/sessions', payload);
        if (destroyed) return res;
        const nextId = cleanStr(res?.session?.id ?? res?.id ?? res?.sessionId);
        if (nextId) state.sessionId = nextId;
        const nextLabel = cleanStr(res?.session?.title ?? res?.session?.label ?? res?.title);
        if (nextLabel) state.sessionLabel = nextLabel;
        state.status = cleanStr(res?.session?.status ?? res?.status) || 'running';
        opts.onSessionChange?.(res?.session ?? res);
      }
      state.prompt = '';
      if (composerEl) composerEl.value = '';
      state.statusDetail = '';
      return res;
    } catch (err) {
      if (destroyed) return null;
      state.error = cleanStr(err?.message) || 'Failed to send prompt';
      state.status = 'error';
      state.statusDetail = state.error;
      return null;
    } finally {
      state.busy = false;
      if (!destroyed) render();
    }
  }

  async function stop() {
    if (destroyed || !state.sessionId || state.stopping) return null;
    state.stopping = true;
    state.error = '';
    render();
    try {
      const res = await req.post(`/api/sessions/${encodeURIComponent(state.sessionId)}/stop`);
      if (destroyed) return res;
      state.status = 'stopped';
      state.statusDetail = '';
      return res;
    } catch (err) {
      if (destroyed) return null;
      state.error = cleanStr(err?.message) || 'Failed to stop session';
      return null;
    } finally {
      state.stopping = false;
      if (!destroyed) render();
    }
  }

  async function answerApproval(approval, allow, always) {
    if (destroyed || !approval?.id) return null;
    state.error = '';
    try {
      const res = await req.post(`/api/approvals/${encodeURIComponent(String(approval.id))}`, {
        allow: Boolean(allow),
        always: Boolean(always),
      });
      if (destroyed) return res;
      state.approvals = state.approvals.filter((a) => String(a?.id) !== String(approval.id));
      if (state.approvals.length === 0 && state.status === 'waiting') {
        state.status = 'running';
      }
      render();
      return res;
    } catch (err) {
      if (destroyed) return null;
      state.error = cleanStr(err?.message) || 'Failed to answer approval';
      render();
      return null;
    }
  }

  async function answerQuestionApproval(approval, answers) {
    if (destroyed || !approval?.id) return null;
    state.error = '';
    try {
      const res = await req.post(`/api/approvals/${encodeURIComponent(String(approval.id))}`, {
        answers,
      });
      if (destroyed) return res;
      state.approvals = state.approvals.filter((a) => String(a?.id) !== String(approval.id));
      if (state.approvals.length === 0 && state.status === 'waiting') {
        state.status = 'running';
      }
      render();
      return res;
    } catch (err) {
      if (destroyed) return null;
      state.error = cleanStr(err?.message) || 'Failed to submit answers';
      render();
      return null;
    }
  }

  function detachPipListeners(targetWin) {
    if (targetWin && pipPageHideHandler && typeof targetWin.removeEventListener === 'function') {
      targetWin.removeEventListener('pagehide', pipPageHideHandler);
    }
    pipPageHideHandler = null;
  }

  function dock({ fromPageHide = false } = {}) {
    const activePip = pipWin;
    pipWin = null;
    if (activePip) {
      detachPipListeners(activePip);
      if (!fromPageHide && typeof activePip.close === 'function') {
        try {
          activePip.close();
        } catch {
          // ignore close errors
        }
      }
      if (activePip.document?.body) {
        removeChildCompat(activePip.document.body, panelEl);
      }
    }
    if (!hostEl.childNodes || !hostEl.childNodes.includes(panelEl)) {
      appendChildCompat(hostEl, panelEl);
    }
    const prevMode = state.popoutMode;
    state.popoutMode = 'docked';
    state.popoutHint = '';
    syncPopoutClasses();
    if (!destroyed) render();
    if (prevMode !== 'docked') opts.onPopoutChange?.('docked');
    return state.popoutMode;
  }

  async function popOut() {
    if (destroyed) return state.popoutMode;
    if (state.popoutMode !== 'docked') return state.popoutMode;

    const pipApi = win?.documentPictureInPicture;
    if (pipApi && typeof pipApi.requestWindow === 'function') {
      try {
        const opened = await pipApi.requestWindow({ width: pipWidth, height: pipHeight });
        if (destroyed) {
          try { opened?.close?.(); } catch { /* ignore */ }
          return state.popoutMode;
        }
        if (opened?.document?.body) {
          copyStylesToPip(globalThis.document, opened.document);
          removeChildCompat(hostEl, panelEl);
          appendChildCompat(opened.document.body, panelEl);
          pipWin = opened;
          pipPageHideHandler = () => dock({ fromPageHide: true });
          if (typeof opened.addEventListener === 'function') {
            opened.addEventListener('pagehide', pipPageHideHandler);
          }
          state.popoutMode = 'pip';
          state.popoutHint = '';
          syncPopoutClasses();
          render();
          opts.onPopoutChange?.('pip');
          return 'pip';
        }
      } catch {
        // Fall through to inline panel fallback when PiP request is denied or unsupported.
      }
    }

    state.popoutMode = 'inline';
    state.popoutHint = 'Picture-in-Picture unavailable — showing inline panel';
    syncPopoutClasses();
    render();
    opts.onPopoutChange?.('inline');
    return 'inline';
  }

  async function togglePopout() {
    if (state.popoutMode === 'docked') return popOut();
    return dock();
  }

  function render() {
    if (destroyed) return panelEl;

    const catalog = getCatalog();
    const modelListEngine = getModelListEngine(catalog);
    const engineOptions = [
      { value: '', label: 'Default (CLI)' },
      ...catalog.engines.map((eng) => {
        const disabled = isEngineDisabled(state.deskStatus, eng);
        const info = state.deskStatus?.engines?.[eng];
        const reason = cleanStr(info?.reason);
        return {
          value: eng,
          label: disabled ? `${eng} (unverified)` : eng,
          ...(disabled ? { disabled: true } : {}),
          ...(reason ? { title: reason } : {}),
        };
      }),
    ];
    if (state.engine && !catalog.engines.includes(state.engine)) {
      engineOptions.push({ value: state.engine, label: state.engine });
    }

    const rawModels = modelListEngine ? (catalog.models[modelListEngine] ?? []) : [];
    const modelOptions = [
      { value: '', label: modelListEngine ? 'Default (CLI)' : 'Pick an engine first' },
      ...rawModels.map((m) => ({ value: m.id, label: m.label })),
    ];
    if (state.model && !rawModels.some((m) => m.id === state.model)) {
      modelOptions.push({ value: state.model, label: state.model });
    }

    let engineSelectEl = null;
    engineSelectEl = renderSelect(
      {
        class: 'desk-select desk-engine-select',
        name: 'desk-engine',
        'aria-label': 'Engine',
        dataset: { control: 'engine' },
        disabled: state.busy,
        onChange: (ev) => onEngineChange(ev?.target?.value ?? engineSelectEl?.value ?? ''),
      },
      engineOptions,
      state.engine,
    );

    let modelSelectEl = null;
    modelSelectEl = renderSelect(
      {
        class: 'desk-select desk-model-select',
        name: 'desk-model',
        'aria-label': 'Model',
        dataset: { control: 'model' },
        disabled: state.busy || !modelListEngine || rawModels.length === 0,
        title: modelListEngine ? `Model for ${modelListEngine}` : 'Select an engine to pick a model',
        onChange: (ev) => onModelChange(ev?.target?.value ?? modelSelectEl?.value ?? ''),
      },
      modelOptions,
      state.model,
    );

    const pendingCount = state.approvals.length;
    const tone = defaultStatusTone(state.status, pendingCount);
    const label = defaultStatusLabel(state.status, pendingCount);
    const canStop = Boolean(state.sessionId) && !state.stopping;
    const isRunning = ACTIVE_STATUSES.has(cleanStr(state.status).toLowerCase());

    if (panelEl.dataset) {
      panelEl.dataset.status = cleanStr(state.status) || 'idle';
      panelEl.dataset.mode = state.popoutMode;
    }
    syncPopoutClasses();

    composerEl = h('textarea', {
      class: 'desk-composer-input',
      name: 'desk-prompt',
      'aria-label': 'Desk prompt',
      rows: 3,
      placeholder: state.sessionId ? 'Send a follow-up to this desk session…' : 'Ask the desk agent to do something…',
      disabled: state.busy,
      value: state.prompt,
      onInput: (ev) => {
        state.prompt = String(ev?.target?.value ?? composerEl?.value ?? '');
      },
      onKeydown: (ev) => {
        if ((ev?.ctrlKey || ev?.metaKey) && ev?.key === 'Enter') {
          ev?.preventDefault?.();
          void submit();
        }
      },
    });

    const popoutBtn = h(
      'button',
      {
        type: 'button',
        class: ['btn btn-small desk-popout-btn', state.popoutMode !== 'docked' ? 'is-active' : ''],
        'aria-pressed': state.popoutMode !== 'docked' ? 'true' : 'false',
        dataset: { action: 'popout' },
        onClick: () => void togglePopout(),
      },
      state.popoutMode === 'docked' ? 'Pop out' : 'Dock',
    );

    const stopBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-small btn-danger desk-stop-btn',
        dataset: { action: 'stop' },
        disabled: !canStop,
        onClick: () => void stop(),
      },
      state.stopping ? 'Stopping…' : 'Stop',
    );

    const sendBtn = h(
      'button',
      {
        type: 'submit',
        class: 'btn btn-small btn-primary desk-send-btn',
        dataset: { action: 'send' },
        disabled: state.busy,
      },
      state.busy ? 'Sending…' : 'Send',
    );

    const header = h(
      'div',
      { class: 'desk-panel-head' },
      h(
        'div',
        { class: 'desk-title-group' },
        h('span', { class: 'desk-title' }, 'Desk'),
        h(
          'span',
          {
            class: ['desk-status', `is-${tone}`],
            role: 'status',
            'aria-live': 'polite',
          },
          h('span', { class: ['desk-status-dot', isRunning ? 'is-pulsing' : ''], 'aria-hidden': 'true' }),
          label,
        ),
        state.sessionId
          ? h('span', { class: 'desk-session-tag', title: state.sessionId }, state.sessionLabel || state.sessionId)
          : null,
      ),
      h(
        'div',
        { class: 'desk-head-actions' },
        stopBtn,
        popoutBtn,
      ),
    );

    const controls = h(
      'div',
      { class: 'desk-controls' },
      h(
        'label',
        { class: 'desk-control-field' },
        h('span', { class: 'desk-control-label' }, 'Engine'),
        engineSelectEl,
      ),
      h(
        'label',
        { class: 'desk-control-field' },
        h('span', { class: 'desk-control-label' }, 'Model'),
        modelSelectEl,
      ),
      state.modelsLoading ? h('span', { class: 'desk-models-hint' }, 'Loading models…') : null,
    );

    const composerForm = h(
      'form',
      {
        class: 'desk-composer',
        onSubmit: (ev) => {
          ev?.preventDefault?.();
          void submit();
        },
      },
      composerEl,
      h(
        'div',
        { class: 'desk-composer-foot' },
        h('span', { class: 'desk-composer-hint' }, state.popoutHint || 'Ctrl+Enter to send'),
        sendBtn,
      ),
    );

    const approvalsSection = pendingCount > 0
      ? h(
          'div',
          { class: 'desk-approvals', dataset: { count: String(pendingCount) } },
          h('div', { class: 'desk-approvals-head' }, `Pending approvals (${pendingCount})`),
          h(
            'div',
            { class: 'desk-approvals-list' },
            state.approvals.map((approval) =>
              renderApprovalCard(h, approval, {
                sessionLabel: state.sessionLabel || state.sessionId,
                onAnswer: (ap, allow, always) => void answerApproval(ap, allow, always),
                onQuestionAnswer: (ap, answers) => void answerQuestionApproval(ap, answers),
                onOpen: opts.onOpenApproval ? (ap) => opts.onOpenApproval(ap) : undefined,
              }),
            ),
          ),
        )
      : null;

    const errorBanner = state.error
      ? h('div', { class: 'desk-error', role: 'alert' }, state.error)
      : null;

    const detailLine = state.statusDetail && !state.error
      ? h('div', { class: 'desk-status-detail' }, state.statusDetail)
      : null;

    const pipeBanner = isPipeMissing(state.deskStatus)
      ? h(
          'div',
          {
            class: 'desk-pipe-warning',
            role: 'status',
            dataset: { reason: cleanStr(state.deskStatus?.engine?.codex?.reason) || 'pipe_missing' },
          },
          cleanStr(state.deskStatus?.hint) || 'Start Codex Desktop',
        )
      : null;

    const children = [header, controls, pipeBanner, detailLine, errorBanner, composerForm, approvalsSection].filter(Boolean);
    if (typeof panelEl.replaceChildren === 'function') {
      panelEl.replaceChildren(...children);
    } else if (Array.isArray(panelEl.childNodes)) {
      panelEl.childNodes.length = 0;
      for (const node of children) {
        panelEl.appendChild(node);
      }
    }

    return panelEl;
  }

  function update(patch = {}) {
    if (destroyed || !patch || typeof patch !== 'object') return getState();
    if ('sessionId' in patch) state.sessionId = cleanStr(patch.sessionId);
    if ('sessionLabel' in patch) state.sessionLabel = cleanStr(patch.sessionLabel);
    if ('status' in patch) state.status = cleanStr(patch.status) || 'idle';
    if ('statusDetail' in patch) state.statusDetail = cleanStr(patch.statusDetail);
    if ('engine' in patch) state.engine = cleanStr(patch.engine);
    if ('model' in patch) state.model = cleanStr(patch.model);
    if ('models' in patch && patch.models && typeof patch.models === 'object') {
      state.models = patch.models;
      state.modelsLoading = false;
    }
    if ('deskStatus' in patch) {
      state.deskStatus = patch.deskStatus && typeof patch.deskStatus === 'object' ? patch.deskStatus : null;
    }
    if ('approvals' in patch && Array.isArray(patch.approvals)) {
      state.approvals = [...patch.approvals];
    }
    if ('error' in patch) state.error = cleanStr(patch.error);
    render();
    return getState();
  }

  function setStatus(status, detail = '') {
    return update({ status, statusDetail: detail });
  }

  function setDeskStatus(deskStatus) {
    return update({ deskStatus });
  }

  function setApprovals(approvals) {
    return update({ approvals: Array.isArray(approvals) ? approvals : [] });
  }

  function setSession(session) {
    if (!session) return update({ sessionId: '', sessionLabel: '', status: 'idle', statusDetail: '' });
    return update({
      sessionId: session.id ?? session.sessionId ?? '',
      sessionLabel: session.title ?? session.label ?? '',
      status: session.status ?? state.status,
    });
  }

  function getState() {
    return {
      ...state,
      approvals: [...state.approvals],
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (pipWin) {
      const target = pipWin;
      pipWin = null;
      detachPipListeners(target);
      try {
        target.close?.();
      } catch {
        // ignore close errors
      }
    }
  }

  render();
  if (autoLoadModels && !opts.models) {
    void loadModels();
  }

  return {
    el: hostEl,
    panelEl,
    loadModels,
    submit,
    stop,
    popOut,
    dock,
    togglePopout,
    update,
    setStatus,
    setDeskStatus,
    setApprovals,
    setSession,
    getState,
    destroy,
  };
}
