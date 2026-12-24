const clean = (value) => typeof value === 'string' ? value.trim() : '';
const list = (value) => Array.isArray(value) ? value : [value];

function normalizeOption(raw, description) {
  const opt = typeof raw === 'string' ? { label: raw } : raw;
  const label = clean(opt?.label ?? opt?.title ?? opt?.text) || clean(opt?.value);
  if (!label) return null;
  return {
    label,
    value: clean(opt.value ?? opt.id) || label,
    description: clean(opt.description ?? opt.hint) || clean(description),
    impact: clean(opt.impact),
    suggested: opt.recommended === true || opt.suggested === true,
  };
}

/** Accept the loop parser's parallel descriptions as well as rich choice objects. */
export function normalizeQuestion(raw, index = 0) {
  const obj = typeof raw === 'string' ? { text: raw } : raw ?? {};
  const header = clean(obj.header ?? obj.label);
  const question = clean(obj.question ?? obj.prompt ?? obj.title ?? obj.text) || header || `Question ${index + 1}`;
  const key = clean(obj.id ?? obj.key) || (Number.isFinite(obj.id) ? String(obj.id) : question);
  const kind = clean(obj.type ?? obj.kind).toLowerCase().replace(/[-_ ]/g, '');
  let options = (Array.isArray(obj.options) ? obj.options : [])
    .map((opt, i) => normalizeOption(opt, obj.optionDescriptions?.[i])).filter(Boolean);
  const confirm = kind === 'confirm' || kind === 'confirmation';
  if (confirm && !options.length) options = [normalizeOption('Yes'), normalizeOption('No')];
  const type = confirm ? 'confirm'
    : kind === 'text' || kind === 'shorttext' || !options.length ? 'text'
    : ['multi', 'multiple', 'multiselect', 'multiplechoice', 'multichoice'].includes(kind) ? 'multi' : 'single';
  if (type === 'text') options = [];
  const requiresConsent = confirm || obj.requiresConsent === true || obj.consent === true
    || obj.requiresExplicitAnswer === true || obj.requiresConfirmation === true || obj.sensitive === true;
  const recommendation = obj.recommended ?? obj.suggested;
  if (recommendation != null) {
    const values = list(recommendation).map((v) => confirm && typeof v === 'boolean' ? options[v ? 0 : 1]?.value : clean(v));
    for (const opt of options) opt.suggested = values.includes(opt.value);
  }
  const preset = obj.defaultValue ?? obj.default ?? obj.answer ?? (type === 'text' ? recommendation : undefined);
  return {
    key, question, header, type, options, requiresConsent,
    description: clean(obj.description), hint: clean(obj.hint), impact: clean(obj.impact),
    placeholder: clean(obj.placeholder),
    allowOther: !confirm && type !== 'text' && obj.allowOther !== false,
    defaultValue: requiresConsent ? '' : Array.isArray(preset) ? preset.map(clean).filter(Boolean) : clean(preset),
    legacy: !kind,
    allowDefault: !requiresConsent && obj.allowDefault !== false && obj.safeDefault !== false,
  };
}

/**
 * One independent draft per prompt. Keep the state across renders or pass its JSON-safe
 * draft back when rebuilding (or a Map keyed by question key). A null answer is
 * incomplete. Use preselect: 'legacy' for loop prompts without an explicit type.
 * Call applyDefault() for an explicit bulk action. It never overwrites edits.
 */
export function createQuestionState(raw, { index = 0, draft, preselect = false } = {}) {
  const q = normalizeQuestion(raw, index);
  const multi = q.type === 'multi';
  const valid = (value) => q.options.some((opt) => opt.value === value);
  // Never carry consent across a change to the terms shown to the user.
  const identity = JSON.stringify(q.requiresConsent ? q : [
    q.key, q.question, q.type, q.allowOther, q.impact, q.allowDefault, q.options.map(o => [o.value, o.label, o.impact]),
  ]);
  const candidate = draft instanceof Map ? draft.get(q.key) : draft;
  const saved = candidate?.identity === identity ? candidate : null;
  let selected = new Set(Array.isArray(saved?.selected) ? saved.selected.filter(valid) : []);
  let text = typeof saved?.text === 'string' ? saved.text : '';
  let other = q.allowOther && Boolean(saved?.other);
  let edited = Boolean(saved?.edited);

  function applyDefault() {
    if (edited || !q.allowDefault || selected.size || other || text) return false;
    const defaults = q.defaultValue || q.options.filter(o => o.suggested).map(o => o.value);
    if (q.type === 'text' || (q.legacy && q.allowOther && typeof defaults === 'string' && !valid(defaults))) {
      if (!clean(defaults)) return false;
      text = defaults;
      other = q.allowOther;
      return true;
    }
    const values = list(defaults);
    if (!values.length || (!multi && values.length !== 1) || !values.every(valid)) return false;
    selected = new Set(values);
    return true;
  }

  if (!saved && (preselect === true || (preselect === 'legacy' && q.legacy))) applyDefault();
  return {
    question: q,
    applyDefault,
    get draft() { return { identity, selected: [...selected], text, other, edited }; },
    get answer() {
      if (q.type === 'text') return text.trim() || null;
      if (!multi && other && !text.trim()) return null;
      const values = [...selected];
      if (other && text.trim()) values.push(text.trim());
      if (!values.length) return null;
      return multi ? [...new Set(values)] : values[0];
    },
    choose(value) {
      if (!valid(value)) return;
      edited = true;
      if (!multi) {
        other = false;
        selected.clear();
      }
      if (selected.has(value)) selected.delete(value);
      else selected.add(value);
    },
    chooseOther() {
      if (!q.allowOther) return;
      edited = true;
      other = !multi || !other;
      if (!multi) selected.clear();
    },
    setText(value) {
      if (!q.allowOther && q.type !== 'text') return;
      edited = true;
      text = value;
      if (q.allowOther) {
        other = true;
        if (!multi) selected.clear();
      }
    },
  };
}
