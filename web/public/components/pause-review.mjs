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
  );
}

/** A question as the modal renders it: server shape (`text`, string options) or richer objects. */
function modalQuestion(raw, idx) {
  const q = normalizeQuestion(raw, idx);
  const obj = raw && typeof raw === 'object' ? raw : {};
  const descs = Array.isArray(obj.optionDescriptions) ? obj.optionDescriptions : [];
  const options = q.options.map((o, i) => ({ ...o, description: o.description || cleanStr(descs[i]) }));
  const flagged = (Array.isArray(obj.options) ? obj.options : []).find((o) => o && typeof o === 'object' && (o.recommended === true || o.suggested === true));
  const recommended = cleanStr(obj.recommended ?? obj.suggested) || cleanStr(flagged?.label ?? flagged?.value ?? flagged?.title);
  return {
    ...q,
    options,
    recommended: options.some((o) => o.value === recommended) ? recommended : '',
    hint: cleanStr(obj.hint),
    allowOther: obj.allowOther !== false || options.length === 0,
  };
}

/** Short option sets with short labels read best as a segmented control; the rest as cards. */
function isSegmented(q) {
  return q.options.length > 0 && q.options.length <= 3 && q.options.every((o) => o.label.length <= 16 && !o.description);
}

/** Identifier-like labels (camelCase, snake_case, paths, booleans) render in mono. */
const looksLikeCode = (label) => /^[\w.\-:/@#]+$/.test(label) && /[a-z][A-Z]|[_.:/-]|^\d|^(true|false|null)$/.test(label);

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
  openModal: openModalImpl = openModal,
} = {}) {
  if (!doc) throw new Error('openPauseReviewModal requires a document');

  return withDoc(doc, () => {
    let currentPause = pause && typeof pause === 'object' ? pause : {};
    let state = { busy: false, error: null };
    /** key -> { mode: 'option' | 'other' | null, value, other }; survives re-renders. */
    const selections = new Map();
    const questionNodes = new Map();
    let questions = [];
    let questionsSig = null;

    const reasonEl = h('div', { class: 'pause-review-reason' });
    const questionsSection = h('section', { class: 'pause-review-section pause-review-questions' });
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
    modal.setActions([decisionEl, h('div', { class: 'pause-review-footer-buttons' }, closeBtn, primaryBtn)]);

    const answerable = () => questions.length > 0 && Boolean(currentPause.sessionId) && typeof onAnswer === 'function';

    const readAnswers = () => {
      const answers = {};
      for (const q of questions) {
        const sel = selections.get(q.key);
        if (!sel) continue;
        const val = sel.mode === 'other' ? cleanStr(sel.other) : sel.mode === 'option' ? sel.value : '';
        if (val) answers[q.key] = val;
      }
      return answers;
    };

    const setText = (el, value) => el.replaceChildren(doc.createTextNode(value));

    function updateDecision() {
      if (answerable()) {
        const answers = readAnswers();
        const vals = questions.map((q) => answers[q.key]).filter(Boolean);
        const ready = vals.length > 0 || Boolean(cleanStr(discussInput.value));
        setText(decisionValue, vals.length ? vals.join(' • ') : 'Pick an answer to continue');
        decisionValue.className = vals.length ? 'pause-review-decision-value' : 'pause-review-decision-value is-empty';
        primaryBtn.disabled = state.busy || !ready;
        sendOnlyBtn.disabled = state.busy || !ready;
      } else {
        const instr = cleanStr(instructionsInput.value);
        setText(decisionValue, markDoneCheckbox.checked ? 'Mark step done • resume' : instr ? 'Resume with instructions' : 'Resume as is');
        decisionValue.className = 'pause-review-decision-value';
        primaryBtn.disabled = state.busy;
      }
      setText(primaryLabel, state.busy ? 'Resuming…' : 'Resume loop');
    }

    function refreshQuestion(q) {
      const parts = questionNodes.get(q.key);
      if (!parts) return;
      const sel = selections.get(q.key) ?? {};
      for (const { btn, value } of parts.choices) {
        const on = sel.mode === 'option' && sel.value === value;
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
        btn.className = on ? `${parts.choiceClass} is-selected` : parts.choiceClass;
      }
      const otherOn = sel.mode === 'other';
      if (parts.otherBtn) {
        parts.otherBtn.setAttribute('aria-checked', otherOn ? 'true' : 'false');
        parts.otherBtn.className = `${parts.choiceClass} is-other${otherOn ? ' is-selected' : ''}`;
      }
      if (parts.otherWrap) {
        parts.otherWrap.className = otherOn ? `${parts.otherWrapClass} is-selected` : parts.otherWrapClass;
        if (parts.segmented) {
          parts.otherWrap.hidden = !otherOn;
          parts.otherWrap.style.display = otherOn ? '' : 'none';
        }
      }
    }

    const select = (q, patch) => {
      selections.set(q.key, { ...(selections.get(q.key) ?? { mode: null, value: '', other: '' }), ...patch });
      refreshQuestion(q);
      updateDecision();
    };

    const renderQuestion = (q, idx) => {
      const segmented = isSegmented(q);
      const choiceClass = segmented ? 'pause-seg-opt' : 'pause-card';
      const choices = [];

      const choiceNodes = q.options.map((opt) => {
        const code = looksLikeCode(opt.label) ? ' is-code' : '';
        const btn = h(
          'button',
          {
            type: 'button',
            role: 'radio',
            'aria-checked': 'false',
            class: choiceClass,
            'data-value': opt.value,
            onClick: () => select(q, { mode: 'option', value: opt.value }),
          },
          segmented
            ? h('span', { class: `pause-seg-label${code}` }, opt.label)
            : [
                h(
                  'span',
                  { class: 'pause-card-body' },
                  h('span', { class: `pause-card-label${code}` }, opt.label),
                  opt.description ? h('span', { class: 'pause-card-desc' }, opt.description) : null,
                ),
                q.recommended === opt.value ? h('span', { class: 'pause-card-badge' }, 'Suggested') : null,
              ],
        );
        choices.push({ btn, value: opt.value });
        return btn;
      });

      let otherBtn = null;
      let otherWrap = null;
      let otherWrapClass = '';
      if (q.allowOther) {
        const sel = selections.get(q.key) ?? {};
        const otherInput = h('input', {
          type: 'text',
          class: 'pause-question-other-input pause-review-other-input',
          placeholder: segmented ? 'Enter a custom answer…' : q.options.length ? 'Custom answer…' : 'Type your answer…',
          'aria-label': `Custom answer for ${q.question}`,
          onInput: (ev) => {
            const val = String(ev?.target?.value ?? otherInput.value ?? '');
            const cur = selections.get(q.key) ?? {};
            // Typing a custom answer selects it; clearing it keeps whatever was chosen.
            selections.set(q.key, { ...cur, other: val, mode: val.trim() ? 'other' : cur.mode });
            refreshQuestion(q);
            updateDecision();
          },
        });
        otherInput.value = sel.other ?? '';
        if (segmented) {
          otherBtn = h(
            'button',
            {
              type: 'button',
              role: 'radio',
              'aria-checked': 'false',
              class: `${choiceClass} is-other`,
              onClick: () => {
                select(q, { mode: 'other' });
                otherInput.focus?.();
              },
            },
            h('span', { class: 'pause-seg-label' }, 'Other'),
          );
          otherWrapClass = 'pause-seg-custom';
          otherWrap = h('div', { class: otherWrapClass }, otherInput);
        } else {
          otherWrapClass = 'pause-card pause-card-custom';
          otherWrap = h('label', { class: otherWrapClass }, icon('edit', 13), otherInput);
        }
        questionNodes.set(q.key, { choices, otherBtn, otherWrap, otherWrapClass, choiceClass, segmented, otherInput });
      } else {
        questionNodes.set(q.key, { choices, otherBtn, otherWrap, otherWrapClass, choiceClass, segmented, otherInput: null });
      }

      const head = h(
        'div',
        { class: 'pause-q-head' },
        h('span', { class: 'pause-q-title' }, `${idx + 1}. ${q.question}`),
        !segmented && q.hint ? h('span', { class: 'pause-q-hint is-mono' }, q.hint) : null,
      );
      const control = segmented
        ? h(
            'div',
            {
              class: 'pause-seg',
              role: 'radiogroup',
              'aria-label': q.question,
            },
            ...choiceNodes,
            otherBtn,
          )
        : h(
            'div',
            { class: q.options.length ? 'pause-cards' : 'pause-cards is-free', role: 'radiogroup', 'aria-label': q.question },
            ...choiceNodes,
            otherWrap,
          );
      const node = h(
        'fieldset',
        { class: `pause-question pause-q ${segmented ? 'is-segmented' : 'is-cards'}` },
        head,
        control,
        segmented ? otherWrap : null,
        segmented && q.hint ? h('span', { class: 'pause-q-hint' }, q.hint) : null,
      );
      refreshQuestion(q);
      return { node, segmented };
    };

    const renderQuestions = () => {
      questionNodes.clear();
      if (!questions.length) {
        questionsSection.hidden = true;
        questionsSection.style.display = 'none';
        questionsSection.replaceChildren();
        return;
      }
      questionsSection.hidden = false;
      questionsSection.style.display = '';
      // Consecutive segmented questions pair up side by side; card questions take the full width.
      const rendered = questions.map((q, i) => renderQuestion(q, i));
      const rows = [];
      for (let i = 0; i < rendered.length; i += 1) {
        if (rendered[i].segmented && rendered[i + 1]?.segmented) {
          rows.push(h('div', { class: 'pause-q-row is-pair' }, rendered[i].node, rendered[i + 1].node));
          i += 1;
        } else {
          rows.push(rendered[i].node);
        }
      }
      questionsSection.replaceChildren(...rows);
    };

    /** Rebuilds question controls only when the question set changes; selections carry over. */
    const syncQuestions = () => {
      const next = (Array.isArray(currentPause.questions) ? currentPause.questions : []).map(modalQuestion);
      const sig = JSON.stringify(next.map((q) => [q.key, q.question, q.options.map((o) => o.value), q.recommended, q.allowOther]));
      if (sig === questionsSig) return false;
      questionsSig = sig;
      questions = next;
      for (const q of questions) {
        if (selections.has(q.key)) continue;
        const preset = q.defaultValue || q.recommended;
        if (preset && q.options.some((o) => o.value === preset)) selections.set(q.key, { mode: 'option', value: preset, other: '' });
        else if (preset) selections.set(q.key, { mode: 'other', value: '', other: preset });
      }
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
      return answerable() ? handleAnswer(true) : handleResume();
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

        if (changed) renderQuestions();
        for (const parts of questionNodes.values()) {
          for (const { btn } of parts.choices) btn.disabled = state.busy;
          if (parts.otherBtn) parts.otherBtn.disabled = state.busy;
          if (parts.otherInput) parts.otherInput.disabled = state.busy;
        }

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
      elements: {
        root: bodyNode,
        reason: reasonEl,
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
