/**
 * Session detail (chat + approvals + live polling) modal and side-session spawn modal.
 */
import { h, mount } from '../lib/h.mjs';
import { reveal } from '../lib/motion.mjs';
import { backgroundLabel, isRunning, statusLabel } from '../lib/goals.mjs';
import { renderMarkdown } from '../lib/markdown.mjs';
import { applyCompletion, buildCompletionSources, getSuggestions } from '../lib/completions.mjs';
import { handleImagePasteEvent } from '../lib/paste-image.mjs';
import {
  SPINNER_FRAMES,
  buildLiveActivityModel,
  nextToolSteps,
} from '../lib/live-activity.mjs';
import { renderApprovalCard } from './approval-card.mjs';
import { createQuestionState } from '../lib/question-state.mjs';
import { extractReviewBlocks, summarizeReviewReply } from '../lib/review-stream.mjs';
import { renderQuestionInput } from './question-input.mjs';
import { renderReviewArtifact } from './review-artifact.mjs';
import { renderPreparingResponse, renderReplyProgress } from './reply-progress.mjs';
import { parseReplySections } from '../lib/reply-sections.mjs';

// Engines that only deliver text at the end of a turn; show "Preparing response…" meanwhile.
const NON_STREAMING_ENGINES = new Set(['codex']);
import { svgIcon } from './study/shared.mjs';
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

function getCaretPosition(input) {
  if (typeof input?.selectionStart === 'number') return input.selectionStart;
  return String(input?.value ?? '').length;
}

function isAtScrollBottom(el, threshold = 32) {
  if (
    typeof el?.scrollHeight !== 'number' ||
    typeof el?.scrollTop !== 'number' ||
    typeof el?.clientHeight !== 'number'
  ) {
    return true;
  }
  return el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
}

function hasActiveSelectionIn(doc, el) {
  if (!el) return false;
  const sel = doc?.defaultView?.getSelection?.() ?? globalThis.getSelection?.();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
  const anchor = sel.anchorNode;
  const focus = sel.focusNode;
  return Boolean((anchor && el.contains?.(anchor)) || (focus && el.contains?.(focus)));
}

async function copyText(text, doc) {
  const value = String(text ?? '');
  if (!value) return false;
  try {
    const writeText = globalThis.navigator?.clipboard?.writeText;
    if (typeof writeText === 'function') {
      await writeText.call(globalThis.navigator.clipboard, value);
      return true;
    }
  } catch {
    // Fall back to execCommand below.
  }
  if (!doc?.createElement || !doc?.body?.appendChild || typeof doc?.execCommand !== 'function') {
    return false;
  }
  const prevActive = doc.activeElement ?? null;
  const helper = doc.createElement('textarea');
  helper.value = value;
  helper.setAttribute?.('readonly', '');
  helper.style.position = 'fixed';
  helper.style.left = '-9999px';
  helper.style.opacity = '0';
  doc.body.appendChild(helper);
  try {
    helper.select?.();
    helper.setSelectionRange?.(0, value.length);
    return Boolean(doc.execCommand('copy'));
  } catch {
    return false;
  } finally {
    helper.remove?.();
    if (prevActive && prevActive !== helper && typeof prevActive.focus === 'function') {
      try {
        prevActive.focus({ preventScroll: true });
      } catch {
        prevActive.focus();
      }
    }
  }
}

const draftKey = (artifact) => `${artifact.id}:${artifact.rev}`;
const hasDefault = (q) => q.default !== undefined || q.recommended !== undefined;

function reviewQuestionInput(q, consentTargets) {
  return {
    ...q,
    requiresConsent: q.requires_consent === true || consentTargets.has(q.target_id),
    allowOther: q.allowOther === true && q.kind !== 'multi_choice',
  };
}

/** Convert a question draft to the minimal review delta value, or undefined when unanswered. */
function deltaAnswer(q, state) {
  const value = state.answer;
  if (value == null) return undefined;
  if (q.kind === 'confirm') return value === 'Yes';
  if (q.kind === 'single_choice' && !state.question.options.some((o) => o.value === value)) return { other: value };
  return value;
}

/** Inline typed questions for one review revision. Drafts live outside the DOM so polling can rebuild it. */
function buildReviewQuestions(artifact, draft, ctx, interactive) {
  const questions = artifact.questions ?? [];
  if (!interactive) return null;
  // Notes-only reviews (questions: []) still submit anchored notes as a minimal delta.
  const notesOnly = !questions.length;
  const consentTargets = new Set((artifact.risks ?? []).filter((r) => r.requires_consent).map((r) => r.target_id));
  const consentRisks = (artifact.risks ?? []).filter((r) => r.requires_consent);
  const status = h('span', { class: 'chat-review-status', role: 'status' });
  const defaultsBtn = h('button', { type: 'button', class: 'btn btn-small', onClick: () => submit(true) }, 'Accept defaults & continue');
  const sendBtn = h('button', { type: 'button', class: 'btn btn-small btn-primary', onClick: () => submit(false) }, notesOnly ? 'Send notes' : 'Send answers');
  const inputs = questions.map((q, i) => {
    let state = draft.states.get(q.id);
    if (!state) {
      state = createQuestionState(reviewQuestionInput(q, consentTargets), { index: i });
      draft.states.set(q.id, state);
    }
    const input = renderQuestionInput(state, { index: i, onChange: () => update(), disabled: draft.sent });
    return { q, state, input };
  });

  function answers() {
    const out = {};
    for (const { q, state } of inputs) {
      const value = deltaAnswer(q, state);
      if (value !== undefined) out[q.id] = value;
    }
    return out;
  }
  const notes = () => (draft.notes ?? []).filter((n) => n.text?.trim());
  function update() {
    const given = answers();
    const consentOk = consentRisks.every((r) => questions.some((q) => q.target_id === r.target_id && q.id in given));
    const defaultsOk = consentOk && questions.every((q) => q.id in given || (q.requires_consent !== true && !consentTargets.has(q.target_id) && hasDefault(q)));
    defaultsBtn.disabled = draft.sent || draft.busy || !defaultsOk;
    sendBtn.disabled = draft.sent || draft.busy || !(Object.keys(given).length || notes().length);
    if (draft.sent) status.textContent = 'Sent';
  }
  async function submit(acceptDefaults) {
    if (draft.sent || draft.busy) return;
    const delta = { artifact_id: artifact.id, rev: artifact.rev };
    const given = answers();
    if (Object.keys(given).length) delta.answers = given;
    if (notes().length) delta.notes = notes().map(({ target_id, text }) => ({ target_id, text: text.trim() }));
    if (acceptDefaults) delta.accept_defaults = true;
    draft.busy = true;
    status.textContent = 'Sending…';
    update();
    try {
      await ctx.submit(delta);
      draft.sent = true;
      for (const { input } of inputs) input.setDisabled(true);
    } catch (err) {
      status.textContent = err?.message ? `Not sent: ${err.message}` : 'Not sent';
    } finally {
      draft.busy = false;
      update();
    }
  }
  draft.refresh = update;
  update();
  return h('div', { class: 'chat-review-questions' },
    inputs.map(({ input }) => input.node),
    h('div', { class: 'chat-review-actions' }, notesOnly ? null : defaultsBtn, sendBtn, status));
}

function buildReviewNode(artifact, ctx) {
  const key = draftKey(artifact);
  let draft = ctx.drafts.get(key);
  if (!draft) {
    draft = { states: new Map(), notes: [], sent: false, busy: false };
    ctx.drafts.set(key, draft);
  }
  const interactive = ctx.latest.get(artifact.id) === artifact.rev;
  const view = interactive ? artifact : { ...artifact, questions: (artifact.questions ?? []).filter((q) => q.requires_consent) };
  return h('div', { class: ['chat-review', interactive ? '' : 'is-stale'] },
    renderReviewArtifact(view, {
      notes: draft.notes,
      onNotesChange: (notes) => { draft.notes = notes; draft.refresh?.(); },
      loadDetail: (target) => ctx.loadDetail(target),
    }),
    interactive ? null : h('p', { class: 'chat-review-superseded' }, 'Superseded by a newer revision.'),
    buildReviewQuestions(artifact, draft, ctx, interactive));
}

/** Highest revision per artifact id across the transcript, so older revisions are read-only. */
function latestReviewRevs(turns) {
  const latest = new Map();
  for (const t of turns) {
    if (t?.role === 'user') continue;
    for (const b of extractReviewBlocks(t?.text).blocks) latest.set(b.id, Math.max(latest.get(b.id) ?? 0, b.rev));
  }
  return latest;
}

const AUTOMATED_AUTHORS = new Set(['agent', 'system']);

/** Compact neutral status for an automated (non-human) user-role turn; raw findings stay behind a toggle. */
function summarizeAutomatedTurn(text) {
  if (text.includes('[relie:review-required]')) return 'Automated review requested';
  if (/delegated results/i.test(text)) return 'Delegated result returned';
  return 'Automated message';
}

function buildAutomatedBubble(turn, doc, rawText, timeText) {
  const source = turn.author === 'system' ? 'System' : 'Agent';
  const summary = summarizeAutomatedTurn(rawText);
  return h(
    'div',
    { role: 'group', 'aria-label': `${source} automated message`, class: ['chat-bubble', 'chat-bubble--automated'], 'data-author': turn.author },
    h('div', { class: 'chat-bubble-meta' },
      h('span', { class: 'chat-bubble-source' }, `${source} (automated)`),
      h('span', { class: 'chat-bubble-time' }, timeText || '')),
    h('p', { class: 'chat-automated-status', role: 'status' }, summary),
    rawText
      ? h('details', { class: 'chat-automated-details' },
          h('summary', {}, 'Show details'),
          h('pre', { class: 'chat-automated-text' }, rawText))
      : null,
  );
}

function buildTurnBubble(turn, doc, isClosed, review = null) {
  if (turn?.role === 'user' && AUTOMATED_AUTHORS.has(turn.author)) {
    return buildAutomatedBubble(turn, doc, String(turn.text ?? ''), formatTurnTime(turn));
  }
  const isUser = turn?.role === 'user';
  const timeText = formatTurnTime(turn);
  const rawText = String(turn?.text ?? '');
  const extracted = !isUser && review ? extractReviewBlocks(rawText) : null;
  const hasReview = Boolean(extracted && (extracted.blocks.length || extracted.pending));
  const replySummary = isUser ? summarizeReviewReply(rawText) : null;
  let copiedTimer = null;

  const copyBtn = rawText
    ? h(
        'button',
        {
          type: 'button',
          class: 'chat-bubble-copy',
          title: 'Copy message',
          'aria-label': 'Copy message',
          onMousedown: (ev) => ev?.preventDefault?.(),
          onClick: (ev) => {
            ev?.stopPropagation?.();
            void copyText(rawText, doc).then((ok) => {
              if (!ok || isClosed?.()) return;
              copyBtn.className = 'chat-bubble-copy is-copied';
              copyBtn.replaceChildren?.(doc.createTextNode('Copied'));
              if (copiedTimer !== null) clearTimeout(copiedTimer);
              copiedTimer = setTimeout(() => {
                copiedTimer = null;
                if (isClosed?.()) return;
                copyBtn.className = 'chat-bubble-copy';
                copyBtn.replaceChildren?.(doc.createTextNode('Copy'));
              }, 1500);
              copiedTimer.unref?.();
            });
          },
        },
        'Copy',
      )
    : null;

  return h(
    'div',
    { role: 'group', 'aria-label': isUser ? 'You' : 'Agent', class: ['chat-bubble', isUser ? 'chat-bubble--user' : 'chat-bubble--agent'] },
    timeText || copyBtn
      ? h(
          'div',
          { class: 'chat-bubble-meta' },
          h('span', { class: 'chat-bubble-time' }, timeText || ''),
          copyBtn,
        )
      : null,
    hasReview && extracted.reply && !extracted.text
      ? null
      : h('div', { class: 'chat-bubble-body md', html: renderMarkdown(hasReview ? extracted.text : rawText) }),
    isUser && replySummary ? h('p', { class: 'chat-review-reply' }, replySummary) : null,
    hasReview ? extracted.blocks.map((artifact) => buildReviewNode(artifact, review)) : null,
    hasReview && extracted.pending && extracted.reply ? renderReplyProgress(extracted.reply, { final: true }) : null,
    hasReview && extracted.pending && !extracted.reply ? h('p', { class: 'chat-review-pending', role: 'status' }, 'Preparing review…') : null,
  );
}

function normalizePauseContext(raw, sessionId) {
  const val = typeof raw === 'function' ? raw() : raw;
  if (!val || typeof val !== 'object') return null;
  const loopState = val.loop?.state;
  const pauseObj = val.pause && typeof val.pause === 'object' ? val.pause : val;
  const resuming = Boolean(val.resuming ?? pauseObj.resuming);
  const hasAnswer = Boolean(val.hasAnswer ?? pauseObj.hasAnswer);
  const blocked = Boolean(val.blocked ?? pauseObj.blocked ?? (val.kind === 'blocked' || pauseObj.kind === 'blocked'));
  const explicitPaused =
    val.paused ?? val.isPaused ?? pauseObj.paused ?? pauseObj.isPaused ?? loopState?.paused;
  if (explicitPaused === false && !resuming) return null;
  if (loopState?.lastDecision === 'done' && val.paused !== true && pauseObj.paused !== true && !resuming) return null;
  if (val.pause === null && explicitPaused !== true && !resuming) return null;
  const reason = pauseObj.reason ?? pauseObj.pauseReason ?? loopState?.pauseReason ?? '';
  const questions = Array.isArray(pauseObj.questions) ? pauseObj.questions : [];
  const summary = pauseObj.summary ?? pauseObj.questionsSummary ?? '';
  const causeSessionId =
    pauseObj.sessionId ?? val.sessionId ?? val.loop?.coordinatorSessionId ?? loopState?.sessionId ?? null;
  const goalId = pauseObj.goalId ?? val.goalId ?? null;
  const hasPauseData = Boolean(
    explicitPaused === true || resuming || blocked || reason || summary || questions.length > 0 || causeSessionId || goalId != null,
  );
  if (!hasPauseData) return null;
  return {
    ...pauseObj,
    goalId,
    sessionId: causeSessionId,
    reason,
    summary,
    questions,
    resuming,
    hasAnswer,
    blocked,
    onReview: val.onReview ?? pauseObj.onReview ?? null,
    onAnswer: val.onAnswer ?? pauseObj.onAnswer ?? null,
    isCauseSession: Boolean(causeSessionId && sessionId === causeSessionId),
  };
}

/**
 * Opens a session chat modal that polls `/api/sessions/:id`, renders markdown transcripts,
 * displays pending approval gates, supports `/`/`\` skill and `@` mention completions,
 * fixed-height expandable live activity logs, Enter / Ctrl+Enter reply, and Stop.
 *
 * @param {object} opts
 * @param {string} opts.sessionId
 * @param {(path: string, init?: object) => Promise<any>} [opts.fetchJson]
 * @param {{ slash?: Array<{name: string, hint?: string}>, at?: Array<{name: string, hint?: string}> } | null} [opts.completionSources]
 * @param {object | Function | null} [opts.pauseContext]
 * @param {(text: string, ctx: { sessionId: string }) => any} [opts.onSend]
 * @param {(sessionId: string) => any} [opts.onStop]
 * @param {(sessionId: string) => any} [opts.onStopAgents]
 * @param {(approval: any, allow: boolean, always?: boolean) => any} [opts.onAnswer]
 * @param {(approval: any, answers: Record<string, string>) => any} [opts.onAnswerQuestion] AskUserQuestion answers (never a permission grant).
 * @param {(delta: object, ctx: { sessionId: string }) => any} [opts.onSubmitReview] Minimal review delta delivery.
 * @param {(target: { artifact_id: string, rev: number, target_id: string }) => Promise<any>} [opts.loadReviewDetail]
 * @param {() => void} [opts.onClose]
 * @param {number} [opts.pollMs=1500]
 * @param {{host: Element, memory: object, onSwap?: Function}} [opts.panel] Mount in the Study workspace.
 * @param {Node} [opts.container]
 * @param {Document} [opts.doc]
 */
export function openChatModal({
  sessionId,
  fetchJson = defaultFetchJson,
  completionSources = null,
  pauseContext = null,
  onReviewPause = null,
  onSend = null,
  onStop = null,
  onStopAgents = null,
  onAnswer = null,
  onAnswerQuestion = null,
  onSubmitReview = null,
  loadReviewDetail = null,
  onClose = null,
  pollMs = 1500,
  container = null,
  panel = null,
  doc = globalThis.document,
} = {}) {
  if (!sessionId) throw new Error('openChatModal requires sessionId');
  if (!doc) throw new Error('openChatModal requires a document');

  return withDoc(doc, () => {
    let state = {
      session: null,
      turns: [],
      activity: null,
      queue: [],
      approvals: [],
      loading: true,
      sending: false,
      error: null,
      activityExpanded: false,
    };
    const reviewCtx = {
      drafts: new Map(),
      latest: new Map(),
      loadDetail: (target) => typeof loadReviewDetail === 'function'
        ? loadReviewDetail({ ...target, sessionId })
        : Promise.reject(new Error('Evidence is not available for this session')),
      submit: async (delta) => {
        if (modal.isClosed()) return;
        const prompt = JSON.stringify(delta);
        if (typeof onSubmitReview === 'function') await onSubmitReview(delta, { sessionId });
        else if (typeof onSend === 'function') await onSend(prompt, { sessionId });
        else {
          await fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
            method: 'POST',
            body: JSON.stringify({ prompt }),
          });
        }
        void refresh({ force: true });
      },
    };
    let currentPauseSource = pauseContext;
    let lastPauseSig = '';
    let sources = completionSources
      ? { slash: completionSources.slash ?? [], at: completionSources.at ?? [] }
      : { slash: [], at: [] };
    let completionSel = 0;
    let completionDismissedStart = -1;
    let toolSteps = [];
    let spinnerFrame = 0;
    let pollTimer = null;
    let liveTimer = null;
    let refreshing = false;
    let refreshQueued = false;
    let initialLoad = true;
    let activityInitialScroll = true;
    let emptyMode = 'loading';
    let renderedTurnSigs = [];
    let renderedTurnNodes = [];
    let lastLiveSig = '';
    let lastHeaderSig = '';
    let lastQueueSig = '';
    let lastApprovalsSig = '';
    let lastErrorSig = '';
    let lastRunning = null;
    let lastSending = null;
    let lastActivitySpinner = null;
    let lastActivityStatus = null;
    let lastActivityBadge = null;
    let lastActivityBadgeClass = null;
    let lastActivityToggle = null;
    let lastActivityExpanded = null;
    let lastActivityThought = null;
    let lastActivityLogsSig = null;
    let lastAgentsSpinner = null;
    let lastAgentsSig = '';

    const turnsListEl = h('div', { class: 'chat-modal-turns' });
    const liveTurnsEl = h('div', { class: 'chat-modal-turns chat-modal-live-turns' });
    const transcriptEl = h('div', { class: 'chat-modal-transcript' }, h('div', { class: 'empty chat-loading' }, 'Loading…'));
    const activitySpinnerEl = h('span', { class: 'chat-modal-activity-spinner', 'aria-hidden': 'true' }, SPINNER_FRAMES[0]);
    const activityStatusEl = h('span', { class: 'chat-modal-activity-status' });
    const activityStepEl = h('div', { class: 'chat-modal-activity-step' }, activitySpinnerEl, activityStatusEl);
    const activityBadgeEl = h('span', { class: 'chat-modal-activity-badge' });
    const activityToggleBtn = h(
      'button',
      {
        type: 'button',
        class: 'chat-modal-activity-toggle',
        'aria-expanded': 'false',
        onClick: () => {
          state = { ...state, activityExpanded: !state.activityExpanded };
          renderView();
        },
      },
      'Expand',
    );
    const activityHeadEl = h(
      'div',
      { class: 'chat-modal-activity-head' },
      activityStepEl,
      h('div', { class: 'chat-modal-activity-meta' }, activityBadgeEl, activityToggleBtn),
    );
    const activityThoughtEl = h('div', { class: 'chat-modal-activity-thought' });
    const activityLogsEl = h('div', { class: 'chat-modal-activity-logs' });
    const activityBoxEl = h('div', { class: 'chat-modal-activity-box' }, activityHeadEl, activityThoughtEl, activityLogsEl);
    const activityEl = h('div', { class: 'chat-modal-activity' });
    const agentsSpinnerEl = h('span', { class: 'chat-modal-agents-spinner', 'aria-hidden': 'true' }, SPINNER_FRAMES[0]);
    const agentsLabelEl = h('span', { class: 'chat-modal-agents-label' });
    const agentsListEl = h('div', { class: 'chat-modal-agents-list' });
    const agentsStopBtn = h(
      'button',
      { type: 'button', class: 'btn btn-danger chat-modal-agents-stop', onClick: () => void stopAgents() },
      'Stop agents',
    );
    const agentsBarEl = h('div', { class: 'chat-modal-agents-bar' }, agentsSpinnerEl, agentsLabelEl, agentsListEl, agentsStopBtn);
    const agentsEl = h('div', { class: 'chat-modal-agents' });
    // Subagents this session asked to hear back from. Typing stays allowed: results arrive after your turn.
    const delegatesLabelEl = h('span', { class: 'chat-modal-agents-label' });
    const delegatesListEl = h('div', { class: 'chat-modal-agents-list' });
    const delegatesHintEl = h('span', { class: 'chat-modal-delegates-hint' });
    const delegatesStopBtn = h(
      'button',
      { type: 'button', class: 'btn chat-modal-agents-stop', title: 'Drop the pending results. Running subagents keep going; writers that have not started are cancelled.', onClick: () => void stopWaiting() },
      'Stop waiting',
    );
    const delegatesBarEl = h(
      'div',
      { class: 'chat-modal-agents-bar chat-modal-delegates-bar' },
      delegatesLabelEl, delegatesListEl, delegatesHintEl, delegatesStopBtn,
    );
    const delegatesEl = h('div', { class: 'chat-modal-agents chat-modal-delegates' });
    let lastDelegatesSig = '';

    const queueEl = h('div', { class: 'chat-modal-queue' });
    const approvalsEl = h('div', { class: 'chat-modal-approvals' });
    const pauseBarEl = h('div', { class: 'chat-modal-pause' });
    const errorEl = h('div', { class: 'modal-error' });
    const completionsEl = h('div', { class: 'chat-modal-completions', role: 'listbox' });

    const currentCompletion = () =>
      getSuggestions(input.value, getCaretPosition(input), sources, {
        dismissedStart: completionDismissedStart,
      });

    const acceptCompletion = (index = completionSel) => {
      const { token, items } = currentCompletion();
      if (!token || items.length === 0) return false;
      const picked = items[Math.max(0, Math.min(items.length - 1, index))];
      if (!picked) return false;
      const { text, caret } = applyCompletion(input.value, token, picked);
      input.value = text;
      input.setAttribute?.('value', text);
      if (typeof input.setSelectionRange === 'function') {
        try {
          input.setSelectionRange(caret, caret);
        } catch {
          // Ignore on non-selectable mocks.
        }
      } else {
        input.selectionStart = caret;
        input.selectionEnd = caret;
      }
      completionSel = 0;
      completionDismissedStart = -1;
      renderCompletions();
      input.focus?.();
      return true;
    };

    const renderCompletions = () => {
      if (modal.isClosed()) return;
      withDoc(doc, () => {
        const { token, items } = currentCompletion();
        if (!token || items.length === 0) {
          completionsEl.replaceChildren?.();
          return;
        }
        if (completionSel >= items.length) completionSel = 0;
        if (completionSel < 0) completionSel = items.length - 1;
        const label = token.trigger === '/' ? 'Skills' : 'Mentions (plugins, repos, projects)';
        mount(
          completionsEl,
          h(
            'div',
            { class: 'chat-modal-completions-panel' },
            h(
              'div',
              { class: 'chat-modal-completions-head' },
              h('span', { class: 'chat-modal-completions-title' }, label),
              h('span', { class: 'chat-modal-completions-hint' }, '↑/↓ pick · Tab/Enter insert · Esc close'),
            ),
            h(
              'div',
              { class: 'chat-modal-completions-list' },
              ...items.map((item, idx) =>
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'option',
                    'aria-selected': idx === completionSel ? 'true' : 'false',
                    class: ['chat-modal-completion-item', idx === completionSel ? 'is-selected' : ''],
                    onMousedown: (ev) => ev?.preventDefault?.(),
                    onClick: () => {
                      acceptCompletion(idx);
                    },
                  },
                  h('span', { class: 'chat-modal-completion-name' }, `${token.trigger}${item.name}`),
                  item.hint ? h('span', { class: 'chat-modal-completion-desc' }, item.hint) : null,
                ),
              ),
            ),
          ),
        );
      });
    };

    const input = h('textarea', {
      class: 'chat-modal-input',
      rows: 2,
      autofocus: !panel,
      'aria-label': 'Message session',
      placeholder: 'Ask a follow-up… (Enter to send · Shift+Enter newline · / skills · @ mentions)',
      onInput: () => {
        completionSel = 0;
        const tok = currentCompletion().token;
        if (!tok || tok.start !== completionDismissedStart) {
          completionDismissedStart = -1;
        }
        renderCompletions();
      },
      onKeyup: (ev) => {
        if (ev?.key === 'ArrowLeft' || ev?.key === 'ArrowRight' || ev?.key === 'Home' || ev?.key === 'End') {
          renderCompletions();
        }
      },
      onClick: () => {
        renderCompletions();
      },
      onPaste: (ev) => {
        handleImagePasteEvent(ev, {
          input,
          onStart: () => {
            if (modal.isClosed()) return;
            state = { ...state, error: null };
            renderView();
          },
          onUploaded: () => {
            completionSel = 0;
            completionDismissedStart = -1;
            renderCompletions();
          },
          onError: (err) => {
            if (modal.isClosed()) return;
            state = { ...state, error: err?.message ?? String(err) };
            renderView();
          },
        });
      },
      onKeydown: (ev) => {
        if (!ev) return;
        const { token, items } = currentCompletion();
        const popupOpen = Boolean(token && items.length > 0);

        if (popupOpen) {
          if (ev.key === 'ArrowDown') {
            ev.preventDefault?.();
            completionSel = (completionSel + 1) % items.length;
            renderCompletions();
            return;
          }
          if (ev.key === 'ArrowUp') {
            ev.preventDefault?.();
            completionSel = (completionSel - 1 + items.length) % items.length;
            renderCompletions();
            return;
          }
          if (ev.key === 'Tab' || (ev.key === 'Enter' && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey)) {
            ev.preventDefault?.();
            ev.stopPropagation?.();
            acceptCompletion(completionSel);
            return;
          }
          if (ev.key === 'Escape') {
            ev.preventDefault?.();
            ev.stopPropagation?.();
            completionDismissedStart = token.start;
            renderCompletions();
            return;
          }
        }

        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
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
    const usageLine = h('div', { class: 'chat-usage', hidden: true });
    const composerEl = h('div', { class: 'chat-modal-composer' }, completionsEl, replyRow, usageLine);

    const bodyNode = h('div', { class: 'chat-modal-root' }, transcriptEl, activityEl, agentsEl, delegatesEl, queueEl, approvalsEl, errorEl, pauseBarEl, composerEl);

    // Focus mode and the drawer rewrap the same thread without a data refresh.
    // Follow the last line only if the reader was already there before the resize.
    let followBottom = panel?.memory.scroll == null;
    const Observer = doc.defaultView?.ResizeObserver;
    const resize = Observer && new Observer(() => {
      if (followBottom && !initialLoad && transcriptEl.clientHeight && !hasActiveSelectionIn(doc, transcriptEl)) {
        transcriptEl.scrollTop = transcriptEl.scrollHeight;
      }
    });
    if (resize) {
      transcriptEl.addEventListener('scroll', () => {
        if (transcriptEl.clientHeight) followBottom = isAtScrollBottom(transcriptEl, 40);
      });
      resize.observe(transcriptEl);
    }

    const dispose = () => {
      resize?.disconnect?.();
      if (pollTimer !== null) clearInterval(pollTimer);
      if (liveTimer !== null) clearInterval(liveTimer);
      pollTimer = liveTimer = null;
      onClose?.();
    };
    // Study owns the header and navigation. Both hosts share one chat controller.
    const modal = panel ? mountPanel() : openModal({
      category: 'SESSION', title: String(sessionId), subtitle: 'loading…',
      body: bodyNode, container, doc, onClose: dispose,
    });
    function mountPanel() {
      let closed = false;
      const { host, memory } = panel;
      input.value = memory.draft ?? '';
      input.placeholder = 'Message this session…';
      input.addEventListener('input', () => { memory.draft = input.value; });
      // During a switch the host contains only a loading status until the new
      // transcript (or error) and heading can be swapped together.
      if (!host.firstChild) mount(host, bodyNode);
      return {
        isClosed: () => closed,
        close({ retain = false } = {}) {
          if (closed) return;
          closed = true;
          memory.draft = input.value;
          if (!initialLoad) memory.scroll = isAtScrollBottom(transcriptEl) ? null : transcriptEl.scrollTop;
          dispose();
          if (retain && bodyNode.parentNode === host) {
            const loading = doc.createElement('div');
            loading.setAttribute('role', 'status');
            loading.textContent = 'Loading conversation…';
            host.replaceChildren(loading);
          } else {
            bodyNode.remove();
          }
        },
      };
    }

    const reducedMotion = doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)');
    const syncLiveTimer = (active) => {
      if (active && Number(pollMs) > 0 && liveTimer === null && !modal.isClosed()) {
        liveTimer = setInterval(() => {
          if (modal.isClosed()) return;
          if (!reducedMotion?.matches) spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
          renderActivity();
        }, 200);
        liveTimer.unref?.();
      } else if ((!active || modal.isClosed()) && liveTimer !== null) {
        clearInterval(liveTimer);
        liveTimer = null;
      }
    };

    const currentLiveModel = () => {
      const { session, activity } = state;
      if (!session || !isRunning(session.status)) return null;
      return buildLiveActivityModel(activity, {
        fallbackStartedAt: session.updatedAt ?? session.createdAt ?? null,
        steps: toolSteps,
      });
    };

    const renderAgents = (list) => {
      if (!list.length) {
        if (agentsEl.childNodes?.length) {
          agentsEl.replaceChildren?.();
        }
        lastAgentsSpinner = null;
        lastAgentsSig = '';
        return;
      }
      const nextSpinner = SPINNER_FRAMES[spinnerFrame];
      if (lastAgentsSpinner !== nextSpinner) {
        lastAgentsSpinner = nextSpinner;
        agentsSpinnerEl.replaceChildren?.(doc.createTextNode(nextSpinner));
      }
      const commandCount = list.filter((a) => a && typeof a === 'object' && a.kind === 'command').length;
      const titles = list.map((a) => {
        const fallback = a && typeof a === 'object' && a.kind === 'command' ? 'Background command' : 'Background agent';
        const title =
          (typeof a === 'string' ? a : String(a?.title ?? a?.name ?? a?.description ?? fallback)).trim() || fallback;
        return a && typeof a === 'object' && a.kind === 'command' ? `⚙ ${title}` : title;
      });
      const sig = JSON.stringify(titles);
      if (sig !== lastAgentsSig) {
        lastAgentsSig = sig;
        const countLabel = `${backgroundLabel(titles.length, commandCount)} running`;
        agentsLabelEl.replaceChildren?.(doc.createTextNode(countLabel));
        agentsListEl.replaceChildren?.(...titles.map((title) => h('span', { class: 'chat-modal-agent-chip' }, title)));
      }
      if (agentsEl.childNodes?.[0] !== agentsBarEl) {
        mount(agentsEl, agentsBarEl);
      }
    };

    const renderDelegates = () => {
      const list = Array.isArray(state.session?.delegates) ? state.session.delegates : [];
      if (!list.length) {
        if (delegatesEl.childNodes?.length) delegatesEl.replaceChildren?.();
        lastDelegatesSig = '';
        return;
      }
      const done = list.filter((d) => d.state && d.state !== 'working').length;
      const left = Math.max(0, Math.max(...list.map((d) => Number(d.expiresAt) || 0)) - Date.now());
      const secs = Math.ceil(left / 1000);
      const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
      const label = `Waiting on ${list.length === 1 ? '1 subagent' : `${list.length} subagents`}` +
        (done ? ` · ${done}/${list.length} done` : '') + ` · ${clock} left`;
      const chips = list.map((d) => {
        const mark = d.state === 'done' ? '✓' : d.state === 'failed' || d.state === 'cancelled' ? '✗' : '…';
        return `${mark} ${String(d.title || d.id).trim()}`;
      });
      const hint = isRunning(state.session?.status)
        ? 'Results arrive after the current turn.'
        : 'You can keep typing. Results arrive after your turn.';
      const sig = JSON.stringify([label, chips, hint]);
      if (sig !== lastDelegatesSig) {
        lastDelegatesSig = sig;
        delegatesLabelEl.replaceChildren?.(doc.createTextNode(label));
        delegatesListEl.replaceChildren?.(...chips.map((c) => h('span', { class: 'chat-modal-agent-chip' }, c)));
        delegatesHintEl.replaceChildren?.(doc.createTextNode(hint));
      }
      if (delegatesEl.childNodes?.[0] !== delegatesBarEl) mount(delegatesEl, delegatesBarEl);
    };

    const renderActivity = (precomputedModel = null) => {
      if (modal.isClosed()) return;
      withDoc(doc, () => {
        const model = precomputedModel ?? currentLiveModel();
        const bgAgents =
          !model && Array.isArray(state.activity?.backgroundAgents)
            ? state.activity.backgroundAgents
            : [];
        if (!model) {
          activityInitialScroll = true;
          if (activityEl.childNodes?.length) {
            activityEl.className = 'chat-modal-activity';
            activityEl.replaceChildren?.();
          }
          lastActivitySpinner = null;
          lastActivityStatus = null;
          lastActivityBadge = null;
          lastActivityBadgeClass = null;
          lastActivityToggle = null;
          lastActivityExpanded = null;
          lastActivityThought = null;
          lastActivityLogsSig = null;
          renderAgents(bgAgents);
          syncLiveTimer(bgAgents.length > 0);
          return;
        }
        renderAgents([]);
        syncLiveTimer(true);
        const { activityExpanded } = state;
        const { health, statusText, thoughtText, logs, hiddenCount } = model;
        const wasAtBottom = activityInitialScroll || isAtScrollBottom(activityLogsEl);
        const prevLogsScrollTop = typeof activityLogsEl.scrollTop === 'number' ? activityLogsEl.scrollTop : 0;

        const nextActivityClass = `chat-modal-activity is-${health.state}`;
        if (activityEl.className !== nextActivityClass) {
          activityEl.className = nextActivityClass;
        }
        const nextSpinner = SPINNER_FRAMES[spinnerFrame];
        if (lastActivitySpinner !== nextSpinner) {
          lastActivitySpinner = nextSpinner;
          activitySpinnerEl.replaceChildren?.(doc.createTextNode(nextSpinner));
        }
        if (lastActivityStatus !== statusText) {
          lastActivityStatus = statusText;
          activityStatusEl.replaceChildren?.(doc.createTextNode(statusText));
        }

        let badgeText = '';
        if (health.state === 'stalled') badgeText = health.silentLabel ? `stalled ${health.silentLabel}` : 'stalled';
        else if (health.state === 'waiting') badgeText = 'waiting';
        else if (health.state === 'quiet') badgeText = health.silentLabel ? `quiet ${health.silentLabel}` : 'quiet';
        else if (health.elapsedLabel) badgeText = health.elapsedLabel;
        const nextBadgeClass = `chat-modal-activity-badge is-${health.state}`;
        if (lastActivityBadgeClass !== nextBadgeClass) {
          lastActivityBadgeClass = nextBadgeClass;
          activityBadgeEl.className = nextBadgeClass;
        }
        if (lastActivityBadge !== badgeText) {
          lastActivityBadge = badgeText;
          activityBadgeEl.replaceChildren?.(...(badgeText ? [doc.createTextNode(badgeText)] : []));
        }

        const toggleLabel = activityExpanded
          ? 'Collapse'
          : hiddenCount > 0
            ? `Expand (+${hiddenCount})`
            : 'Expand';
        if (lastActivityToggle !== toggleLabel) {
          lastActivityToggle = toggleLabel;
          activityToggleBtn.replaceChildren?.(doc.createTextNode(toggleLabel));
        }
        if (lastActivityExpanded !== activityExpanded) {
          lastActivityExpanded = activityExpanded;
          activityToggleBtn.setAttribute?.('aria-expanded', activityExpanded ? 'true' : 'false');
          activityLogsEl.className = activityExpanded
            ? 'chat-modal-activity-logs is-expanded'
            : 'chat-modal-activity-logs';
        }

        const nextThought = thoughtText ? `💭 ${thoughtText}` : '';
        if (lastActivityThought !== nextThought) {
          lastActivityThought = nextThought;
          activityThoughtEl.replaceChildren?.(...(nextThought ? [doc.createTextNode(nextThought)] : []));
        }

        const logsSig = JSON.stringify(logs);
        let logsChanged = false;
        if (logsSig !== lastActivityLogsSig && !hasActiveSelectionIn(doc, activityLogsEl)) {
          lastActivityLogsSig = logsSig;
          logsChanged = true;
          if (logs.length > 0) {
            activityLogsEl.replaceChildren?.(
              ...logs.map((entry) =>
                h('div', { class: ['output-line', `log-tone-${entry.tone}`] }, entry.text),
              ),
            );
          } else {
            activityLogsEl.replaceChildren?.(
              h('div', { class: 'output-line output-line--empty' }, 'Waiting for output…'),
            );
          }
        }

        if (activityEl.childNodes?.[0] !== activityBoxEl) {
          mount(activityEl, activityBoxEl);
        }

        if ((logsChanged || activityInitialScroll) && !hasActiveSelectionIn(doc, activityLogsEl)) {
          if (wasAtBottom && typeof activityLogsEl.scrollHeight === 'number') {
            activityLogsEl.scrollTop = activityLogsEl.scrollHeight;
          } else if (typeof activityLogsEl.scrollHeight === 'number') {
            activityLogsEl.scrollTop = prevLogsScrollTop;
          }
        }
        activityInitialScroll = false;
      });
    };

    const reconcileTurns = (turns) => {
      reviewCtx.latest = latestReviewRevs(turns);
      const nextSigs = turns.map((t, idx) => {
        const text = String(t?.text ?? '');
        const revs = t?.role !== 'user' && (text.includes('<review>') || text.includes('<reply'))
          ? extractReviewBlocks(text).blocks.map((b) => `${b.id}:${b.rev}:${reviewCtx.latest.get(b.id) === b.rev}`).join(',')
          : '';
        return `${t?.id ?? idx}|${t?.role ?? ''}|${t?.author ?? ''}|${text}|${formatTurnTime(t)}|${revs}`;
      });
      let changed = nextSigs.length !== renderedTurnSigs.length;
      if (!changed) {
        for (let i = 0; i < nextSigs.length; i += 1) {
          if (nextSigs[i] !== renderedTurnSigs[i]) {
            changed = true;
            break;
          }
        }
      }
      if (!changed) return false;

      const prefixMatches = nextSigs.length >= renderedTurnSigs.length && renderedTurnSigs.every((s, i) => s === nextSigs[i]);
      if (prefixMatches) {
        for (let i = renderedTurnSigs.length; i < turns.length; i += 1) {
          const node = buildTurnBubble(turns[i], doc, modal.isClosed, reviewCtx);
          renderedTurnNodes.push(node);
          turnsListEl.appendChild(node);
        }
        renderedTurnSigs = nextSigs;
        return true;
      }

      if (typeof turnsListEl.replaceChild === 'function') {
        const minLen = Math.min(renderedTurnNodes.length, turns.length);
        for (let i = 0; i < minLen; i += 1) {
          if (renderedTurnSigs[i] !== nextSigs[i]) {
            const node = buildTurnBubble(turns[i], doc, modal.isClosed, reviewCtx);
            turnsListEl.replaceChild(node, renderedTurnNodes[i]);
            renderedTurnNodes[i] = node;
          }
        }
        while (renderedTurnNodes.length > turns.length) {
          const removed = renderedTurnNodes.pop();
          turnsListEl.removeChild(removed);
        }
        for (let i = minLen; i < turns.length; i += 1) {
          const node = buildTurnBubble(turns[i], doc, modal.isClosed, reviewCtx);
          renderedTurnNodes.push(node);
          turnsListEl.appendChild(node);
        }
        renderedTurnSigs = nextSigs;
        return true;
      }

      renderedTurnNodes = turns.map((t, i) =>
        renderedTurnSigs[i] === nextSigs[i] && renderedTurnNodes[i]
          ? renderedTurnNodes[i]
          : buildTurnBubble(t, doc, modal.isClosed, reviewCtx),
      );
      renderedTurnSigs = nextSigs;
      turnsListEl.replaceChildren(...renderedTurnNodes);
      return true;
    };

    const renderView = () => {
      if (modal.isClosed()) return;
      withDoc(doc, () => {
        const { session, turns, queue, approvals, loading, sending, error } = state;
        if (panel && !loading && bodyNode.parentNode !== panel.host) {
          mount(panel.host, bodyNode);
          panel.onSwap?.();
        }
        const category = session?.category ?? (session?.engine ? String(session.engine).toUpperCase() : 'SESSION');
        const title = session?.shortTitle || session?.title || String(sessionId);
        const subtitle = loading && !session ? 'loading…' : formatSubtitle(session, sessionId);

        const headerSig = `${category}\0${title}\0${subtitle}`;
        if (!panel && headerSig !== lastHeaderSig) {
          lastHeaderSig = headerSig;
          modal.setCategory(category);
          modal.setTitle(title);
          modal.setSubtitle(subtitle);
        }

        const atBottom = isAtScrollBottom(transcriptEl, 40);
        const prevHeight = transcriptEl.clientHeight;
        const prevScrollTop = typeof transcriptEl.scrollTop === 'number' ? transcriptEl.scrollTop : 0;
        const hadStream = liveTurnsEl.childNodes.length > 0;
        const previousCount = renderedTurnNodes.length;
        const liveModel = currentLiveModel();
        // Non-streaming engines get a "Preparing response…" slot until the finished turn lands.
        const preparingResponse = Boolean(
          session && isRunning(session.status) && NON_STREAMING_ENGINES.has(String(session.engine ?? '')) && !liveModel?.partialText,
        );
        const hasStreamingContent = Boolean(
          preparingResponse || (liveModel && (liveModel.notes.length > 0 || liveModel.partialText)),
        );

        let transcriptChanged = false;
        if (loading && turns.length === 0 && !hasStreamingContent) {
          if (emptyMode !== 'loading') {
            emptyMode = 'loading';
            renderedTurnSigs = [];
            renderedTurnNodes = [];
            lastLiveSig = '';
            turnsListEl.replaceChildren?.();
            liveTurnsEl.replaceChildren?.();
            mount(transcriptEl, h('div', { class: 'empty chat-loading' }, 'Loading…'));
            transcriptChanged = true;
          }
        } else if (turns.length === 0 && !hasStreamingContent) {
          if (emptyMode !== 'empty') {
            emptyMode = 'empty';
            renderedTurnSigs = [];
            renderedTurnNodes = [];
            lastLiveSig = '';
            turnsListEl.replaceChildren?.();
            liveTurnsEl.replaceChildren?.();
            mount(transcriptEl, h('div', { class: 'empty' }, 'No messages yet.'));
            transcriptChanged = true;
          }
        } else {
          emptyMode = null;
          if (transcriptEl.childNodes?.[0] !== turnsListEl || transcriptEl.childNodes?.[1] !== liveTurnsEl) {
            transcriptEl.replaceChildren?.(turnsListEl, liveTurnsEl);
            transcriptChanged = true;
          }
          if (reconcileTurns(turns)) {
            transcriptChanged = true;
          }
          const liveSig = liveModel || preparingResponse
            ? JSON.stringify({ notes: liveModel?.notes ?? [], partialText: liveModel?.partialText ?? '', preparingResponse })
            : '';
          if (liveSig !== lastLiveSig && !hasActiveSelectionIn(doc, liveTurnsEl)) {
            lastLiveSig = liveSig;
            transcriptChanged = true;
            const liveBubbles = [];
            if (liveModel || preparingResponse) {
              (liveModel?.notes ?? []).forEach((note, idx) => {
                const isDim = Boolean(liveModel.partialText) || preparingResponse || idx < liveModel.notes.length - 1;
                liveBubbles.push(
                  h(
                    'div',
                    { class: ['chat-bubble', 'chat-bubble--agent', 'chat-bubble--streaming', isDim ? 'is-dim' : ''] },
                    h('div', { class: 'chat-bubble-body md', html: renderMarkdown(note) }),
                  ),
                );
              });
              const liveReply = liveModel?.partialText ? parseReplySections(liveModel.partialText) : null;
              if (liveReply) {
                // Sectioned reply: planned slots, the section being written, finished sections in place.
                liveBubbles.push(
                  h(
                    'div',
                    { class: ['chat-bubble', 'chat-bubble--agent', 'chat-bubble--streaming', 'chat-bubble--reply'] },
                    liveReply.before ? h('div', { class: 'chat-bubble-body md is-dim', html: renderMarkdown(liveReply.before) }) : null,
                    renderReplyProgress(liveReply),
                  ),
                );
              } else if (preparingResponse) {
                liveBubbles.push(
                  h('div', { class: ['chat-bubble', 'chat-bubble--agent', 'chat-bubble--streaming', 'chat-bubble--reply'] }, renderPreparingResponse()),
                );
              } else if (liveModel.partialText) {
                // An unclosed <review> mid-stream is hidden by Markdown; say it is coming, like final turns do.
                const reviewPending = extractReviewBlocks(liveModel.partialText).pending;
                liveBubbles.push(
                  h(
                    'div',
                    { class: ['chat-bubble', 'chat-bubble--agent', 'chat-bubble--streaming'] },
                    h('div', { class: 'chat-bubble-body md', html: renderMarkdown(liveModel.partialText) }),
                    reviewPending ? h('p', { class: 'chat-review-pending', role: 'status' }, 'Preparing review…') : null,
                  ),
                );
              }
            }
            liveTurnsEl.replaceChildren?.(...liveBubbles);
          }
        }

        renderActivity(liveModel);
        renderDelegates();

        const queueSig = Array.isArray(queue) && queue.length > 0 ? JSON.stringify(queue) : '';
        if (queueSig !== lastQueueSig) {
          const newlyQueued = queueSig && !lastQueueSig;
          lastQueueSig = queueSig;
          if (queueSig) {
            const preview = String(queue[0]?.prompt ?? queue[0] ?? '').trim();
            mount(
              queueEl,
              h(
                'div',
                { class: 'chat-modal-queue-bar' },
                h('span', { class: 'chat-modal-queue-badge' }, `Queued (${queue.length})`),
                preview ? h('span', { class: 'chat-modal-queue-preview' }, preview) : null,
              ),
            );
            if (!initialLoad && newlyQueued) reveal(queueEl, { y: 4 });
          } else {
            queueEl.replaceChildren?.();
          }
        }

        const pending = filterApprovals(approvals, sessionId);
        const approvalsSig = JSON.stringify(pending);
        if (approvalsSig !== lastApprovalsSig) {
          lastApprovalsSig = approvalsSig;
          if (pending.length === 0) {
            approvalsEl.replaceChildren?.();
          } else {
            mount(
              approvalsEl,
              h(
                'div',
                { class: 'chat-modal-approvals-list' },
                ...pending.map((a) =>
                  renderApprovalCard(h, a, {
                    className: 'chat-modal-approval',
                    onQuestionAnswer: (ap, answers) => answerQuestion(ap, answers),
                    onAnswer: (ap, allow, always) => {
                      if (!panel) return void answer(ap, allow, always);
                      const card = [...approvalsEl.querySelectorAll('[data-approval-id]')]
                        .find((el) => el.dataset.approvalId === String(ap.id));
                      if (!card) return;
                      card.querySelector('.sc-confirm')?.remove();
                      const confirm = h('div', { class: 'sc-confirm' },
                        h('span', null, !allow ? 'Deny this request?' : always ? 'Allow for the rest of this session?' : 'Allow this request once?'),
                        h('button', { class: 'btn btn-small', onClick: () => confirm.remove() }, 'Cancel'),
                        h('button', { class: 'btn btn-small btn-primary', onClick: () => {
                          confirm.remove();
                          void answer(ap, allow, always);
                        } }, 'Confirm'));
                      card.appendChild(confirm);
                    },
                  }),
                ),
              ),
            );
          }
        }

        const nextError = error ? String(error) : '';
        if (nextError !== lastErrorSig) {
          lastErrorSig = nextError;
          errorEl.replaceChildren?.(...(nextError ? [doc.createTextNode(nextError)] : []));
        }

        renderPauseBar();

        const running = Boolean(session && isRunning(session.status));
        if (running !== lastRunning) {
          if (!initialLoad && running) reveal(activityEl, { y: 4, opacity: 0, delay: 40, duration: 160 });
          lastRunning = running;
          stopSlot.replaceChildren?.(...(running ? [stopBtn] : []));
        }
        const isSending = Boolean(sending);
        if (isSending !== lastSending) {
          lastSending = isSending;
          sendBtn.disabled = isSending;
          sendBtn.setAttribute('aria-busy', String(isSending));
          sendBtn.replaceChildren?.(doc.createTextNode(isSending ? 'Sending…' : 'Send'));
          if (isSending) sendBtn.setAttribute?.('disabled', '');
          else sendBtn.removeAttribute?.('disabled');
        }

        // Measure after activity, queue and approvals have taken their space. A new
        // status bar alone can move the last line out of view without adding a turn.
        if (!hasActiveSelectionIn(doc, transcriptEl)) {
          if ((initialLoad || transcriptChanged || prevHeight !== transcriptEl.clientHeight)
              && typeof transcriptEl.scrollHeight === 'number') {
            transcriptEl.scrollTop = initialLoad
              ? (panel?.memory.scroll ?? transcriptEl.scrollHeight)
              : atBottom ? transcriptEl.scrollHeight : prevScrollTop;
          }
          if (!initialLoad && atBottom) {
            // Animate the leading edge of a reply once. Subsequent partials replace
            // the children, and committing a live reply must not replay it.
            if (!hadStream && liveTurnsEl.childNodes.length) {
              reveal(liveTurnsEl, { y: 4 });
            }
            if (turns.length === previousCount + 1) {
              const user = turns.at(-1)?.role === 'user';
              if (user || !hadStream) reveal(renderedTurnNodes.at(-1), { y: user ? 8 : 4, opacity: .15 });
            }
          }
        }
        if (!loading && session) {
          if (panel && initialLoad) reveal(transcriptEl, { y: 6, duration: 220, delay: 25 });
          initialLoad = false;
        }
      });
    };

    const loadCompletions = async () => {
      if (completionSources || modal.isClosed()) return;
      try {
        const [skillsRes, linksRes, pluginsRes, projectsRes] = await Promise.all([
          fetchJson('/api/skills').catch(() => null),
          fetchJson('/api/links').catch(() => null),
          fetchJson('/api/plugins').catch(() => null),
          fetchJson('/api/projects').catch(() => null),
        ]);
        if (modal.isClosed()) return;
        sources = buildCompletionSources({
          skills: skillsRes?.skills ?? (Array.isArray(skillsRes) ? skillsRes : []),
          links: linksRes?.links ?? (Array.isArray(linksRes) ? linksRes : []),
          plugins: pluginsRes?.plugins ?? (Array.isArray(pluginsRes) ? pluginsRes : []),
          projects: projectsRes?.projects ?? (Array.isArray(projectsRes) ? projectsRes : []),
        });
        renderCompletions();
      } catch {
        // Completions are best-effort.
      }
    };

    const refresh = async ({ force = false } = {}) => {
      if (modal.isClosed()) return;
      if (refreshing) {
        if (force) refreshQueued = true;
        return;
      }
      refreshing = true;
      try {
        const detail = await fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}`);
        if (modal.isClosed()) return;
        const detailId = detail?.session?.id ?? detail?.id;
        if (detailId != null && String(detailId) !== String(sessionId)) {
          throw new Error(`Ignored response for session ${detailId}; expected ${sessionId}`);
        }
        let approvals = detail?.approvals;
        if (approvals === undefined) {
          const fetched = await fetchJson('/api/approvals').catch(() => null);
          if (modal.isClosed()) return;
          approvals = Array.isArray(fetched) ? fetched : (fetched?.approvals ?? []);
        }
        const usage = detail?.usage;
        const counts = [];
        if (usage?.totalTokens > 0) {
          counts.push('Last turn ' + usage.totalTokens.toLocaleString() + ' tokens');
          if (usage.inputTokens + usage.outputTokens === usage.totalTokens) {
            counts.push(usage.inputTokens.toLocaleString() + ' in', usage.outputTokens.toLocaleString() + ' out');
          }
          if (usage.cachedTokens > 0) counts.push(usage.cachedTokens.toLocaleString() + ' cached');
        }
        if (usage?.contextCapacity > 0 && Number.isFinite(usage.contextTokens)) {
          counts.push('Context ' + Math.round(100 * usage.contextTokens / usage.contextCapacity) + '%');
        }
        usageLine.hidden = !counts.length;
        usageLine.textContent = counts.join(' · ');
        const nextSession = detail?.session ?? (detail?.id ? detail : state.session);
        const nextActivity = detail?.activity ?? null;
        if (nextSession && isRunning(nextSession.status)) {
          toolSteps = nextToolSteps(toolSteps, nextActivity);
        } else {
          toolSteps = [];
        }
        state = {
          ...state,
          session: nextSession,
          turns: detail?.turns ?? detail?.messages ?? state.turns,
          activity: nextActivity,
          queue: Array.isArray(detail?.queue) ? detail.queue : state.queue,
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
        if (refreshQueued && !modal.isClosed()) {
          refreshQueued = false;
          void refresh();
        }
      }
    };

    const send = async () => {
      const draft = String(input.value ?? '');
      const text = draft.trim();
      if (!text || state.sending || modal.isClosed()) return;
      completionSel = 0;
      completionDismissedStart = -1;
      completionsEl.replaceChildren?.();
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
        if (panel && panel.memory.draft === draft) panel.memory.draft = '';
        if (modal.isClosed()) return;
        if (input.value === draft) {
          input.value = '';
          input.setAttribute?.('value', '');
        }
        state = { ...state, sending: false };
        renderView();
        if (!panel || panel.host.contains(doc.activeElement)) input.focus?.();
        await refresh({ force: true });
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
        await refresh({ force: true });
      } catch (err) {
        state = { ...state, error: err?.message ?? String(err) };
        renderView();
      }
    };

    const stopAgents = async () => {
      if (modal.isClosed()) return;
      try {
        if (typeof onStopAgents === 'function') {
          await onStopAgents(sessionId);
        } else {
          await fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}/agents/stop`, {
            method: 'POST',
            body: '{}',
          });
        }
        await refresh({ force: true });
      } catch (err) {
        state = { ...state, error: err?.message ?? String(err) };
        renderView();
      }
    };

    const stopWaiting = async () => {
      if (modal.isClosed()) return;
      try {
        await fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}/delegates/cancel`, { method: 'POST', body: '{}' });
        await refresh({ force: true });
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
        await refresh({ force: true });
      } catch (err) {
        state = { ...state, error: err?.message ?? String(err) };
        renderView();
      }
    };

    // AskUserQuestion replies carry answers only. Permissions go through `answer` above.
    const answerQuestion = async (approval, answers) => {
      if (modal.isClosed()) return;
      try {
        if (typeof onAnswerQuestion === 'function') {
          await onAnswerQuestion(approval, answers);
        } else {
          await fetchJson(`/api/approvals/${encodeURIComponent(approval.id)}`, {
            method: 'POST',
            body: JSON.stringify({ allow: true, answers }),
          });
        }
        await refresh({ force: true });
      } catch (err) {
        state = { ...state, error: err?.message ?? String(err) };
        renderView();
      }
    };

    const renderPauseBar = () => {
      if (modal.isClosed()) return;
      withDoc(doc, () => {
        const ctx = normalizePauseContext(currentPauseSource, sessionId);
        const pauseSig = ctx
          ? JSON.stringify({
              goalId: ctx.goalId,
              sessionId: ctx.sessionId,
              reason: ctx.reason,
              summary: ctx.summary,
              questions: ctx.questions.length,
              resuming: ctx.resuming,
              hasAnswer: ctx.hasAnswer,
              blocked: ctx.blocked,
            })
          : '';
        if (pauseSig === lastPauseSig) return;
        lastPauseSig = pauseSig;
        if (!ctx) {
          pauseBarEl.replaceChildren?.();
          return;
        }
        const n = ctx.questions.length;
        const tone = ctx.resuming ? 'is-resuming' : ctx.blocked ? 'is-blocked' : 'is-review';
        const label = ctx.resuming
          ? (ctx.hasAnswer ? 'Agent operating…' : 'Resuming loop…')
          : (n ? `Answer ${n} question${n === 1 ? '' : 's'}` : ctx.blocked ? 'Loop stopped' : 'Needs your review');
        const hint = ctx.resuming
          ? (ctx.hasAnswer ? 'processing your answer' : 'starting next step')
          : (n ? 'then resume' : ctx.blocked ? 'review & resume' : 'resume');
        const reason = [ctx.summary, ctx.reason].filter(Boolean).join('\n');
        const reviewBtn = h(
          'button',
          {
            type: 'button',
            class: ['study-resume', 'chat-modal-pause-review', tone],
            disabled: ctx.resuming,
            'aria-busy': ctx.resuming ? 'true' : null,
            title: reason || label,
            'aria-label': `${label}, ${hint}`,
            onClick: () => {
              if (ctx.resuming) return;
              const open = ctx.onReview ?? onReviewPause;
              open?.(ctx);
            },
          },
          h(
            'span',
            { class: 'study-resume-icon', 'aria-hidden': 'true' },
            ctx.resuming ? h('span', { class: 'study-resume-spinner' }) : svgIcon('play', 11),
          ),
          h(
            'span',
            { class: 'study-resume-text' },
            h('strong', null, label),
            h('small', null, hint),
          ),
        );
        mount(pauseBarEl, h('div', { class: 'chat-modal-pause-bar' }, reviewBtn));
      });
    };

    const setPauseContext = (nextPauseContext) => {
      currentPauseSource = nextPauseContext;
      renderPauseBar();
    };

    if (Number(pollMs) > 0) {
      pollTimer = setInterval(() => {
        void refresh();
      }, Number(pollMs));
      pollTimer.unref?.();
    }

    renderPauseBar();
    const ready = refresh();
    void loadCompletions();

    return {
      ...modal,
      ready,
      refresh,
      send,
      stop,
      stopAgents,
      stopWaiting,
      answer,
      setPauseContext,
      elements: {
        transcript: transcriptEl,
        activity: activityEl,
        agents: agentsEl,
        delegates: delegatesEl,
        delegatesStopBtn,
        activityLogs: activityLogsEl,
        activityToggleBtn,
        queue: queueEl,
        approvals: approvalsEl,
        pauseBar: pauseBarEl,
        error: errorEl,
        completions: completionsEl,
        input,
        sendBtn,
        stopBtn,
        replyRow,
        agentsStopBtn,
      },
    };
  });
}
