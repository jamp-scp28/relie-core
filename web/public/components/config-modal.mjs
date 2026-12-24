/**
 * Workspace Configuration modal component for relie-web.
 *
 * Provides a left sidebar switcher across all 10 configuration sections
 * (links, projects, loops, jobs, settings, notes, reminders, playbook, memories,
 * and read-only plans), full CRUD via `/api/config*`, inline settings controls,
 * a structured loop-step editor (add/remove/reorder steps with optional id + prompt),
 * reminder completion toggle, playbook retirement confirmation, loop/project
 * retrospectives (`openRetroModal`), and loop revision history/restore.
 *
 * Pure browser-safe ESM: no Node built-ins.
 */
import { h } from '../lib/h.mjs';
import {
  CONFIG_SECTIONS,
  SETTINGS_DESK_APPS_SECTION,
  SETTINGS_REOPEN_SETUP_ACTION,
  buildDeskAppsList,
  formatBrainExportNotice,
  formatBrainImportNotice,
  formatDistillNotice,
  itemKeyFor,
  removeDeskApp,
  sectionFormFields,
  sectionRowSummary,
  serializeFormValues,
} from '../lib/config-sections.mjs';
import { openConfirmModal, openModal } from './modal.mjs';
import { openRetroModal } from './retro-modal.mjs';

const SECTION_BY_ID = new Map(CONFIG_SECTIONS.map((sec) => [sec.id, sec]));

const SIDEBAR_GROUPS = Object.freeze([
  Object.freeze({ label: 'Workspace', ids: Object.freeze(['links', 'projects', 'loops', 'jobs', 'settings']) }),
  Object.freeze({
    label: 'Knowledge & Tasks',
    ids: Object.freeze(['notes', 'reminders', 'playbook', 'memories', 'brain']),
  }),
  Object.freeze({ label: 'Read-Only', ids: Object.freeze(['plans']) }),
]);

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

async function defaultFetchJson(path, options = {}) {
  if (typeof globalThis.fetch !== 'function') {
    throw new Error('fetch implementation is not available');
  }
  const headers = {
    ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(options.headers ?? {}),
  };
  const res = await globalThis.fetch(path, { ...options, headers });
  const text = typeof res.text === 'function' ? await res.text() : '';
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!res.ok) {
    throw new Error(String(json?.error ?? json?.message ?? (text || res.statusText || `HTTP ${res.status}`)));
  }
  return json;
}

function createRequester({ fetchJson = null, call = null } = {}) {
  const get =
    typeof fetchJson === 'function'
      ? (path) => fetchJson(path)
      : typeof call === 'function'
        ? (path) => call(path, undefined, 'GET')
        : (path) => defaultFetchJson(path);

  const mutate = (method, path, body = undefined) => {
    if (typeof call === 'function') {
      return call(path, body, method);
    }
    const opts = { method };
    if (body !== undefined) {
      opts.body = JSON.stringify(body);
    }
    if (typeof fetchJson === 'function') {
      return fetchJson(path, opts);
    }
    return defaultFetchJson(path, opts);
  };

  return {
    get,
    post: (path, body = {}) => mutate('POST', path, body),
    patch: (path, body = {}) => mutate('PATCH', path, body),
    del: (path) => mutate('DELETE', path, undefined),
  };
}

function resolveInitialSection(initialSection) {
  if (typeof initialSection === 'string') {
    const clean = initialSection.trim().toLowerCase();
    if (SECTION_BY_ID.has(clean)) return clean;
  } else if (initialSection && typeof initialSection === 'object' && SECTION_BY_ID.has(initialSection.id)) {
    return initialSection.id;
  }
  return CONFIG_SECTIONS[0].id;
}

function emptyConfigData() {
  const out = {};
  for (const sec of CONFIG_SECTIONS) out[sec.id] = [];
  return out;
}

function normalizeConfigData(raw) {
  const out = emptyConfigData();
  if (!raw || typeof raw !== 'object') return out;
  for (const sec of CONFIG_SECTIONS) {
    out[sec.id] = Array.isArray(raw[sec.id]) ? raw[sec.id] : [];
  }
  return out;
}

function isReminderDone(item) {
  if (!item || typeof item !== 'object') return false;
  return item.doneAt != null ? Boolean(item.doneAt) : item.enabled === false;
}

function badgeToneClass(badge) {
  const text = String(badge ?? '').trim();
  const lower = text.toLowerCase();
  if (!lower) return '';
  if (lower === 'done' || lower === 'evaluated' || lower === 'enabled' || lower === 'on') {
    return 'config-badge--done';
  }
  if (lower === 'open' || lower === 'active' || lower === 'rule' || lower === 'retro') {
    return 'config-badge--active';
  }
  if (
    lower === 'archived' ||
    lower === 'retired' ||
    lower === 'read-only' ||
    lower === 'disabled' ||
    lower === 'global' ||
    lower === 'off'
  ) {
    return 'config-badge--readonly';
  }
  if (lower === 'p0') {
    return 'config-badge--danger';
  }
  if (lower === 'secret' || lower === 'p1' || lower === 'pitfall' || lower === 'restore') {
    return 'config-badge--warn';
  }
  if (
    text.startsWith('@') ||
    lower.startsWith('project:') ||
    lower.startsWith('repo:') ||
    lower.startsWith('step:')
  ) {
    return 'config-badge--project';
  }
  return '';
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

function setDisabledState(el, disabled) {
  if (!el) return;
  el.disabled = Boolean(disabled);
  if (disabled) el.setAttribute?.('disabled', '');
  else el.removeAttribute?.('disabled');
}

function buildSidebarGroups() {
  const seen = new Set();
  const groups = [];
  for (const group of SIDEBAR_GROUPS) {
    const sections = group.ids
      .map((id) => SECTION_BY_ID.get(id))
      .filter((sec) => {
        if (!sec || seen.has(sec.id)) return false;
        seen.add(sec.id);
        return true;
      });
    if (sections.length > 0) {
      groups.push({ label: group.label, sections });
    }
  }
  const remaining = CONFIG_SECTIONS.filter((sec) => !seen.has(sec.id));
  if (remaining.length > 0) {
    groups.push({ label: 'Other', sections: remaining });
  }
  return groups;
}

function matchesSearchQuery(sectionId, item, summary, query) {
  if (!query) return true;
  const needle = query.toLowerCase();
  const parts = [
    itemKeyFor(sectionId, item),
    summary.title,
    summary.subtitle,
    summary.meta,
    ...(summary.badges ?? []),
    item?.path,
    item?.description,
    item?.text,
    item?.content,
    item?.body,
    item?.stepKey,
    item?.retiredReason,
    item?.project,
    item?.repo,
    item?.key,
  ];
  return parts.some((p) => p != null && String(p).toLowerCase().includes(needle));
}

function cloneSteps(steps) {
  if (!Array.isArray(steps)) return [];
  return steps.map((step) => ({
    id: step?.id != null ? String(step.id) : '',
    prompt: step?.prompt != null ? String(step.prompt) : '',
  }));
}

function formatPlanTaskLine(task, idx) {
  const wave = task?.wave != null ? `W${task.wave}` : `#${idx + 1}`;
  const title = String(task?.title ?? task?.task ?? task?.instruction ?? task?.prompt ?? `Task ${idx + 1}`).trim();
  const suffix = task?.skip || task?.skipped ? ' (skipped)' : '';
  return `${wave} · ${title}${suffix}`;
}

/**
 * Opens the Workspace Configuration modal dialog.
 *
 * @param {object} [opts]
 * @param {(path: string, options?: RequestInit) => Promise<any>} [opts.fetchJson]
 * @param {(path: string, body?: any, method?: string) => Promise<any>} [opts.call]
 * @param {Document} [opts.doc]
 * @param {string | { id: string } | null} [opts.initialSection]
 * @param {(info: { section: string, action: string, id?: string, item?: any, data: Record<string, any[]> }) => any} [opts.onMutate]
 * @param {(info: { section: string, data: Record<string, any[]> }) => any} [opts.onReopenSetup]
 * @param {() => void} [opts.onClose]
 * @param {Node | null} [opts.container]
 */
export function openConfigModal({
  fetchJson = null,
  call = null,
  doc = globalThis.document,
  initialSection = null,
  onMutate = null,
  onReopenSetup = null,
  onClose = null,
  container = null,
  retroPollMs = 1000,
  retroPollLimit = 120,
} = {}) {
  if (!doc) throw new Error('openConfigModal requires a document');

  return withDoc(doc, () => {
    const requester = createRequester({ fetchJson, call });
    const sidebarGroups = buildSidebarGroups();

    let activeSectionId = resolveInitialSection(initialSection);
    let data = emptyConfigData();
    let loading = true;
    let loadError = '';
    let bannerError = '';
    let bannerNotice = '';
    let searchQuery = '';
    let mode = 'list'; // 'list' | 'add' | 'edit' | 'revisions'
    let editingItem = null;
    let revisionsLoop = null;
    let revisionsList = [];
    let revisionsLoading = false;
    let revisionsError = '';
    let restoringRevision = null;
    let saving = false;
    let closed = false;
    let activeChildModal = null;
    const busyKeys = new Set();
    const retroBusyKeys = new Set();
    const openingRetroIds = new Set();
    const pollTimers = new Set();
    let retroGoalsValue = '';
    let retroMaxSessionsValue = '';
    let retroDefaultsInitialized = false;
    let pastRetros = [];
    let pastRetrosLoading = false;
    let brainCases = [];
    let brainStats = null;
    let brainLoading = false;
    let brainDistilling = false;
    let brainEngine = 'claude';
    let brainAutoApprove = false;
    // '' = distill the inbox; a goal id = re-learn that goal (rescan + reopen + dedup).
    let brainScope = '';
    let brainGoals = [];
    let brainExportScope = 'global';
    let brainExporting = false;
    let brainImporting = false;
    let brainImportPayload = null;
    let brainImportPreview = null;
    let deskApps = [];
    let deskAppsLoading = false;
    let deskAppsBusyKey = '';

    const sleepPoll = (ms) => {
      if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
      return new Promise((resolve) => {
        const id = setTimeout(() => {
          pollTimers.delete(id);
          resolve();
        }, ms);
        pollTimers.add(id);
      });
    };

    const sidebarEl = h('aside', {
      class: 'config-sidebar',
      'aria-label': 'Configuration sections',
    });
    const paneHeaderEl = h('div', { class: 'config-pane-header' });
    const paneBodyEl = h('div', { class: 'config-pane-body' });
    const mainEl = h(
      'section',
      {
        class: 'config-main',
        role: 'tabpanel',
        'data-section': activeSectionId,
      },
      paneHeaderEl,
      paneBodyEl,
    );
    const rootEl = h('div', { class: 'config-modal' }, sidebarEl, mainEl);

    const modal = openModal({
      category: 'WORKSPACE CONFIG',
      title: 'Configuration',
      subtitle: SECTION_BY_ID.get(activeSectionId)?.label ?? '',
      body: rootEl,
      actions: [
        {
          label: 'Close',
          onClick: () => modal.close(),
        },
      ],
      container,
      doc,
      onClose: () => {
        closed = true;
        for (const timerId of pollTimers) {
          clearTimeout(timerId);
        }
        pollTimers.clear();
        if (activeChildModal && !activeChildModal.isClosed?.()) {
          activeChildModal.close();
        }
        activeChildModal = null;
        onClose?.();
      },
    });

    function currentSection() {
      return SECTION_BY_ID.get(activeSectionId) ?? CONFIG_SECTIONS[0];
    }

    function currentItems() {
      return Array.isArray(data[activeSectionId]) ? data[activeSectionId] : [];
    }

    async function notifyMutate(payload) {
      if (typeof onMutate !== 'function') return;
      try {
        await onMutate({ ...payload, data });
      } catch {
        // Mutation already succeeded; ignore secondary listener errors.
      }
    }

    function renderSidebar() {
      withDoc(doc, () => {
        const groupNodes = sidebarGroups.map((group) =>
          h(
            'div',
            { class: 'config-sidebar-group' },
            h('div', { class: 'config-sidebar-heading' }, group.label),
            h(
              'div',
              { class: 'config-sidebar-list', role: 'tablist', 'aria-orientation': 'vertical' },
              ...group.sections.map((sec) => {
                const isActive = sec.id === activeSectionId;
                const count = Array.isArray(data[sec.id]) ? data[sec.id].length : 0;
                return h(
                  'button',
                  {
                    type: 'button',
                    role: 'tab',
                    class: ['config-sidebar-item', isActive ? 'is-active' : ''],
                    'data-section': sec.id,
                    'aria-selected': isActive ? 'true' : 'false',
                    ...(isActive ? { 'aria-current': 'page' } : {}),
                    onClick: () => selectSection(sec.id),
                  },
                  h('span', { class: 'config-sidebar-item-label' }, sec.label),
                  h('span', { class: 'config-sidebar-count' }, String(count)),
                );
              }),
            ),
          ),
        );
        sidebarEl.replaceChildren(...groupNodes);
      });
    }

    function renderPaneHeader() {
      withDoc(doc, () => {
        const sec = currentSection();
        mainEl.setAttribute('data-section', sec.id);
        modal.setSubtitle(sec.label);

        const actions = [];
        if (mode === 'list') {
          const searchInput = h('input', {
            type: 'search',
            class: 'config-input config-search',
            placeholder: `Filter ${sec.label.toLowerCase()}…`,
            'aria-label': `Filter ${sec.label}`,
            value: searchQuery,
            onInput: (ev) => {
              searchQuery = String(ev?.target?.value ?? searchInput.value ?? '');
              renderPaneBody();
            },
          });
          searchInput.value = searchQuery;
          actions.push(searchInput);

          actions.push(
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-small',
                'data-action': 'refresh',
                disabled: loading,
                onClick: () => void loadAll(),
              },
              'Refresh',
            ),
          );

          if (sec.canAdd && !sec.readOnly) {
            actions.push(
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small btn-primary',
                  'data-action': 'add',
                  onClick: () => startAdd(),
                },
                `+ Add ${sec.singular}`,
              ),
            );
          }

          if (sec.canReopenSetup) {
            actions.push(
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small',
                  'data-action': SETTINGS_REOPEN_SETUP_ACTION.id,
                  title: SETTINGS_REOPEN_SETUP_ACTION.title,
                  disabled: loading || typeof onReopenSetup !== 'function',
                  onClick: () => void triggerReopenSetup(),
                },
                SETTINGS_REOPEN_SETUP_ACTION.label,
              ),
            );
          }
        } else {
          actions.push(
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-small',
                'data-action': 'back',
                disabled: saving,
                onClick: () => cancelEdit(),
              },
              '← Back to list',
            ),
          );
        }

        paneHeaderEl.replaceChildren(
          h(
            'div',
            { class: 'config-pane-heading' },
            h('h4', { class: 'config-pane-title' }, sec.label),
            h('p', { class: 'config-pane-subtitle' }, sec.description),
          ),
          h('div', { class: 'config-pane-actions' }, ...actions),
        );
      });
    }

    async function triggerReopenSetup() {
      if (typeof onReopenSetup !== 'function' || closed || modal.isClosed()) return;
      bannerError = '';
      try {
        const res = await onReopenSetup({ section: activeSectionId, data });
        if (res !== false && !closed && !modal.isClosed()) {
          modal.close();
        }
      } catch (err) {
        if (!closed && !modal.isClosed()) {
          bannerError = err?.message ?? String(err);
          renderPaneBody();
        }
      }
    }

    async function saveSetting(item, nextValue, rowErrorCb = null) {
      const key = itemKeyFor('settings', item);
      if (!key || busyKeys.has(`settings:${key}`)) return;

      let payload;
      try {
        payload = serializeFormValues('settings', { [key]: nextValue }, item);
      } catch (err) {
        const msg = err?.message ?? String(err);
        if (rowErrorCb) rowErrorCb(msg);
        else {
          bannerError = msg;
          renderPaneBody();
        }
        return;
      }

      const busyId = `settings:${key}`;
      busyKeys.add(busyId);
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();

      try {
        const res = await requester.patch(`/api/config/settings/${encodeURIComponent(key)}`, payload);
        if (closed || modal.isClosed()) return;
        const label = item.label || key;
        bannerNotice = `Saved ${label}`;
        await loadAll({ silent: true });
        await notifyMutate({
          section: 'settings',
          action: 'update',
          id: key,
          item: res?.item ?? item,
        });
      } catch (err) {
        if (closed || modal.isClosed()) return;
        bannerError = err?.message ?? String(err);
      } finally {
        busyKeys.delete(busyId);
        if (!closed && !modal.isClosed()) {
          renderSidebar();
          renderPaneBody();
        }
      }
    }

    async function toggleReminder(item) {
      const id = itemKeyFor('reminders', item);
      const busyId = `reminders:${id}`;
      if (!id || busyKeys.has(busyId)) return;

      busyKeys.add(busyId);
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();

      try {
        const res = await requester.post(`/api/config/reminders/${encodeURIComponent(id)}/toggle`, {});
        if (closed || modal.isClosed()) return;
        const isNowDone = res?.done ?? !isReminderDone(item);
        bannerNotice = isNowDone ? 'Reminder marked done' : 'Reminder reopened';
        await loadAll({ silent: true });
        await notifyMutate({
          section: 'reminders',
          action: 'toggle',
          id,
          item: res?.item ?? item,
        });
      } catch (err) {
        if (closed || modal.isClosed()) return;
        bannerError = err?.message ?? String(err);
      } finally {
        busyKeys.delete(busyId);
        if (!closed && !modal.isClosed()) {
          renderSidebar();
          renderPaneBody();
        }
      }
    }

    function openRetireConfirm(item) {
      const id = itemKeyFor('playbook', item);
      if (!id) return;
      const summary = sectionRowSummary('playbook', item);
      const placeholder = item.retiredReason
        ? `Current: ${item.retiredReason} (leave blank to keep)`
        : 'Optional reason for retiring this entry…';

      const confirmModal = openConfirmModal({
        category: 'RETIRE PLAYBOOK ENTRY',
        title: 'Retire playbook entry',
        subtitle: summary.title,
        message: `Retire "${summary.title}" so it is no longer injected into future prompts.`,
        confirmLabel: 'Retire',
        confirmingLabel: 'Retiring…',
        variant: 'primary',
        showReason: true,
        reasonLabel: 'Retirement reason (optional)',
        reasonPlaceholder: placeholder,
        reasonMultiline: true,
        container,
        doc,
        onConfirm: async ({ reason }) => {
          const payload = reason ? { reason } : {};
          const res = await requester.post(
            `/api/config/playbook/${encodeURIComponent(id)}/retire`,
            payload,
          );
          if (closed || modal.isClosed()) return;
          bannerError = '';
          bannerNotice = `Retired "${summary.title}"`;
          await loadAll({ silent: true });
          await notifyMutate({
            section: 'playbook',
            action: 'retire',
            id,
            item: res?.item ?? item,
          });
        },
        onClose: () => {
          if (activeChildModal === confirmModal) activeChildModal = null;
        },
      });
      activeChildModal = confirmModal;
    }

    function parsePositiveCount(raw) {
      const str = String(raw ?? '').trim();
      if (!str) return null;
      const num = Number(str);
      return Number.isInteger(num) && num > 0 ? num : null;
    }

    function syncRetroDefaultsFromSettings(settingsList) {
      if (retroDefaultsInitialized || !Array.isArray(settingsList)) return;
      retroDefaultsInitialized = true;
      const goalsItem = settingsList.find((s) => s?.key === 'retroGoals');
      const maxSessItem = settingsList.find((s) => s?.key === 'retroMaxSessions');
      if (retroGoalsValue === '' && goalsItem) {
        const val = goalsItem.value !== '' && goalsItem.value != null ? goalsItem.value : goalsItem.effective;
        if (val !== undefined && val !== null && val !== '') retroGoalsValue = String(val);
      }
      if (retroMaxSessionsValue === '' && maxSessItem) {
        const val = maxSessItem.value !== '' && maxSessItem.value != null ? maxSessItem.value : maxSessItem.effective;
        if (val !== undefined && val !== null && val !== '') retroMaxSessionsValue = String(val);
      }
    }

    async function loadBrainOverview({ silent = true } = {}) {
      if (closed || modal.isClosed()) return null;
      brainLoading = true;
      if (!silent) renderPaneBody();
      try {
        const res = await requester.get('/api/config/brain');
        if (closed || modal.isClosed()) return null;
        if (Array.isArray(res?.items)) {
          data = { ...data, brain: res.items };
        }
        brainCases = Array.isArray(res?.cases) ? res.cases : [];
        brainStats = res?.stats ?? null;
        brainGoals = Array.isArray(res?.goals) ? res.goals : [];
      } catch (err) {
        if (!silent && !closed && !modal.isClosed()) {
          bannerError = `Failed to load brain inbox: ${err?.message ?? String(err)}`;
        }
      } finally {
        brainLoading = false;
        if (!closed && !modal.isClosed()) {
          renderSidebar();
          renderPaneBody();
        }
      }
      return { cases: brainCases, stats: brainStats };
    }

    async function distillBrainInbox() {
      if (brainDistilling) return;
      brainDistilling = true;
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();
      try {
        const goalId = brainScope ? Number(brainScope) : null;
        const res = await requester.post('/api/config/brain/distill', {
          engine: brainEngine,
          autoApprove: brainAutoApprove,
          ...(goalId != null ? { goalId } : {}),
        });
        if (closed || modal.isClosed()) return;
        if (Array.isArray(res?.items)) {
          data = { ...data, brain: res.items };
        }
        brainCases = Array.isArray(res?.cases) ? res.cases : [];
        brainStats = res?.stats ?? brainStats;
        if (Array.isArray(res?.goals)) brainGoals = res.goals;
        bannerNotice = formatDistillNotice(res?.result ?? {}, { goalId, engine: brainEngine, autoApprove: brainAutoApprove });
      } catch (err) {
        if (closed || modal.isClosed()) return;
        bannerError = `Distill failed: ${err?.message ?? String(err)}`;
      } finally {
        brainDistilling = false;
        if (!closed && !modal.isClosed()) {
          renderSidebar();
          renderPaneBody();
        }
      }
    }

    async function approveBrainRow(item) {
      const id = item?.id;
      if (id == null) return;
      const busyKey = `brain:${id}`;
      busyKeys.add(busyKey);
      bannerError = '';
      renderPaneBody();
      try {
        await requester.post(`/api/config/brain/items/${encodeURIComponent(id)}/approve`, {});
        bannerNotice = `Approved brain item #${id}.`;
        await loadBrainOverview({ silent: true });
      } catch (err) {
        bannerError = `Approve failed: ${err?.message ?? String(err)}`;
      } finally {
        busyKeys.delete(busyKey);
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    function triggerJsonDownload(filename, dataObj) {
      const jsonText = JSON.stringify(dataObj, null, 2);
      const BlobCtor = typeof globalThis.Blob === 'function' ? globalThis.Blob : null;
      const urlApi = globalThis.URL;
      if (!BlobCtor || typeof urlApi?.createObjectURL !== 'function') {
        throw new Error('Browser Blob download is unavailable');
      }
      const blob = new BlobCtor([jsonText], { type: 'application/json' });
      const url = urlApi.createObjectURL(blob);
      const anchor = doc.createElement('a');
      anchor.setAttribute('href', url);
      anchor.setAttribute('download', filename);
      anchor.href = url;
      anchor.download = filename;
      if (anchor.style) anchor.style.display = 'none';
      doc.body?.appendChild?.(anchor);
      try {
        anchor.click?.();
      } finally {
        anchor.remove?.();
        if (typeof urlApi.revokeObjectURL === 'function') {
          urlApi.revokeObjectURL(url);
        }
      }
    }

    async function exportBrainPortable() {
      if (brainExporting) return;
      brainExporting = true;
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();
      try {
        const res = await requester.post('/api/config/brain/export', { scope: brainExportScope });
        if (closed || modal.isClosed()) return;
        const exportData = res && typeof res === 'object' && res.payload && !res.entries && !res.schemaVersion
          ? res.payload
          : res;
        const dateStr = new Date().toISOString().slice(0, 10);
        const filename = `relie-brain-${dateStr}.json`;
        triggerJsonDownload(filename, exportData);
        const count = Array.isArray(exportData?.entries) ? exportData.entries.length : 0;
        bannerNotice = `Exported ${count} brain item(s) to ${filename}.`;
      } catch (err) {
        if (closed || modal.isClosed()) return;
        bannerError = `Export failed: ${err?.message ?? String(err)}`;
      } finally {
        brainExporting = false;
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    async function previewBrainImportFile(file) {
      if (!file || brainImporting) return;
      brainImporting = true;
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();
      try {
        const rawText = typeof file === 'string'
          ? file
          : typeof file.text === 'function'
            ? await file.text()
            : '';
        const payload = JSON.parse(rawText);
        const res = await requester.post('/api/config/brain/import', { payload, dryRun: true });
        if (closed || modal.isClosed()) return;
        const summary = res?.result && typeof res.result === 'object' ? res.result : res;
        brainImportPayload = payload;
        brainImportPreview = {
          imported: Number(summary?.imported ?? 0),
          review: Number(summary?.review ?? 0),
          skipped: Number(summary?.skipped ?? 0),
          total: Number(summary?.total ?? (Array.isArray(summary?.preview) ? summary.preview.length : 0)),
          preview: Array.isArray(summary?.preview) ? summary.preview : [],
        };
      } catch (err) {
        if (closed || modal.isClosed()) return;
        brainImportPayload = null;
        brainImportPreview = null;
        bannerError = `Import preview failed: ${err?.message ?? String(err)}`;
      } finally {
        brainImporting = false;
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    async function confirmBrainImport() {
      if (!brainImportPayload || brainImporting) return;
      brainImporting = true;
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();
      try {
        const res = await requester.post('/api/config/brain/import', {
          payload: brainImportPayload,
          dryRun: false,
        });
        if (closed || modal.isClosed()) return;
        const summary = res?.result && typeof res.result === 'object' ? res.result : res;
        brainImportPayload = null;
        brainImportPreview = null;
        const imported = Number(summary?.imported ?? 0);
        const review = Number(summary?.review ?? 0);
        const skipped = Number(summary?.skipped ?? 0);
        bannerNotice = `Imported ${imported} brain item(s), ${review} queued for review, ${skipped} skipped.`;
        await loadBrainOverview({ silent: true });
      } catch (err) {
        if (closed || modal.isClosed()) return;
        bannerError = `Import failed: ${err?.message ?? String(err)}`;
      } finally {
        brainImporting = false;
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    async function retireBrainRow(item) {
      const id = item?.id;
      if (id == null) return;
      const busyKey = `brain:${id}`;
      busyKeys.add(busyKey);
      bannerError = '';
      renderPaneBody();
      try {
        await requester.post(`/api/config/brain/items/${encodeURIComponent(id)}/retire`, {});
        bannerNotice = `Retired brain item #${id}.`;
        await loadBrainOverview({ silent: true });
      } catch (err) {
        bannerError = `Retire failed: ${err?.message ?? String(err)}`;
      } finally {
        busyKeys.delete(busyKey);
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    function triggerJsonDownload(filename, dataObj) {
      const jsonText = JSON.stringify(dataObj, null, 2);
      const BlobCtor = typeof globalThis.Blob === 'function' ? globalThis.Blob : null;
      const urlApi = globalThis.URL;
      if (!BlobCtor || typeof urlApi?.createObjectURL !== 'function') {
        throw new Error('Browser Blob download is unavailable');
      }
      const blob = new BlobCtor([jsonText], { type: 'application/json' });
      const url = urlApi.createObjectURL(blob);
      const anchor = doc.createElement('a');
      anchor.setAttribute('href', url);
      anchor.setAttribute('download', filename);
      anchor.href = url;
      anchor.download = filename;
      if (anchor.style) anchor.style.display = 'none';
      doc.body?.appendChild?.(anchor);
      try {
        anchor.click?.();
      } finally {
        anchor.remove?.();
        if (typeof urlApi.revokeObjectURL === 'function') {
          urlApi.revokeObjectURL(url);
        }
      }
    }

    async function exportBrainPortable() {
      if (brainExporting) return;
      brainExporting = true;
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();
      try {
        const res = await requester.post('/api/config/brain/export', { scope: brainExportScope });
        if (closed || modal.isClosed()) return;
        const exportData = res && typeof res === 'object' && res.payload && !res.entries && !res.schemaVersion
          ? res.payload
          : res;
        const dateStr = new Date().toISOString().slice(0, 10);
        const filename = `relie-brain-${dateStr}.json`;
        triggerJsonDownload(filename, exportData);
        const count = Array.isArray(exportData?.entries) ? exportData.entries.length : 0;
        bannerNotice = `Exported ${count} brain item(s) to ${filename}.`;
      } catch (err) {
        if (closed || modal.isClosed()) return;
        bannerError = `Export failed: ${err?.message ?? String(err)}`;
      } finally {
        brainExporting = false;
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    async function previewBrainImportFile(file) {
      if (!file || brainImporting) return;
      brainImporting = true;
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();
      try {
        const rawText = typeof file === 'string'
          ? file
          : typeof file.text === 'function'
            ? await file.text()
            : '';
        const payload = JSON.parse(rawText);
        const res = await requester.post('/api/config/brain/import', { payload, dryRun: true });
        if (closed || modal.isClosed()) return;
        const summary = res?.result && typeof res.result === 'object' ? res.result : res;
        brainImportPayload = payload;
        brainImportPreview = {
          imported: Number(summary?.imported ?? 0),
          review: Number(summary?.review ?? 0),
          skipped: Number(summary?.skipped ?? 0),
          total: Number(summary?.total ?? (Array.isArray(summary?.preview) ? summary.preview.length : 0)),
          preview: Array.isArray(summary?.preview) ? summary.preview : [],
        };
      } catch (err) {
        if (closed || modal.isClosed()) return;
        brainImportPayload = null;
        brainImportPreview = null;
        bannerError = `Import preview failed: ${err?.message ?? String(err)}`;
      } finally {
        brainImporting = false;
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    async function confirmBrainImport() {
      if (!brainImportPayload || brainImporting) return;
      brainImporting = true;
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();
      try {
        const res = await requester.post('/api/config/brain/import', {
          payload: brainImportPayload,
          dryRun: false,
        });
        if (closed || modal.isClosed()) return;
        const summary = res?.result && typeof res.result === 'object' ? res.result : res;
        brainImportPayload = null;
        brainImportPreview = null;
        const imported = Number(summary?.imported ?? 0);
        const review = Number(summary?.review ?? 0);
        const skipped = Number(summary?.skipped ?? 0);
        bannerNotice = `Imported ${imported} brain item(s), ${review} queued for review, ${skipped} skipped.`;
        await loadBrainOverview({ silent: true });
      } catch (err) {
        if (closed || modal.isClosed()) return;
        bannerError = `Import failed: ${err?.message ?? String(err)}`;
      } finally {
        brainImporting = false;
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    async function dismissBrainCaseRow(caseItem) {
      const id = caseItem?.id;
      if (id == null) return;
      const busyKey = `brain-case:${id}`;
      busyKeys.add(busyKey);
      bannerError = '';
      renderPaneBody();
      try {
        await requester.post(`/api/config/brain/cases/${encodeURIComponent(id)}/dismiss`, {});
        bannerNotice = `Dismissed correction case #${id}.`;
        await loadBrainOverview({ silent: true });
      } catch (err) {
        bannerError = `Dismiss failed: ${err?.message ?? String(err)}`;
      } finally {
        busyKeys.delete(busyKey);
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    function triggerJsonDownload(filename, dataObj) {
      const jsonText = JSON.stringify(dataObj, null, 2);
      const BlobCtor = typeof globalThis.Blob === 'function' ? globalThis.Blob : null;
      const urlApi = globalThis.URL;
      if (!BlobCtor || typeof urlApi?.createObjectURL !== 'function') {
        throw new Error('Browser Blob download is unavailable');
      }
      const blob = new BlobCtor([jsonText], { type: 'application/json' });
      const url = urlApi.createObjectURL(blob);
      const anchor = doc.createElement('a');
      anchor.setAttribute('href', url);
      anchor.setAttribute('download', filename);
      anchor.href = url;
      anchor.download = filename;
      if (anchor.style) anchor.style.display = 'none';
      doc.body?.appendChild?.(anchor);
      try {
        anchor.click?.();
      } finally {
        anchor.remove?.();
        if (typeof urlApi.revokeObjectURL === 'function') {
          urlApi.revokeObjectURL(url);
        }
      }
    }

    async function exportBrainPortable() {
      if (brainExporting) return;
      brainExporting = true;
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();
      try {
        const res = await requester.post('/api/config/brain/export', { scope: brainExportScope });
        if (closed || modal.isClosed()) return;
        const exportData = res && typeof res === 'object' && res.payload && !res.entries && !res.schemaVersion
          ? res.payload
          : res;
        const dateStr = new Date().toISOString().slice(0, 10);
        const filename = `relie-brain-${dateStr}.json`;
        triggerJsonDownload(filename, exportData);
        const count = Array.isArray(exportData?.entries) ? exportData.entries.length : 0;
        bannerNotice = `Exported ${count} brain item(s) to ${filename}.`;
      } catch (err) {
        if (closed || modal.isClosed()) return;
        bannerError = `Export failed: ${err?.message ?? String(err)}`;
      } finally {
        brainExporting = false;
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    async function previewBrainImportFile(file) {
      if (!file || brainImporting) return;
      brainImporting = true;
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();
      try {
        const rawText = typeof file === 'string'
          ? file
          : typeof file.text === 'function'
            ? await file.text()
            : '';
        const payload = JSON.parse(rawText);
        const res = await requester.post('/api/config/brain/import', { payload, dryRun: true });
        if (closed || modal.isClosed()) return;
        const summary = res?.result && typeof res.result === 'object' ? res.result : res;
        brainImportPayload = payload;
        brainImportPreview = {
          imported: Number(summary?.imported ?? 0),
          review: Number(summary?.review ?? 0),
          skipped: Number(summary?.skipped ?? 0),
          total: Number(summary?.total ?? (Array.isArray(summary?.preview) ? summary.preview.length : 0)),
          preview: Array.isArray(summary?.preview) ? summary.preview : [],
        };
      } catch (err) {
        if (closed || modal.isClosed()) return;
        brainImportPayload = null;
        brainImportPreview = null;
        bannerError = `Import preview failed: ${err?.message ?? String(err)}`;
      } finally {
        brainImporting = false;
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    async function confirmBrainImport() {
      if (!brainImportPayload || brainImporting) return;
      brainImporting = true;
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();
      try {
        const res = await requester.post('/api/config/brain/import', {
          payload: brainImportPayload,
          dryRun: false,
        });
        if (closed || modal.isClosed()) return;
        const summary = res?.result && typeof res.result === 'object' ? res.result : res;
        brainImportPayload = null;
        brainImportPreview = null;
        const imported = Number(summary?.imported ?? 0);
        const review = Number(summary?.review ?? 0);
        const skipped = Number(summary?.skipped ?? 0);
        bannerNotice = `Imported ${imported} brain item(s), ${review} queued for review, ${skipped} skipped.`;
        await loadBrainOverview({ silent: true });
      } catch (err) {
        if (closed || modal.isClosed()) return;
        bannerError = `Import failed: ${err?.message ?? String(err)}`;
      } finally {
        brainImporting = false;
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    async function deleteBrainCaseRow(caseItem) {
      const id = caseItem?.id;
      if (id == null) return;
      const busyKey = `brain-case:${id}`;
      busyKeys.add(busyKey);
      bannerError = '';
      renderPaneBody();
      try {
        await requester.del(`/api/config/brain/cases/${encodeURIComponent(id)}`);
        bannerNotice = `Deleted correction case #${id}.`;
        await loadBrainOverview({ silent: true });
      } catch (err) {
        bannerError = `Delete failed: ${err?.message ?? String(err)}`;
      } finally {
        busyKeys.delete(busyKey);
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    function triggerJsonDownload(filename, dataObj) {
      const jsonText = JSON.stringify(dataObj, null, 2);
      const BlobCtor = typeof globalThis.Blob === 'function' ? globalThis.Blob : null;
      const urlApi = globalThis.URL;
      if (!BlobCtor || typeof urlApi?.createObjectURL !== 'function') {
        throw new Error('Browser Blob download is unavailable');
      }
      const blob = new BlobCtor([jsonText], { type: 'application/json' });
      const url = urlApi.createObjectURL(blob);
      const anchor = doc.createElement('a');
      anchor.setAttribute('href', url);
      anchor.setAttribute('download', filename);
      anchor.href = url;
      anchor.download = filename;
      if (anchor.style) anchor.style.display = 'none';
      doc.body?.appendChild?.(anchor);
      try {
        anchor.click?.();
      } finally {
        anchor.remove?.();
        if (typeof urlApi.revokeObjectURL === 'function') {
          urlApi.revokeObjectURL(url);
        }
      }
    }

    async function exportBrainPortable() {
      if (brainExporting) return;
      brainExporting = true;
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();
      try {
        const res = await requester.post('/api/config/brain/export', { scope: brainExportScope });
        if (closed || modal.isClosed()) return;
        const exportData = res && typeof res === 'object' && res.payload && !res.entries && !res.schemaVersion
          ? res.payload
          : res;
        const dateStr = new Date().toISOString().slice(0, 10);
        const filename = `relie-brain-${dateStr}.json`;
        triggerJsonDownload(filename, exportData);
        const count = Array.isArray(exportData?.entries) ? exportData.entries.length : 0;
        bannerNotice = `Exported ${count} brain item(s) to ${filename}.`;
      } catch (err) {
        if (closed || modal.isClosed()) return;
        bannerError = `Export failed: ${err?.message ?? String(err)}`;
      } finally {
        brainExporting = false;
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    async function previewBrainImportFile(file) {
      if (!file || brainImporting) return;
      brainImporting = true;
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();
      try {
        const rawText = typeof file === 'string'
          ? file
          : typeof file.text === 'function'
            ? await file.text()
            : '';
        const payload = JSON.parse(rawText);
        const res = await requester.post('/api/config/brain/import', { payload, dryRun: true });
        if (closed || modal.isClosed()) return;
        const summary = res?.result && typeof res.result === 'object' ? res.result : res;
        brainImportPayload = payload;
        brainImportPreview = {
          imported: Number(summary?.imported ?? 0),
          review: Number(summary?.review ?? 0),
          skipped: Number(summary?.skipped ?? 0),
          total: Number(summary?.total ?? (Array.isArray(summary?.preview) ? summary.preview.length : 0)),
          preview: Array.isArray(summary?.preview) ? summary.preview : [],
        };
      } catch (err) {
        if (closed || modal.isClosed()) return;
        brainImportPayload = null;
        brainImportPreview = null;
        bannerError = `Import preview failed: ${err?.message ?? String(err)}`;
      } finally {
        brainImporting = false;
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    async function confirmBrainImport() {
      if (!brainImportPayload || brainImporting) return;
      brainImporting = true;
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();
      try {
        const res = await requester.post('/api/config/brain/import', {
          payload: brainImportPayload,
          dryRun: false,
        });
        if (closed || modal.isClosed()) return;
        const summary = res?.result && typeof res.result === 'object' ? res.result : res;
        brainImportPayload = null;
        brainImportPreview = null;
        const imported = Number(summary?.imported ?? 0);
        const review = Number(summary?.review ?? 0);
        const skipped = Number(summary?.skipped ?? 0);
        bannerNotice = `Imported ${imported} brain item(s), ${review} queued for review, ${skipped} skipped.`;
        await loadBrainOverview({ silent: true });
      } catch (err) {
        if (closed || modal.isClosed()) return;
        bannerError = `Import failed: ${err?.message ?? String(err)}`;
      } finally {
        brainImporting = false;
        if (!closed && !modal.isClosed()) renderPaneBody();
      }
    }

    async function loadPastRetros({ silent = true } = {}) {
      if (closed || modal.isClosed()) return pastRetros;
      pastRetrosLoading = true;
      if (!silent) renderPaneBody();
      try {
        const res = await requester.get('/api/retros?limit=20');
        if (closed || modal.isClosed()) return pastRetros;
        pastRetros = Array.isArray(res?.retros) ? res.retros : [];
      } catch (err) {
        if (!silent && !closed && !modal.isClosed()) {
          bannerError = `Failed to load retrospectives: ${err?.message ?? String(err)}`;
        }
      } finally {
        pastRetrosLoading = false;
        if (!closed && !modal.isClosed()) {
          renderPaneBody();
        }
      }
      return pastRetros;
    }

    function openRetroReviewModal(retroRes, { secId = null, item = null } = {}) {
      const finalRetro = retroRes?.retro ?? retroRes;
      const retroId = finalRetro?.id;
      const key = item && secId ? itemKeyFor(secId, item) : retroId != null ? String(retroId) : '';
      const resolvedSecId = secId ?? (finalRetro?.loopId != null ? 'loops' : 'projects');
      const rawProposal = retroRes?.proposal ?? finalRetro?.metrics?.proposal ?? {};
      const currentLoop =
        retroRes?.loop ??
        (resolvedSecId === 'loops'
          ? item ?? (Array.isArray(data.loops) ? data.loops.find((l) => l.id === finalRetro?.loopId) : null)
          : {}) ??
        {};
      const currentPlaybook = Array.isArray(retroRes?.playbook)
        ? retroRes.playbook
        : Array.isArray(data.playbook)
          ? data.playbook
          : [];
      const modalCurrent = {
        ...currentLoop,
        loopName: currentLoop?.name ?? (resolvedSecId === 'loops' ? item?.name : ''),
        playbook: currentPlaybook,
      };
      const modalProposal = {
        ...rawProposal,
        loopName: currentLoop?.name ?? rawProposal.loopName ?? '',
        sessionId: finalRetro?.sessionId ?? rawProposal.sessionId ?? '',
        playbook:
          rawProposal.playbook ??
          rawProposal.entries ?? { add: [], edit: [], retire: [] },
      };
      const analysis = retroRes?.analysis ?? finalRetro?.metrics?.analysis ?? null;
      const isReadOnly = finalRetro?.status === 'applied';

      const retroModal = openRetroModal({
        current: modalCurrent,
        proposal: modalProposal,
        analysis,
        readOnly: isReadOnly,
        container,
        doc,
        onApply: isReadOnly
          ? null
          : async (applyPayload) => {
              const applyRes = await requester.post(
                `/api/retros/${encodeURIComponent(String(retroId))}/apply`,
                applyPayload,
              );
              if (closed || modal.isClosed()) return;
              bannerError = '';
              bannerNotice = `Applied retrospective #${retroId}`;
              await loadAll({ silent: true });
              await loadPastRetros({ silent: true });
              await notifyMutate({
                section: resolvedSecId,
                action: 'retro-apply',
                id: key,
                item: applyRes?.loop ?? item,
                retro: applyRes?.retro ?? null,
              });
            },
        onDiscard: () => {
          if (closed || modal.isClosed()) return;
          if (!isReadOnly) {
            bannerNotice = `Discarded retrospective #${retroId}`;
            renderPaneBody();
          }
        },
        onClose: () => {
          if (activeChildModal === retroModal) activeChildModal = null;
        },
      });
      activeChildModal = retroModal;
      return retroModal;
    }

    async function openPastRetro(retroItem) {
      const retroId = retroItem?.id;
      if (retroId == null || openingRetroIds.has(retroId)) return;
      openingRetroIds.add(retroId);
      bannerError = '';
      renderPaneBody();

      try {
        const retroRes = await requester.get(`/api/retros/${encodeURIComponent(String(retroId))}`);
        if (closed || modal.isClosed()) return;
        const finalRetro = retroRes?.retro ?? retroItem;
        if (finalRetro?.status === 'failed') {
          bannerError =
            finalRetro?.metrics?.error || finalRetro?.summary || `Retro #${retroId} failed`;
          await loadPastRetros({ silent: true });
          return;
        }
        openRetroReviewModal(retroRes);
      } catch (err) {
        if (closed || modal.isClosed()) return;
        bannerError = err?.message ?? String(err);
      } finally {
        openingRetroIds.delete(retroId);
        if (!closed && !modal.isClosed()) {
          renderPaneBody();
        }
      }
    }

    async function runRetroFor(secId, item) {
      const key = itemKeyFor(secId, item);
      const busyId = `${secId}:${key}`;
      if (!key || busyKeys.has(busyId)) return;

      busyKeys.add(busyId);
      retroBusyKeys.add(busyId);
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();

      try {
        const startBody =
          secId === 'loops'
            ? item?.id != null
              ? { loopId: item.id }
              : { loop: item.name }
            : { project: item.name };
        const goalsCount = parsePositiveCount(retroGoalsValue);
        const maxSessionsCount = parsePositiveCount(retroMaxSessionsValue);
        if (goalsCount != null) startBody.goals = goalsCount;
        if (maxSessionsCount != null) startBody.maxSessions = maxSessionsCount;

        const startRes = await requester.post('/api/retros', startBody);
        if (closed || modal.isClosed()) return;

        const startedRetro = startRes?.retro ?? startRes;
        const retroId = startedRetro?.id;
        if (retroId == null) {
          throw new Error('Retro session did not return a retro id');
        }

        let retroRes = null;
        let attempts = 0;
        while (!closed && !modal.isClosed()) {
          retroRes = await requester.get(`/api/retros/${encodeURIComponent(String(retroId))}`);
          if (closed || modal.isClosed()) return;
          const status = retroRes?.retro?.status;
          const isIdle = retroRes?.idle !== false && status !== 'running';
          if (isIdle) break;
          attempts += 1;
          if (attempts >= retroPollLimit) {
            throw new Error(`Retro #${retroId} timed out waiting for session to finish`);
          }
          await sleepPoll(retroPollMs);
        }

        if (closed || modal.isClosed()) return;

        const finalRetro = retroRes?.retro ?? startedRetro;
        if (finalRetro?.status === 'failed') {
          bannerError =
            finalRetro?.metrics?.error || finalRetro?.summary || `Retro #${retroId} failed`;
          void loadPastRetros({ silent: true });
          return;
        }

        void loadPastRetros({ silent: true });
        openRetroReviewModal(retroRes, { secId, item });
      } catch (err) {
        if (closed || modal.isClosed()) return;
        bannerError = err?.message ?? String(err);
      } finally {
        busyKeys.delete(busyId);
        retroBusyKeys.delete(busyId);
        if (!closed && !modal.isClosed()) {
          renderSidebar();
          renderPaneBody();
        }
      }
    }

    async function loadRevisionsFor(loopItem) {
      const id = itemKeyFor('loops', loopItem);
      if (!id) return;
      revisionsLoading = true;
      revisionsError = '';
      renderPaneBody();

      try {
        const res = await requester.get(`/api/loops/${encodeURIComponent(id)}/revisions`);
        if (closed || modal.isClosed() || mode !== 'revisions') return;
        revisionsList = Array.isArray(res?.revisions) ? res.revisions : [];
        if (res?.loop) revisionsLoop = res.loop;
      } catch (err) {
        if (closed || modal.isClosed() || mode !== 'revisions') return;
        revisionsError = err?.message ?? String(err);
      } finally {
        if (!closed && !modal.isClosed() && mode === 'revisions') {
          revisionsLoading = false;
          renderPaneBody();
        }
      }
    }

    function openRevisions(loopItem) {
      if (!loopItem) return;
      mode = 'revisions';
      revisionsLoop = loopItem;
      revisionsList = [];
      revisionsError = '';
      restoringRevision = null;
      bannerError = '';
      bannerNotice = '';
      renderPaneHeader();
      void loadRevisionsFor(loopItem);
    }

    async function restoreRevisionForLoop(rev) {
      if (!revisionsLoop || rev?.revision == null || restoringRevision != null) return;
      const id = itemKeyFor('loops', revisionsLoop);
      if (!id) return;

      restoringRevision = rev.revision;
      revisionsError = '';
      bannerError = '';
      renderPaneBody();

      try {
        const res = await requester.post(`/api/loops/${encodeURIComponent(id)}/restore`, {
          revision: rev.revision,
        });
        if (closed || modal.isClosed()) return;
        const restoredLoop = res?.loop ?? res?.item ?? revisionsLoop;
        revisionsLoop = restoredLoop;
        bannerNotice = `Restored "${restoredLoop.name ?? revisionsLoop.name}" to r${rev.revision} (now r${restoredLoop.revision ?? rev.revision})`;
        await loadAll({ silent: true });
        await loadRevisionsFor(restoredLoop);
        await notifyMutate({
          section: 'loops',
          action: 'restore',
          id,
          item: restoredLoop,
        });
      } catch (err) {
        if (closed || modal.isClosed()) return;
        revisionsError = err?.message ?? String(err);
      } finally {
        restoringRevision = null;
        if (!closed && !modal.isClosed()) {
          renderSidebar();
          renderPaneBody();
        }
      }
    }

    function openDeleteConfirm(sec, item) {
      const id = itemKeyFor(sec.id, item);
      if (!id) return;
      const summary = sectionRowSummary(sec.id, item);

      const confirmModal = openConfirmModal({
        category: 'DELETE CONFIG',
        title: `Delete ${sec.singular}`,
        subtitle: summary.title,
        message: `Remove "${summary.title}" from ${sec.label}?`,
        warning: 'This action cannot be undone.',
        confirmLabel: 'Delete',
        confirmingLabel: 'Deleting…',
        variant: 'danger',
        container,
        doc,
        onConfirm: async () => {
          await requester.del(`/api/config/${encodeURIComponent(sec.id)}/${encodeURIComponent(id)}`);
          if (closed || modal.isClosed()) return;
          if (editingItem && itemKeyFor(sec.id, editingItem) === id) {
            mode = 'list';
            editingItem = null;
          }
          bannerError = '';
          bannerNotice = `Deleted ${sec.singular.toLowerCase()} "${summary.title}"`;
          await loadAll({ silent: true });
          await notifyMutate({
            section: sec.id,
            action: 'delete',
            id,
            item,
          });
        },
        onClose: () => {
          if (activeChildModal === confirmModal) activeChildModal = null;
        },
      });
      activeChildModal = confirmModal;
    }

    async function loadDeskApps({ silent = true } = {}) {
      if (closed || modal.isClosed()) return deskApps;
      deskAppsLoading = true;
      if (!silent) renderPaneBody();
      try {
        const res = await requester.get('/api/desk/apps');
        if (closed || modal.isClosed()) return deskApps;
        if (Array.isArray(res?.apps)) {
          deskApps = res.apps;
        }
      } catch {
        // Older servers or test mocks without /api/desk/apps keep existing list silently.
      } finally {
        deskAppsLoading = false;
        if (!closed && !modal.isClosed() && activeSectionId === 'settings') {
          renderPaneBody();
        }
      }
      return deskApps;
    }

    async function handleRemoveDeskApp(appId) {
      if (!appId || deskAppsBusyKey || closed || modal.isClosed()) return;
      deskAppsBusyKey = String(appId);
      bannerError = '';
      bannerNotice = '';
      renderPaneBody();
      try {
        const next = removeDeskApp(deskApps, appId);
        const res = await requester.patch('/api/desk/apps', { apps: next });
        if (closed || modal.isClosed()) return;
        deskApps = Array.isArray(res?.apps) ? res.apps : next;
        bannerNotice = `Removed ${appId} from Desk apps`;
        await notifyMutate({
          section: 'settings',
          action: 'update',
          id: SETTINGS_DESK_APPS_SECTION.settingKey,
          item: { key: SETTINGS_DESK_APPS_SECTION.settingKey, value: deskApps },
        });
      } catch (err) {
        if (closed || modal.isClosed()) return;
        bannerError = err?.message ?? String(err);
      } finally {
        deskAppsBusyKey = '';
        if (!closed && !modal.isClosed()) {
          renderPaneBody();
        }
      }
    }

    function renderDeskAppsSubsection() {
      const entries = buildDeskAppsList(deskApps);
      const listNode =
        entries.length === 0
          ? h('div', { class: 'config-empty' }, deskAppsLoading ? 'Loading desk apps…' : SETTINGS_DESK_APPS_SECTION.emptyText)
          : h(
              'ul',
              { class: 'config-list config-desk-apps-list' },
              ...entries.map((entry) => {
                const isBusy = deskAppsBusyKey === entry.app;
                return h(
                  'li',
                  { class: 'config-item config-desk-app-row', 'data-desk-app': entry.app },
                  h(
                    'div',
                    { class: 'config-item-main' },
                    h(
                      'div',
                      { class: 'config-item-title-row' },
                      h('span', { class: 'config-item-title' }, entry.title),
                      ...entry.badges.map((b) =>
                        h('span', { class: ['config-badge', badgeToneClass(b)] }, b),
                      ),
                    ),
                    h('div', { class: 'config-item-subtitle' }, `${entry.subtitle} · ${entry.meta}`),
                  ),
                  h(
                    'div',
                    { class: 'config-item-actions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn btn-small',
                        'data-action': 'remove-desk-app',
                        'data-desk-app': entry.app,
                        disabled: Boolean(deskAppsBusyKey),
                        onClick: () => void handleRemoveDeskApp(entry.app),
                      },
                      isBusy ? 'Removing…' : SETTINGS_DESK_APPS_SECTION.removeLabel,
                    ),
                  ),
                );
              }),
            );

      return h(
        'div',
        { class: 'config-desk-apps-section', 'data-section': SETTINGS_DESK_APPS_SECTION.id },
        h(
          'div',
          { class: 'config-desk-apps-head' },
          h('h5', { class: 'config-desk-apps-title' }, SETTINGS_DESK_APPS_SECTION.label),
        ),
        listNode,
      );
    }

    function renderSettingsList(items) {
      const rows = items.map((item) => {
        const key = itemKeyFor('settings', item);
        const summary = sectionRowSummary('settings', item);
        const fields = sectionFormFields('settings', item);
        const field = fields[0];
        const isBusy = busyKeys.has(`settings:${key}`);

        let controlNode = null;
        if (field?.type === 'select') {
          const selectEl = renderSelect(
            {
              class: 'config-select',
              name: field.key,
              'aria-label': field.label,
              'data-setting-key': key,
              disabled: isBusy,
              onChange: (ev) => {
                const next = ev?.target?.value ?? selectEl.value;
                void saveSetting(item, next);
              },
            },
            field.options ?? [],
            field.value,
          );
          controlNode = selectEl;
        } else if (field?.type === 'password') {
          let revealed = false;
          const inputEl = h('input', {
            type: 'password',
            class: 'config-input config-input--secret',
            name: field.key,
            'aria-label': field.label,
            placeholder: field.placeholder ?? '',
            'data-setting-key': key,
            disabled: isBusy,
            onKeydown: (ev) => {
              if (ev?.key === 'Enter') {
                ev.preventDefault?.();
                void saveSetting(item, inputEl.value);
              }
            },
          });
          inputEl.value = '';
          const toggleRevealBtn = h(
            'button',
            {
              type: 'button',
              class: 'config-icon-btn',
              'aria-label': `Show ${field.label}`,
              'data-action': 'reveal-secret',
              'data-setting-key': key,
              onClick: () => {
                revealed = !revealed;
                const nextType = revealed ? 'text' : 'password';
                inputEl.type = nextType;
                inputEl.setAttribute('type', nextType);
                toggleRevealBtn.setAttribute('aria-label', `${revealed ? 'Hide' : 'Show'} ${field.label}`);
                toggleRevealBtn.replaceChildren(doc.createTextNode(revealed ? '○' : '●'));
              },
            },
            '●',
          );
          const saveBtn = h(
            'button',
            {
              type: 'button',
              class: 'btn btn-small btn-primary',
              'data-action': 'save-setting',
              'data-setting-key': key,
              disabled: isBusy,
              onClick: () => void saveSetting(item, inputEl.value),
            },
            isBusy ? 'Saving…' : 'Save',
          );
          const clearBtn = item.value
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small',
                  'data-action': 'clear-setting',
                  'data-setting-key': key,
                  disabled: isBusy,
                  onClick: () => void saveSetting(item, ''),
                },
                'Clear',
              )
            : null;
          controlNode = h('div', { class: 'config-secret-row' }, inputEl, toggleRevealBtn, saveBtn, clearBtn);
        } else if (field) {
          const inputEl = h('input', {
            type: 'text',
            class: 'config-input config-input--mono',
            name: field.key,
            'aria-label': field.label,
            value: field.value ?? '',
            placeholder: field.placeholder ?? '',
            'data-setting-key': key,
            disabled: isBusy,
            onKeydown: (ev) => {
              if (ev?.key === 'Enter') {
                ev.preventDefault?.();
                void saveSetting(item, inputEl.value);
              }
            },
          });
          inputEl.value = String(field.value ?? '');
          const saveBtn = h(
            'button',
            {
              type: 'button',
              class: 'btn btn-small btn-primary',
              'data-action': 'save-setting',
              'data-setting-key': key,
              disabled: isBusy,
              onClick: () => void saveSetting(item, inputEl.value),
            },
            isBusy ? 'Saving…' : 'Save',
          );
          controlNode = h('div', { class: 'config-input-group' }, inputEl, saveBtn);
        }

        return h(
          'div',
          { class: 'config-setting-row', 'data-item-key': key },
          h(
            'div',
            { class: 'config-setting-info' },
            h(
              'div',
              { class: 'config-item-title-row' },
              h('span', { class: 'config-setting-label' }, summary.title),
              ...(summary.badges ?? []).map((b) =>
                h('span', { class: ['config-badge', badgeToneClass(b)] }, b),
              ),
            ),
            h('span', { class: 'config-setting-key' }, item.key ?? key),
            item.hint ? h('span', { class: 'config-setting-hint' }, item.hint) : null,
          ),
          h('div', { class: 'config-setting-control' }, controlNode),
        );
      });

      return h('div', { class: 'config-settings-list' }, ...rows, renderDeskAppsSubsection());
    }

    function renderItemRow(sec, item) {
      const key = itemKeyFor(sec.id, item);
      const summary = sectionRowSummary(sec.id, item);
      const isDone = sec.id === 'reminders' && isReminderDone(item);
      const isArchived = Boolean(item?.archived);
      const isBusy = busyKeys.has(`${sec.id}:${key}`);

      const actionButtons = [];

      if (sec.id === 'reminders' && sec.canToggle) {
        actionButtons.push(
          h(
            'button',
            {
              type: 'button',
              class: ['btn', 'btn-small', isDone ? '' : 'btn-primary'],
              'data-action': 'toggle',
              'data-item-key': key,
              'aria-pressed': isDone ? 'true' : 'false',
              disabled: isBusy,
              onClick: () => void toggleReminder(item),
            },
            isBusy ? 'Updating…' : isDone ? 'Reopen' : 'Mark done',
          ),
        );
      }

      if (sec.id === 'brain') {
        const st = String(item?.status ?? '').toLowerCase();
        if (st !== 'approved') {
          actionButtons.push(
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-small btn-primary',
                'data-action': 'brain-approve',
                'data-item-key': key,
                disabled: isBusy,
                onClick: () => void approveBrainRow(item),
              },
              isBusy ? 'Updating…' : 'Approve',
            ),
          );
        }
        if (st !== 'retired') {
          actionButtons.push(
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-small',
                'data-action': 'brain-retire',
                'data-item-key': key,
                disabled: isBusy,
                onClick: () => void retireBrainRow(item),
              },
              'Retire',
            ),
          );
        }
      }

      if (sec.id === 'playbook' && sec.canRetire && String(item?.status ?? '').toLowerCase() !== 'retired') {
        actionButtons.push(
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-small btn-primary',
              'data-action': 'retire',
              'data-item-key': key,
              disabled: isBusy,
              onClick: () => openRetireConfirm(item),
            },
            'Retire',
          ),
        );
      }

      if ((sec.id === 'loops' || sec.id === 'projects') && sec.canRetro) {
        const isRetroBusy = retroBusyKeys.has(`${sec.id}:${key}`);
        actionButtons.push(
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-small',
              'data-action': 'run-retro',
              'data-item-key': key,
              disabled: isBusy,
              onClick: () => void runRetroFor(sec.id, item),
            },
            isRetroBusy ? 'Running retro…' : 'Run retro',
          ),
        );
      }

      if (sec.id === 'loops' && sec.canRevisions) {
        actionButtons.push(
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-small',
              'data-action': 'revisions',
              'data-item-key': key,
              disabled: isBusy,
              onClick: () => openRevisions(item),
            },
            'Revisions',
          ),
        );
      }

      if (sec.canEdit && !sec.readOnly) {
        actionButtons.push(
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-small',
              'data-action': 'edit',
              'data-item-key': key,
              disabled: isBusy,
              onClick: () => startEdit(item),
            },
            'Edit',
          ),
        );
      }

      if (sec.canDelete && !sec.readOnly) {
        actionButtons.push(
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-small btn-danger',
              'data-action': 'delete',
              'data-item-key': key,
              disabled: isBusy,
              onClick: () => openDeleteConfirm(sec, item),
            },
            'Delete',
          ),
        );
      }

      let extraPreview = null;
      if (sec.id === 'plans' && Array.isArray(item?.tasks) && item.tasks.length > 0) {
        extraPreview = h(
          'div',
          { class: 'config-item-body' },
          item.tasks.map((t, i) => formatPlanTaskLine(t, i)).join('\n'),
        );
      } else if (sec.id === 'loops' && Array.isArray(item?.steps) && item.steps.length > 0 && item.description) {
        const preview = item.steps
          .map((s, i) => {
            const label =
              typeof s === 'string'
                ? s
                : String(s?.id || s?.prompt || `Step ${i + 1}`).trim();
            return `${i + 1}. ${label}`;
          })
          .join('  →  ');
        extraPreview = h('div', { class: 'config-item-code' }, preview);
      }

      const subtitleClass = sec.id === 'links' ? 'config-item-path' : 'config-item-sub';

      return h(
        'li',
        {
          class: ['config-item', isDone ? 'is-done' : '', isArchived ? 'is-archived' : ''],
          'data-item-key': key,
        },
        h(
          'div',
          { class: 'config-item-head' },
          h(
            'div',
            { class: 'config-item-main' },
            h(
              'div',
              { class: 'config-item-title-row' },
              h('h5', { class: 'config-item-title' }, summary.title),
              ...(summary.badges ?? []).map((b) =>
                h('span', { class: ['config-badge', badgeToneClass(b)] }, b),
              ),
            ),
            summary.subtitle ? h('div', { class: subtitleClass }, summary.subtitle) : null,
          ),
          actionButtons.length > 0 ? h('div', { class: 'config-item-actions' }, ...actionButtons) : null,
        ),
        extraPreview,
      );
    }

    function renderEditor() {
      const sec = currentSection();
      const isEdit = mode === 'edit' && editingItem != null;
      const fields = sectionFormFields(sec.id, isEdit ? editingItem : null);
      const draftValues = {};
      const fieldControls = new Map();
      let stepRowControls = [];

      for (const field of fields) {
        draftValues[field.key] = field.type === 'steps' ? cloneSteps(field.value) : field.value;
      }

      const formErrorEl = h('div', { class: 'config-error', role: 'alert' });
      const setFormError = (msg) => {
        withDoc(doc, () => {
          formErrorEl.replaceChildren(...(msg ? [doc.createTextNode(String(msg))] : []));
        });
      };

      const syncStepControlsToDraft = (fieldKey) => {
        if (!Array.isArray(draftValues[fieldKey])) draftValues[fieldKey] = [];
        if (stepRowControls.length === draftValues[fieldKey].length) {
          draftValues[fieldKey] = stepRowControls.map((ctrl) => ({
            id: String(ctrl.idInput?.value ?? ''),
            prompt: String(ctrl.promptInput?.value ?? ''),
          }));
        }
      };

      const buildStepsField = (field) => {
        const listEl = h('ol', { class: 'config-loop-steps-list' });
        const emptyHintEl = h(
          'div',
          { class: 'config-hint' },
          'No steps yet. Click "+ Add Step" to define ordered loop steps.',
        );
        const bodyHost = h('div', null);

        const idMeta = field.itemFields?.find((f) => f.key === 'id') ?? {
          label: 'Step ID',
          placeholder: 'Optional step id (e.g. plan)',
        };
        const promptMeta = field.itemFields?.find((f) => f.key === 'prompt') ?? {
          label: 'Prompt',
          placeholder: 'Instruction for the coordinator on this step',
        };

        const renderStepsList = (focusIndex = -1) => {
          withDoc(doc, () => {
            const steps = Array.isArray(draftValues[field.key]) ? draftValues[field.key] : [];
            stepRowControls = [];

            if (steps.length === 0) {
              bodyHost.replaceChildren(emptyHintEl);
              return;
            }

            const rows = steps.map((step, idx) => {
              const idInput = h('input', {
                type: 'text',
                class: 'config-input config-input--mono',
                name: `steps[${idx}].id`,
                'data-step-index': String(idx),
                'data-step-field': 'id',
                'aria-label': `Step ${idx + 1} ${idMeta.label}`,
                placeholder: idMeta.placeholder ?? '',
                value: step.id ?? '',
                onInput: (ev) => {
                  steps[idx].id = String(ev?.target?.value ?? idInput.value ?? '');
                },
              });
              idInput.value = String(step.id ?? '');

              const promptInput = h('textarea', {
                class: 'config-textarea config-step-prompt',
                name: `steps[${idx}].prompt`,
                rows: 2,
                'data-step-index': String(idx),
                'data-step-field': 'prompt',
                'aria-label': `Step ${idx + 1} ${promptMeta.label}`,
                placeholder: promptMeta.placeholder ?? '',
                required: true,
                onInput: (ev) => {
                  steps[idx].prompt = String(ev?.target?.value ?? promptInput.value ?? '');
                },
              });
              promptInput.value = String(step.prompt ?? '');

              stepRowControls.push({ idInput, promptInput });

              const moveUpBtn = h(
                'button',
                {
                  type: 'button',
                  class: 'config-icon-btn',
                  'data-step-action': 'up',
                  'data-step-index': String(idx),
                  'aria-label': `Move step ${idx + 1} up`,
                  disabled: idx === 0,
                  onClick: () => {
                    syncStepControlsToDraft(field.key);
                    const arr = draftValues[field.key];
                    if (idx <= 0 || idx >= arr.length) return;
                    [arr[idx - 1], arr[idx]] = [arr[idx], arr[idx - 1]];
                    renderStepsList(idx - 1);
                  },
                },
                '↑',
              );

              const moveDownBtn = h(
                'button',
                {
                  type: 'button',
                  class: 'config-icon-btn',
                  'data-step-action': 'down',
                  'data-step-index': String(idx),
                  'aria-label': `Move step ${idx + 1} down`,
                  disabled: idx === steps.length - 1,
                  onClick: () => {
                    syncStepControlsToDraft(field.key);
                    const arr = draftValues[field.key];
                    if (idx < 0 || idx >= arr.length - 1) return;
                    [arr[idx], arr[idx + 1]] = [arr[idx + 1], arr[idx]];
                    renderStepsList(idx + 1);
                  },
                },
                '↓',
              );

              const removeBtn = h(
                'button',
                {
                  type: 'button',
                  class: 'config-icon-btn config-icon-btn--danger',
                  'data-step-action': 'remove',
                  'data-step-index': String(idx),
                  'aria-label': `Remove step ${idx + 1}`,
                  onClick: () => {
                    syncStepControlsToDraft(field.key);
                    draftValues[field.key].splice(idx, 1);
                    renderStepsList();
                  },
                },
                '✕',
              );

              return h(
                'li',
                { class: 'config-loop-step', 'data-step-index': String(idx) },
                h('span', { class: 'config-step-index' }, `#${idx + 1}`),
                h(
                  'div',
                  { class: 'config-step-fields' },
                  h(
                    'label',
                    { class: 'config-field' },
                    h('span', { class: 'config-field-label' }, idMeta.label),
                    idInput,
                  ),
                  h(
                    'label',
                    { class: 'config-field' },
                    h(
                      'span',
                      { class: 'config-field-label' },
                      promptMeta.label,
                      h('span', { class: 'config-label-required' }, '*'),
                    ),
                    promptInput,
                  ),
                ),
                h('div', { class: 'config-step-actions' }, moveUpBtn, moveDownBtn, removeBtn),
              );
            });

            listEl.replaceChildren(...rows);
            bodyHost.replaceChildren(listEl);

            if (focusIndex >= 0 && stepRowControls[focusIndex]) {
              stepRowControls[focusIndex].promptInput?.focus?.();
            }
          });
        };

        const addStepBtn = h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small',
            'data-step-action': 'add',
            onClick: () => {
              syncStepControlsToDraft(field.key);
              if (!Array.isArray(draftValues[field.key])) draftValues[field.key] = [];
              draftValues[field.key].push({ id: '', prompt: '' });
              renderStepsList(draftValues[field.key].length - 1);
            },
          },
          '+ Add Step',
        );

        renderStepsList();

        fieldControls.set(field.key, {
          type: 'steps',
          read: () => {
            syncStepControlsToDraft(field.key);
            return draftValues[field.key];
          },
        });

        return h(
          'div',
          { class: 'config-field config-field--full config-loop-steps', 'data-field-key': field.key },
          h(
            'div',
            { class: 'config-loop-steps-head' },
            h('span', { class: 'config-field-label' }, field.label),
            addStepBtn,
          ),
          bodyHost,
        );
      };

      const fieldNodes = fields.map((field, index) => {
        if (field.type === 'steps') {
          return buildStepsField(field);
        }

        if (field.type === 'checkbox') {
          const inputEl = h('input', {
            type: 'checkbox',
            class: 'config-checkbox',
            name: field.key,
            'data-field-key': field.key,
            onChange: (ev) => {
              const checked = Boolean(ev?.target?.checked ?? inputEl.checked);
              draftValues[field.key] = checked;
            },
          });
          inputEl.checked = Boolean(field.value);
          if (field.value) inputEl.setAttribute?.('checked', '');

          fieldControls.set(field.key, {
            type: 'checkbox',
            el: inputEl,
            read: () => Boolean(inputEl.checked),
          });

          return h(
            'div',
            { class: 'config-field config-field--full' },
            h('label', { class: 'config-checkbox-row' }, inputEl, h('span', null, field.label)),
          );
        }

        let controlEl = null;
        let wrapperEl = null;
        const isFullWidth =
          field.type === 'textarea' ||
          field.key === 'title' ||
          field.key === 'path' ||
          field.key === 'doneWhen' ||
          fields.length <= 2;

        if (field.type === 'textarea') {
          controlEl = h('textarea', {
            class: ['config-textarea', field.key === 'hardStops' ? 'config-textarea--mono' : ''],
            name: field.key,
            rows: field.key === 'text' || field.key === 'content' ? 5 : 3,
            placeholder: field.placeholder ?? '',
            required: Boolean(field.required),
            ...(index === 0 ? { autofocus: true } : {}),
            onInput: (ev) => {
              draftValues[field.key] = String(ev?.target?.value ?? controlEl.value ?? '');
            },
          });
          controlEl.value = String(field.value ?? '');
          wrapperEl = controlEl;
        } else if (field.type === 'select') {
          controlEl = renderSelect(
            {
              class: 'config-select',
              name: field.key,
              required: Boolean(field.required),
              ...(index === 0 ? { autofocus: true } : {}),
              onChange: (ev) => {
                draftValues[field.key] = String(ev?.target?.value ?? controlEl.value ?? '');
              },
            },
            field.options ?? [],
            field.value,
          );
          wrapperEl = controlEl;
        } else if (field.type === 'password') {
          let revealed = false;
          controlEl = h('input', {
            type: 'password',
            class: 'config-input config-input--secret',
            name: field.key,
            placeholder: field.placeholder ?? '',
            ...(index === 0 ? { autofocus: true } : {}),
            onInput: (ev) => {
              draftValues[field.key] = String(ev?.target?.value ?? controlEl.value ?? '');
            },
          });
          controlEl.value = String(field.value ?? '');
          const revealBtn = h(
            'button',
            {
              type: 'button',
              class: 'config-icon-btn',
              'aria-label': `Show ${field.label}`,
              onClick: () => {
                revealed = !revealed;
                const nextType = revealed ? 'text' : 'password';
                controlEl.type = nextType;
                controlEl.setAttribute('type', nextType);
                revealBtn.setAttribute('aria-label', `${revealed ? 'Hide' : 'Show'} ${field.label}`);
                revealBtn.replaceChildren(doc.createTextNode(revealed ? '○' : '●'));
              },
            },
            '●',
          );
          wrapperEl = h('div', { class: 'config-secret-row' }, controlEl, revealBtn);
        } else {
          const inputType = ['date', 'time', 'number'].includes(field.type) ? field.type : 'text';
          const monoCls =
            field.key === 'path'
              ? 'config-input--path'
              : field.key === 'key' || field.key === 'repo'
                ? 'config-input--mono'
                : '';
          controlEl = h('input', {
            type: inputType,
            class: ['config-input', monoCls],
            name: field.key,
            value: field.value ?? '',
            placeholder: field.placeholder ?? '',
            required: Boolean(field.required),
            ...(field.min != null ? { min: String(field.min) } : {}),
            ...(field.max != null ? { max: String(field.max) } : {}),
            ...(index === 0 ? { autofocus: true } : {}),
            onInput: (ev) => {
              draftValues[field.key] = String(ev?.target?.value ?? controlEl.value ?? '');
            },
          });
          controlEl.value = String(field.value ?? '');
          wrapperEl = controlEl;
        }

        fieldControls.set(field.key, {
          type: field.type,
          el: controlEl,
          read: () => String(controlEl?.value ?? draftValues[field.key] ?? ''),
        });

        return h(
          'label',
          { class: ['config-field', isFullWidth ? 'config-field--full' : ''] },
          h(
            'span',
            { class: 'config-field-label' },
            field.label,
            field.required ? h('span', { class: 'config-label-required' }, '*') : null,
          ),
          wrapperEl,
          field.hint ? h('span', { class: 'config-field-hint' }, field.hint) : null,
        );
      });

      const cancelBtn = h(
        'button',
        {
          type: 'button',
          class: 'btn',
          'data-action': 'cancel',
          onClick: () => {
            if (!saving) cancelEdit();
          },
        },
        'Cancel',
      );

      const submitLabel = isEdit ? `Save ${sec.singular}` : `Create ${sec.singular}`;
      const submitBtn = h(
        'button',
        {
          type: 'submit',
          class: 'btn btn-primary',
          'data-action': 'submit',
        },
        submitLabel,
      );

      const submitForm = async (ev) => {
        ev?.preventDefault?.();
        if (saving || closed || modal.isClosed()) return;

        const rawValues = {};
        for (const [key, ctrl] of fieldControls.entries()) {
          rawValues[key] = ctrl.read();
        }

        let payload;
        try {
          payload = serializeFormValues(sec.id, rawValues, isEdit ? editingItem : null);
        } catch (err) {
          setFormError(err?.message ?? String(err));
          return;
        }

        saving = true;
        setFormError('');
        setDisabledState(submitBtn, true);
        setDisabledState(cancelBtn, true);
        submitBtn.replaceChildren(doc.createTextNode('Saving…'));

        try {
          let res;
          let targetId = '';
          if (isEdit) {
            targetId = itemKeyFor(sec.id, editingItem);
            res = await requester.patch(
              `/api/config/${encodeURIComponent(sec.id)}/${encodeURIComponent(targetId)}`,
              payload,
            );
          } else {
            res = await requester.post(`/api/config/${encodeURIComponent(sec.id)}`, payload);
            targetId = res?.item ? itemKeyFor(sec.id, res.item) : '';
          }

          if (closed || modal.isClosed()) return;
          mode = 'list';
          editingItem = null;
          bannerError = '';
          bannerNotice = isEdit ? `Updated ${sec.singular.toLowerCase()}` : `Created ${sec.singular.toLowerCase()}`;
          await loadAll({ silent: true });
          saving = false;
          await notifyMutate({
            section: sec.id,
            action: isEdit ? 'update' : 'create',
            id: targetId,
            item: res?.item ?? null,
          });
        } catch (err) {
          if (closed || modal.isClosed()) return;
          saving = false;
          setDisabledState(submitBtn, false);
          setDisabledState(cancelBtn, false);
          submitBtn.replaceChildren(doc.createTextNode(submitLabel));
          setFormError(err?.message ?? String(err));
        }
      };

      // Clicking the submit button in mock DOMs doesn't trigger form submit automatically,
      // so bind onClick on the submit button as well (guarded against duplicate dispatch).
      submitBtn.addEventListener('click', (ev) => {
        if (ev?.preventDefault) ev.preventDefault();
        void submitForm(ev);
      });

      const editSummary = isEdit ? sectionRowSummary(sec.id, editingItem) : null;

      return h(
        'form',
        {
          class: 'config-editor config-form',
          'data-editor-mode': isEdit ? 'edit' : 'add',
          'data-section': sec.id,
          onSubmit: submitForm,
        },
        h(
          'div',
          { class: 'config-editor-header' },
          h(
            'h5',
            { class: 'config-editor-title' },
            isEdit ? `Edit ${sec.singular}: ${editSummary?.title ?? ''}` : `New ${sec.singular}`,
          ),
        ),
        formErrorEl,
        h('div', { class: 'config-field-grid' }, ...fieldNodes),
        h('div', { class: 'config-editor-footer config-form-actions' }, cancelBtn, submitBtn),
      );
    }

    function renderRevisionsPane() {
      const loopName = revisionsLoop?.name ?? (revisionsLoop?.id != null ? `#${revisionsLoop.id}` : 'Loop');
      const currentRev = revisionsLoop?.revision ?? 1;
      const nodes = [
        h(
          'div',
          { class: 'config-editor-header' },
          h(
            'h5',
            { class: 'config-editor-title' },
            `Revisions: ${loopName} (current r${currentRev})`,
          ),
        ),
      ];

      if (revisionsError) {
        nodes.push(h('div', { class: 'config-error', role: 'alert' }, revisionsError));
      }

      if (revisionsLoading) {
        nodes.push(h('div', { class: 'config-loading' }, 'Loading revisions…'));
      } else if (revisionsList.length === 0) {
        nodes.push(h('div', { class: 'config-empty' }, 'No saved revisions yet.'));
      } else {
        const rows = revisionsList.map((rev) => {
          const isCurrent = Number(rev.revision) === Number(currentRev);
          const isRestoring = restoringRevision === rev.revision;
          const stepCount = Array.isArray(rev.steps) ? rev.steps.length : 0;
          const stepText = `${stepCount} ${stepCount === 1 ? 'step' : 'steps'}`;
          const subParts = [];
          if (rev.summary) subParts.push(String(rev.summary));
          if (rev.createdAt) subParts.push(String(rev.createdAt));

          return h(
            'li',
            { class: 'config-item', 'data-revision': String(rev.revision) },
            h(
              'div',
              { class: 'config-item-head' },
              h(
                'div',
                { class: 'config-item-main' },
                h(
                  'div',
                  { class: 'config-item-title-row' },
                  h('h5', { class: 'config-item-title' }, `r${rev.revision}`),
                  h('span', { class: ['config-badge', badgeToneClass(rev.origin)] }, rev.origin || 'edit'),
                  h('span', { class: 'config-badge' }, stepText),
                  isCurrent ? h('span', { class: 'config-badge config-badge--done' }, 'current') : null,
                ),
                subParts.length > 0 ? h('div', { class: 'config-item-sub' }, subParts.join(' · ')) : null,
              ),
              h(
                'div',
                { class: 'config-item-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    class: ['btn', 'btn-small', isCurrent ? '' : 'btn-primary'],
                    'data-action': 'restore-revision',
                    'data-revision': String(rev.revision),
                    disabled: isCurrent || restoringRevision != null,
                    onClick: () => void restoreRevisionForLoop(rev),
                  },
                  isRestoring ? 'Restoring…' : isCurrent ? 'Current' : 'Restore',
                ),
              ),
            ),
          );
        });
        nodes.push(h('ul', { class: 'config-list config-revisions-list' }, ...rows));
      }

      return h('div', { class: 'config-editor config-revisions', 'data-view': 'revisions' }, ...nodes);
    }

    function renderPaneBody() {
      withDoc(doc, () => {
        const sec = currentSection();
        const children = [];

        if (bannerNotice) {
          children.push(
            h(
              'div',
              { class: 'config-banner config-banner--ok', role: 'status' },
              h('span', null, bannerNotice),
              h(
                'button',
                {
                  type: 'button',
                  class: 'config-icon-btn',
                  'aria-label': 'Dismiss notice',
                  onClick: () => {
                    bannerNotice = '';
                    renderPaneBody();
                  },
                },
                '✕',
              ),
            ),
          );
        }

        if (bannerError) {
          children.push(h('div', { class: 'config-error', role: 'alert' }, bannerError));
        }

        if (loading) {
          children.push(h('div', { class: 'config-loading' }, 'Loading configuration…'));
          paneBodyEl.replaceChildren(...children);
          return;
        }

        if (loadError) {
          children.push(
            h(
              'div',
              { class: 'config-error', role: 'alert' },
              `Failed to load configuration: ${loadError}`,
            ),
            h(
              'div',
              null,
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small btn-primary',
                  'data-action': 'retry',
                  onClick: () => void loadAll(),
                },
                'Retry',
              ),
            ),
          );
          paneBodyEl.replaceChildren(...children);
          return;
        }

        if (mode === 'revisions') {
          children.push(renderRevisionsPane());
          paneBodyEl.replaceChildren(...children);
          return;
        }

        if (mode === 'add' || mode === 'edit') {
          children.push(renderEditor());
          paneBodyEl.replaceChildren(...children);
          return;
        }

        if (sec.readOnly) {
          children.push(
            h(
              'div',
              { class: 'config-banner config-banner--info' },
              'Batch plans are read-only here. Launch or review plans from the Goal view.',
            ),
          );
        }

        const allItems = currentItems();
        const query = searchQuery.trim();
        const filtered = query
          ? allItems.filter((item) => matchesSearchQuery(sec.id, item, sectionRowSummary(sec.id, item), query))
          : allItems;

        if (sec.id === 'loops' || sec.id === 'projects') {
          const goalsInput = h('input', {
            type: 'number',
            min: '1',
            class: 'config-input config-retro-count-input',
            'data-retro-field': 'goals',
            'aria-label': 'Retro goals',
            placeholder: '5',
            value: retroGoalsValue,
            onInput: (ev) => {
              retroGoalsValue = String(ev?.target?.value ?? goalsInput.value ?? '');
            },
          });
          goalsInput.value = retroGoalsValue;

          const maxSessionsInput = h('input', {
            type: 'number',
            min: '1',
            class: 'config-input config-retro-count-input',
            'data-retro-field': 'maxSessions',
            'aria-label': 'Retro max sessions',
            placeholder: '10',
            value: retroMaxSessionsValue,
            onInput: (ev) => {
              retroMaxSessionsValue = String(ev?.target?.value ?? maxSessionsInput.value ?? '');
            },
          });
          maxSessionsInput.value = retroMaxSessionsValue;

          children.push(
            h(
              'div',
              { class: 'config-retro-controls' },
              h(
                'label',
                { class: 'config-retro-field' },
                h('span', { class: 'config-retro-field-label' }, 'Goals'),
                goalsInput,
              ),
              h(
                'label',
                { class: 'config-retro-field' },
                h('span', { class: 'config-retro-field-label' }, 'Max sessions'),
                maxSessionsInput,
              ),
            ),
          );
        }

        if (sec.id === 'brain') {
          const engineSelect = renderSelect(
            {
              class: 'config-input',
              'data-brain-field': 'engine',
              'aria-label': 'Distill engine',
              disabled: brainDistilling,
              onChange: (ev) => {
                brainEngine = String(ev?.target?.value ?? engineSelect.value ?? 'claude');
              },
            },
            [
              { value: 'claude', label: 'Claude CLI' },
              { value: 'agy', label: 'Agy CLI' },
              { value: 'codex', label: 'Codex CLI (ChatGPT)' },
            ],
            brainEngine,
          );

          const autoApproveInput = h('input', {
            type: 'checkbox',
            'data-brain-field': 'autoApprove',
            checked: brainAutoApprove,
            disabled: brainDistilling,
            onChange: (ev) => {
              brainAutoApprove = Boolean(ev?.target?.checked);
            },
          });
          autoApproveInput.checked = brainAutoApprove;

          // One picker drives the one Distill button: the inbox, or re-learning a whole goal.
          if (brainScope && !brainGoals.some((g) => String(g.id) === brainScope)) brainScope = '';
          const scopeSelect = renderSelect(
            {
              class: 'config-input',
              'data-brain-field': 'scope',
              'aria-label': 'What to learn from',
              title: 'Inbox: new correction cases. A goal: rescan its sessions for missed pushbacks and re-learn its past cases, improving existing rules instead of duplicating them.',
              disabled: brainDistilling,
              onChange: (ev) => {
                brainScope = String(ev?.target?.value ?? scopeSelect.value ?? '');
                renderPaneBody();
              },
            },
            [
              { value: '', label: `Inbox (${brainCases.length})` },
              ...brainGoals.map((g) => ({
                value: String(g.id),
                label: `Goal #${g.id}: ${String(g.title || '').slice(0, 40)}${g.cases ? ` (${g.cases})` : ''}`,
              })),
            ],
            brainScope,
          );
          const distillLabel = brainDistilling
            ? brainScope ? 'Re-learning…' : 'Distilling…'
            : brainScope ? `Re-learn goal #${brainScope}` : `Distill Inbox (${brainCases.length})`;

          const statsBadges = [];
          if (brainStats) {
            statsBadges.push(
              h('span', { class: 'config-badge config-badge--done' }, `${brainStats.approved ?? 0} approved`),
              h('span', { class: 'config-badge config-badge--warn' }, `${brainStats.pendingCases ?? brainCases.length} inbox cases`),
              h('span', { class: 'config-badge' }, `avg ${brainStats.avgTokensPerTurn ?? 0}t/turn`),
              h('span', { class: 'config-badge' }, `${brainStats.correctionsPerSession ?? 0} corr/session`),
            );
          }

          children.push(
            h(
              'div',
              { class: 'config-retro-controls', 'data-brain-panel': 'controls' },
              h(
                'label',
                { class: 'config-retro-field' },
                h('span', { class: 'config-retro-field-label' }, 'Engine'),
                engineSelect,
              ),
              h(
                'label',
                { class: 'config-retro-field' },
                autoApproveInput,
                h('span', { class: 'config-retro-field-label' }, 'Auto-approve & save'),
              ),
              h(
                'label',
                { class: 'config-retro-field' },
                h('span', { class: 'config-retro-field-label' }, 'Learn from'),
                scopeSelect,
              ),
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small btn-primary',
                  'data-action': 'brain-distill',
                  disabled: brainDistilling,
                  onClick: () => void distillBrainInbox(),
                },
                distillLabel,
              ),
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small',
                  'data-action': 'brain-refresh',
                  disabled: brainLoading || brainDistilling,
                  onClick: () => void loadBrainOverview({ silent: false }),
                },
                brainLoading ? 'Refreshing…' : 'Refresh',
              ),
              ...statsBadges,
            ),
          );

          const exportScopeSelect = renderSelect(
            {
              class: 'config-input',
              'data-brain-field': 'exportScope',
              'aria-label': 'Export scope',
              disabled: brainExporting || brainImporting || brainDistilling,
              onChange: (ev) => {
                brainExportScope = String(ev?.target?.value ?? exportScopeSelect.value ?? 'global');
              },
            },
            [
              { value: 'global', label: 'Global principles' },
              { value: 'all', label: 'Everything' },
            ],
            brainExportScope,
          );

          const importFileInput = h('input', {
            type: 'file',
            accept: '.json,application/json',
            'data-brain-field': 'importFile',
            style: 'display:none',
            hidden: true,
            onChange: (ev) => {
              const file = ev?.target?.files?.[0] ?? importFileInput.files?.[0];
              if (file) void previewBrainImportFile(file);
            },
          });

          children.push(
            h(
              'div',
              { class: 'config-retro-controls', 'data-brain-panel': 'portable' },
              h(
                'label',
                { class: 'config-retro-field' },
                h('span', { class: 'config-retro-field-label' }, 'Export scope'),
                exportScopeSelect,
              ),
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small',
                  'data-action': 'brain-export',
                  disabled: brainExporting || brainImporting || brainDistilling,
                  onClick: () => void exportBrainPortable(),
                },
                brainExporting ? 'Exporting…' : 'Export',
              ),
              importFileInput,
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small',
                  'data-action': 'brain-import',
                  disabled: brainExporting || brainImporting || brainDistilling,
                  onClick: () => {
                    importFileInput.value = '';
                    importFileInput.click();
                  },
                },
                brainImporting ? 'Importing…' : 'Import',
              ),
            ),
          );

          if (brainImportPreview) {
            const previewItems = brainImportPreview.preview.map((entry) => {
              const action = String(entry?.action ?? 'import');
              const badgeClass = action === 'import'
                ? 'config-badge config-badge--done'
                : action === 'review'
                  ? 'config-badge config-badge--warn'
                  : 'config-badge';
              return h(
                'li',
                { class: 'config-item' },
                h(
                  'div',
                  { class: 'config-item-head' },
                  h(
                    'div',
                    { class: 'config-item-main' },
                    h(
                      'div',
                      { class: 'config-item-title-row' },
                      h('span', { class: badgeClass }, action),
                      entry?.kind ? h('span', { class: 'config-badge' }, String(entry.kind)) : null,
                      h('h5', { class: 'config-item-title' }, String(entry?.title ?? '')),
                    ),
                  ),
                ),
              );
            });
            children.push(
              h(
                'div',
                { class: 'config-retros-section', 'data-brain-panel': 'import-preview' },
                h(
                  'div',
                  { class: 'config-retros-head' },
                  h(
                    'h5',
                    { class: 'config-retros-title' },
                    `Import Preview: ${brainImportPreview.imported} import, ${brainImportPreview.review} review, ${brainImportPreview.skipped} skip (${brainImportPreview.total} total)`,
                  ),
                  h(
                    'div',
                    { class: 'config-item-actions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn btn-small btn-primary',
                        'data-action': 'brain-import-confirm',
                        disabled: brainImporting,
                        onClick: () => void confirmBrainImport(),
                      },
                      brainImporting ? 'Importing…' : 'Confirm Import',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn btn-small',
                        'data-action': 'brain-import-cancel',
                        disabled: brainImporting,
                        onClick: () => {
                          brainImportPayload = null;
                          brainImportPreview = null;
                          renderPaneBody();
                        },
                      },
                      'Cancel',
                    ),
                  ),
                ),
                previewItems.length > 0
                  ? h('ul', { class: 'config-list' }, ...previewItems)
                  : h('div', { class: 'config-empty' }, 'No entries found in import file.'),
              ),
            );
          }

          const caseRows = brainCases.map((c) => {
            const cBusy = busyKeys.has(`brain-case:${c.id}`);
            const text = String(c.correctionText ?? c.userMessage ?? '').trim();
            const subParts = [];
            if (c.category) subParts.push(c.category);
            const scoreVal = c.signalScore ?? c.score;
            if (scoreVal != null) subParts.push(`score ${scoreVal}`);
            if (c.project) subParts.push(`project:${c.project}`);
            if (c.createdAt) subParts.push(c.createdAt);
            return h(
              'li',
              { class: 'config-item', 'data-brain-case-id': String(c.id) },
              h(
                'div',
                { class: 'config-item-head' },
                h(
                  'div',
                  { class: 'config-item-main' },
                  h(
                    'div',
                    { class: 'config-item-title-row' },
                    h('h5', { class: 'config-item-title' }, `Case #${c.id}: ${text || '(empty)'}`),
                    h('span', { class: 'config-badge config-badge--warn' }, c.category || 'correction'),
                  ),
                  subParts.length > 0 ? h('div', { class: 'config-item-sub' }, subParts.join(' · ')) : null,
                ),
                h(
                  'div',
                  { class: 'config-item-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'btn btn-small',
                      'data-action': 'brain-case-dismiss',
                      'data-case-id': String(c.id),
                      disabled: cBusy || brainDistilling,
                      onClick: () => void dismissBrainCaseRow(c),
                    },
                    'Dismiss',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'btn btn-small btn-danger',
                      'data-action': 'brain-case-delete',
                      'data-case-id': String(c.id),
                      disabled: cBusy || brainDistilling,
                      onClick: () => void deleteBrainCaseRow(c),
                    },
                    'Delete',
                  ),
                ),
              ),
            );
          });

          children.push(
            h(
              'div',
              { class: 'config-retros-section', 'data-brain-panel': 'inbox' },
              h(
                'div',
                { class: 'config-retros-head' },
                h('h5', { class: 'config-retros-title' }, `Correction Inbox (${brainCases.length})`),
              ),
              brainCases.length === 0
                ? h('div', { class: 'config-empty' }, 'No pending corrections in the inbox.')
                : h('ul', { class: 'config-list' }, ...caseRows),
            ),
          );
        }

        if (filtered.length === 0) {
          const emptyMsg =
            allItems.length > 0 && query
              ? `No ${sec.label.toLowerCase()} match "${query}".`
              : sec.emptyText;
          children.push(h('div', { class: 'config-empty' }, emptyMsg));
        } else if (sec.id === 'settings') {
          children.push(renderSettingsList(filtered));
        } else {
          children.push(h('ul', { class: 'config-list' }, ...filtered.map((item) => renderItemRow(sec, item))));
        }

        if (sec.id === 'loops' || sec.id === 'projects') {
          const retroRows = pastRetros.map((r) => {
            const isOpening = openingRetroIds.has(r.id);
            const badges = [r.status || 'open'];
            if (r.project) badges.push(`project:${r.project}`);
            if (r.loopId != null) badges.push(`loop #${r.loopId}`);
            return h(
              'li',
              { class: 'config-item', 'data-retro-id': String(r.id) },
              h(
                'div',
                { class: 'config-item-head' },
                h(
                  'div',
                  { class: 'config-item-main' },
                  h(
                    'div',
                    { class: 'config-item-title-row' },
                    h('h5', { class: 'config-item-title' }, r.title || `Retro #${r.id}`),
                    ...badges.map((b) => h('span', { class: ['config-badge', badgeToneClass(b)] }, b)),
                  ),
                  r.summary || r.createdAt
                    ? h('div', { class: 'config-item-sub' }, r.summary || r.createdAt)
                    : null,
                ),
                h(
                  'div',
                  { class: 'config-item-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'btn btn-small',
                      'data-action': 'open-retro',
                      'data-retro-id': String(r.id),
                      disabled: isOpening,
                      onClick: () => void openPastRetro(r),
                    },
                    isOpening ? 'Opening…' : r.status === 'applied' ? 'View' : 'Open',
                  ),
                ),
              ),
            );
          });

          children.push(
            h(
              'div',
              { class: 'config-retros-section' },
              h(
                'div',
                { class: 'config-retros-head' },
                h('h5', { class: 'config-retros-title' }, 'Past retrospectives'),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-small',
                    'data-action': 'refresh-retros',
                    disabled: pastRetrosLoading,
                    onClick: () => void loadPastRetros({ silent: false }),
                  },
                  pastRetrosLoading ? 'Refreshing…' : 'Refresh',
                ),
              ),
              pastRetros.length === 0
                ? h('div', { class: 'config-empty' }, 'No retrospectives recorded yet.')
                : h('ul', { class: 'config-list config-retros-list' }, ...retroRows),
            ),
          );
        }

        paneBodyEl.replaceChildren(...children);
      });
    }

    function renderAll() {
      renderSidebar();
      renderPaneHeader();
      renderPaneBody();
    }

    function selectSection(nextId) {
      const resolved = resolveInitialSection(nextId);
      if (resolved === activeSectionId && mode === 'list') return;
      activeSectionId = resolved;
      mode = 'list';
      editingItem = null;
      revisionsLoop = null;
      revisionsList = [];
      revisionsLoading = false;
      revisionsError = '';
      restoringRevision = null;
      saving = false;
      searchQuery = '';
      bannerError = '';
      bannerNotice = '';
      renderAll();
      if (resolved === 'loops' || resolved === 'projects') {
        void loadPastRetros({ silent: true });
      }
      if (resolved === 'brain') {
        void loadBrainOverview({ silent: true });
      }
      if (resolved === 'settings') {
        void loadDeskApps({ silent: true });
      }
    }

    function startAdd() {
      const sec = currentSection();
      if (!sec.canAdd || sec.readOnly) return;
      mode = 'add';
      editingItem = null;
      revisionsLoop = null;
      revisionsList = [];
      bannerError = '';
      bannerNotice = '';
      renderPaneHeader();
      renderPaneBody();
    }

    function startEdit(item) {
      const sec = currentSection();
      if (!sec.canEdit || sec.readOnly || !item) return;
      mode = 'edit';
      editingItem = item;
      revisionsLoop = null;
      revisionsList = [];
      bannerError = '';
      bannerNotice = '';
      renderPaneHeader();
      renderPaneBody();
    }

    function cancelEdit() {
      mode = 'list';
      editingItem = null;
      revisionsLoop = null;
      revisionsList = [];
      revisionsLoading = false;
      revisionsError = '';
      restoringRevision = null;
      saving = false;
      renderPaneHeader();
      renderPaneBody();
    }

    async function loadAll({ silent = false } = {}) {
      if (closed || modal.isClosed()) return data;
      if (!silent) {
        loading = true;
        loadError = '';
        renderPaneHeader();
        renderPaneBody();
      }
      try {
        const res = await requester.get('/api/config');
        if (closed || modal.isClosed()) return data;
        data = normalizeConfigData(res);
        syncRetroDefaultsFromSettings(data.settings);
        loading = false;
        loadError = '';
        renderAll();
        if (activeSectionId === 'loops' || activeSectionId === 'projects') {
          void loadPastRetros({ silent: true });
        }
        if (activeSectionId === 'brain') {
          void loadBrainOverview({ silent: true });
        }
        if (activeSectionId === 'settings') {
          void loadDeskApps({ silent: true });
        }
        return data;
      } catch (err) {
        if (closed || modal.isClosed()) return data;
        loading = false;
        const msg = err?.message ?? String(err);
        if (silent) {
          bannerError = `Refresh failed: ${msg}`;
        } else {
          loadError = msg;
        }
        renderAll();
        return data;
      }
    }

    renderAll();
    const ready = loadAll();

    return {
      ...modal,
      ready,
      refresh: () => loadAll(),
      selectSection,
      getSection: () => activeSectionId,
      getData: () => data,
      elements: {
        root: rootEl,
        sidebar: sidebarEl,
        main: mainEl,
        paneHeader: paneHeaderEl,
        paneBody: paneBodyEl,
      },
    };
  });
}
