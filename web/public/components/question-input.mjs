import { h } from '../lib/h.mjs';

const looksLikeCode = (label) => /^[\w.\-:/@#]+$/.test(label) && /[a-z][A-Z]|[_.:/-]|^\d|^(true|false|null)$/.test(label);

/** Render a createQuestionState instance. Refresh after applying defaults externally. */
export function renderQuestionInput(state, { index, onChange, disabled = false, hFn = h } = {}) {
  const q = state.question;
  const multi = q.type === 'multi';
  const segmented = !multi && q.options.length > 0 && q.options.length <= 3
    && q.options.every(o => o.label.length <= 16 && !o.description && !o.impact);
  const choiceClass = segmented ? 'pause-seg-opt' : 'pause-card';
  const choices = [];
  let input, custom;

  function change() {
    refresh();
    onChange?.(state.answer, state.draft);
  }

  function choice(opt, i) {
    const isOther = !opt;
    const label = opt?.label ?? 'Other';
    const code = looksLikeCode(label) ? ' is-code' : '';
    const activate = () => {
      if (disabled) return;
      if (isOther) state.chooseOther();
      else state.choose(opt.value);
      change();
      if (isOther && state.draft.other) input.focus();
    };
    const btn = hFn('button', {
      type: 'button', role: multi ? 'checkbox' : 'radio', 'data-value': opt?.value,
      onClick: activate,
      onKeydown: (ev) => {
        if (disabled || ev.isComposing || ev.altKey || ev.ctrlKey || ev.metaKey) return;
        const n = choices.length;
        const previous = (i + n - 1) % n;
        const forward = (i + 1) % n;
        const next = {
          ArrowLeft: previous, ArrowUp: previous, ArrowRight: forward, ArrowDown: forward, Home: 0, End: n - 1,
        }[ev.key];
        if (ev.key === ' ' || ev.key === 'Enter') {
          ev.preventDefault();
          if (!ev.repeat) activate();
        } else if (Number.isInteger(next)) {
          ev.preventDefault();
          const target = choices[next];
          target.btn.focus();
          // Exploring confirmations must never grant consent.
          if (!multi && !q.requiresConsent) {
            if (target.opt) state.choose(target.opt.value);
            else state.chooseOther();
            change();
          }
        }
      },
    },
    segmented ? hFn('span', { class: `pause-seg-label${code}` }, label)
      : hFn('span', { class: 'pause-card-body' },
        hFn('span', { class: `pause-card-label${code}` }, label),
        opt?.description && hFn('span', { class: 'pause-card-desc' }, opt.description),
        opt?.impact && hFn('span', { class: 'question-impact' }, 'Impact: ', opt.impact)),
    opt?.suggested && hFn('span', { class: 'pause-card-badge' }, 'Suggested'));
    choices.push({ btn, opt });
    return btn;
  }

  const buttons = q.options.map(choice);
  if (q.allowOther && (segmented || multi)) buttons.push(choice(null, buttons.length));
  const reveal = segmented || multi;
  if (q.allowOther || q.type === 'text') {
    input = hFn('input', {
      type: 'text', class: 'pause-question-other-input pause-review-other-input',
      placeholder: q.placeholder || (q.allowOther ? 'Custom answer…' : 'Type your answer…'),
      'aria-label': q.allowOther ? `Custom answer for ${q.question}` : q.question,
      onInput: () => {
        if (disabled) return;
        state.setText(input.value);
        change();
      },
    });
    custom = hFn('label', { class: reveal ? 'pause-seg-custom' : 'pause-card pause-card-custom' },
      !reveal && q.allowOther ? 'Other' : null, input);
  }

  const node = hFn('fieldset', { class: `question-input pause-question pause-q ${segmented ? 'is-segmented' : 'is-cards'}` },
    hFn('legend', { class: 'pause-q-title' }, index == null ? q.question : `${index + 1}. ${q.question}`),
    q.description && hFn('div', { class: 'question-description' }, q.description),
    q.impact && hFn('div', { class: 'question-impact' }, 'Impact: ', q.impact),
    buttons.length ? hFn('div', {
      class: segmented ? 'pause-seg' : 'pause-cards', role: multi ? 'group' : 'radiogroup', 'aria-label': q.question,
    }, buttons) : null,
    custom,
    q.hint && hFn('span', { class: 'pause-q-hint' }, q.hint));

  function refresh() {
    const { selected, other, text } = state.draft;
    const active = choices.find(({ opt }) => opt ? selected.includes(opt.value) : other) ?? choices[0];
    for (const { btn, opt } of choices) {
      const checked = opt ? selected.includes(opt.value) : other;
      btn.setAttribute('aria-checked', String(checked));
      btn.className = choiceClass + (opt ? '' : ' is-other') + (checked ? ' is-selected' : '');
      if (!multi) btn.tabIndex = btn === active.btn ? 0 : -1;
      btn.disabled = disabled;
    }
    if (input) {
      if (input.value !== text) input.value = text;
      input.disabled = disabled;
      custom.hidden = reveal && !other;
      custom.style.display = custom.hidden ? 'none' : '';
      custom.className = reveal ? 'pause-seg-custom' : 'pause-card pause-card-custom' + (other ? ' is-selected' : '');
    }
  }
  refresh();
  return { node, segmented, refresh, setDisabled(value) { disabled = value; refresh(); } };
}
