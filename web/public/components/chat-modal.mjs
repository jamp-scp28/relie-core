/**
 * Session detail (chat + approvals + live polling) modal and side-session spawn modal.
 */
import { h, mount } from '../lib/h.mjs';
import { isRunning, statusLabel } from '../lib/goals.mjs';
import { renderMarkdown } from '../lib/markdown.mjs';
import { openModal } from './modal.mjs';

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

function formatTurnTime(turn) {
  const raw = turn?.time ?? turn?.createdAt ?? turn?.created_at ?? turn?.timestamp ?? '';
  if (!raw) return '';
  const str = String(raw);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(str)) {
    return str.slice(11, 16);
  }
  return str;
}

function formatSubtitle(session, sessionId) {
  if (!session) return String(sessionId ?? '');
  const parts = [];
  if (session.subtitle) parts.push(session.subtitle);
  if (session.status) parts.push(statusLabel(session.status));
  if (session.model) parts.push(session.model);
  if (session.project) parts.push(`@${session.project}`);
  if (session.badge) parts.push(session.badge);
  if (parts.length === 0 && (session.id ?? sessionId)) parts.push(String(session.id ?? sessionId));
  return parts.join(' • ');
}

function filterApprovals(list, sessionId) {
  return (list ?? []).filter((a) => {
    const sid = a?.sessionId ?? a?.session;
    return sid == null || sid === sessionId;
  });
}

/**
 * Opens a session chat modal that polls `/api/sessions/:id`, renders markdown transcripts,
 * displays pending approval gates, and supports Ctrl+Enter reply + Stop.
 *
 * @param {object} opts
 * @param {string} opts.sessionId
 * @param {(path: string, init?: object) => Promise<any>} [opts.fetchJson]
 * @param {(text: string, ctx: { sessionId: string }) => any} [opts.onSend]
 * @param {(sessionId: string) => any} [opts.onStop]
 * @param {(approval: any, allow: boolean, always?: boolean) => any} [opts.onAnswer]
 * @param {() => void} [opts.onClose]
 * @param {number} [opts.pollMs=1500]
 * @param {Node} [opts.container]
 * @param {Document} [opts.doc]
 */
export function openChatModal({
  sessionId,
  fetchJson = defaultFetchJson,
  onSend = null,
  onStop = null,
  onAnswer = null,
  onClose = null,
  pollMs = 1500,
  container = null,
  doc = globalThis.document,
} = {}) {
  if (!sessionId) throw new Error('openChatModal requires sessionId');
  if (!doc) throw new Error('openChatModal requires a document');

  return withDoc(doc, () => {
    let state = {
      session: null,
      turns: [],
      activity: null,
      approvals: [],
      loading: true,
      sending: false,
      error: null,
    };
    let pollTimer = null;
    let refreshing = false;
    let initialLoad = true;

    const transcriptEl = h('div', { class: 'chat-modal-transcript' }, h('div', { class: 'empty' }, 'Loading…'));
    const activityEl = h('div', { class: 'chat-modal-activity' });
    const approvalsEl = h('div', { class: 'chat-modal-approvals' });
    const errorEl = h('div', { class: 'modal-error' });

    const input = h('textarea', {
      class: 'chat-modal-input',
      rows: 2,
      autofocus: true,
      placeholder: 'Ask a follow-up or send an instruction… (Ctrl+Enter to send)',
      onKeydown: (ev) => {
        if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
          ev.preventDefault?.();
          void send();
        }
      },
    });
    const sendBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-primary chat-modal-send',
        onClick: () => void send(),
      },
      'Send',
    );
    const stopBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-danger chat-modal-stop',
        onClick: () => void stop(),
      },
      'Stop',
    );
    const stopSlot = h('span', { class: 'chat-modal-stop-slot' });
    const replyRow = h('div', { class: 'chat-modal-reply' }, input, stopSlot, sendBtn);

    const bodyNode = h('div', { class: 'chat-modal-root' }, transcriptEl, activityEl, approvalsEl, errorEl, replyRow);

    const modal = openModal({
      category: 'SESSION',
      title: String(sessionId),
      subtitle: 'loading…',
      body: bodyNode,
      container,
      doc,
      onClose: () => {
        if (pollTimer !== null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        onClose?.();
      },
    });

    const renderView = () => {
      if (modal.isClosed()) return;
      withDoc(doc, () => {
        const { session, turns, activity, approvals, loading, sending, error } = state;
        const category = session?.category ?? (session?.engine ? String(session.engine).toUpperCase() : 'SESSION');
        const title = session?.shortTitle || session?.title || String(sessionId);
        const subtitle = loading && !session ? 'loading…' : formatSubtitle(session, sessionId);

        modal.setCategory(category);
        modal.setTitle(title);
        modal.setSubtitle(subtitle);

        const atBottom =
          typeof transcriptEl.scrollHeight === 'number' &&
          typeof transcriptEl.scrollTop === 'number' &&
          typeof transcriptEl.clientHeight === 'number'
            ? transcriptEl.scrollHeight - transcriptEl.scrollTop - transcriptEl.clientHeight < 40
            : true;

        if (loading && turns.length === 0) {
          mount(transcriptEl, h('div', { class: 'empty' }, 'Loading…'));
        } else if (turns.length === 0) {
          mount(transcriptEl, h('div', { class: 'empty' }, 'No messages yet.'));
        } else {
          mount(
            transcriptEl,
            h(
              'div',
              { class: 'chat-modal-turns' },
              ...turns.map((t) => {
                const isUser = t?.role === 'user';
                const roleLabel = isUser ? 'user' : (t?.role || session?.engine || 'assistant');
                const timeText = formatTurnTime(t);
                return h(
                  'div',
                  { class: ['chat-bubble', isUser ? 'chat-bubble--user' : 'chat-bubble--agent'] },
                  h(
                    'div',
                    { class: 'chat-bubble-meta' },
                    h('span', { class: 'chat-bubble-role' }, roleLabel),
                    timeText ? h('span', { class: 'chat-bubble-time' }, timeText) : null,
                  ),
                  h('div', { class: 'chat-bubble-body md', html: renderMarkdown(t?.text ?? '') }),
                );
              }),
            ),
          );
        }

        if ((atBottom || initialLoad) && typeof transcriptEl.scrollHeight === 'number') {
          transcriptEl.scrollTop = transcriptEl.scrollHeight;
        }
        initialLoad = false;

        if (session && isRunning(session.status) && activity) {
          mount(
            activityEl,
            h(
              'div',
              null,
              h('div', null, `◌ ${activity.activeStep ?? 'working…'}`),
              ...(activity.logs ?? []).slice(-6).map((line) => h('div', { class: 'output-line' }, line)),
            ),
          );
        } else {
          activityEl.replaceChildren?.();
        }

        const pending = filterApprovals(approvals, sessionId);
        if (pending.length === 0) {
          approvalsEl.replaceChildren?.();
        } else {
          mount(
            approvalsEl,
            h(
              'div',
              { class: 'chat-modal-approvals-list' },
              ...pending.map((a) =>
                h(
                  'div',
                  { class: 'chat-modal-approval' },
                  h('div', { class: 'chat-modal-approval-head' }, `⚠ ${a.tool ?? 'Approval'} needs approval`),
                  h(
                    'div',
                    { class: 'chat-modal-approval-body' },
                    a.summary || a.question || JSON.stringify(a.input ?? {}).slice(0, 300),
                  ),
                  h(
                    'div',
                    { class: 'chat-modal-approval-actions' },
                    h('button', { type: 'button', class: 'btn btn-ok', onClick: () => void answer(a, true, false) }, 'Allow'),
                    h('button', { type: 'button', class: 'btn', onClick: () => void answer(a, true, true) }, 'Allow for session'),
                    h('button', { type: 'button', class: 'btn btn-danger', onClick: () => void answer(a, false, false) }, 'Deny'),
                  ),
                ),
              ),
            ),
          );
        }

        errorEl.replaceChildren?.(...(error ? [doc.createTextNode(String(error))] : []));

        const running = Boolean(session && isRunning(session.status));
        stopSlot.replaceChildren?.(...(running ? [stopBtn] : []));
        sendBtn.disabled = Boolean(sending);
        if (sending) sendBtn.setAttribute?.('disabled', '');
        else sendBtn.removeAttribute?.('disabled');
      });
    };

    const refresh = async () => {
      if (modal.isClosed() || refreshing) return;
      refreshing = true;
      try {
        const detail = await fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}`);
        if (modal.isClosed()) return;
        let approvals = detail?.approvals;
        if (approvals === undefined) {
          const fetched = await fetchJson('/api/approvals').catch(() => null);
          if (modal.isClosed()) return;
          approvals = Array.isArray(fetched) ? fetched : (fetched?.approvals ?? []);
        }
        state = {
          ...state,
          session: detail?.session ?? (detail?.id ? detail : state.session),
          turns: detail?.turns ?? detail?.messages ?? state.turns,
          activity: detail?.activity ?? null,
          approvals: approvals ?? [],
          loading: false,
          error: null,
        };
        renderView();
      } catch (err) {
        if (!modal.isClosed()) {
          state = { ...state, loading: false, error: err?.message ?? String(err) };
          renderView();
        }
      } finally {
        refreshing = false;
      }
    };

    const send = async () => {
      const text = String(input.value ?? '').trim();
      if (!text || state.sending || modal.isClosed()) return;
      state = { ...state, sending: true, error: null };
      renderView();
      try {
        if (typeof onSend === 'function') {
          await onSend(text, { sessionId });
        } else {
          await fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
            method: 'POST',
            body: JSON.stringify({ prompt: text }),
          });
        }
        input.value = '';
        input.setAttribute?.('value', '');
        state = { ...state, sending: false };
        renderView();
        await refresh();
      } catch (err) {
        state = { ...state, sending: false, error: err?.message ?? String(err) };
        renderView();
      }
    };

    const stop = async () => {
      if (modal.isClosed()) return;
      try {
        if (typeof onStop === 'function') {
          await onStop(sessionId);
        } else {
          await fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, {
            method: 'POST',
            body: '{}',
          });
        }
        await refresh();
      } catch (err) {
        state = { ...state, error: err?.message ?? String(err) };
        renderView();
      }
    };

    const answer = async (approval, allow, always = false) => {
      if (modal.isClosed()) return;
      try {
        if (typeof onAnswer === 'function') {
          await onAnswer(approval, allow, always);
        } else {
          await fetchJson(`/api/approvals/${encodeURIComponent(approval.id)}`, {
            method: 'POST',
            body: JSON.stringify({ allow: Boolean(allow), ...(always ? { always: true } : {}) }),
          });
        }
        await refresh();
      } catch (err) {
        state = { ...state, error: err?.message ?? String(err) };
        renderView();
      }
    };

    if (Number(pollMs) > 0) {
      pollTimer = setInterval(() => {
        void refresh();
      }, Number(pollMs));
      pollTimer.unref?.();
    }

    const ready = refresh();

    return {
      ...modal,
      ready,
      refresh,
      send,
      stop,
      answer,
      elements: {
        transcript: transcriptEl,
        activity: activityEl,
        approvals: approvalsEl,
        error: errorEl,
        input,
        sendBtn,
        stopBtn,
        replyRow,
      },
    };
  });
}

function normalizeParent(item, index) {
  if (item && typeof item === 'object') {
    const id = String(item.id ?? item.value ?? index);
    const label = String(item.title ?? item.shortTitle ?? item.label ?? id);
    return { id, rawId: item.id ?? id, label, item };
  }
  const str = String(item ?? index);
  return { id: str, rawId: item, label: str, item };
}

/**
 * Opens the side-session spawn modal (parent selector + side question input).
 *
 * @param {object} [opts]
 * @param {Array<any>} [opts.parents=[]]
 * @param {(payload: { parentId: any, prompt: string, parent: any }) => any} [opts.onSpawn]
 * @param {() => void} [opts.onClose]
 * @param {string} [opts.title='Attach Side-Question Session']
 * @param {string} [opts.category='SIDE SESSION']
 * @param {string} [opts.subtitle='']
 * @param {Node} [opts.container]
 * @param {Document} [opts.doc]
 */
export function openSpawnModal({
  parents = [],
  onSpawn = null,
  onClose = null,
  title = 'Attach Side-Question Session',
  category = 'SIDE SESSION',
  subtitle = '',
  container = null,
  doc = globalThis.document,
} = {}) {
  if (!doc) throw new Error('openSpawnModal requires a document');

  return withDoc(doc, () => {
    const normalized = (parents ?? []).map(normalizeParent);
    let submitting = false;

    const select = h(
      'select',
      { class: 'spawn-modal-select', name: 'parentId' },
      ...(normalized.length > 0
        ? normalized.map((p, idx) =>
            h('option', { value: p.id, ...(idx === 0 ? { selected: true } : {}) }, p.label),
          )
        : [h('option', { value: '' }, 'No parent nodes')]),
    );
    if (normalized.length > 0) select.value = normalized[0].id;

    const input = h('input', {
      type: 'text',
      class: 'spawn-modal-input',
      name: 'prompt',
      autofocus: true,
      placeholder: 'e.g., Compare Benelux vs. DACH unit economics',
      onKeydown: (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault?.();
          void submit();
        }
      },
    });

    const errorEl = h('div', { class: 'modal-error' });

    const form = h(
      'div',
      { class: 'spawn-modal-form' },
      h(
        'label',
        { class: 'spawn-modal-field' },
        h('span', { class: 'spawn-modal-label' }, 'Attach To Node'),
        select,
      ),
      h(
        'label',
        { class: 'spawn-modal-field' },
        h('span', { class: 'spawn-modal-label' }, 'Side Question'),
        input,
      ),
      errorEl,
    );

    const cancelBtn = h('button', { type: 'button', class: 'btn', onClick: () => modal.close() }, 'Cancel');
    const submitBtn = h(
      'button',
      { type: 'button', class: 'btn btn-primary', onClick: () => void submit() },
      'Attach Session',
    );

    const modal = openModal({
      title,
      category,
      subtitle,
      size: 'sm',
      body: form,
      actions: [cancelBtn, submitBtn],
      onClose,
      container,
      doc,
    });

    const setError = (msg) => {
      errorEl.replaceChildren?.(...(msg ? [doc.createTextNode(String(msg))] : []));
    };

    const submit = async () => {
      if (submitting || modal.isClosed()) return;
      const prompt = String(input.value ?? '').trim();
      if (!prompt) {
        setError('Enter a side question first');
        input.focus?.();
        return;
      }
      const chosenVal = String(select.value ?? '');
      const matched = normalized.find((p) => p.id === chosenVal) ?? normalized[0] ?? null;
      const parentId = matched ? matched.rawId : (chosenVal || null);
      submitting = true;
      submitBtn.disabled = true;
      setError('');
      try {
        await onSpawn?.({ parentId, prompt, parent: matched?.item ?? null });
        modal.close();
      } catch (err) {
        submitting = false;
        submitBtn.disabled = false;
        setError(err?.message ?? String(err));
      }
    };

    return {
      ...modal,
      submit,
      elements: {
        form,
        select,
        input,
        error: errorEl,
        cancelBtn,
        submitBtn,
      },
    };
  });
}
