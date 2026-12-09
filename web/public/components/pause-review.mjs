/**
 * Loop pause review UI: structured pause questions with "Other" input + discuss box
 * (`renderPauseQuestions`), and full modal review (`openPauseReviewModal`) showing the
 * pause reason, the session's last reply as markdown, follow-up turns, and resume controls.
 *
 * Pure browser-safe ESM: no Node built-ins.
 */
import { h } from '../lib/h.mjs';
import { renderMarkdown } from '../lib/markdown.mjs';
import { openModal } from './modal.mjs';

let nextGroupSeq = 0;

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

function normalizeOption(opt) {
  if (typeof opt === 'string') {
    const val = opt.trim();
    return val ? { value: val, label: val, description: '' } : null;
  }
  if (opt && typeof opt === 'object') {
    const label = cleanStr(opt.label ?? opt.title ?? opt.value);
    const value = cleanStr(opt.value ?? opt.label ?? opt.title);
    if (!label && !value) return null;
    return {
      value: value || label,
      label: label || value,
      description: cleanStr(opt.description ?? opt.hint),
    };
  }
  return null;
}

function normalizeQuestion(q, idx) {
  if (typeof q === 'string') {
    const text = q.trim();
    return {
      key: text || `q${idx + 1}`,
      header: '',
      question: text,
      options: [],
      defaultValue: '',
    };
  }
  const obj = q && typeof q === 'object' ? q : {};
  const question = cleanStr(obj.question ?? obj.prompt ?? obj.title ?? obj.text);
  const header = cleanStr(obj.header ?? obj.label);
  const key = cleanStr(obj.id ?? obj.key) || question || header || `q${idx + 1}`;
  const options = (Array.isArray(obj.options) ? obj.options : []).map(normalizeOption).filter(Boolean);
  const defaultValue = cleanStr(obj.defaultValue ?? obj.default ?? obj.answer);
  return { key, header, question: question || header || `Question ${idx + 1}`, options, defaultValue };
}

function setRadioChecked(radio, checked) {
  if (!radio) return;
  radio.checked = Boolean(checked);
  if (typeof radio.setAttribute === 'function') {
    if (checked) radio.setAttribute('checked', '');
    else radio.removeAttribute?.('checked');
  }
}

/**
 * Renders structured pause questions (summary, radio group per question + "Other" input,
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
  const seq = ++nextGroupSeq;

  const summary = cleanStr(data.summary ?? data.questionsSummary);
  const questions = (Array.isArray(data.questions) ? data.questions : []).map(normalizeQuestion);

  const qControls = questions.map((q, idx) => {
    const groupName = `pause-q-${seq}-${idx}`;
    const state = { mode: null, optionValue: '', otherText: '' };
    const optionRadios = [];
    let otherRadio = null;
    let otherInput = null;

    const selectOption = (radio, value) => {
      state.mode = 'option';
      state.optionValue = value;
      for (const r of optionRadios) setRadioChecked(r, r === radio);
      setRadioChecked(otherRadio, false);
    };

    const selectOther = (focusInput = false) => {
      state.mode = 'other';
      for (const r of optionRadios) setRadioChecked(r, false);
      setRadioChecked(otherRadio, true);
      if (focusInput) otherInput?.focus?.();
    };

    const optionNodes = q.options.map((opt) => {
      const preselected = Boolean(q.defaultValue && q.defaultValue === opt.value);
      const radio = hFn('input', {
        type: 'radio',
        class: 'pause-question-radio',
        name: groupName,
        value: opt.value,
        checked: preselected,
        disabled: busy,
        onChange: () => selectOption(radio, opt.value),
      });
      setRadioChecked(radio, preselected);
      if (preselected) {
        state.mode = 'option';
        state.optionValue = opt.value;
      }
      optionRadios.push(radio);

      return hFn(
        'label',
        { class: 'pause-question-option' },
        radio,
        hFn(
          'span',
          { class: 'pause-question-option-body' },
          hFn('span', { class: 'pause-question-option-label' }, opt.label),
          opt.description ? hFn('span', { class: 'pause-question-option-desc' }, opt.description) : null,
        ),
      );
    });

    const hasCustomDefault = Boolean(q.defaultValue && !q.options.some((o) => o.value === q.defaultValue));
    otherRadio = hFn('input', {
      type: 'radio',
      class: 'pause-question-radio pause-question-other-radio',
      name: groupName,
      value: '__other__',
      checked: hasCustomDefault,
      disabled: busy,
      onChange: () => selectOther(true),
    });
    setRadioChecked(otherRadio, hasCustomDefault);

    otherInput = hFn('input', {
      type: 'text',
      class: 'pause-question-other-input',
      placeholder: 'Other answer…',
      value: hasCustomDefault ? q.defaultValue : '',
      disabled: busy,
      'aria-label': `Other answer for ${q.question}`,
      onFocus: () => {
        if (!otherRadio.checked && state.mode !== 'other') selectOther(false);
      },
      onInput: (ev) => {
        state.otherText = String(ev?.target?.value ?? otherInput.value ?? '');
        selectOther(false);
      },
    });
    if (hasCustomDefault) {
      state.mode = 'other';
      state.otherText = q.defaultValue;
      otherInput.value = q.defaultValue;
    }

    const otherRow = hFn(
      'div',
      { class: 'pause-question-other' },
      hFn(
        'label',
        { class: 'pause-question-option pause-question-other-label' },
        otherRadio,
        hFn('span', { class: 'pause-question-option-label' }, 'Other'),
      ),
      otherInput,
    );

    const readAnswer = () => {
      const checkedOpt = optionRadios.find((r) => Boolean(r.checked));
      if (checkedOpt) {
        return String(checkedOpt.value ?? checkedOpt.attributes?.value ?? '').trim();
      }
      if (otherRadio?.checked) {
        return String(otherInput?.value ?? state.otherText ?? '').trim();
      }
      if (state.mode === 'option' && state.optionValue) {
        return state.optionValue;
      }
      if (state.mode === 'other') {
        return String(otherInput?.value ?? state.otherText ?? '').trim();
      }
      const typedOther = String(otherInput?.value ?? '').trim();
      if (typedOther) return typedOther;
      return '';
    };

    const fieldset = hFn(
      'fieldset',
      { class: 'pause-question', role: 'radiogroup', 'aria-label': q.question },
      q.header && q.header !== q.question ? hFn('div', { class: 'pause-question-header' }, q.header) : null,
      hFn('legend', { class: 'pause-question-prompt' }, q.question),
      hFn('div', { class: 'pause-question-options' }, ...optionNodes, otherRow),
    );

    return { key: q.key, readAnswer, node: fieldset };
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

function buildSubtitle(pause) {
  const parts = [];
  if (cleanStr(pause?.goalTitle)) parts.push(cleanStr(pause.goalTitle));
  if (cleanStr(pause?.loopName)) parts.push(cleanStr(pause.loopName));
  if (cleanStr(pause?.stepTitle)) parts.push(cleanStr(pause.stepTitle));
  if (cleanStr(pause?.sessionTitle)) {
    parts.push(cleanStr(pause.sessionTitle));
  } else if (pause?.sessionId) {
    parts.push(`session ${String(pause.sessionId).slice(0, 13)}`);
  }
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
  );
}

/**
 * Opens the loop pause review modal showing the pause reason, the session's last reply as
 * markdown, `followUp` turns, interactive pause questions (`renderPauseQuestions`), and
 * resume controls (`instructions`, `markStepDone`, `onResume`).
 *
 * @param {object} [opts]
 * @param {object} [opts.pause]
 * @param {(payload: { answers: Record<string, string>, message: string, resumeAfter: boolean }) => any} [opts.onAnswer]
 * @param {(payload: { instructions: string, markStepDone: boolean }) => any} [opts.onResume]
 * @param {(sessionId: string) => any} [opts.onOpenSession]
 * @param {() => void} [opts.onClose]
 * @param {Node} [opts.container]
 * @param {Document} [opts.doc]
 */
export function openPauseReviewModal({
  pause = {},
  onAnswer = null,
  onResume = null,
  onOpenSession = null,
  onClose = null,
  container = null,
  doc = globalThis.document,
} = {}) {
  if (!doc) throw new Error('openPauseReviewModal requires a document');

  return withDoc(doc, () => {
    let currentPause = pause && typeof pause === 'object' ? pause : {};
    let state = { busy: false, error: null };

    const reasonEl = h('div', { class: 'pause-review-reason' });
    const replySection = h('section', { class: 'pause-review-section pause-review-reply' });
    const followUpSection = h('section', { class: 'pause-review-section pause-review-followup' });
    const questionsSection = h('section', { class: 'pause-review-section pause-review-questions' });

    const instructionsInput = h('textarea', {
      class: 'pause-resume-instructions',
      rows: 2,
      placeholder: 'Optional instructions for the coordinator when resuming…',
      'aria-label': 'Resume instructions',
    });

    const markDoneCheckbox = h('input', {
      type: 'checkbox',
      class: 'pause-resume-mark-done',
      checked: Boolean(currentPause.markStepDone),
    });
    markDoneCheckbox.checked = Boolean(currentPause.markStepDone);

    const resumeSection = h(
      'section',
      { class: 'pause-review-section pause-review-resume' },
      h('div', { class: 'pause-review-section-title' }, 'Resume loop'),
      h(
        'label',
        { class: 'pause-resume-field' },
        h('span', { class: 'pause-resume-label' }, 'Instructions (optional)'),
        instructionsInput,
      ),
      h(
        'label',
        { class: 'pause-resume-mark-done-label' },
        markDoneCheckbox,
        h('span', null, 'Mark current step done'),
      ),
    );

    const errorEl = h('div', { class: 'modal-error' });
    const bodyNode = h(
      'div',
      { class: 'pause-review-root' },
      reasonEl,
      replySection,
      followUpSection,
      questionsSection,
      resumeSection,
      errorEl,
    );

    const modal = openModal({
      category: currentPause.loopName ? 'LOOP PAUSE REVIEW' : 'PAUSE REVIEW',
      title: cleanStr(currentPause.title) || (currentPause.goalId != null ? `Pause review — Goal #${currentPause.goalId}` : 'Pause review'),
      subtitle: buildSubtitle(currentPause),
      body: bodyNode,
      actions: [],
      onClose,
      container,
      doc,
    });

    const handleAnswer = async ({ answers, message, resumeAfter }) => {
      if (state.busy || modal.isClosed()) return;
      state = { ...state, busy: true, error: null };
      renderDynamic();
      try {
        const res = await onAnswer?.({ answers, message, resumeAfter });
        if (modal.isClosed()) return;
        state = { ...state, busy: false, error: null };
        if (res?.close === true) {
          modal.close();
          return;
        }
        if (res?.pause && typeof res.pause === 'object') {
          currentPause = res.pause;
        } else if (Array.isArray(res?.followUp)) {
          currentPause = { ...currentPause, followUp: res.followUp };
        }
        renderDynamic();
      } catch (err) {
        if (modal.isClosed()) return;
        state = { ...state, busy: false, error: err?.message ?? String(err) };
        renderDynamic();
      }
    };

    const handleResume = async () => {
      if (state.busy || modal.isClosed()) return;
      const instructions = String(instructionsInput.value ?? '').trim();
      const markStepDone = Boolean(markDoneCheckbox.checked);
      state = { ...state, busy: true, error: null };
      renderDynamic();
      try {
        const res = await onResume?.({ instructions, markStepDone });
        if (modal.isClosed()) return;
        if (res?.close === false) {
          state = { ...state, busy: false, error: null };
          renderDynamic();
          return;
        }
        modal.close();
      } catch (err) {
        if (modal.isClosed()) return;
        state = { ...state, busy: false, error: err?.message ?? String(err) };
        renderDynamic();
      }
    };

    const renderDynamic = () => {
      if (modal.isClosed()) return;
      withDoc(doc, () => {
        modal.setCategory?.(currentPause.loopName ? 'LOOP PAUSE REVIEW' : 'PAUSE REVIEW');
        modal.setTitle?.(
          cleanStr(currentPause.title) ||
            (currentPause.goalId != null ? `Pause review — Goal #${currentPause.goalId}` : 'Pause review'),
        );
        modal.setSubtitle?.(buildSubtitle(currentPause));

        const reasonText = cleanStr(currentPause.reason ?? currentPause.pauseReason) || 'Loop paused';
        const openSessionBtn =
          typeof onOpenSession === 'function' && currentPause.sessionId
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small pause-review-open-session',
                  title: String(currentPause.sessionId),
                  disabled: state.busy,
                  onClick: () => onOpenSession(currentPause.sessionId),
                },
                'Open session',
              )
            : null;

        reasonEl.replaceChildren(
          h(
            'div',
            { class: 'pause-review-reason-text' },
            h('strong', null, 'Paused: '),
            reasonText,
          ),
          ...(openSessionBtn ? [openSessionBtn] : []),
        );

        const rawReply = String(currentPause.lastReply ?? currentPause.reply ?? currentPause.lastAssistantReply ?? '').trim();
        const replyHtml = rawReply ? renderMarkdown(rawReply) : '';
        if (replyHtml) {
          replySection.hidden = false;
          replySection.style.display = '';
          replySection.replaceChildren(
            h('div', { class: 'pause-review-section-title' }, 'Last session reply'),
            h('div', { class: 'pause-review-markdown md', html: replyHtml }),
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
            h('div', { class: 'pause-review-section-title' }, `Follow-up (${followUp.length})`),
            h('div', { class: 'pause-review-turns' }, followUp.map(renderTurn)),
          );
        } else {
          followUpSection.hidden = true;
          followUpSection.style.display = 'none';
          followUpSection.replaceChildren();
        }

        questionsSection.replaceChildren(
          renderPauseQuestions(h, currentPause, { onAnswer: handleAnswer }, { compact: false, busy: state.busy }),
        );

        instructionsInput.disabled = state.busy;
        markDoneCheckbox.disabled = state.busy;
        errorEl.replaceChildren(...(state.error ? [doc.createTextNode(state.error)] : []));

        modal.setActions?.([
          { label: 'Close', disabled: state.busy, onClick: () => modal.close() },
          {
            label: state.busy ? 'Resuming…' : 'Resume loop',
            variant: 'primary',
            disabled: state.busy,
            onClick: () => void handleResume(),
          },
        ]);
      });
    };

    const setPause = (nextPause) => {
      currentPause = nextPause && typeof nextPause === 'object' ? nextPause : {};
      renderDynamic();
    };

    renderDynamic();

    return {
      ...modal,
      setPause,
      getState: () => state,
      elements: {
        root: bodyNode,
        reason: reasonEl,
        reply: replySection,
        followUp: followUpSection,
        questions: questionsSection,
        resume: resumeSection,
        instructionsInput,
        markDoneCheckbox,
        error: errorEl,
      },
    };
  });
}
