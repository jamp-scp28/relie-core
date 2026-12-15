/**
 * Lightweight local NLP utilities (`src/domain/brain/nlp.mjs`).
 *
 * Zero-dependency by default so `relie-core` preserves its strict EDR zero-dependency
 * contract (`test/edr-guard.test.mjs`). Provides:
 *  - English suffix normalization / lemmatization & stop-word filtering for SQLite FTS5
 *  - Negation-scope detection (spots negated tokens following negation cues)
 *  - Turn-N+1 correction / pushback detection
 *  - Token estimation (~4 chars/token)
 *
 * If `wink-nlp` + `wink-eng-lite-web-model` are optionally installed in the host
 * environment, `configureWinkNlp(nlpInstance)` allows plugging them in transparently.
 */

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'for', 'of', 'to',
  'in', 'on', 'at', 'by', 'with', 'from', 'as', 'is', 'am', 'are', 'was', 'were',
  'be', 'been', 'being', 'it', 'its', 'this', 'that', 'these', 'those', 'i', 'you',
  'we', 'they', 'he', 'she', 'me', 'my', 'your', 'our', 'their', 'just', 'so',
  'very', 'too', 'can', 'could', 'would', 'should', 'will', 'shall', 'may', 'might',
  'do', 'does', 'did', 'have', 'has', 'had', 'about', 'into', 'out', 'up', 'down',
  'please', 'ok', 'okay', 'hey', 'hi', 'hello', 'thanks', 'thank',
]);

const NEGATION_CUES = new Set([
  'no', 'not', 'nah', 'nope', 'never', 'none', 'neither', 'nor', 'without',
  'dont', "don't", 'doesnt', "doesn't", 'didnt', "didn't", 'wont', "won't",
  'cant', "can't", 'cannot', 'couldnt', "couldn't", 'shouldnt', "shouldn't",
  'isnt', "isn't", 'arent', "aren't", 'wasnt', "wasn't", 'werent', "werent'",
  'stop', 'avoid', 'skip', 'skipped', 'wrong',
  // Spanish negation / pushback cues
  'nunca', 'tampoco', 'jamás', 'jamas', 'mal', 'nel', 'espera', 'espere', 'pare',
]);

const IRREGULAR_LEMMAS = new Map([
  ['building', 'build'],
  ['built', 'build'],
  ['running', 'run'],
  ['ran', 'run'],
  ['writing', 'write'],
  ['wrote', 'write'],
  ['written', 'write'],
  ['making', 'make'],
  ['made', 'make'],
  ['deploying', 'deploy'],
  ['deployed', 'deploy'],
  ['verifying', 'verify'],
  ['verified', 'verify'],
  ['patching', 'patch'],
  ['patched', 'patch'],
  ['testing', 'test'],
  ['tested', 'test'],
  ['failing', 'fail'],
  ['failed', 'fail'],
  ['skipping', 'skip'],
  ['skipped', 'skip'],
  ['claiming', 'claim'],
  ['claimed', 'claim'],
  ['guessing', 'guess'],
  ['guessed', 'guess'],
  ['validating', 'validate'],
  ['validated', 'validate'],
  ['checking', 'check'],
  ['checked', 'check'],
]);

let externalWinkNlp = null;

/**
 * Optional hook to attach an externally loaded `wink-nlp` instance without
 * adding npm dependencies to `relie-core`.
 */
export function configureWinkNlp(instance) {
  externalWinkNlp = instance && typeof instance.readDoc === 'function' ? instance : null;
}

/** Rough token estimate (~4 chars/token). */
export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  return Math.ceil(s.length / 4);
}

/** Lightweight zero-dependency English lemma/stem normalizer. */
export function normalizeLemma(word) {
  const w = String(word ?? '').toLowerCase().replace(/^'+|'+$/g, '');
  if (!w) return '';
  if (IRREGULAR_LEMMAS.has(w)) return IRREGULAR_LEMMAS.get(w);
  if (w.length <= 3) return w;
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith('ied') && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith('ing') && w.length > 5) {
    const stem = w.slice(0, -3);
    return stem.endsWith(stem.slice(-1).repeat(2)) ? stem.slice(0, -1) : stem;
  }
  if (w.endsWith('ed') && w.length > 4) {
    const stem = w.slice(0, -2);
    return stem.endsWith(stem.slice(-1).repeat(2)) ? stem.slice(0, -1) : stem;
  }
  if (w.endsWith('es') && w.length > 4 && /(?:s|x|z|ch|sh)es$/.test(w)) {
    return w.slice(0, -2);
  }
  if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is') && w.length > 3) {
    return w.slice(0, -1);
  }
  return w;
}

/**
 * Tokenizes and lemmatizes text, tracking negation scope.
 * Uses attached `wink-nlp` if configured; otherwise runs the built-in zero-dep engine.
 */
export function tokenizeText(text) {
  const raw = String(text ?? '').trim();
  if (!raw) {
    return { tokens: [], lemmas: [], negatedTokens: [], hasNegation: false, raw: '' };
  }

  if (externalWinkNlp) {
    try {
      const its = externalWinkNlp.its;
      const doc = externalWinkNlp.readDoc(raw);
      const tokens = [];
      const lemmas = [];
      const negatedTokens = [];
      let hasNegation = false;

      doc.tokens().each((t) => {
        const type = t.out(its.type);
        if (type !== 'word' && type !== 'number') return;
        const norm = String(t.out(its.normal) ?? '').toLowerCase().trim();
        if (!norm) return;
        tokens.push(norm);
        if (t.out(its.negationFlag)) {
          hasNegation = true;
          negatedTokens.push(norm);
        }
        const lemma = String(t.out(its.lemma) ?? norm).toLowerCase().trim();
        if (lemma.length > 1 && !STOP_WORDS.has(lemma)) {
          lemmas.push(lemma);
        }
      });

      return { tokens, lemmas, negatedTokens, hasNegation, raw };
    } catch {
      // Fail open to built-in zero-dep tokenizer.
    }
  }

  const rawParts = raw.toLowerCase().match(/[\p{L}0-9_']+|[.,!?;:\n]/gu) ?? [];
  const tokens = [];
  const lemmas = [];
  const negatedTokens = [];
  let hasNegation = false;
  let negWindow = 0;

  for (const part of rawParts) {
    if (/^[.,!?;:\n]$/.test(part)) {
      negWindow = 0;
      continue;
    }
    const clean = part.replace(/^'+|'+$/g, '');
    if (!clean) continue;
    tokens.push(clean);

    if (NEGATION_CUES.has(clean)) {
      hasNegation = true;
      negWindow = 3;
    } else if (negWindow > 0) {
      negatedTokens.push(clean);
      negWindow -= 1;
    }

    const lemma = normalizeLemma(clean);
    if (lemma.length > 1 && !STOP_WORDS.has(lemma)) {
      lemmas.push(lemma);
    }
  }

  return { tokens, lemmas, negatedTokens, hasNegation, raw };
}

/**
 * Builds a clean space-separated lemmatized string for SQLite FTS5 indexing.
 */
export function buildFtsText(...parts) {
  const joined = parts
    .flat()
    .map((p) => (p == null ? '' : String(p).trim()))
    .filter(Boolean)
    .join(' ');
  if (!joined) return '';
  const { tokens, lemmas } = tokenizeText(joined);
  const combined = new Set([...lemmas, ...tokens.filter((t) => t.length > 2 && !STOP_WORDS.has(t))]);
  return Array.from(combined).join(' ');
}

/**
 * Builds a safe SQLite FTS5 OR-query from free text.
 * Returns `''` when no usable query terms exist.
 */
export function buildFtsQuery(text, maxTerms = 18) {
  const { lemmas, tokens } = tokenizeText(text);
  const terms = [];
  const seen = new Set();
  for (const t of [...lemmas, ...tokens]) {
    const clean = t.replace(/[^\p{L}0-9_]/gu, '');
    if (clean.length < 2 || STOP_WORDS.has(clean) || seen.has(clean)) continue;
    seen.add(clean);
    terms.push(`"${clean}"`);
    if (terms.length >= maxTerms) break;
  }
  return terms.join(' OR ');
}

const CORRECTION_PATTERNS = [
  {
    re: /^\s*(?!no\s+(?:s[eé]|worries|problem|te\s+preocupes)(?:[,.!\s?]|$)|wait[,.!\s]+(?:also|and)(?:[,.!\s?]|$))(?:nah|nope|nel|no[,.!\s]|wrong|wait[,.!\s]|hold on|stop\b|espera[,.!\s]|espere[,.!\s]|as[ií] no\b)/i,
    weight: 0.3,
    reason: 'explicit_rejection_opener',
    category: 'steering',
  },
  {
    re: /\b(?:rethink|step back|from scratch|don'?t patch|stop patching|band-?aid|hacky|as[ií] no|h[aá]galo bien|hazlo bien|desde cero|no parche|no parches|mal hecho)\b/i,
    weight: 0.55,
    reason: 'rethink_not_patch',
    category: 'patching_instead_of_rethinking',
  },
  {
    re: /\b(?:too shallow|being shallow|dig deeper|didn'?t check|you didn'?t verify|unverified|actually check|verify first|did you test|you guessed|stop guessing|making that up|hallucinat|muy superficial|est[aá] superficial|superficial|investigue m[aá]s|investiga m[aá]s|profundice|profundiza|verifica primero|verifique primero|no verificaste|no revisaste|revise bien|revisa bien|est[aá]s adivinando|adivinando)\b/i,
    weight: 0.55,
    reason: 'shallow_or_unverified',
    category: 'unverified_or_shallow',
  },
  {
    re: /\b(?:before (?:building|coding|writing|implementing)|validate constraints|check constraints|you skipped|missed the requirement|didn'?t ask|without checking|read .* first|read the context|read the thread|read above|lea el contexto|lee el contexto|sin revisar|sin verificar|antes de (?:editar|cambiar|implementar|construir))\b/i,
    weight: 0.5,
    reason: 'skipped_constraints',
    category: 'building_before_validating',
  },
  {
    re: /\b(?:that'?s not what i|not what i (?:asked|meant|wanted)|i (?:already )?told you|i said|you ignored|you forgot|why did you|mixing .* up|mix(?:ed|ing) up|confusing .* with|eso no es lo que|no es lo que (?:te |le )?ped[ií]|no ped[ií] eso|no dije eso|ya te dije|ya le dije|est[aá]s mezclando|est[aá] mezclando|confundiendo|te equivocaste|se equivoc[oó]|est[aá] mal)\b/i,
    weight: 0.55,
    reason: 'misaligned_intent',
    category: 'model_mismatch',
  },
  {
    re: /\b(?:don'?t do that|never do|stop doing|always check|remember to|next time|no hagas eso|no haga eso|nunca hagas|nunca haga|siempre verifica|siempre verifique|la pr[oó]xima vez)\b/i,
    weight: 0.4,
    reason: 'normative_correction',
    category: 'rule_candidate',
  },
  // Dismissive verdicts on the agent's output ("kind of stupid", "BAD!", "that's all wrong").
  {
    re: /(?:\b(?:stupid|dumb|pointless|useless|nonsense|makes no sense|all wrong|that'?s wrong|bad idea|terrible|est[uú]pido|in[uú]til|no tiene sentido|p[eé]simo)\b|(?:^|\s)BAD\b)/i,
    weight: 0.5,
    reason: 'dismissive_judgment',
    category: 'steering',
  },
  // Depth complaints that don't literally say "shallow".
  {
    re: /\b(?:the basics|basic stuff|surface[- ]level|textbook|buzzwords?|generic stuff|not going to get anywhere|go deeper|deeper research|lo b[aá]sico|gen[eé]rico)\b/i,
    weight: 0.5,
    reason: 'surface_level',
    category: 'unverified_or_shallow',
  },
  // The user pushing the agent to infer intent / anticipate / be proactive: a thinking-style correction.
  {
    re: /\b(?:think ahead|be proactive|proactive|infer(?:ring)?|how i think|see where i'?m going|read between|anticipate|connect the dots|you should have (?:seen|known|thought)|piensa (?:a futuro|adelante)|s[eé] proactivo|anticipa)\b/i,
    weight: 0.5,
    reason: 'anticipate_intent',
    category: 'thinking_style',
  },
  // Durable working-style preferences ("keep everything inside one document").
  {
    re: /\b(?:keep(?:ing)? (?:everything|it all|all of it|this) (?:in|inside|into) (?:one|a single|the same)|in (?:one|a single) (?:doc(?:ument)?|file|place)|i (?:prefer|want) (?:you to )?(?:always|never)|i don'?t want to (?:deal|keep|save|store)|todo en un (?:solo )?(?:documento|archivo))\b/i,
    weight: 0.4,
    reason: 'stated_preference',
    category: 'rule_candidate',
  },
  // Soft contrastive steer opening the turn ("ok but ...", "yeah but ..."): weak alone, real with a second signal.
  {
    re: /^\s*(?:(?:ok(?:ay)?|yeah|yes|sure|right|hmm+|mm+|fine|s[ií]|vale)[,.!\s]+)?(?:but|pero)\b/i,
    weight: 0.3,
    reason: 'contrastive_steer',
    category: 'steering',
  },
  // Weak steering phrases that only indicate a correction when paired with a second signal.
  {
    re: /\b(?:workaround|do (?:it|this) properly|let'?s do it right|instead of)\b/i,
    weight: 0.25,
    reason: 'weak_steering_cue',
    category: 'steering',
  },
];

/** Counts emphatic ALL-CAPS words (>= 3 letters), ignoring common acronyms. */
const CAPS_IGNORE = new Set(['API', 'CLI', 'URL', 'JSON', 'HTML', 'CSS', 'SQL', 'MET', 'PDF', 'AWS', 'TTS', 'STT', 'MCP', 'ACP', 'EDR', 'README', 'TODO', 'FAQ', 'CEO']);
function countShoutedWords(text) {
  const words = String(text ?? '').match(/\b[A-Z]{3,}\b/g) ?? [];
  return words.filter((w) => !CAPS_IGNORE.has(w)).length;
}

/**
 * Detects whether turn N+1 looks like a user correction/steering pushback against turn N.
 * Pure, fast (<2ms), zero-dependency, and local.
 */
export function detectCorrectionSignal({ prompt = '', prevReplyTail = '' } = {}) {
  const text = String(prompt ?? '').trim();
  if (!text) {
    return { isCorrection: false, score: 0, reasons: [], category: null };
  }

  // Purely affirmative/neutral short replies should never be flagged.
  if (/^\s*(?:yes|yep|yeah|ok|okay|sure|sounds good|go ahead|looks good|lgtm|continue|do it|ship it|thanks|thank you)[.!?\s]*$/i.test(text)) {
    return { isCorrection: false, score: 0, reasons: [], category: null };
  }

  let score = 0;
  const reasons = [];
  let category = null;

  for (const pat of CORRECTION_PATTERNS) {
    if (pat.re.test(text)) {
      score += pat.weight;
      reasons.push(pat.reason);
      if (!category) category = pat.category;
    }
  }

  const { tokens, hasNegation, negatedTokens } = tokenizeText(text);
  const hasPrevContext = String(prevReplyTail ?? '').trim().length > 0;

  if (hasNegation && negatedTokens.length > 0) {
    score += 0.2;
    reasons.push('negation_scope');
  }

  if (hasPrevContext && hasNegation && tokens.length <= 16) {
    score += 0.15;
    reasons.push('short_negated_followup');
  }

  // Shouting (2+ emphatic caps words) signals frustration: a strong second signal, never enough alone.
  if (countShoutedWords(text) >= 2) {
    score += 0.2;
    reasons.push('emphatic_caps');
  }

  const clamped = Math.min(1, Number(score.toFixed(3)));
  return {
    isCorrection: clamped >= 0.45,
    score: clamped,
    reasons,
    category: clamped >= 0.45 ? (category ?? 'steering') : null,
  };
}
