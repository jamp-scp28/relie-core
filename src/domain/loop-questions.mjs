/**
 * Pure parser for `<loop-questions>` blocks emitted by loop coordinators/sessions
 * and formatter for human question replies sent back into the loop.
 */

const QUESTIONS_BLOCK_RE = /<loop-questions\b[^>]*>([\s\S]*?)<\/loop-questions>/gi;

function stripCodeFences(raw) {
  const trimmed = raw.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

export const QUESTION_KINDS = ['single_choice', 'multi_choice', 'confirm', 'short_text'];

/** Validate a literal answer or default against normalized options. */
export function validQuestionValue({ kind, options }, value) {
  switch (kind) {
    case 'single_choice': return options.includes(value);
    case 'multi_choice':
      return Array.isArray(value) && value.length > 0 && value.length <= options.length &&
        new Set(value).size === value.length && value.every(item => options.includes(item));
    case 'confirm': return typeof value === 'boolean';
    case 'short_text': return typeof value === 'string' && !!value.trim() && value.length <= 500;
    default: return false;
  }
}

function normalizeQuestion(raw, idx) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (!text) return null;

  const id =
    typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : typeof raw.id === 'number' && Number.isFinite(raw.id)
        ? String(raw.id)
        : `q${idx + 1}`;

  const clean = (v) => (typeof v === 'string' ? v.trim() : '');
  const options = [];
  const descriptions = [];
  const flagged = [];
  for (const opt of Array.isArray(raw.options) ? raw.options : []) {
    const label = clean(typeof opt === 'string' ? opt : opt?.label ?? opt?.text ?? opt?.value);
    if (!label) continue;
    options.push(label);
    descriptions.push(clean(opt.description ?? opt.hint));
    if (opt.recommended === true || opt.suggested === true) flagged.push(label);
  }

  const allowOther = typeof raw.allowOther === 'boolean' ? raw.allowOther : true;
  const out = { id, text, options, allowOther };
  if (descriptions.some(Boolean)) out.optionDescriptions = descriptions;
  // Keep the legacy shape and only infer a type for validating optional extras.
  if (QUESTION_KINDS.includes(raw.kind)) out.kind = raw.kind;
  const kind = out.kind ?? 'single_choice';
  let suggestion = raw.recommended ?? raw.suggested;
  if (kind === 'single_choice') suggestion = clean(suggestion) || flagged[0];
  if (kind === 'multi_choice') suggestion ??= flagged;
  if (validQuestionValue({ kind, options }, suggestion)) out.recommended = suggestion;
  if (validQuestionValue({ kind, options }, raw.default)) out.default = raw.default;
  for (const key of ['impact', 'target_id']) {
    if (clean(raw[key])) out[key] = clean(raw[key]);
  }
  if (typeof raw.requires_consent === 'boolean') out.requires_consent = raw.requires_consent;
  const hint = clean(raw.hint);
  if (hint) out.hint = hint;

  return out;
}

/**
 * Parses the last `<loop-questions>...</loop-questions>` JSON block from `text`.
 * Tolerates markdown code fences inside the block; returns `null` when missing or invalid.
 * @param {string | null | undefined} text
 * @returns {{summary: string, questions: NonNullable<ReturnType<typeof normalizeQuestion>>[]} | null}
 */
export function parseLoopQuestions(text) {
  if (typeof text !== 'string' || !text.trim()) return null;

  const matches = [...text.matchAll(QUESTIONS_BLOCK_RE)];
  if (matches.length === 0) return null;

  const rawInner = matches[matches.length - 1][1];
  const cleaned = stripCodeFences(rawInner);
  if (!cleaned) return null;

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  if (!Array.isArray(parsed.questions)) {
    return null;
  }

  const questions = parsed.questions
    .map((item, idx) => normalizeQuestion(item, idx))
    .filter(Boolean);
  if (questions.length === 0) {
    return null;
  }

  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
  return { summary, questions };
}

function resolveRawAnswer(question, idx, answers) {
  if (Array.isArray(answers)) {
    return answers[idx];
  }
  if (answers && typeof answers === 'object') {
    const key = question?.id != null ? String(question.id) : null;
    if (key && Object.hasOwn(answers, key)) {
      return answers[key];
    }
    const idxKey = String(idx);
    if (Object.hasOwn(answers, idxKey)) {
      return answers[idxKey];
    }
  }
  return undefined;
}

function extractAnswerText(raw, question) {
  if (raw == null) return '';
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
      .filter(Boolean)
      .join(', ');
  }
  if (typeof raw === 'object') {
    const choiceRaw = raw.choice ?? raw.selected ?? raw.option ?? raw.value;
    const otherRaw = raw.other ?? raw.custom ?? raw.text;
    const choice = typeof choiceRaw === 'string' ? choiceRaw.trim() : '';
    const other = typeof otherRaw === 'string' ? otherRaw.trim() : '';
    const hasLiteralOtherOption =
      Array.isArray(question?.options) &&
      question.options.some((opt) => String(opt).trim().toLowerCase() === 'other');
    const choseOther =
      Boolean(raw.isOther || raw.useOther) ||
      choice === '__other__' ||
      (choice.toLowerCase() === 'other' && !hasLiteralOtherOption);

    if (choseOther) {
      return other || choice;
    }
    if (choice && other) {
      return `${choice} (${other})`;
    }
    return choice || other;
  }
  return '';
}

/**
 * Formats structured question answers and an optional free-text message into a plain reply string.
 * @param {Array<{ id?: string, text?: string, options?: string[], allowOther?: boolean }> | { questions?: Array<unknown> } | null | undefined} questions
 * @param {Record<string, unknown> | Array<unknown> | null | undefined} answers
 * @param {string | null | undefined} [message]
 * @returns {string}
 */
export function formatQuestionAnswers(questions, answers, message = '') {
  const list = Array.isArray(questions)
    ? questions
    : Array.isArray(questions?.questions)
      ? questions.questions
      : [];

  const lines = [];
  list.forEach((question, idx) => {
    const rawAnswer = resolveRawAnswer(question, idx, answers);
    const answerText = extractAnswerText(rawAnswer, question);
    if (!answerText) return;
    const qText = typeof question?.text === 'string' ? question.text.trim() : '';
    const prefix = qText ? `Q${idx + 1} ${qText}` : `Q${idx + 1}`;
    lines.push(`${prefix}: ${answerText}`);
  });

  const extra = typeof message === 'string' ? message.trim() : '';
  if (lines.length > 0 && extra) {
    return `${lines.join('\n')}\n\n${extra}`;
  }
  if (lines.length > 0) {
    return lines.join('\n');
  }
  return extra;
}
