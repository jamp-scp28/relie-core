/**
 * Loop pause review UI.
 * - `renderPauseQuestions`: compact radio questions + discuss box, used inline by the chat modal.
 * - `openPauseReviewModal`: the loop checkpoint modal. A calm context strip, every question visible
 *   at once (option cards or segmented controls, each with a custom answer), a live decision
 *   summary, and one primary "Resume loop" that sends the answers and resumes after the reply.
 *   Notes, send-only, resume-without-answering and the transcript sit behind disclosures.
 *
 * Pure browser-safe ESM: no Node built-ins.
 */
import { createQuestionState } from '../lib/question-state.mjs';
import { renderQuestionInput } from './question-input.mjs';
import { h } from '../lib/h.mjs';
import { renderMarkdown } from '../lib/markdown.mjs';
import { openModal } from './modal.mjs';
import { renderReviewArtifact } from './review-artifact.mjs';
import { summarizeReviewReply } from '../lib/review-stream.mjs';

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

function cleanStr(val) {
  return typeof val === 'string' ? val.trim() : '';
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

/**
 * Renders structured pause questions (summary, shared question controls with custom answers,
 * free-text discuss box, "Resume loop when this reply finishes" checkbox, and Send button).
 *
 * @param {Function} hFn hyperscript helper from `../lib/h.mjs`
 * @param {object} [pause]
 * @param {{ onAnswer?: (payload: { answers: Record<string, string>, message: string, resumeAfter: boolean }) => any, busy?: boolean }} [handlers]
 * @param {{ compact?: boolean, busy?: boolean }} [opts]
 */
export function renderPauseQuestions(hFn, pause = {}, handlers = {}, opts = {}) {
  const data = pause && typeof pause === 'object' ? pause : {};
  const cb = handlers && typeof handlers === 'object' ? handlers : {};
  const compact = Boolean(opts?.compact);
  const busy = Boolean(opts?.busy ?? cb.busy);

  const summary = cleanStr(data.summary ?? data.questionsSummary);
  const rawQuestions = Array.isArray(data.questions) ? data.questions : [];

  const states = rawQuestions.map((item, index) => createQuestionState(item, { index, preselect: 'legacy' }));
  const qControls = states.map((state, index) => {
    const control = renderQuestionInput(state, { index, disabled: busy, hFn });
    return { key: state.question.key, readAnswer: () => state.answer, node: control.node };
  });

  const discussInput = hFn('textarea', {
    class: 'pause-discuss-input',
    rows: compact ? 2 : 3,
    disabled: busy,
    placeholder: 'Add follow-up notes, context, or discuss before resuming…',
    'aria-label': 'Discuss or add context',
    onKeydown: (ev) => {
      if (ev?.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && !ev.isComposing) {
        ev.preventDefault?.();
        submit();
      }
    },
  });

  const defaultResumeAfter = Boolean(data.isCauseSession);
  const resumeCheckbox = hFn('input', {
    type: 'checkbox',
    class: 'pause-resume-after-checkbox',
    checked: defaultResumeAfter,
    disabled: busy,
  });
  resumeCheckbox.checked = defaultResumeAfter;

  const submit = () => {
    if (busy) return;
    const answers = {};
    for (const q of qControls) {
      const val = q.readAnswer();
      if (val) answers[q.key] = val;
    }
    const message = String(discussInput.value ?? '').trim();
    const resumeAfter = Boolean(resumeCheckbox.checked);
    cb.onAnswer?.({ answers, message, resumeAfter });
  };

  const sendBtn = hFn(
    'button',
    {
      type: 'button',
      class: ['btn', 'btn-primary', compact ? 'btn-small' : '', 'pause-questions-send'],
      disabled: busy,
      onClick: () => submit(),
    },
    busy ? 'Sending…' : 'Send',
  );

  return hFn(
    'div',
    { class: ['pause-questions', compact ? 'is-compact' : ''] },
    summary ? hFn('div', { class: 'pause-questions-summary' }, summary) : null,
    qControls.length ? hFn('div', { class: 'pause-questions-list' }, qControls.map((q) => q.node)) : null,
    hFn(
      'label',
      { class: 'pause-discuss-field' },
      compact ? null : hFn('span', { class: 'pause-discuss-label' }, 'Discuss / extra context (optional)'),
      discussInput,
    ),
    hFn(
      'div',
      { class: 'pause-questions-footer' },
      hFn(
        'label',
        { class: 'pause-resume-after' },
        resumeCheckbox,
        hFn('span', { class: 'pause-resume-after-label' }, 'Resume loop when this reply finishes'),
      ),
      sendBtn,
    ),
  );
}

const ICONS = {
  check: 'M8 12.5l2.5 2.5 5-5.5',
  pause: 'M10 9v6M14 9v6',
  edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z',
  open: 'M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
  play: 'M7 4v16l13-8Z',
  close: 'M18 6 6 18M6 6l12 12',
};

function icon(name, size = 14, circled = false) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: name === 'play' ? 'currentColor' : 'none',
      stroke: 'currentColor',
      strokeWidth: 2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      class: 'pause-review-icon',
    },
    circled ? h('circle', { cx: 12, cy: 12, r: 10 }) : null,
    h('path', { d: ICONS[name] ?? ICONS.check }),
  );
}

function buildSubtitle(pause) {
  const parts = [];
  if (cleanStr(pause?.goalTitle)) parts.push(cleanStr(pause.goalTitle));
  if (cleanStr(pause?.loopName)) parts.push(cleanStr(pause.loopName));
  if (pause?.sessionId) parts.push(String(pause.sessionId).slice(0, 13));
  else if (cleanStr(pause?.sessionTitle)) parts.push(cleanStr(pause.sessionTitle));
  return parts.join(' • ');
}

function renderTurn(turn) {
  const isUser = turn?.role === 'user';
  const roleLabel = isUser ? 'You' : cleanStr(turn?.roleLabel) || 'Assistant';
  const timeText = formatTurnTime(turn);
  const text = String(turn?.text ?? turn?.content ?? turn?.message ?? '');

  return h(
    'div',
    { class: ['pause-review-turn', isUser ? 'pause-review-turn--user' : 'pause-review-turn--agent'] },
    h(
      'div',
      { class: 'pause-review-turn-meta' },
      h('span', { class: 'pause-review-turn-role' }, roleLabel),
      timeText ? h('span', { class: 'pause-review-turn-time' }, timeText) : null,
    ),
    h('div', { class: 'pause-review-turn-body md', html: renderMarkdown(text) }),
    isUser && summarizeReviewReply(text) ? h('p', { class: 'chat-review-reply' }, summarizeReviewReply(text)) : null,
  );
}

/**
 * Opens the loop checkpoint ("pause review") modal.
 *
 * Primary "Resume loop": with questions and a pause session, sends the answers (+ optional note)
 * via `onAnswer({ answers, message, resumeAfter: true })` (the loop resumes once the session's
 * reply finishes) and closes; with nothing to answer, calls `onResume({ instructions, markStepDone })`.
 * "More options" keeps the secondary paths: send without resuming, and resume without answering.
 *
 * @param {object} [opts]
 * @param {object} [opts.pause] goal/loop/pause data: `questions`, `summary`, `reason`, `stepLabel`,
 *   `lastDoneStep`, `lastReply`, `followUp`, `sessionId`, `goalId`, `goalTitle`, `loopName`…
 * @param {(payload: { answers: Record<string, string>, message: string, resumeAfter: boolean }) => any} [opts.onAnswer]
 * @param {(payload: { instructions: string, markStepDone: boolean }) => any} [opts.onResume]
 * @param {(sessionId: string) => any} [opts.onOpenSession]
 * @param {(req: { artifact_id: string, rev: number, target_id: string }) => Promise<any>} [opts.loadDetail] lazy evidence for `pause.review`
 * @param {() => void} [opts.onClose]
 * @param {Node} [opts.container]
 * @param {Document} [opts.doc]
 */
export function openPauseReviewModal({
  pause = {},
  onAnswer = null,
  onResume = null,
  onOpenSession = null,
  loadDetail = null,
  onClose = null,
  container = null,
  doc = globalThis.document,
  openModal: openModalImpl = openModal,
} = {}) {
  if (!doc) throw new Error('openPauseReviewModal requires a document');

  return withDoc(doc, () => {
    let currentPause = pause && typeof pause === 'object' ? pause : {};
    let state = { busy: false, error: null };
    let questionSession;
    let questionNodes = [];
    let questions = [];
    let questionsSig = null;
    // undefined (not null) so the first render always applies hidden/shown, even with no review.
    let artifactSig;
    let artifactNotes = [];

    const reasonEl = h('div', { class: 'pause-review-reason' });
    const questionsSection = h('section', { class: 'pause-review-section pause-review-questions' });
    const artifactSection = h('section', { class: 'pause-review-section pause-review-artifact' });
    const replySection = h('section', { class: 'pause-review-section pause-review-reply' });
    const followUpSection = h('section', { class: 'pause-review-section pause-review-followup' });

    const discussInput = h('textarea', {
      class: 'pause-discuss-input pause-review-textarea',
      rows: 2,
      placeholder: 'Add a note for the session (sent with your answers)…',
      'aria-label': 'Note for the session',
      onInput: () => updateDecision(),
      onKeydown: (ev) => {
        if (ev?.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && !ev.isComposing) {
          ev.preventDefault?.();
          void handlePrimary();
        }
      },
    });
    const instructionsInput = h('textarea', {
      class: 'pause-resume-instructions pause-review-textarea',
      rows: 2,
      placeholder: 'Optional instructions for the coordinator when resuming…',
      'aria-label': 'Resume instructions',
      onInput: () => updateDecision(),
    });
    const markDoneCheckbox = h('input', {
      type: 'checkbox',
      class: 'pause-resume-mark-done',
      checked: Boolean(currentPause.markStepDone),
      onChange: () => updateDecision(),
    });
    markDoneCheckbox.checked = Boolean(currentPause.markStepDone);

    const noteField = h(
      'label',
      { class: 'pause-review-field pause-review-note' },
      h('span', { class: 'pause-review-field-label' }, 'Note for the session'),
      discussInput,
    );
    const sendOnlyBtn = h(
      'button',
      { type: 'button', class: 'btn btn-small pause-review-send-only', onClick: () => void handleAnswer(false) },
      'Send without resuming',
    );
    const skipBtn = h(
      'button',
      { type: 'button', class: 'btn btn-small pause-review-skip', onClick: () => void handleResume() },
      'Resume without answering',
    );
    const resumeFields = h(
      'div',
      { class: 'pause-review-resume-fields' },
      h(
        'label',
        { class: 'pause-review-field pause-resume-field' },
        h('span', { class: 'pause-review-field-label pause-resume-label' }, 'Instructions for the coordinator (optional)'),
        instructionsInput,
      ),
      h('label', { class: 'pause-resume-mark-done-label' }, markDoneCheckbox, h('span', null, 'Mark current step done')),
    );
    const resumeSection = h('section', { class: 'pause-review-section pause-review-resume' });
    const moreSection = h('details', { class: 'pause-review-more' });
    const errorEl = h('div', { class: 'modal-error' });

    const bodyNode = h(
      'div',
      { class: 'pause-review-root' },
      reasonEl,
      artifactSection,
      questionsSection,
      resumeSection,
      moreSection,
      replySection,
      followUpSection,
      errorEl,
    );

    const kickerEl = h('span', { class: 'pause-review-kicker' });
    const pillEl = h('span', { class: 'pause-review-pill' }, icon('pause', 12, true), h('span', null, 'Awaiting input'));
    const modal = openModalImpl({
      category: h('span', { class: 'pause-review-category' }, kickerEl, pillEl),
      title: '',
      subtitle: '',
      body: bodyNode,
      actions: [],
      onClose,
      container,
      doc,
    });
    modal.dialog.className = `${modal.dialog.className} pause-review-dialog`.trim();

    // Header: "Open session" sits beside the close button.
    const openSessionBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-small pause-review-open-session',
        onClick: () => currentPause.sessionId && onOpenSession?.(currentPause.sessionId),
      },
      icon('open', 13),
      h('span', null, 'Open session'),
    );
    const headerText = modal.header.childNodes?.[0];
    if (headerText) modal.header.replaceChildren(headerText, h('div', { class: 'pause-review-header-actions' }, openSessionBtn, modal.closeButton));
    modal.closeButton.replaceChildren(icon('close', 15));

    // Footer: live decision summary + Close / Resume loop.
    const decisionValue = h('code', { class: 'pause-review-decision-value' });
    const decisionEl = h(
      'div',
      { class: 'pause-review-decision' },
      h('span', { class: 'pause-review-decision-label' }, 'Decision'),
      decisionValue,
    );
    const closeBtn = h('button', { type: 'button', class: 'btn pause-review-close', onClick: () => modal.close() }, 'Close');
    const primaryLabel = h('span', null, 'Resume loop');
    const primaryBtn = h(
      'button',
      { type: 'button', class: 'btn btn-primary pause-review-primary', onClick: () => void handlePrimary() },
      icon('play', 12),
      primaryLabel,
    );
    const defaultsBtn = h(
      'button',
      { type: 'button', class: 'btn pause-review-accept-defaults', onClick: () => void handleAcceptDefaults() },
      'Accept defaults & resume',
    );
    modal.setActions([decisionEl, h('div', { class: 'pause-review-footer-buttons' }, closeBtn, defaultsBtn, primaryBtn)]);

    const answerable = () => questions.length > 0 && Boolean(currentPause.sessionId) && typeof onAnswer === 'function';
    // A question can be settled by "accept defaults" only if it is already answered or has a safe default.
    // Consent questions never take a default, so they must be answered explicitly first.
    const hasSafeDefault = ({ question: q }) => q.allowDefault &&
      (Array.isArray(q.defaultValue) ? q.defaultValue.length > 0 : Boolean(q.defaultValue) || q.options.some(o => o.suggested));
    const defaultsReady = () => answerable() && questions.every(q => q.answer != null || hasSafeDefault(q));

    const readAnswers = () => {
      return Object.fromEntries(questions.flatMap(({ question, answer }) => {
        return answer == null ? [] : [[question.key, answer]];
      }));
    };

    const setText = (el, value) => el.replaceChildren(doc.createTextNode(value));

    function updateDecision() {
      if (answerable()) {
        const vals = questions.map(q => q.answer).filter(value => value != null)
          .map(value => Array.isArray(value) ? value.join(', ') : value);
        const ready = vals.length > 0 || Boolean(cleanStr(discussInput.value));
        setText(decisionValue, vals.length ? vals.join(' • ') : 'Pick an answer to continue');
        decisionValue.className = vals.length ? 'pause-review-decision-value' : 'pause-review-decision-value is-empty';
        primaryBtn.disabled = state.busy || !ready || questions.some(q => q.question.requiresConsent && q.answer == null);
        sendOnlyBtn.disabled = state.busy || !ready;
        defaultsBtn.hidden = false;
        defaultsBtn.style.display = '';
        defaultsBtn.disabled = state.busy || !defaultsReady();
      } else {
        defaultsBtn.hidden = true;
        defaultsBtn.style.display = 'none';
        const instr = cleanStr(instructionsInput.value);
        setText(decisionValue, markDoneCheckbox.checked ? 'Mark step done • resume' : instr ? 'Resume with instructions' : 'Resume as is');
        decisionValue.className = 'pause-review-decision-value';
        primaryBtn.disabled = state.busy;
      }
      setText(primaryLabel, state.busy ? 'Resuming…' : 'Resume loop');
    }

    const renderQuestions = () => {
      questionNodes = [];
      if (!questions.length) {
        questionsSection.hidden = true;
        questionsSection.style.display = 'none';
        questionsSection.replaceChildren();
        return;
      }
      questionsSection.hidden = false;
      questionsSection.style.display = '';
      // Consecutive segmented questions pair up side by side; card questions take the full width.
      questionNodes = questions.map((q, index) => renderQuestionInput(q, { index, onChange: updateDecision }));
      const rows = [];
      for (let i = 0; i < questionNodes.length; i += 1) {
        if (questionNodes[i].segmented && questionNodes[i + 1]?.segmented) {
          rows.push(h('div', { class: 'pause-q-row is-pair' }, questionNodes[i].node, questionNodes[i + 1].node));
          i += 1;
        } else {
          rows.push(questionNodes[i].node);
        }
      }
      questionsSection.replaceChildren(...rows);
    };

    /** Rebuilds question controls only when the question set changes; selections carry over. */
    const syncQuestions = () => {
      const raw = Array.isArray(currentPause.questions) ? currentPause.questions : [];
      const sig = JSON.stringify([currentPause.sessionId, raw]);
      if (sig === questionsSig) return false;
      questionsSig = sig;
      const drafts = new Map(questions.map(q => [q.question.key, q.draft]));
      if (questionSession !== currentPause.sessionId) drafts.clear();
      questionSession = currentPause.sessionId;
      questions = raw.map((item, index) => createQuestionState(item, { index, draft: drafts, preselect: 'legacy' }));
      return true;
    };

    const run = async (fn) => {
      if (state.busy || modal.isClosed()) return;
      state = { ...state, busy: true, error: null };
      renderDynamic();
      try {
        await fn();
      } catch (err) {
        if (modal.isClosed()) return;
        state = { ...state, busy: false, error: err?.message ?? String(err) };
        renderDynamic();
      }
    };

    /** Sends the answers; `resumeAfter` resumes the loop once the session's reply finishes. */
    const handleAnswer = (resumeAfter) =>
      run(async () => {
        const res = await onAnswer?.({ answers: readAnswers(), message: cleanStr(discussInput.value), resumeAfter });
        if (modal.isClosed()) return;
        state = { ...state, busy: false, error: null };
        if (resumeAfter || res?.close === true) {
          modal.close();
          return;
        }
        discussInput.value = '';
        if (res?.pause && typeof res.pause === 'object') currentPause = res.pause;
        else if (Array.isArray(res?.followUp)) currentPause = { ...currentPause, followUp: res.followUp };
        renderDynamic();
      });

    const handleResume = () =>
      run(async () => {
        const res = await onResume?.({ instructions: cleanStr(instructionsInput.value), markStepDone: Boolean(markDoneCheckbox.checked) });
        if (modal.isClosed()) return;
        if (res?.close === false) {
          state = { ...state, busy: false, error: null };
          renderDynamic();
          return;
        }
        modal.close();
      });

    function handlePrimary() {
      if (primaryBtn.disabled) return;
      return answerable() ? handleAnswer(true) : handleResume();
    }

    /** Fill every untouched question with its safe default (never overwrites edits), then send and resume. */
    function handleAcceptDefaults() {
      if (defaultsBtn.disabled || !defaultsReady()) return;
      let changed = false;
      for (const q of questions) changed = q.applyDefault() || changed;
      if (changed) withDoc(doc, renderQuestions);
      updateDecision();
      if (questions.some(q => q.answer == null)) return;
      return handleAnswer(true);
    }

    function renderDynamic() {
      if (modal.isClosed()) return;
      withDoc(doc, () => {
        const isLoop = Boolean(cleanStr(currentPause.loopName));
        const step = cleanStr(currentPause.stepLabel);
        setText(kickerEl, [isLoop ? 'Loop checkpoint' : 'Pause review', step].filter(Boolean).join(' • '));
        modal.setTitle(
          cleanStr(currentPause.title) || (currentPause.goalId != null ? `Pause review — Goal #${currentPause.goalId}` : 'Pause review'),
        );
        modal.setSubtitle(buildSubtitle(currentPause));
        const canOpen = typeof onOpenSession === 'function' && Boolean(currentPause.sessionId);
        openSessionBtn.hidden = !canOpen;
        openSessionBtn.style.display = canOpen ? '' : 'none';
        openSessionBtn.disabled = state.busy;
        if (currentPause.sessionId) openSessionBtn.setAttribute('title', String(currentPause.sessionId));

        const changed = syncQuestions();

        // Calm context strip: what just finished, what is needed now, how many decisions.
        const reasonText = cleanStr(currentPause.reason ?? currentPause.pauseReason) || 'Loop paused';
        const summary = cleanStr(currentPause.summary ?? currentPause.questionsSummary);
        const lastDone = cleanStr(currentPause.lastDoneStep);
        const stripParts = [
          h('span', { class: lastDone ? 'pause-review-reason-icon is-done' : 'pause-review-reason-icon' }, icon(lastDone ? 'check' : 'pause', 16, true)),
          h(
            'div',
            { class: 'pause-review-reason-text' },
            h(
              'p',
              { class: 'pause-review-reason-lead' },
              // The agent's summary already explains the checkpoint; otherwise lead with the finished step.
              !summary && lastDone ? h('strong', null, lastDone) : null,
              !summary && lastDone ? ' completed. ' : null,
              summary || reasonText,
            ),
          ),
          questions.length
            ? h('span', { class: 'pause-review-reason-count' }, `${questions.length} decision${questions.length === 1 ? '' : 's'}`)
            : null,
        ];
        reasonEl.replaceChildren(...stripParts.filter(Boolean));
        // The raw pause reason stays one hover away when the summary leads.
        if (summary && reasonText !== summary) reasonEl.setAttribute('title', `Paused: ${reasonText}`);
        else reasonEl.removeAttribute?.('title');

        const review = currentPause.review ?? currentPause.artifact;
        const hasReview = review && typeof review === 'object' && Array.isArray(review.blocks) && review.id != null;
        const nextArtifactSig = hasReview ? JSON.stringify(review) : null;
        if (nextArtifactSig !== artifactSig) {
          artifactSig = nextArtifactSig;
          artifactNotes = hasReview ? review.notes ?? [] : [];
          artifactSection.hidden = !hasReview;
          artifactSection.style.display = hasReview ? '' : 'none';
          artifactSection.replaceChildren(...(hasReview ? [renderReviewArtifact(review, {
            loadDetail: (req) => (typeof loadDetail === 'function' ? loadDetail(req) : Promise.reject(new Error('Evidence unavailable'))),
            notes: artifactNotes,
            onNotesChange: (notes) => { artifactNotes = notes; },
          })] : []));
        }

        if (changed) renderQuestions();
        for (const control of questionNodes) control.setDisabled(state.busy);

        // Resume controls sit inline when there is nothing to answer; under More options otherwise.
        if (answerable()) {
          resumeSection.hidden = true;
          resumeSection.style.display = 'none';
          resumeSection.replaceChildren();
          moreSection.hidden = false;
          moreSection.style.display = '';
          if (!moreSection.childNodes?.length) {
            moreSection.replaceChildren(
              h('summary', { class: 'pause-review-more-summary' }, 'More options'),
              h(
                'div',
                { class: 'pause-review-more-body' },
                noteField,
                h('div', { class: 'pause-review-more-actions' }, sendOnlyBtn, h('span', { class: 'pause-review-more-hint' }, 'Reply now and keep the loop paused.')),
                h('div', { class: 'pause-review-divider' }),
                resumeFields,
                h('div', { class: 'pause-review-more-actions' }, skipBtn, h('span', { class: 'pause-review-more-hint' }, 'Resume right away without sending answers.')),
              ),
            );
          }
        } else {
          moreSection.hidden = true;
          moreSection.style.display = 'none';
          moreSection.replaceChildren();
          resumeSection.hidden = false;
          resumeSection.style.display = '';
          resumeSection.replaceChildren(resumeFields);
        }

        const rawReply = String(currentPause.lastReply ?? currentPause.reply ?? currentPause.lastAssistantReply ?? '').trim();
        const replyHtml = rawReply ? renderMarkdown(rawReply) : '';
        if (replyHtml) {
          replySection.hidden = false;
          replySection.style.display = '';
          replySection.replaceChildren(
            h(
              'details',
              { class: 'pause-review-disclosure' },
              h('summary', { class: 'pause-review-section-title' }, 'Last session reply'),
              h('div', { class: 'pause-review-markdown md', html: replyHtml }),
            ),
          );
        } else {
          replySection.hidden = true;
          replySection.style.display = 'none';
          replySection.replaceChildren();
        }

        const followUp = Array.isArray(currentPause.followUp) ? currentPause.followUp : [];
        if (followUp.length > 0) {
          followUpSection.hidden = false;
          followUpSection.style.display = '';
          followUpSection.replaceChildren(
            h(
              'details',
              { class: 'pause-review-disclosure', open: true },
              h('summary', { class: 'pause-review-section-title' }, `Follow-up (${followUp.length})`),
              h('div', { class: 'pause-review-turns' }, followUp.map(renderTurn)),
            ),
          );
        } else {
          followUpSection.hidden = true;
          followUpSection.style.display = 'none';
          followUpSection.replaceChildren();
        }

        discussInput.disabled = state.busy;
        instructionsInput.disabled = state.busy;
        markDoneCheckbox.disabled = state.busy;
        skipBtn.disabled = state.busy;
        closeBtn.disabled = state.busy;
        errorEl.replaceChildren(...(state.error ? [doc.createTextNode(state.error)] : []));
        updateDecision();
      });
    }

    const setPause = (nextPause) => {
      currentPause = nextPause && typeof nextPause === 'object' ? nextPause : {};
      renderDynamic();
    };

    renderDynamic();

    return {
      ...modal,
      setPause,
      getState: () => state,
      getAnswers: readAnswers,
      getArtifactNotes: () => artifactNotes,
      elements: {
        root: bodyNode,
        reason: reasonEl,
        artifact: artifactSection,
        reply: replySection,
        followUp: followUpSection,
        questions: questionsSection,
        resume: resumeSection,
        more: moreSection,
        discussInput,
        instructionsInput,
        markDoneCheckbox,
        decision: decisionValue,
        primary: primaryBtn,
        error: errorEl,
      },
    };
  });
}
