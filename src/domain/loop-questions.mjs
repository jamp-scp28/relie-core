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

  const options = Array.isArray(raw.options)
    ? raw.options
        .map((opt) => {
          if (typeof opt === 'string') return opt.trim();
          if (opt && typeof opt === 'object') {
            const label = opt.label ?? opt.text ?? opt.value;
            return typeof label === 'string' ? label.trim() : '';
          }
          return '';
        })
        .filter(Boolean)
    : [];

  const allowOther = typeof raw.allowOther === 'boolean' ? raw.allowOther : true;
  const out = { id, text, options, allowOther };

  // Optional extras for richer UIs; only present when the agent sent them, so the plain shape is unchanged.
  const clean = (v) => (typeof v === 'string' ? v.trim() : '');
  const descriptions = Array.isArray(raw.options)
    ? raw.options
        .filter((opt) => (typeof opt === 'string' ? opt.trim() : opt && typeof opt === 'object' && clean(opt.label ?? opt.text ?? opt.value)))
        .map((opt) => (opt && typeof opt === 'object' ? clean(opt.description ?? opt.hint) : ''))
    : [];
  if (descriptions.some(Boolean)) out.optionDescriptions = descriptions;
  const flagged = Array.isArray(raw.options)
    ? raw.options.find((opt) => opt && typeof opt === 'object' && (opt.recommended === true || opt.suggested === true))
    : null;
  const recommended = clean(raw.recommended ?? raw.suggested) || (flagged ? clean(flagged.label ?? flagged.text ?? flagged.value) : '');
  if (recommended && options.includes(recommended)) out.recommended = recommended;
  const hint = clean(raw.hint);
  if (hint) out.hint = hint;

  return out;
}

/**
 * Parses the last `<loop-questions>...</loop-questions>` JSON block from `text`.
 * Tolerates markdown code fences inside the block; returns `null` when missing or invalid.
 * @param {string | null | undefined} text
 * @returns {{
 *   summary: string,
 *   questions: Array<{ id: string, text: string, options: string[], allowOther: boolean }>
 * } | null}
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
