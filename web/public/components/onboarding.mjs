/**
 * Two-screen Relie Study onboarding flow (Workspace selection -> Agent readiness).
 *
 * Pure browser-safe ESM matching `web/public/main.mjs` (`createApp`) and
 * `web/public/components/study/cockpit.mjs`: injects `doc`, `win`, and API
 * callbacks for workspace create/open, agent status checks, default agent
 * selection, retry, skip, and finish so it can be mounted live or tested
 * against simulated states in Node.
 */
import { h } from '../lib/h.mjs';
import { isEditableTarget } from '../lib/keys.mjs';

export const ONBOARDING_STEPS = Object.freeze(['workspace', 'agents']);

export const AGENT_CATALOG = Object.freeze([
  Object.freeze({
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    missingTitle: 'Not installed',
    missingDetail: 'Claude Code CLI (`claude`) was not found on PATH.',
    missingHint: 'Install Claude Code CLI and run `claude` once in a terminal to sign in.',
    authTitle: 'Needs sign-in',
    authDetail: 'Claude Code is installed, but no active session or credentials were found.',
    authHint: 'Run `claude` in a terminal to complete authentication, then retry.',
  }),
  Object.freeze({
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    missingTitle: 'Not installed',
    missingDetail: 'OpenAI Codex CLI (`codex`) was not found.',
    missingHint: 'Install Codex CLI or Codex Desktop so `codex` is available, then retry.',
    authTitle: 'Needs sign-in',
    authDetail: 'Codex is installed, but not authenticated yet.',
    authHint: 'Run `codex login` or sign in via Codex Desktop, then retry.',
  }),
  Object.freeze({
    id: 'agy',
    name: 'Antigravity',
    command: 'agy',
    missingTitle: 'Not installed',
    missingDetail: 'Antigravity CLI (`agy`) was not found.',
    missingHint: 'Install Antigravity or set `RELIE_AGY_BIN` to the `agy` binary, then retry.',
    authTitle: 'Needs sign-in',
    authDetail: 'Antigravity (`agy`) is installed, but authentication is required.',
    authHint: 'Sign in using `agy` in a terminal, then retry.',
  }),
]);

const CATALOG_BY_ID = new Map(AGENT_CATALOG.map((item) => [item.id, item]));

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

function setHidden(el, hidden) {
  if (!el) return;
  const flag = Boolean(hidden);
  el.hidden = flag;
  if (flag) el.setAttribute?.('hidden', '');
  else el.removeAttribute?.('hidden');
}

function setAttr(el, name, value) {
  if (!el) return;
  if (value === null || value === undefined || value === false) el.removeAttribute?.(name);
  else el.setAttribute?.(name, value === true ? '' : String(value));
}

function resolveCallback(opts, ...names) {
  const api = opts?.api && typeof opts.api === 'object' ? opts.api : null;
  for (const name of names) {
    if (typeof opts?.[name] === 'function') return opts[name];
    if (typeof api?.[name] === 'function') return api[name];
  }
  return null;
}

function normalizeWorkspaceItem(item) {
  if (!item) return null;
  if (typeof item === 'string') {
    const trimmed = item.trim();
    return trimmed ? { path: trimmed, name: '' } : null;
  }
  if (typeof item === 'object') {
    const path = String(item.path ?? item.workspace ?? item.dir ?? '').trim();
    if (!path) return null;
    const name = String(item.name ?? item.label ?? '').trim();
    return { ...item, path, name };
  }
  return null;
}

function normalizeRecentWorkspaces(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const norm = normalizeWorkspaceItem(item);
    if (!norm || seen.has(norm.path)) continue;
    seen.add(norm.path);
    out.push(norm);
  }
  return out;
}

function deriveAgentStatus(raw, meta) {
  const rawStatus = String(raw?.status ?? '').trim().toLowerCase();
  const installed = raw?.installed;
  const authenticated = raw?.authenticated ?? raw?.authed;
  const readyFlag = raw?.ready;

  if (rawStatus === 'checking' || raw?.checking === true) return 'checking';
  if (rawStatus === 'ready' || rawStatus === 'ok' || rawStatus === 'available' || readyFlag === true) return 'ready';
  if (
    rawStatus === 'needs_auth' ||
    rawStatus === 'auth_required' ||
    rawStatus === 'unauthenticated' ||
    rawStatus === 'unauthorized' ||
    (installed === true && authenticated === false)
  ) {
    return 'needs_auth';
  }
  if (rawStatus === 'error' || rawStatus === 'failed') return 'error';
  if (
    rawStatus === 'missing' ||
    rawStatus === 'not_installed' ||
    rawStatus === 'unavailable' ||
    installed === false
  ) {
    return 'missing';
  }
  if (installed === true && authenticated !== false) return 'ready';
  if (readyFlag === false) return 'missing';
  return meta ? 'missing' : 'error';
}

function normalizeSingleAgent(id, raw) {
  const cleanId = String(id ?? raw?.id ?? raw?.engine ?? '').trim().toLowerCase();
  const meta = CATALOG_BY_ID.get(cleanId) ?? null;
  const name = String(raw?.name ?? raw?.label ?? meta?.name ?? cleanId).trim() || cleanId;
  const command = String(raw?.command ?? raw?.cli ?? meta?.command ?? cleanId).trim() || cleanId;
  const status = deriveAgentStatus(raw ?? {}, meta);
  const ready = status === 'ready';
  const installed = raw?.installed ?? (status === 'ready' || status === 'needs_auth');
  const authenticated = raw?.authenticated ?? raw?.authed ?? status === 'ready';

  let statusLabel = 'Not installed';
  let detail = '';
  let hint = '';

  if (status === 'checking') {
    statusLabel = 'Checking…';
    detail = String(raw?.detail ?? raw?.message ?? 'Checking installation and authentication…');
  } else if (status === 'ready') {
    statusLabel = 'Ready';
    detail = String(raw?.detail ?? raw?.message ?? (raw?.version ? `Version ${raw.version}` : 'Installed and ready to run.'));
  } else if (status === 'needs_auth') {
    statusLabel = String(raw?.statusLabel ?? meta?.authTitle ?? 'Needs sign-in');
    detail = String(raw?.detail ?? raw?.message ?? raw?.reason ?? meta?.authDetail ?? `${name} requires authentication.`);
    hint = String(raw?.hint ?? raw?.remediation ?? raw?.authHint ?? meta?.authHint ?? '');
  } else if (status === 'error') {
    statusLabel = String(raw?.statusLabel ?? 'Check failed');
    detail = String(raw?.error ?? raw?.detail ?? raw?.message ?? raw?.reason ?? `Could not verify ${name}.`);
    hint = String(raw?.hint ?? raw?.remediation ?? 'Retry the check or continue without an agent.');
  } else {
    statusLabel = String(raw?.statusLabel ?? meta?.missingTitle ?? 'Not installed');
    detail = String(raw?.detail ?? raw?.message ?? raw?.reason ?? meta?.missingDetail ?? `${name} was not found.`);
    hint = String(raw?.hint ?? raw?.remediation ?? raw?.installHint ?? meta?.missingHint ?? '');
  }

  return {
    id: cleanId,
    name,
    command,
    status,
    statusLabel,
    installed: Boolean(installed),
    authenticated: Boolean(authenticated),
    ready,
    version: raw?.version ? String(raw.version) : '',
    path: raw?.path || raw?.bin ? String(raw.path || raw.bin) : '',
    detail,
    hint,
  };
}

/**
 * Normalizes agent readiness responses (array, map, or `{ agents, defaultAgent }`)
 * into an ordered list containing Claude Code, Codex, and Antigravity (`agy`).
 */
export function normalizeAgentStatuses(raw) {
  const byId = new Map();
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.agents)
      ? raw.agents
      : Array.isArray(raw?.statuses)
        ? raw.statuses
        : null;

  if (list) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id ?? item.engine ?? item.agent ?? '').trim().toLowerCase();
      if (!id) continue;
      byId.set(id, item);
    }
  } else if (raw && typeof raw === 'object') {
    const source = raw.agents && typeof raw.agents === 'object'
      ? raw.agents
      : raw.statuses && typeof raw.statuses === 'object'
        ? raw.statuses
        : raw;
    for (const [key, val] of Object.entries(source)) {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const id = String(val.id ?? val.engine ?? key).trim().toLowerCase();
        if (id) byId.set(id, val);
      }
    }
  }

  const ordered = [];
  for (const meta of AGENT_CATALOG) {
    ordered.push(normalizeSingleAgent(meta.id, byId.get(meta.id) ?? { installed: false }));
    byId.delete(meta.id);
  }
  for (const [extraId, extraVal] of byId.entries()) {
    ordered.push(normalizeSingleAgent(extraId, extraVal));
  }
  return ordered;
}

function chooseDefaultAgent(agents, preferred) {
  const cleanPreferred = preferred ? String(preferred).trim().toLowerCase() : '';
  if (cleanPreferred && agents.some((a) => a.id === cleanPreferred && a.ready)) {
    return cleanPreferred;
  }
  return agents.find((a) => a.ready)?.id ?? null;
}

function extractResultError(res) {
  if (!res || typeof res !== 'object') return null;
  if (res.ok === false || res.error) {
    return String(res.error ?? res.message ?? 'Request failed');
  }
  return null;
}

function buildLogoMark() {
  return h(
    'div',
    { class: 'onboarding-hero-mark', 'aria-hidden': 'true' },
    h('span', { class: 'onboarding-hero-halo' }),
    h('span', { class: 'onboarding-hero-orbit' }),
    h(
      'svg',
      { class: 'onboarding-hero-logo', viewBox: '0 0 64 64', fill: 'none' },
      h('circle', { cx: 32, cy: 32, r: 22, stroke: 'currentColor', strokeWidth: 1.5, opacity: '0.28' }),
      h('path', {
        d: 'M18 39c6.5-11 21.5-11 28 0M22 25c4.5 7.5 15.5 7.5 20 0',
        stroke: 'currentColor',
        strokeWidth: 2.2,
        strokeLinecap: 'round',
      }),
      h('circle', { cx: 32, cy: 32, r: 4, fill: 'currentColor' }),
    ),
  );
}

/**
 * Creates the two-screen Study onboarding component.
 *
 * @param {object} [opts]
 * @param {Element} [opts.root] Optional container to mount into (`container.replaceChildren(ob.root)`).
 * @param {Document} [opts.doc=globalThis.document] Document used for DOM creation.
 * @param {Window} [opts.win=globalThis.window] Window used for keyboard listeners.
 * @param {object} [opts.initialState] Initial state (`step`, `mode`, `workspace`, `workspacePath`,
 *   `suggestedPath`, `workspaceName`, `recentWorkspaces`, `agents`, `defaultAgent`, `reopened`, `canClose`).
 * @param {Function} [opts.createWorkspace] `({ path, name }) => Promise<object|string>`
 * @param {Function} [opts.openWorkspace] `({ path }) => Promise<object|string>`
 * @param {Function} [opts.getAgentStatuses] `({ workspace }) => Promise<Array|object>`
 * @param {Function} [opts.selectDefaultAgent] `(agentId, { workspace, agent }) => Promise<any>`
 * @param {Function} [opts.retryAgents] `({ workspace, agentId? }) => Promise<Array|object>`
 * @param {Function} [opts.skipAgents] `({ workspace, agents }) => Promise<any>`
 * @param {Function} [opts.finish] `(summary) => Promise<any>`
 * @param {Function} [opts.onClose] `() => void` when reopened setup is dismissed.
 * @param {Function} [opts.onStateChange] `(state) => void` observer.
 */
export function createOnboarding(opts = {}) {
  const doc = opts.doc ?? globalThis.document;
  if (!doc) throw new Error('createOnboarding requires a document');
  const win = opts.win ?? globalThis.window;

  const cb = {
    createWorkspace: resolveCallback(opts, 'createWorkspace', 'onCreateWorkspace'),
    openWorkspace: resolveCallback(opts, 'openWorkspace', 'onOpenWorkspace'),
    browseDirectories: resolveCallback(opts, 'browseDirectories', 'onBrowseDirectories', 'browse'),
    getAgentStatuses: resolveCallback(opts, 'getAgentStatuses', 'onGetAgentStatuses', 'checkAgents'),
    selectDefaultAgent: resolveCallback(opts, 'selectDefaultAgent', 'onSelectDefaultAgent'),
    retryAgents: resolveCallback(opts, 'retryAgents', 'onRetryAgents'),
    skipAgents: resolveCallback(opts, 'skipAgents', 'onSkipAgents', 'skip'),
    finish: resolveCallback(opts, 'finish', 'onFinish', 'onComplete'),
    onClose: resolveCallback(opts, 'onClose', 'close'),
    onStateChange: resolveCallback(opts, 'onStateChange'),
  };

  const init = opts.initialState ?? opts.state ?? {};
  const initialWs = normalizeWorkspaceItem(init.workspace ?? opts.workspace);
  const recentWorkspaces = normalizeRecentWorkspaces(init.recentWorkspaces ?? init.workspaces ?? opts.recentWorkspaces);
  const rawInitialAgents = init.agents ?? opts.agents ?? null;
  const initialAgents = rawInitialAgents ? normalizeAgentStatuses(rawInitialAgents) : [];
  const preferredAgent = init.defaultAgent ?? init.selectedAgent ?? opts.defaultAgent ?? null;
  const suggestedPath = String(init.suggestedPath ?? init.defaultPath ?? opts.suggestedPath ?? '').trim();
  const initialPath = initialWs?.path || String(init.workspacePath ?? opts.workspacePath ?? '').trim() || suggestedPath;
  const initialMode = init.mode === 'open' || init.mode === 'create'
    ? init.mode
    : initialWs || recentWorkspaces.length > 0
      ? 'open'
      : 'create';

  let state = {
    step: init.step === 'agents' ? 'agents' : 'workspace',
    mode: initialMode,
    workspace: initialWs,
    workspacePath: initialPath,
    workspaceName: initialWs?.name || String(init.workspaceName ?? opts.workspaceName ?? '').trim(),
    recentWorkspaces,
    agents: initialAgents,
    agentsLoaded: Boolean(rawInitialAgents),
    selectedAgent: chooseDefaultAgent(initialAgents, preferredAgent),
    checkingAgents: false,
    busy: false,
    busyLabel: '',
    error: null,
    errorField: null,
    statusMessage: '',
    reopened: Boolean(init.reopened ?? opts.reopened),
    canClose: Boolean(init.canClose ?? opts.canClose ?? init.reopened ?? opts.reopened ?? cb.onClose),
    browserOpen: false,
    browserLoading: false,
    browserPath: '',
    browserParent: null,
    browserHome: null,
    browserEntries: [],
    browserError: null,
    browserTruncated: false,
    skipped: false,
    completed: false,
  };

  let idSeq = 0;
  const uid = (prefix) => `${prefix}-${++idSeq}`;
  const titleId = uid('onboarding-title');
  const alertId = uid('onboarding-alert');
  const pathInputId = uid('onboarding-path');
  const pathHintId = uid('onboarding-path-hint');
  const nameInputId = uid('onboarding-name');

  let destroyed = false;
  let agentsRequestSeq = 0;
  let browseRequestSeq = 0;

  return withDoc(doc, () => {
    const eyebrow = h('div', { class: 'onboarding-eyebrow' });
    const titleEl = h('h1', { class: 'onboarding-title', id: titleId });
    const subtitleEl = h('p', { class: 'onboarding-subtitle' });
    const closeBtn = h(
      'button',
      {
        type: 'button',
        class: 'onboarding-close',
        'aria-label': 'Back to Study',
        title: 'Back to Study (Esc)',
        onClick: () => close(),
      },
      'Back to Study',
    );
    const topBar = h('div', { class: 'onboarding-topbar' }, eyebrow, closeBtn);
    const hero = h(
      'header',
      { class: 'onboarding-hero' },
      topBar,
      buildLogoMark(),
      titleEl,
      subtitleEl,
    );

    const stepWsBtn = h(
      'button',
      {
        type: 'button',
        class: 'onboarding-step',
        dataset: { step: 'workspace' },
        onClick: () => {
          if (!state.busy && state.step !== 'workspace') void setStep('workspace');
        },
      },
      h('span', { class: 'onboarding-step-num' }, '01'),
      h('span', { class: 'onboarding-step-label' }, 'Workspace'),
    );
    const stepAgentsBtn = h(
      'button',
      {
        type: 'button',
        class: 'onboarding-step',
        dataset: { step: 'agents' },
        onClick: () => {
          if (!state.busy && state.step !== 'agents' && state.workspace) void setStep('agents');
        },
      },
      h('span', { class: 'onboarding-step-num' }, '02'),
      h('span', { class: 'onboarding-step-label' }, 'Agents'),
    );
    const stepper = h(
      'nav',
      { class: 'onboarding-stepper', 'aria-label': 'Setup steps' },
      stepWsBtn,
      h('span', { class: 'onboarding-step-sep', 'aria-hidden': 'true' }),
      stepAgentsBtn,
    );

    const alertText = h('p', { class: 'onboarding-alert-text' });
    const alertDismissBtn = h(
      'button',
      {
        type: 'button',
        class: 'onboarding-alert-dismiss',
        'aria-label': 'Dismiss error',
        onClick: () => {
          update({ error: null, errorField: null });
        },
      },
      'Dismiss',
    );
    const alertBox = h(
      'div',
      {
        id: alertId,
        class: 'onboarding-alert',
        role: 'alert',
        'aria-live': 'assertive',
        tabindex: '-1',
      },
      alertText,
      alertDismissBtn,
    );
    setHidden(alertBox, true);

    const liveStatus = h('div', {
      class: 'onboarding-sr-only',
      role: 'status',
      'aria-live': 'polite',
    });

    // ---------- Screen 1: Workspace ----------
    const createModeBtn = h(
      'button',
      {
        type: 'button',
        role: 'radio',
        class: 'onboarding-mode-btn',
        dataset: { mode: 'create' },
        onClick: () => switchMode('create'),
      },
      'Create new',
    );
    const openModeBtn = h(
      'button',
      {
        type: 'button',
        role: 'radio',
        class: 'onboarding-mode-btn',
        dataset: { mode: 'open' },
        onClick: () => switchMode('open'),
      },
      'Open existing',
    );
    const modeSwitch = h(
      'div',
      {
        class: 'onboarding-mode',
        role: 'radiogroup',
        'aria-label': 'Workspace mode',
        onKeyDown: (e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            e.stopPropagation();
            const next = state.mode === 'create' ? 'open' : 'create';
            switchMode(next);
            (next === 'create' ? createModeBtn : openModeBtn).focus?.();
          }
        },
      },
      createModeBtn,
      openModeBtn,
    );

    const recentList = h('div', { class: 'onboarding-recent-list' });
    const recentGroup = h(
      'div',
      { class: 'onboarding-recent', role: 'group', 'aria-label': 'Detected workspaces' },
      h('span', { class: 'onboarding-label' }, 'Detected & recent workspaces'),
      recentList,
    );

    const pathLabel = h('label', { class: 'onboarding-label', for: pathInputId }, 'Workspace folder');
    const pathInput = h('input', {
      id: pathInputId,
      type: 'text',
      class: 'onboarding-input',
      value: state.workspacePath,
      placeholder: '/path/to/relie-workspace',
      autocomplete: 'off',
      spellcheck: 'false',
      onInput: (e) => {
        const val = e.target?.value ?? '';
        update({ workspacePath: val, ...(state.errorField === 'path' ? { error: null, errorField: null } : {}) });
      },
    });
    const browseBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn onboarding-btn-secondary onboarding-browse-btn',
        'aria-expanded': 'false',
        onClick: () => {
          if (state.browserOpen) closeBrowser();
          else void openBrowser(state.workspacePath);
        },
      },
      'Browse',
    );
    const pathRow = h('div', { class: 'onboarding-path-row' }, pathInput, browseBtn);
    const browserUpBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-small onboarding-btn-secondary',
        onClick: () => {
          if (state.browserParent) void openBrowser(state.browserParent);
        },
      },
      'Up',
    );
    const browserHomeBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-small onboarding-btn-secondary',
        onClick: () => {
          if (state.browserHome) void openBrowser(state.browserHome);
        },
      },
      'Home',
    );
    const browserUseBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-small btn-primary onboarding-btn-primary',
        onClick: () => {
          if (state.browserPath) {
            update({
              workspacePath: state.browserPath,
              browserOpen: false,
              error: null,
              errorField: null,
              statusMessage: `Selected ${state.browserPath}`,
            });
            pathInput.focus?.();
          }
        },
      },
      'Use this folder',
    );
    const browserCloseBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-small onboarding-btn-ghost',
        onClick: () => closeBrowser(),
      },
      'Close',
    );
    const browserCurrentPath = h('code', { class: 'onboarding-browser-path' });
    const browserHeader = h(
      'div',
      { class: 'onboarding-browser-head' },
      h('div', { class: 'onboarding-browser-nav' }, browserUpBtn, browserHomeBtn, browserCurrentPath),
      h('div', { class: 'onboarding-browser-actions' }, browserUseBtn, browserCloseBtn),
    );
    const browserList = h('div', { class: 'onboarding-browser-list' });
    const browserBox = h(
      'div',
      { class: 'onboarding-browser', role: 'region', 'aria-label': 'Browse workspace folders' },
      browserHeader,
      browserList,
    );
    setHidden(browserBox, true);

    const pathHint = h(
      'p',
      { class: 'onboarding-field-hint', id: pathHintId },
      'Relie creates the folder and initializes the local database automatically.',
    );
    const pathField = h('div', { class: 'onboarding-field' }, pathLabel, pathRow, browserBox, pathHint);

    const nameLabel = h('label', { class: 'onboarding-label', for: nameInputId }, 'Workspace name (optional)');
    const nameInput = h('input', {
      id: nameInputId,
      type: 'text',
      class: 'onboarding-input',
      value: state.workspaceName,
      placeholder: 'My Relie Workspace',
      autocomplete: 'off',
      onInput: (e) => {
        update({ workspaceName: e.target?.value ?? '' });
      },
    });
    const nameField = h('div', { class: 'onboarding-field' }, nameLabel, nameInput);

    const wsSubmitBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-primary onboarding-btn-primary',
        onClick: () => void submitWorkspace(),
      },
      'Create workspace & continue',
    );
    const wsContinueBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn onboarding-btn-secondary',
        onClick: () => void setStep('agents'),
      },
      'Continue to agents',
    );
    const wsActions = h('div', { class: 'onboarding-actions onboarding-actions--end' }, wsContinueBtn, wsSubmitBtn);

    const wsForm = h(
      'form',
      {
        class: 'onboarding-form',
        onSubmit: (e) => {
          e?.preventDefault?.();
          void submitWorkspace();
        },
      },
      recentGroup,
      pathField,
      nameField,
      wsActions,
    );

    const workspacePanel = h(
      'section',
      { class: 'onboarding-panel', dataset: { panel: 'workspace' }, 'aria-label': 'Workspace setup' },
      modeSwitch,
      wsForm,
    );

    // ---------- Screen 2: Agents ----------
    const agentSummary = h('div', { class: 'onboarding-agent-summary' });
    const agentList = h('div', {
      class: 'onboarding-agents',
      role: 'radiogroup',
      'aria-label': 'Default coding agent',
      onKeyDown: (e) => handleAgentGroupKey(e),
    });

    const backBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn onboarding-btn-secondary',
        onClick: () => void setStep('workspace'),
      },
      'Back',
    );
    const retryBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn onboarding-btn-secondary',
        'aria-keyshortcuts': 'R',
        onClick: () => void retry(),
      },
      'Re-check agents',
    );
    const skipBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn onboarding-btn-ghost',
        onClick: () => void skip(),
      },
      'Continue without an agent',
    );
    const finishBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-primary onboarding-btn-primary',
        onClick: () => void finish(),
      },
      'Finish & open Study',
    );
    const agentsFooter = h(
      'div',
      { class: 'onboarding-actions' },
      h('div', { class: 'onboarding-actions-left' }, backBtn, retryBtn),
      h('div', { class: 'onboarding-actions-right' }, skipBtn, finishBtn),
    );

    const agentsPanel = h(
      'section',
      { class: 'onboarding-panel', dataset: { panel: 'agents' }, 'aria-label': 'Agent readiness' },
      agentSummary,
      agentList,
      agentsFooter,
    );

    const card = h(
      'div',
      { class: 'onboarding-card' },
      stepper,
      alertBox,
      workspacePanel,
      agentsPanel,
    );

    const hintsEl = h('div', { class: 'onboarding-hints' });
    const shell = h('div', { class: 'onboarding-shell' }, hero, card, hintsEl, liveStatus);
    const root = h(
      'div',
      {
        class: 'onboarding-root',
        role: 'region',
        'aria-labelledby': titleId,
      },
      shell,
    );

    function update(patch) {
      state = { ...state, ...patch };
      render();
      cb.onStateChange?.(getState());
    }

    function switchMode(nextMode) {
      if (state.busy || state.mode === nextMode) return;
      update({ mode: nextMode, error: null, errorField: null });
    }

    function closeBrowser() {
      if (!state.browserOpen) return;
      update({ browserOpen: false, browserLoading: false, browserError: null });
    }

    async function openBrowser(targetPath = state.workspacePath) {
      if (state.busy) return;
      if (!cb.browseDirectories) {
        update({
          browserOpen: true,
          browserLoading: false,
          browserPath: String(targetPath ?? '').trim(),
          browserParent: null,
          browserHome: null,
          browserEntries: [],
          browserError: 'Folder browsing requires the setup server; enter a workspace path above.',
        });
        return;
      }

      const seq = ++browseRequestSeq;
      const requested = String(targetPath ?? '').trim();
      update({
        browserOpen: true,
        browserLoading: true,
        browserError: null,
        statusMessage: 'Loading folders…',
      });

      try {
        const res = await Promise.resolve(cb.browseDirectories(requested));
        if (destroyed || seq !== browseRequestSeq) return;
        const errMsg = extractResultError(res);
        if (errMsg) throw new Error(errMsg);
        const entries = Array.isArray(res?.entries) ? res.entries : [];
        update({
          browserOpen: true,
          browserLoading: false,
          browserPath: String(res?.path ?? requested),
          browserParent: res?.parent ?? null,
          browserHome: res?.home ?? null,
          browserEntries: entries,
          browserTruncated: Boolean(res?.truncated),
          browserError: null,
          statusMessage: `Loaded ${entries.length} folders in ${String(res?.path ?? requested)}.`,
        });
      } catch (err) {
        if (destroyed || seq !== browseRequestSeq) return;
        const message = String(err?.message ?? err ?? 'Could not browse folders.');
        update({
          browserOpen: true,
          browserLoading: false,
          browserEntries: [],
          browserError: message,
          statusMessage: message,
        });
      }
    }

    async function setStep(nextStep) {
      if (!ONBOARDING_STEPS.includes(nextStep)) return;
      if (nextStep === 'agents') {
        update({ step: 'agents', error: null, errorField: null });
        if (!state.agentsLoaded && cb.getAgentStatuses) {
          await loadAgents({ retry: false });
        } else {
          focusStepPrimary('agents');
        }
        return;
      }
      update({ step: 'workspace', error: null, errorField: null });
      focusStepPrimary('workspace');
    }

    function focusStepPrimary(step) {
      if (step === 'workspace') {
        pathInput.focus?.();
      } else {
        const selectedBtn = agentList.querySelector?.('.onboarding-agent.is-selected')
          ?? agentList.querySelector?.('.onboarding-agent:not([disabled])')
          ?? retryBtn;
        selectedBtn?.focus?.();
      }
    }

    async function submitWorkspace() {
      if (state.busy) return;
      const cleanPath = String(state.workspacePath ?? '').trim();
      if (!cleanPath) {
        update({
          error: 'Enter a workspace folder path to continue.',
          errorField: 'path',
          statusMessage: 'Workspace folder path is required.',
        });
        pathInput.focus?.();
        return;
      }

      const mode = state.mode;
      const action = mode === 'open' ? cb.openWorkspace : cb.createWorkspace;
      const cleanName = String(state.workspaceName ?? '').trim();
      const payload = mode === 'open'
        ? { path: cleanPath }
        : { path: cleanPath, ...(cleanName ? { name: cleanName } : {}) };

      update({
        busy: true,
        busyLabel: mode === 'open' ? 'Opening workspace…' : 'Creating workspace…',
        error: null,
        errorField: null,
        statusMessage: mode === 'open' ? 'Opening workspace…' : 'Creating workspace…',
      });

      try {
        const res = action ? await Promise.resolve(action(payload)) : { path: cleanPath, name: cleanName };
        if (destroyed) return;
        const errMsg = extractResultError(res);
        if (errMsg) throw new Error(errMsg);

        const ws = normalizeWorkspaceItem(res?.workspace ?? res) ?? { path: cleanPath, name: cleanName };
        const nextRecent = normalizeRecentWorkspaces([ws, ...state.recentWorkspaces]);
        const inlineAgents = Array.isArray(res?.agents) ? normalizeAgentStatuses(res.agents) : null;
        const shouldRefreshAgents = !inlineAgents && Boolean(cb.getAgentStatuses);

        update({
          busy: false,
          busyLabel: '',
          workspace: ws,
          workspacePath: ws.path,
          workspaceName: ws.name || cleanName,
          recentWorkspaces: nextRecent,
          ...(inlineAgents
            ? {
                agents: inlineAgents,
                agentsLoaded: true,
                selectedAgent: chooseDefaultAgent(inlineAgents, res?.defaultAgent ?? state.selectedAgent),
              }
            : shouldRefreshAgents
              ? { agentsLoaded: false }
              : {}),
          step: 'agents',
          statusMessage: `Workspace ${ws.path} ready.`,
        });

        if (shouldRefreshAgents) {
          await loadAgents({ retry: false });
        } else {
          focusStepPrimary('agents');
        }
      } catch (err) {
        if (destroyed) return;
        const message = String(err?.message ?? err ?? 'Failed to configure workspace.');
        update({
          busy: false,
          busyLabel: '',
          error: message,
          errorField: 'path',
          statusMessage: message,
        });
        alertBox.focus?.();
      }
    }

    async function loadAgents({ retry: isRetry = false, agentId = null } = {}) {
      const fn = isRetry ? (cb.retryAgents ?? cb.getAgentStatuses) : (cb.getAgentStatuses ?? cb.retryAgents);
      if (!fn) {
        update({
          agentsLoaded: true,
          checkingAgents: false,
          selectedAgent: chooseDefaultAgent(state.agents, state.selectedAgent),
        });
        return;
      }

      const seq = ++agentsRequestSeq;
      const checkingAgentsList = state.agents.length
        ? state.agents.map((a) => ({ ...a, status: 'checking', statusLabel: 'Checking…', ready: false }))
        : AGENT_CATALOG.map((m) => normalizeSingleAgent(m.id, { status: 'checking' }));

      update({
        checkingAgents: true,
        busy: true,
        busyLabel: isRetry ? 'Re-checking agents…' : 'Checking agents…',
        error: null,
        errorField: null,
        agents: checkingAgentsList,
        statusMessage: 'Checking Claude Code, Codex, and Antigravity readiness…',
      });

      try {
        const raw = await Promise.resolve(
          fn({
            workspace: state.workspace,
            ...(agentId ? { agentId } : {}),
          }),
        );
        if (destroyed || seq !== agentsRequestSeq) return;
        const errMsg = extractResultError(raw);
        if (errMsg) throw new Error(errMsg);

        const normalized = normalizeAgentStatuses(raw);
        const preferred = raw?.defaultAgent ?? raw?.selectedAgent ?? state.selectedAgent;
        const nextSelected = chooseDefaultAgent(normalized, preferred);
        const readyCount = normalized.filter((a) => a.ready).length;

        update({
          checkingAgents: false,
          busy: false,
          busyLabel: '',
          agents: normalized,
          agentsLoaded: true,
          selectedAgent: nextSelected,
          statusMessage: `${readyCount} of ${normalized.length} agents ready.`,
        });
        focusStepPrimary('agents');
      } catch (err) {
        if (destroyed || seq !== agentsRequestSeq) return;
        const message = String(err?.message ?? err ?? 'Could not check agent readiness.');
        update({
          checkingAgents: false,
          busy: false,
          busyLabel: '',
          agents: state.agents.map((a) =>
            a.status === 'checking' ? normalizeSingleAgent(a.id, { status: 'error', error: message }) : a,
          ),
          error: message,
          errorField: null,
          statusMessage: message,
        });
        alertBox.focus?.();
      }
    }

    async function selectAgent(agentId) {
      if (state.busy) return;
      const target = state.agents.find((a) => a.id === agentId);
      if (!target || !target.ready) return;

      const prevSelected = state.selectedAgent;
      update({ selectedAgent: target.id, error: null, errorField: null });

      if (!cb.selectDefaultAgent) return;
      update({ busy: true, busyLabel: `Selecting ${target.name}…` });
      try {
        const res = await Promise.resolve(
          cb.selectDefaultAgent(target.id, { workspace: state.workspace, agent: target }),
        );
        if (destroyed) return;
        const errMsg = extractResultError(res);
        if (errMsg) throw new Error(errMsg);
        update({
          busy: false,
          busyLabel: '',
          selectedAgent: target.id,
          statusMessage: `${target.name} selected as default agent.`,
        });
      } catch (err) {
        if (destroyed) return;
        const message = String(err?.message ?? err ?? `Failed to select ${target.name}.`);
        update({
          busy: false,
          busyLabel: '',
          selectedAgent: prevSelected,
          error: message,
          errorField: null,
          statusMessage: message,
        });
        alertBox.focus?.();
      }
    }

    async function retry(agentId = null) {
      if (state.busy) return;
      await loadAgents({ retry: true, agentId });
    }

    async function skip() {
      if (state.busy) return;
      update({
        busy: true,
        busyLabel: 'Continuing without an agent…',
        error: null,
        errorField: null,
        statusMessage: 'Skipping agent setup…',
      });

      try {
        let skipRes = null;
        if (cb.skipAgents) {
          skipRes = await Promise.resolve(
            cb.skipAgents({ workspace: state.workspace, agents: state.agents }),
          );
          if (destroyed) return;
          const errMsg = extractResultError(skipRes);
          if (errMsg) throw new Error(errMsg);
        }

        const summary = {
          workspace: state.workspace,
          defaultAgent: null,
          agent: null,
          agents: state.agents,
          skipped: true,
        };

        if (cb.finish && skipRes?.completed !== true) {
          const finishRes = await Promise.resolve(cb.finish(summary));
          if (destroyed) return;
          const finishErr = extractResultError(finishRes);
          if (finishErr) throw new Error(finishErr);
        }

        update({
          busy: false,
          busyLabel: '',
          selectedAgent: null,
          skipped: true,
          completed: true,
          statusMessage: 'Setup finished without a default agent.',
        });
      } catch (err) {
        if (destroyed) return;
        const message = String(err?.message ?? err ?? 'Could not skip agent setup.');
        update({
          busy: false,
          busyLabel: '',
          error: message,
          errorField: null,
          statusMessage: message,
        });
        alertBox.focus?.();
      }
    }

    async function finish() {
      if (state.busy) return;
      const chosen = state.agents.find((a) => a.id === state.selectedAgent && a.ready) ?? null;
      if (!chosen) {
        update({
          error: 'Select a ready agent to continue, or choose Continue without an agent.',
          errorField: null,
          statusMessage: 'No ready agent selected.',
        });
        alertBox.focus?.();
        return;
      }

      update({
        busy: true,
        busyLabel: 'Opening Study…',
        error: null,
        errorField: null,
        statusMessage: 'Finishing setup…',
      });

      try {
        const summary = {
          workspace: state.workspace,
          defaultAgent: chosen.id,
          agent: chosen.id,
          agents: state.agents,
          skipped: false,
        };
        if (cb.finish) {
          const res = await Promise.resolve(cb.finish(summary));
          if (destroyed) return;
          const errMsg = extractResultError(res);
          if (errMsg) throw new Error(errMsg);
        }
        update({
          busy: false,
          busyLabel: '',
          skipped: false,
          completed: true,
          statusMessage: 'Setup complete.',
        });
      } catch (err) {
        if (destroyed) return;
        const message = String(err?.message ?? err ?? 'Could not complete setup.');
        update({
          busy: false,
          busyLabel: '',
          error: message,
          errorField: null,
          statusMessage: message,
        });
        alertBox.focus?.();
      }
    }

    function close() {
      if (state.busy || !state.canClose) return;
      cb.onClose?.();
    }

    function handleAgentGroupKey(e) {
      if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
      const readyAgents = state.agents.filter((a) => a.ready);
      if (!readyAgents.length) return;
      e.preventDefault();
      e.stopPropagation();

      let nextIndex = 0;
      const currentIdx = readyAgents.findIndex((a) => a.id === state.selectedAgent);
      if (e.key === 'Home') nextIndex = 0;
      else if (e.key === 'End') nextIndex = readyAgents.length - 1;
      else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
        nextIndex = currentIdx < 0 ? 0 : (currentIdx + 1) % readyAgents.length;
      } else {
        nextIndex = currentIdx < 0 ? readyAgents.length - 1 : (currentIdx - 1 + readyAgents.length) % readyAgents.length;
      }

      const nextAgent = readyAgents[nextIndex];
      if (!nextAgent) return;
      void selectAgent(nextAgent.id);
      const btn = [...(agentList.childNodes ?? [])].find((el) => el?.dataset?.agent === nextAgent.id);
      btn?.focus?.();
    }

    function onKeyDown(e) {
      if (destroyed) return;
      const key = String(e?.key ?? '');
      const lower = key.toLowerCase();
      const ctrl = Boolean(e?.ctrlKey || e?.metaKey);

      if (key === 'Escape') {
        if (state.browserOpen) {
          e.preventDefault?.();
          closeBrowser();
          return;
        }
        if (state.error) {
          e.preventDefault?.();
          update({ error: null, errorField: null });
          return;
        }
        if (state.step === 'agents') {
          e.preventDefault?.();
          void setStep('workspace');
          return;
        }
        if (state.canClose) {
          e.preventDefault?.();
          close();
        }
        return;
      }

      if (ctrl && key === 'Enter' && state.step === 'workspace') {
        e.preventDefault?.();
        void submitWorkspace();
        return;
      }

      if (state.step !== 'agents' || isEditableTarget(e?.target) || ctrl || e?.altKey) return;

      if (lower === 'r') {
        e.preventDefault?.();
        void retry();
        return;
      }
      if (key === '1' || key === '2' || key === '3') {
        const target = state.agents[Number(key) - 1];
        if (target?.ready) {
          e.preventDefault?.();
          void selectAgent(target.id);
        }
        return;
      }
      if (key === 'Enter' && e?.target?.tagName !== 'BUTTON') {
        e.preventDefault?.();
        void finish();
      }
    }

    win?.addEventListener?.('keydown', onKeyDown);

    function renderAgentCard(agent, index, hasReady) {
      const selected = agent.ready && state.selectedAgent === agent.id;
      const toneClass = `is-${agent.status.replace('_', '-')}`;
      const tabIndex = agent.ready
        ? (selected || (!state.selectedAgent && agent.id === state.agents.find((a) => a.ready)?.id) ? '0' : '-1')
        : '-1';

      return h(
        'div',
        {
          class: ['onboarding-agent', toneClass, selected ? 'is-selected' : ''],
          role: 'radio',
          'aria-checked': selected ? 'true' : 'false',
          'aria-disabled': agent.ready ? 'false' : 'true',
          tabindex: tabIndex,
          dataset: { agent: agent.id, status: agent.status },
          onClick: () => {
            if (agent.ready && !state.busy) void selectAgent(agent.id);
          },
          onKeyDown: (e) => {
            if ((e.key === ' ' || e.key === 'Enter') && agent.ready && !state.busy) {
              e.preventDefault();
              e.stopPropagation();
              void selectAgent(agent.id);
            }
          },
        },
        h(
          'div',
          { class: 'onboarding-agent-head' },
          h(
            'div',
            { class: 'onboarding-agent-title' },
            h('span', { class: 'onboarding-agent-radio', 'aria-hidden': 'true' }),
            h('strong', { class: 'onboarding-agent-name' }, agent.name),
            h('code', { class: 'onboarding-agent-cmd' }, agent.command),
            agent.ready && hasReady
              ? h('span', { class: 'onboarding-agent-key', 'aria-hidden': 'true' }, String(index + 1))
              : null,
          ),
          h(
            'span',
            { class: ['onboarding-badge', `onboarding-badge--${agent.status.replace('_', '-')}`] },
            selected ? 'Default · Ready' : agent.statusLabel,
          ),
        ),
        h('p', { class: 'onboarding-agent-detail' }, agent.detail),
        agent.path
          ? h('p', { class: 'onboarding-agent-path' }, agent.path)
          : null,
        agent.hint
          ? h('p', { class: 'onboarding-agent-hint' }, agent.hint)
          : null,
      );
    }

    function render() {
      withDoc(doc, () => {
        const isWs = state.step === 'workspace';
        root.className = `onboarding-root is-${state.step}${state.busy ? ' is-busy' : ''}${state.reopened ? ' is-reopened' : ''}`;
        setAttr(root, 'aria-busy', state.busy ? 'true' : null);

        eyebrow.replaceChildren(
          h('span', { class: 'onboarding-eyebrow-lead' }, 'Relie Study'),
          h('span', null, state.reopened ? 'Setup' : 'First-run setup'),
          h('span', null, isWs ? 'Step 1 of 2' : 'Step 2 of 2'),
        );
        setHidden(closeBtn, !state.canClose);
        closeBtn.disabled = state.busy;

        if (isWs) {
          titleEl.textContent = state.reopened ? 'Switch or create workspace' : 'Choose your workspace';
          subtitleEl.textContent =
            'Open an existing Relie workspace or create a fresh one — SQLite and configuration are set up automatically.';
        } else {
          titleEl.textContent = 'Check your coding agents';
          subtitleEl.textContent =
            'Select a ready default agent for Study, fix any missing sign-in and re-check, or continue without an agent.';
        }

        stepWsBtn.className = `onboarding-step${isWs ? ' is-active' : ' is-done'}`;
        setAttr(stepWsBtn, 'aria-current', isWs ? 'step' : null);
        stepAgentsBtn.className = `onboarding-step${!isWs ? ' is-active' : ''}`;
        setAttr(stepAgentsBtn, 'aria-current', !isWs ? 'step' : null);
        stepAgentsBtn.disabled = state.busy || (!state.workspace && isWs);

        setHidden(alertBox, !state.error);
        alertText.textContent = state.error ?? '';
        liveStatus.textContent = state.statusMessage ?? '';

        setHidden(workspacePanel, !isWs);
        setHidden(agentsPanel, isWs);

        // Screen 1 updates
        createModeBtn.className = `onboarding-mode-btn${state.mode === 'create' ? ' is-active' : ''}`;
        openModeBtn.className = `onboarding-mode-btn${state.mode === 'open' ? ' is-active' : ''}`;
        setAttr(createModeBtn, 'aria-checked', String(state.mode === 'create'));
        setAttr(openModeBtn, 'aria-checked', String(state.mode === 'open'));
        createModeBtn.disabled = state.busy;
        openModeBtn.disabled = state.busy;

        setHidden(recentGroup, state.recentWorkspaces.length === 0);
        recentList.replaceChildren(
          ...state.recentWorkspaces.map((ws) => {
            const active = ws.path === String(state.workspacePath ?? '').trim();
            return h(
              'button',
              {
                type: 'button',
                class: ['onboarding-recent-item', active ? 'is-selected' : ''],
                disabled: state.busy,
                onClick: () => {
                  update({
                    mode: 'open',
                    workspacePath: ws.path,
                    workspaceName: ws.name || state.workspaceName,
                    error: null,
                    errorField: null,
                  });
                },
              },
              h('span', { class: 'onboarding-recent-name' }, ws.name || 'Workspace'),
              h('code', { class: 'onboarding-recent-path' }, ws.path),
            );
          }),
        );

        if (pathInput.value !== state.workspacePath) {
          pathInput.value = state.workspacePath;
        }
        pathInput.disabled = state.busy;
        browseBtn.disabled = state.busy;
        browseBtn.textContent = state.browserOpen ? 'Hide' : 'Browse';
        setAttr(browseBtn, 'aria-expanded', state.browserOpen ? 'true' : 'false');
        setHidden(browserBox, !isWs || !state.browserOpen);
        if (state.browserOpen) {
          browserCurrentPath.textContent = state.browserPath || '…';
          browserUpBtn.disabled = state.busy || state.browserLoading || !state.browserParent;
          browserHomeBtn.disabled = state.busy || state.browserLoading || !state.browserHome;
          browserUseBtn.disabled = state.busy || state.browserLoading || !state.browserPath;
          browserCloseBtn.disabled = state.busy;

          if (state.browserLoading) {
            browserList.replaceChildren(h('p', { class: 'onboarding-browser-empty' }, 'Loading folders…'));
          } else if (state.browserError) {
            browserList.replaceChildren(h('p', { class: 'onboarding-browser-error' }, state.browserError));
          } else if (state.browserEntries.length === 0) {
            browserList.replaceChildren(h('p', { class: 'onboarding-browser-empty' }, 'No subfolders found here.'));
          } else {
            browserList.replaceChildren(
              ...state.browserEntries.map((entry) =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: ['onboarding-browser-item', entry.hasDb ? 'has-db' : ''],
                    disabled: state.busy,
                    onClick: () => {
                      update({
                        workspacePath: entry.path,
                        ...(entry.hasDb ? { mode: 'open' } : {}),
                        error: null,
                        errorField: null,
                      });
                      void openBrowser(entry.path);
                    },
                  },
                  h('span', { class: 'onboarding-browser-name' }, entry.name),
                  entry.hasDb ? h('span', { class: 'onboarding-badge onboarding-badge--ready' }, 'relie.db') : null,
                ),
              ),
              ...(state.browserTruncated
                ? [h('p', { class: 'onboarding-browser-empty' }, 'Showing first 200 folders.')]
                : []),
            );
          }
        }
        const pathHasError = Boolean(state.error && state.errorField === 'path');
        setAttr(pathInput, 'aria-invalid', pathHasError ? 'true' : null);
        setAttr(pathInput, 'aria-describedby', pathHasError ? `${alertId} ${pathHintId}` : pathHintId);

        setHidden(nameField, state.mode !== 'create');
        if (nameInput.value !== state.workspaceName) {
          nameInput.value = state.workspaceName;
        }
        nameInput.disabled = state.busy;

        wsSubmitBtn.disabled = state.busy;
        wsSubmitBtn.textContent = state.busy
          ? state.busyLabel
          : state.mode === 'open'
            ? 'Open workspace & continue'
            : 'Create workspace & continue';

        const showDirectContinue = Boolean(state.workspace && state.workspace.path === String(state.workspacePath ?? '').trim());
        setHidden(wsContinueBtn, !showDirectContinue);
        wsContinueBtn.disabled = state.busy;

        // Screen 2 updates
        const readyAgents = state.agents.filter((a) => a.ready);
        const wsLabel = state.workspace?.path || state.workspacePath || 'Workspace ready';
        agentSummary.replaceChildren(
          h('span', { class: 'onboarding-ws-pill' }, wsLabel),
          h(
            'span',
            { class: 'onboarding-ready-count' },
            state.checkingAgents
              ? 'Checking agents…'
              : `${readyAgents.length} of ${state.agents.length} ready`,
          ),
        );

        agentList.replaceChildren(
          ...state.agents.map((agent, i) => renderAgentCard(agent, i, readyAgents.length > 0)),
        );

        backBtn.disabled = state.busy;
        retryBtn.disabled = state.busy;
        retryBtn.textContent = state.checkingAgents ? 'Checking…' : 'Re-check agents';
        skipBtn.disabled = state.busy;
        finishBtn.disabled = state.busy || readyAgents.length === 0 || !state.selectedAgent;
        finishBtn.textContent = state.busy && !state.checkingAgents ? state.busyLabel : 'Finish & open Study';

        const hints = isWs
          ? [
              ['Enter', state.mode === 'open' ? 'Open workspace' : 'Create workspace'],
              ['←/→', 'Switch mode'],
              ...(state.canClose ? [['Esc', 'Close setup']] : []),
            ]
          : [
              ['↑/↓', 'Choose agent'],
              ['R', 'Re-check'],
              ['Esc', 'Back'],
            ];
        hintsEl.replaceChildren(
          ...hints.map(([kbd, label]) =>
            h('span', { class: 'onboarding-hint' }, h('kbd', null, kbd), h('span', null, label)),
          ),
        );
      });
    }

    render();
    if (opts.root) {
      opts.root.replaceChildren(root);
    }
    if (state.step === 'agents' && !state.agentsLoaded && cb.getAgentStatuses) {
      void loadAgents({ retry: false });
    }

    return {
      root,
      getState: () => ({
        ...state,
        workspace: state.workspace ? { ...state.workspace } : null,
        recentWorkspaces: state.recentWorkspaces.map((w) => ({ ...w })),
        agents: state.agents.map((a) => ({ ...a })),
      }),
      setStep,
      browse: openBrowser,
      loadAgents,
      selectAgent,
      retry,
      skip,
      finish,
      close,
      focus: () => focusStepPrimary(state.step),
      destroy: () => {
        destroyed = true;
        win?.removeEventListener?.('keydown', onKeyDown);
      },
    };
  });
}
