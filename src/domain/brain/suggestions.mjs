/**
 * Pure suggestion outcome classifier and follow-rate calculator
 * (`src/domain/brain/suggestions.mjs`).
 *
 * Classifies:
 *  - Review card submissions (`classifyCardSubmission`) against recommended answers
 *  - Free-chat messages bypassing an unanswered review card (`classifySuggestionResponse`)
 *    into: `answered_in_chat` | `redirect` | `changed_mind` | `unclear`
 *  - Follow-rate metrics (`computeFollowRate`) honoring manual relabel overrides
 *
 * Zero I/O, zero dependencies; reuses `tokenizeText` and `extractUserIntent` from `./nlp.mjs`.
 */
import { detectCorrectionSignal, extractUserIntent, tokenizeText } from './nlp.mjs';

export const CARD_SUBMISSION_OUTCOMES = Object.freeze(['accepted', 'other_choice']);
export const CHAT_RESPONSE_OUTCOMES = Object.freeze([
  'answered_in_chat',
  'redirect',
  'changed_mind',
  'unclear',
]);
export const SUGGESTION_OUTCOMES = Object.freeze([
  ...CARD_SUBMISSION_OUTCOMES,
  ...CHAT_RESPONSE_OUTCOMES,
]);

export const POSITIVE_OUTCOMES = Object.freeze(new Set(['accepted', 'answered_in_chat']));
export const NEUTRAL_OUTCOMES = Object.freeze(new Set(['changed_mind', 'unclear']));
const VALID_OUTCOMES = new Set(SUGGESTION_OUTCOMES);

const IMAGE_ATTACHMENT_RE = /\[image:\s*[^\]]+\]/gi;

const OPTION_FILLER_LEMMAS = new Set([
  'option', 'choice', 'step', 'one', 'way', 'first', 'second', 'third', 'use', 'let', 'lets', 'go',
  'do', 'now', 'then', 'only', 'also', 'well', 'thing', 'stuff',
]);

const CHANGED_MIND_ABANDON_PATTERNS = [
  {
    re: /\b(?:never\s*mind|nvm|changed?\s+(?:my|our)\s+mind|forget\s+(?:it|about\s+(?:it|that|this)|that|this)|drop\s+(?:it|this|that)|scrap\s+(?:it|this|that)|hold\s+off|park\s+(?:it|this|that)|leave\s+(?:it|this|that)\s+(?:as\s+is|alone|for\s*now)|let'?s\s+move\s+on|move\s+on\s+from\s+(?:this|that)|on\s+second\s+thought)\b/i,
    reason: 'abandoned_topic',
  },
  {
    re: /\b(?:no\s+need(?:\s+(?:for\s*now|anymore|to\s+do\s+that|to\s+build\s+that))?|not\s+(?:needed|worth\s+it)(?:\s+(?:for\s*now|anymore|right\s+now))?|don'?t\s+(?:need|bother|worry)(?:\s+(?:about\s+(?:it|that|this)|for\s*now|anymore))?)\b/i,
    reason: 'no_longer_needed',
  },
  {
    re: /\b(?:olv[ií]dalo|olvid[aá]lo|cambi[eé]\s+de\s+opini[oó]n|d[eé]jalo\s+as[ií]|dej[eé]moslo\s+as[ií]|dejarlo\s+as[ií]|no\s+hace\s+falta(?:\s+por\s+ahora)?|dejemos\s+(?:eso|esto)\s+(?:para\s+despu[eé]s|por\s+ahora|as[ií]))\b/i,
    reason: 'abandoned_topic_es',
  },
];

const CHANGED_MIND_KEEP_EXISTING_PATTERNS = [
  {
    re: /\b(?:keep\s+(?:improving\s+|working\s+on\s+|building\s+|refining\s+)?what\s+we\s+(?:already\s+)?have|stick\s+with\s+what\s+we\s+(?:already\s+)?have|stay\s+with\s+what\s+we\s+(?:already\s+)?have|keep\s+what\s+we\s+(?:already\s+)?have|keep\s+it\s+(?:as\s+is|the\s+way\s+it\s+is)|as\s+is\s+is\s+fine)\b/i,
    reason: 'keep_existing',
  },
  {
    re: /\b(?:sigamos\s+(?:mejorando\s+)?lo\s+que\s+(?:ya\s+)?tenemos|sigamos\s+con\s+lo\s+que\s+(?:ya\s+)?tenemos|mantengamos\s+lo\s+que\s+(?:ya\s+)?tenemos|seguir\s+mejorando\s+lo\s+que\s+(?:ya\s+)?tenemos)\b/i,
    reason: 'keep_existing_es',
  },
];

const CHANGED_MIND_DEFER_PATTERNS = [
  {
    re: /\b(?:(?:it'?s|is|that'?s|things?\s+are|this\s+is)\s+(?:fine|good|okay|ok|good\s+enough)\s+(?:for\s*now|as\s+is|right\s+now)|good\s+enough\s+for\s*now|(?<!option\s+\d+\s)(?:fine|ok|okay|good)\s+for\s*now|maybe\s+later|some\s+other\s+time|another\s+time|not\s+right\s+now|not\s+now)\b/i,
    reason: 'satisfied_for_now',
  },
  {
    re: /\b(?:por\s+ahora\s+(?:est[aá]|queda)\s+bien|est[aá]\s+bien\s+por\s+ahora|as[ií]\s+est[aá]\s+bien|m[aá]s\s+adelante|otro\s+d[ií]a|ahora\s+no)\b/i,
    reason: 'satisfied_for_now_es',
  },
];

const UNCLEAR_PATTERNS = [
  /^\s*(?:hm+|uh+|um+|err+|huh|meh|idk|i\s+don'?t\s+know|not\s+sure|unsure|no\s+idea|maybe|perhaps|let\s+me\s+think|hold\s+on|one\s+sec|wait\s+a\s+sec|brb|wait|thanks|thank\s+you|thx|got\s+it|interesting|cool|nice|ok\s+thanks|hi|hello|hey|no\s+s[eé]|tal\s+vez|quiz[aá]s?|d[eé]jame\s+pensar|no\s+estoy\s+seguro)[.!?\s]*$/i,
  /\b(?:i\s+don'?t\s+know|not\s+sure|no\s+idea|let\s+me\s+think|still\s+thinking|need\s+to\s+think)\b/i,
];

const CLARIFICATION_PATTERNS = [
  /^\s*(?:what\s+does|what\s+do\s+you\s+mean|can\s+you\s+explain|could\s+you\s+explain|explain\s+(?:that|this|the|option)|why\s+did\s+you\s+recommend|clarify|meaning|qu[eé]\s+significa|puedes\s+explicar)\b/i,
];

const AFFIRMATIVE_SHORT_RE =
  /^\s*(?:yes|yep|yeah|yup|sure|ok|okay|sounds\s+good|go\s+ahead|looks\s+good|lgtm|do\s+it|ship\s+it|approved?|agreed?|let'?s\s+do\s+(?:it|that)|s[ií]|dale|de\s+acuerdo|me\s+parece\s+bien)[.!?\s]*$/i;

const NEGATIVE_SHORT_RE = /^\s*(?:no|nope|nah|skip|cancel|don'?t|do\s+not)[.!?\s]*$/i;

const ACCEPT_RECOMMENDED_RE =
  /\b(?:(?:go\s+with|use|pick|choose|take|do|accept|follow|stick\s+with)\s+(?:the\s+|your\s+)?(?:recommend(?:ed|ation)|default(?:s)?|suggested)(?:\s+(?:one|option|choice|answer))?|accept\s+(?:the\s+)?defaults?|same\s+as\s+recommended|la\s+recomendada|el\s+recomendado)\b/i;

const REDIRECT_PATTERNS = [
  {
    re: /\b(?:instead(?:\s+of)?|what\s+about|what\s+if|how\s+about|why\s+not|rather\s+than|before\s+(?:committ?ing|that|this|we\s+do|doing)|i'?d?\s+rather|taking\s+over|switch\s+to|change\s+the|use\s+a\s+cheaper|en\s+vez\s+de|y\s+si|qu[eé]\s+tal\s+si|antes\s+de\s+(?:eso|comprometer))\b/i,
    reason: 'alternative_proposal',
  },
  {
    re: /\b(?:let'?s\s+(?:do|try|build|check|use|switch|start|run|make|test|benchmark|investigate|measure|compare|explore|prototype|skip|fix|add|remove)\b|can\s+we\s+(?:just|instead|first|try|use|do|take\s+over|change|switch)|could\s+we\s+(?:just|instead|first|try|use|do)|mejor\s+(?:hagamos|usemos|probemos|empecemos))\b/i,
    reason: 'new_direction',
  },
  {
    re: /\b(?:actually|skip\s+(?:that|this|it)|forget\s+option|not\s+that\s+one|neither)\b/i,
    reason: 'steering_cue',
  },
];

const QUESTION_FRAMING_RE =
  /^\s*(?:what\s+(?:about|if|is|are|would)|how\s+(?:about|slow|fast|much|long|would)|why\s+(?:not|would|is|do)|when\s+would)\b/i;

const ORDINAL_WORDS = new Map([
  ['first', 1], ['1st', 1], ['primero', 1], ['primera', 1], ['uno', 1],
  ['second', 2], ['2nd', 2], ['segundo', 2], ['segunda', 2], ['dos', 2],
  ['third', 3], ['3rd', 3], ['tercero', 3], ['tercera', 3], ['tres', 3],
  ['fourth', 4], ['4th', 4], ['cuarto', 4], ['cuarta', 4],
  ['fifth', 5], ['5th', 5], ['quinto', 5], ['quinta', 5],
  ['sixth', 6], ['6th', 6], ['sexto', 6], ['sexta', 6],
  ['seventh', 7], ['7th', 7],
  ['eighth', 8], ['8th', 8],
]);

function hasRecommended(question) {
  return Boolean(
    question &&
    typeof question === 'object' &&
    Object.hasOwn(question, 'recommended') &&
    question.recommended !== undefined &&
    question.recommended !== null,
  );
}

function normalizePhrase(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}0-9\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isCustomOtherAnswer(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'other'));
}

function matchesRecommended(question, value) {
  if (!hasRecommended(question)) return null;
  if (isCustomOtherAnswer(value)) return false;

  const rec = question.recommended;
  const kind = question.kind ?? 'single_choice';

  if (kind === 'multi_choice') {
    const recArr = Array.isArray(rec) ? rec : [rec];
    const valArr = Array.isArray(value) ? value : [value];
    if (recArr.length !== valArr.length) return false;
    const recSet = new Set(recArr.map((item) => String(item)));
    return valArr.every((item) => recSet.has(String(item)));
  }

  if (kind === 'confirm') {
    return typeof value === 'boolean' && value === rec;
  }

  if (kind === 'short_text') {
    return (
      typeof value === 'string' &&
      value.trim().toLowerCase() === String(rec).trim().toLowerCase()
    );
  }

  return value === rec;
}

function stripAttachmentMarkers(text) {
  return String(text ?? '').replace(IMAGE_ATTACHMENT_RE, ' ').trim();
}

function matchPatterns(text, patterns) {
  const reasons = [];
  for (const pat of patterns) {
    if (pat.re.test(text)) reasons.push(pat.reason);
  }
  return reasons;
}

function isNegatedSpan(text, matchIndex) {
  const prefix = text.slice(Math.max(0, matchIndex - 28), matchIndex);
  return /\b(?:not|no|don'?t|never|skip|without|neither)\s+(?:the\s+|an?\s+)?$/i.test(prefix);
}

function getQuestions(review) {
  return Array.isArray(review?.questions)
    ? review.questions.filter((q) => q && typeof q === 'object')
    : [];
}

function extractOptionIndex(text, optionCount) {
  if (!optionCount || optionCount < 1) return null;

  // Standalone number or "#2" / "2." / "2)"
  const bare = /^\s*(?:#|no\.?\s*)?(\d+)[.)]?\s*(?:please|pls)?[.!?\s]*$/i.exec(text);
  if (bare) {
    const idx = Number(bare[1]);
    return idx >= 1 && idx <= optionCount ? idx - 1 : null;
  }

  // "option 2", "choice 1", "opción 2", "#2"
  const explicit = /\b(?:option|choice|opci[oó]n)\s*#?(\d+)\b|#(\d+)\b/i.exec(text);
  if (explicit) {
    const idx = Number(explicit[1] ?? explicit[2]);
    if (idx >= 1 && idx <= optionCount && !isNegatedSpan(text, explicit.index)) {
      return idx - 1;
    }
  }

  // "last option" / "the last one"
  const lastMatch = /\b(?:the\s+)?last\s+(?:one|option|choice)\b/i.exec(text);
  if (lastMatch && !isNegatedSpan(text, lastMatch.index)) {
    return optionCount - 1;
  }

  // Ordinal words ("first one", "2nd option", "the second", "la segunda", or bare "first").
  const trimmedBareOrd = /^\s*(?:the\s+|el\s+|la\s+)?(first|1st|primero|primera|uno|second|2nd|segundo|segunda|dos|third|3rd|tercero|tercera|tres|fourth|4th|cuarto|cuarta|fifth|5th|quinto|quinta|sixth|6th|sexto|sexta|seventh|7th|eighth|8th)(?:\s+(?:one|option|choice|opci[oó]n))?[.!?\s]*$/i.exec(text);
  if (trimmedBareOrd) {
    const idx = ORDINAL_WORDS.get(trimmedBareOrd[1].toLowerCase());
    if (idx && idx <= optionCount) return idx - 1;
  }

  // Ordinal words inside a sentence require explicit determiner/unit ("the first", "second option")
  // so adverbial uses like "build a benchmark script first" never match option 1.
  const ordRe = /\b(?:(?:the|el|la|pick|choose|take|use|want|prefer|go\s+with)\s+(first|1st|primero|primera|second|2nd|segundo|segunda|third|3rd|tercero|tercera|fourth|4th|cuarto|cuarta|fifth|5th|quinto|quinta|sixth|6th|sexto|sexta|seventh|7th|eighth|8th)|(first|1st|primero|primera|second|2nd|segundo|segunda|third|3rd|tercero|tercera|fourth|4th|cuarto|cuarta|fifth|5th|quinto|quinta|sixth|6th|sexto|sexta|seventh|7th|eighth|8th)\s+(?:one|option|choice|opci[oó]n))\b/gi;
  for (const m of text.matchAll(ordRe)) {
    const word = (m[1] ?? m[2]).toLowerCase();
    const idx = ORDINAL_WORDS.get(word);
    if (!idx || idx > optionCount) continue;
    if (isNegatedSpan(text, m.index)) continue;
    return idx - 1;
  }

  return null;
}

function getChoiceQuestions(questions) {
  return questions.filter(
    (q) => Array.isArray(q.options) && q.options.length > 0 && (q.kind === 'single_choice' || q.kind === 'multi_choice' || !q.kind),
  );
}

function matchExactLabel(text, normText, tokInfo, questions) {
  const negatedSet = new Set(tokInfo.negatedTokens.map((t) => t.toLowerCase()));
  for (const q of getChoiceQuestions(questions)) {
    for (const opt of q.options) {
      const optStr = String(opt);
      const normOpt = normalizePhrase(optStr);
      if (!normOpt) continue;

      if (normText === normOpt) {
        return { question: q, option: optStr, reason: 'exact_option_match' };
      }

      const shortSingle = normOpt.split(' ').length === 1 && normOpt.length <= 5;
      if (shortSingle) {
        const boundaryRe = new RegExp(`\\b${escapeRegExp(optStr.trim())}\\b`, 'i');
        const m = boundaryRe.exec(text);
        if (m && !isNegatedSpan(text, m.index) && !negatedSet.has(normOpt)) {
          if (normOpt === 'both' && tokInfo.tokens.length > 6 && !/\b(?:go\s+with|do|pick|choose|use|want|prefer)\s+both\b/i.test(text)) {
            continue;
          }
          return { question: q, option: optStr, reason: 'option_label_match' };
        }
      } else if (normOpt.length >= 8) {
        const idx = normText.indexOf(normOpt);
        if (idx >= 0) {
          const rawIdx = text.toLowerCase().indexOf(optStr.toLowerCase().slice(0, Math.min(8, optStr.length)));
          if (rawIdx >= 0 && isNegatedSpan(text, rawIdx)) continue;
          return { question: q, option: optStr, reason: 'option_label_match' };
        }
      }
    }
  }
  return null;
}

function normalizeLemmaToken(lemma) {
  return String(lemma ?? '').replace(/['’]s$/i, '');
}

function meaningfulLemmas(text) {
  const { lemmas } = tokenizeText(String(text ?? '').replace(/['’]s\b/gi, ''));
  return new Set(
    lemmas
      .map(normalizeLemmaToken)
      .filter((l) => l.length > 1 && !OPTION_FILLER_LEMMAS.has(l)),
  );
}

function positiveMessageLemmas(tokInfo) {
  const negatedLemmas = new Set(
    tokInfo.negatedTokens
      .map((t) => normalizeLemmaToken(tokenizeText(t.replace(/['’]s\b/gi, '')).lemmas[0]))
      .filter(Boolean),
  );
  const pos = new Set();
  for (const rawLemma of tokInfo.lemmas) {
    const lemma = normalizeLemmaToken(rawLemma);
    if (lemma.length > 1 && !OPTION_FILLER_LEMMAS.has(lemma) && !negatedLemmas.has(lemma)) {
      pos.add(lemma);
    }
  }
  return pos;
}

function matchLemmaOverlap(intent, tokInfo, questions) {
  // Do not coerce open-ended alternative questions into option matches.
  if (QUESTION_FRAMING_RE.test(intent) || /\b(?:before\s+committ?ing|instead\s+of|what\s+about|what\s+if|why\s+not)\b/i.test(intent)) {
    return null;
  }

  const msgLemmas = positiveMessageLemmas(tokInfo);
  if (msgLemmas.size === 0) return null;

  let best = null;
  for (const q of getChoiceQuestions(questions)) {
    const optionEntries = q.options.map((opt) => ({
      option: String(opt),
      lemmas: meaningfulLemmas(String(opt)),
    }));
    const lemmaFreq = new Map();
    for (const entry of optionEntries) {
      for (const l of entry.lemmas) {
        lemmaFreq.set(l, (lemmaFreq.get(l) ?? 0) + 1);
      }
    }

    const scored = optionEntries
      .map((entry) => {
        if (entry.lemmas.size === 0) return { option: entry.option, hits: 0, uniqueHits: 0, recall: 0, precision: 0 };
        let hits = 0;
        let uniqueHits = 0;
        for (const l of entry.lemmas) {
          if (msgLemmas.has(l)) {
            hits += 1;
            if (lemmaFreq.get(l) === 1 || q.options.length === 1) uniqueHits += 1;
          }
        }
        return {
          option: entry.option,
          hits,
          uniqueHits,
          recall: hits / entry.lemmas.size,
          precision: hits / msgLemmas.size,
        };
      })
      .sort((a, b) => b.recall - a.recall || b.hits - a.hits || b.precision - a.precision);

    const top = scored[0];
    const runnerUp = scored[1] ?? { hits: 0, recall: 0 };
    if (!top) continue;

    const enoughHits = top.hits >= 2 || (top.hits === 1 && meaningfulLemmas(top.option).size === 1 && top.precision >= 0.5);
    const strongEnough =
      top.recall >= 0.5 ||
      (top.hits >= 3 && top.precision >= 0.5) ||
      (top.hits >= 2 && top.uniqueHits >= 2 && top.precision >= 0.6 && msgLemmas.size <= 6);
    const clearWinner = top.recall - runnerUp.recall >= 0.25 || top.hits >= runnerUp.hits + 2;
    const distinctive = top.uniqueHits >= 1;

    if (enoughHits && strongEnough && clearWinner && distinctive) {
      if (!best || top.recall > best.recall || (top.recall === best.recall && top.hits > best.hits)) {
        best = { question: q, option: top.option, recall: top.recall, hits: top.hits, reason: 'option_token_overlap' };
      }
    }
  }
  return best;
}

function matchAffirmativeOrConfirm(intent, tokInfo, questions) {
  const recQuestion = questions.find(hasRecommended) ?? null;

  if (ACCEPT_RECOMMENDED_RE.test(intent) && !tokInfo.hasNegation) {
    if (recQuestion) {
      return {
        question: recQuestion,
        option: recQuestion.recommended,
        followedRecommended: true,
        reasons: ['accepted_recommended'],
      };
    }
  }

  if (AFFIRMATIVE_SHORT_RE.test(intent)) {
    if (recQuestion) {
      return {
        question: recQuestion,
        option: recQuestion.recommended,
        followedRecommended: true,
        reasons: ['affirmative_recommended'],
      };
    }
    const confirmQ = questions.find((q) => q.kind === 'confirm');
    if (confirmQ) {
      return {
        question: confirmQ,
        option: true,
        followedRecommended: matchesRecommended(confirmQ, true),
        reasons: ['affirmative_confirm'],
      };
    }
  }

  if (NEGATIVE_SHORT_RE.test(intent)) {
    const confirmOnly = questions.length === 1 && questions[0].kind === 'confirm';
    if (confirmOnly) {
      return {
        question: questions[0],
        option: false,
        followedRecommended: matchesRecommended(questions[0], false),
        reasons: ['negative_confirm'],
      };
    }
  }

  return null;
}

/**
 * Classifies a review card submission delta against each question card that has a recommended answer.
 *
 * Returns an array of per-question outcome records:
 *   `{ questionId, targetId, outcome: 'accepted'|'other_choice', option, recommended, followedRecommended, reasons }`
 */
export function classifyCardSubmission(review, delta) {
  if (!review || !delta || typeof review !== 'object' || typeof delta !== 'object') {
    return [];
  }
  const questions = getQuestions(review).filter(hasRecommended);
  if (questions.length === 0) return [];

  const answers = delta.answers && typeof delta.answers === 'object' && !Array.isArray(delta.answers)
    ? delta.answers
    : {};
  const acceptDefaults = delta.accept_defaults === true;
  const results = [];

  for (const q of questions) {
    const hasExplicitAnswer = Object.hasOwn(answers, q.id);

    if (hasExplicitAnswer) {
      const value = answers[q.id];
      const matched = matchesRecommended(q, value) === true;
      results.push({
        questionId: q.id,
        targetId: q.target_id ?? null,
        outcome: matched ? 'accepted' : 'other_choice',
        option: value,
        recommended: q.recommended,
        followedRecommended: matched,
        reasons: [matched ? 'matched_recommended' : isCustomOtherAnswer(value) ? 'custom_other' : 'different_choice'],
      });
    } else if (acceptDefaults) {
      const applied = Object.hasOwn(q, 'default') ? q.default : q.recommended;
      results.push({
        questionId: q.id,
        targetId: q.target_id ?? null,
        outcome: 'accepted',
        option: applied,
        recommended: q.recommended,
        followedRecommended: true,
        reasons: ['accept_defaults'],
      });
    }
  }

  return results;
}

/**
 * Classifies a free-chat message that bypasses an unanswered review card.
 *
 * Returns:
 *   `{ outcome: 'answered_in_chat'|'redirect'|'changed_mind'|'unclear', option, followedRecommended, reasons }`
 */
export function classifySuggestionResponse({ message = '', review = null } = {}) {
  const cleaned = stripAttachmentMarkers(message);
  const intent = extractUserIntent(cleaned);
  if (!intent) {
    return {
      outcome: 'unclear',
      option: null,
      followedRecommended: null,
      reasons: ['empty_or_non_prose_intent'],
    };
  }

  const questions = getQuestions(review);
  if (questions.length === 0) {
    return {
      outcome: 'unclear',
      option: null,
      followedRecommended: null,
      reasons: ['no_review_questions'],
    };
  }

  const tokInfo = tokenizeText(intent);
  const normText = normalizePhrase(intent);

  // 1. Explicit abandonment or keep-existing cues override option mentions ("forget option 2").
  const abandonReasons = matchPatterns(intent, CHANGED_MIND_ABANDON_PATTERNS);
  const keepReasons = matchPatterns(intent, CHANGED_MIND_KEEP_EXISTING_PATTERNS);
  const deferReasons = matchPatterns(intent, CHANGED_MIND_DEFER_PATTERNS);
  if (abandonReasons.length > 0 || keepReasons.length > 0) {
    return {
      outcome: 'changed_mind',
      option: null,
      followedRecommended: null,
      reasons: [...abandonReasons, ...keepReasons, ...deferReasons],
    };
  }

  // 2. Pure clarification questions ("can you explain option 2?") are neutral `unclear`.
  if (CLARIFICATION_PATTERNS.some((re) => re.test(intent))) {
    return {
      outcome: 'unclear',
      option: null,
      followedRecommended: null,
      reasons: ['clarification_question'],
    };
  }

  // 3. Affirmative acceptance of recommended option or confirm reply.
  const affMatch = matchAffirmativeOrConfirm(intent, tokInfo, questions);
  if (affMatch) {
    return {
      outcome: 'answered_in_chat',
      option: affMatch.option,
      followedRecommended: affMatch.followedRecommended,
      reasons: affMatch.reasons,
    };
  }

  // 4. Explicit option index/ordinal selection (prefer first question with a recommendation).
  const choiceQuestions = getChoiceQuestions(questions);
  const primaryChoiceQ = choiceQuestions.find(hasRecommended) ?? choiceQuestions[0] ?? null;
  if (primaryChoiceQ) {
    const idx = extractOptionIndex(intent, primaryChoiceQ.options.length);
    if (idx !== null) {
      const picked = String(primaryChoiceQ.options[idx]);
      return {
        outcome: 'answered_in_chat',
        option: picked,
        followedRecommended: matchesRecommended(primaryChoiceQ, picked),
        reasons: ['explicit_option_index'],
      };
    }
  }

  // 5. Exact or substring option label match.
  const exactMatch = matchExactLabel(intent, normText, tokInfo, questions);
  if (exactMatch) {
    return {
      outcome: 'answered_in_chat',
      option: exactMatch.option,
      followedRecommended: matchesRecommended(exactMatch.question, exactMatch.option),
      reasons: [exactMatch.reason],
    };
  }

  // 6. Soft deferral / satisfied-for-now (unless proposing a competing direction).
  const redirectReasons = matchPatterns(intent, REDIRECT_PATTERNS);
  if (deferReasons.length > 0 && !redirectReasons.includes('alternative_proposal')) {
    return {
      outcome: 'changed_mind',
      option: null,
      followedRecommended: null,
      reasons: deferReasons,
    };
  }

  // 7. Semantic lemma-overlap option match (skip when user is clearly steering away).
  if (!redirectReasons.includes('alternative_proposal')) {
    const overlapMatch = matchLemmaOverlap(intent, tokInfo, questions);
    if (overlapMatch) {
      return {
        outcome: 'answered_in_chat',
        option: overlapMatch.option,
        followedRecommended: matchesRecommended(overlapMatch.question, overlapMatch.option),
        reasons: [overlapMatch.reason],
      };
    }
  }

  // 8. Non-committal short replies are neutral `unclear`.
  if (redirectReasons.length === 0 && UNCLEAR_PATTERNS.some((re) => re.test(intent))) {
    return {
      outcome: 'unclear',
      option: null,
      followedRecommended: null,
      reasons: ['non_committal'],
    };
  }

  // 9. Redirect detection: alternative proposals, new directions, or correction pushback.
  const correction = detectCorrectionSignal({ prompt: intent });
  const finalRedirectReasons = [...redirectReasons];
  if (correction.isCorrection) {
    finalRedirectReasons.push(...correction.reasons.map((r) => `correction:${r}`));
  }
  if (finalRedirectReasons.length > 0) {
    return {
      outcome: 'redirect',
      option: null,
      followedRecommended: null,
      reasons: finalRedirectReasons,
    };
  }

  const contentLemmas = meaningfulLemmas(intent);
  if (contentLemmas.size >= 4 && (/\?/.test(intent) || tokInfo.hasNegation)) {
    return {
      outcome: 'redirect',
      option: null,
      followedRecommended: null,
      reasons: [/\?/.test(intent) ? 'unmatched_question' : 'negated_bypass'],
    };
  }

  // 10. Fail safe to neutral `unclear` when intent cannot be classified confidently.
  return {
    outcome: 'unclear',
    option: null,
    followedRecommended: null,
    reasons: [tokInfo.tokens.length <= 2 ? 'short_or_ambiguous' : 'insufficient_signal'],
  };
}

function resolveRowOutcome(row) {
  if (!row || typeof row !== 'object') return null;
  const manual =
    typeof row.manual_outcome === 'string' && row.manual_outcome.trim()
      ? row.manual_outcome.trim()
      : typeof row.manualOutcome === 'string' && row.manualOutcome.trim()
        ? row.manualOutcome.trim()
        : typeof row.relabel === 'string' && row.relabel.trim()
          ? row.relabel.trim()
          : null;
  if (manual && VALID_OUTCOMES.has(manual)) return manual;
  const raw = typeof row.outcome === 'string' ? row.outcome.trim() : '';
  return VALID_OUTCOMES.has(raw) ? raw : null;
}

/**
 * Computes suggestion follow rate from outcome rows, honoring manual relabel overrides:
 *   `rate = (accepted + answered_in_chat) / (shown - neutral)`
 * where `neutral = changed_mind + unclear`.
 *
 * Returns `rate: null` when `eligible === 0`.
 */
export function computeFollowRate(rows = []) {
  const counts = {
    accepted: 0,
    other_choice: 0,
    answered_in_chat: 0,
    redirect: 0,
    changed_mind: 0,
    unclear: 0,
  };

  let shown = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const outcome = resolveRowOutcome(row);
    if (!outcome) continue;
    counts[outcome] += 1;
    shown += 1;
  }

  const followed = counts.accepted + counts.answered_in_chat;
  const neutral = counts.changed_mind + counts.unclear;
  const eligible = shown - neutral;
  const rate = eligible > 0 ? followed / eligible : null;

  return {
    rate,
    followed,
    shown,
    neutral,
    eligible,
    counts,
  };
}
