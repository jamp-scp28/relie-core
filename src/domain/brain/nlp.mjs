/**
 * Lightweight local NLP utilities (`src/domain/brain/nlp.mjs`).
 *
 * Zero-dependency by default so `relie-core` preserves its strict EDR zero-dependency
 * contract (`test/edr-guard.test.mjs`). Provides:
 *  - English suffix normalization / lemmatization & stop-word filtering for SQLite FTS5
 *  - Negation-scope detection (spots negated tokens following negation cues)
 *  - Turn-N+1 correction / pushback detection
 *  - User intent extraction (strips fenced code, structured JSON, log runs, and long pasted docs)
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

/**
 * Strips fenced code blocks (``` or ~~~), including unclosed fences at EOF,
 * while preserving inline code spans like `` `foo` ``.
 */
function stripFencedCodeBlocks(text) {
  const lines = text.split('\n');
  const out = [];
  let fenceChar = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (!fenceChar) {
      const bt = line.match(/^\s*(`{3,})[^`]*$/);
      const tilde = !bt ? line.match(/^\s*(~{3,}).*$/) : null;
      const match = bt || tilde;
      if (match) {
        fenceChar = match[1][0];
        fenceLen = match[1].length;
        out.push('');
        continue;
      }
      out.push(line);
    } else {
      const closeRe = new RegExp(`^\\s*${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
        out.push('');
      }
    }
  }

  return out.join('\n');
}

/**
 * Strips XML-style pasted document/context wrappers when their body is multi-line or >= 120 chars.
 */
function stripTaggedDocumentBlocks(text) {
  return text.replace(
    /<(document|doc|article|email|transcript|context|paste|file|attachment|log|logs)\b[^>]*>([\s\S]*?)<\/\1>/gi,
    (full, _tag, inner) => {
      const trimmed = inner.trim();
      if (trimmed.includes('\n') || trimmed.length >= 120) {
        return '\n\n';
      }
      return full;
    },
  );
}

/**
 * Finds the index of the matching closing bracket (`}` or `]`) for `text[start]`,
 * respecting JSON string literals and backslash escapes. Returns -1 if unclosed.
 */
function findMatchingBracket(text, start) {
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Strips valid structured JSON objects/arrays (pretty-printed, compact, or NDJSON)
 * without removing prose placeholders like `{userId}` or short numeric markers like `[1]`.
 */
function stripStructuredJson(text) {
  let out = '';
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (ch === '{' || ch === '[') {
      const prev = i > 0 ? text[i - 1] : '';
      const validBoundary = i === 0 || /[\s:([=,]/.test(prev);
      if (validBoundary) {
        const end = findMatchingBracket(text, i);
        if (end !== -1) {
          const candidate = text.slice(i, end + 1);
          let isStructured = false;
          try {
            const parsed = JSON.parse(candidate);
            if (Array.isArray(parsed)) {
              const hasNestedObj = parsed.some((item) => item !== null && typeof item === 'object');
              isStructured = candidate.includes('\n') || hasNestedObj || (parsed.length >= 2 && candidate.length >= 20);
            } else if (parsed !== null && typeof parsed === 'object') {
              isStructured = candidate.includes('\n') || Object.keys(parsed).length >= 1;
            }
          } catch {
            // Not valid JSON; check if it's a multi-line JSON-like block (e.g. trailing comma).
            if (candidate.includes('\n')) {
              const kvLines = (candidate.match(/^\s*"[^"]+"\s*:/gm) ?? []).length;
              if (kvLines >= 2) isStructured = true;
            }
          }

          if (isStructured) {
            out += candidate.includes('\n') ? '\n\n' : ' ';
            i = end + 1;
            continue;
          }
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

const STRONG_LOG_LINE_PATTERNS = [
  // ISO-8601 or YYYY-MM-DD HH:MM:SS timestamps with payload
  /^\s*\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?(?:\s+\[?(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|ERR|FATAL|CRITICAL|LOG|NOTICE)\]?|\s+\S)/i,
  // HH:MM:SS.mmm + log level
  /^\s*\[?\d{2}:\d{2}:\d{2}[.,]\d{3}\]?\s+\[?(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|ERR|FATAL|CRITICAL)\]?\b/i,
  // Syslog timestamp + host
  /^\s*(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\S+/,
  // Package manager error/warn lines
  /^\s*(?:npm\s+(?:ERR!|warn|notice)|yarn\s+error|pnpm\s+ERR_)/i,
  // JS / Node / Java / C# stack trace frame
  /^\s+at\s+(?:async\s+)?(?:\S+(?:\s+\[[^\]]+\])?\s+\([^)]+:\d+(?::\d+)?\)|[^()\s]+:\d+(?::\d+)?)/,
  // Python traceback header / frame
  /^\s*Traceback \(most recent call last\):\s*$/,
  /^\s+File\s+"[^"]+",\s+line\s+\d+/,
  // HTTP access logs (Apache/Nginx or Express/Fastify)
  /^\s*(?:\d{1,3}(?:\.\d{1,3}){3}|::1)\s+\S+\s+\S+\s+\[[^\]]+\]\s+"(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+/,
  /^\s*(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/\S*\s+[1-5]\d{2}\b/,
  // Unified diff headers
  /^(?:diff --git |index [0-9a-f]+\.\.[0-9a-f]+|@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/,
  // TAP test runner output
  /^\s*(?:TAP version \d+|(?:not )?ok \d+\s+-|# Subtest:)/,
];

const WEAK_LOG_LINE_PATTERNS = [
  /^\s*\[?(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|ERR|FATAL|CRITICAL|LOG|NOTICE)\]?[\s:|\-]+\S/i,
  /^\s*(?:(?:[A-Z]\w*)?(?:Error|Exception|Panic)|Caused by|panic|goroutine \d+):/,
  /^\s*(?:PASS|FAIL|SKIP)\s+\S+/,
  /^(?:\+\+\+ |--- )(?:a\/|b\/|\/dev\/null)/,
];

const LOG_CONTINUATION_RE = /^\s{2,}(?:at\s+|Caused by:|code:|errno:|syscall:|path:|stack:|cause:|\.\.\.\s+\d+\s+more|\^+|~+|\|\s|\S+Error:)/;

function isStrongLogLine(line) {
  return STRONG_LOG_LINE_PATTERNS.some((re) => re.test(line));
}

function isWeakLogLine(line) {
  return WEAK_LOG_LINE_PATTERNS.some((re) => re.test(line));
}

/**
 * Strips log runs, stack traces, CI/test output runs, and unified diff runs
 * while leaving single human sentences mentioning "error" or "log" intact.
 */
function stripLogRuns(text) {
  const lines = text.split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const strong = isStrongLogLine(line);
    const weak = !strong && isWeakLogLine(line);

    if (!strong && !weak) {
      out.push(line);
      i += 1;
      continue;
    }

    let j = i;
    let strongCount = 0;
    let logCount = 0;

    while (j < lines.length) {
      const cur = lines[j];
      if (isStrongLogLine(cur)) {
        strongCount += 1;
        logCount += 1;
        j += 1;
      } else if (isWeakLogLine(cur)) {
        logCount += 1;
        j += 1;
      } else if (
        logCount > 0 &&
        (LOG_CONTINUATION_RE.test(cur) ||
          (/^\s{2,}\S/.test(cur) &&
            ((j > i && /^\s+File\s+"[^"]+",\s+line\s+\d+/.test(lines[j - 1])) ||
              (j + 1 < lines.length && (isStrongLogLine(lines[j + 1]) || isWeakLogLine(lines[j + 1]))))))
      ) {
        logCount += 1;
        j += 1;
      } else if (cur.trim() === '' && j + 1 < lines.length && (isStrongLogLine(lines[j + 1]) || isWeakLogLine(lines[j + 1]))) {
        j += 1;
      } else {
        break;
      }
    }

    if (strongCount >= 1 || logCount >= 2) {
      out.push('');
      i = j;
    } else {
      out.push(line);
      i += 1;
    }
  }

  return out.join('\n');
}

const EMAIL_HEADER_RE = /^(?:from|to|cc|bcc|subject|date|sent|de|para|asunto|fecha):\s*\S/i;
const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;
const DIVIDER_RE = /^[-*_=]{3,}\s*$/;

const INSTRUCTION_OPENER_RE = /^\s*(?:(?:please|can you|could you|would you|fix|explain|summarize|summarise|review|update|refactor|check|verify|add|remove|delete|create|write|make|run|test|tell me|show me|help|focus|keep|avoid|stop|wait|don'?t|do not|never|always|let'?s|also|and|but|no[,.!\s]|yes[,.!\s]|ok(?:ay)?[,.!\s]|i (?:want|need)|por favor|puedes|podr[ií]as|arregla|corrige|explica|resume|revisa|actualiza|agrega|a[nñ]ade|elimina|borra|crea|escribe|haz(?:lo)?|haga(?:lo)?|ejecuta|corre|prueba|dime|mu[eé]strame|ay[uú]da(?:me)?|enf[oó]cate|mant[eé]n|evita|espera|responde|traduce|analiza|verifica|investiga|adem[aá]s|tambi[eé]n|aseg[uú]rate|pero|s[ií][,.!\s]|quiero|necesito)\b)/i;

function classifyBlock(rawBlock) {
  const text = rawBlock.trim();
  const lines = text.split('\n').filter((l) => l.trim().length > 0);
  const charLen = text.length;
  const wordCount = (text.match(/[\p{L}0-9_]+/gu) ?? []).length;
  const lineCount = lines.length;

  const isDivider = lineCount === 1 && DIVIDER_RE.test(lines[0]);
  const isHeading = lineCount >= 1 && /^#{1,6}\s+\S/.test(lines[0]);
  const quoteLines = lines.filter((l) => /^\s*>/.test(l)).length;
  const isBlockquote = lineCount > 0 && quoteLines / lineCount >= 0.6 && (charLen >= 200 || lineCount >= 4);
  const isMarkdownTable = lineCount >= 3 && lines.some((l) => TABLE_SEP_RE.test(l));
  const emailHeaderLines = lines.filter((l) => EMAIL_HEADER_RE.test(l.trim())).length;
  const isEmailHeader = emailHeaderLines >= 2;
  const isExplicitDoc = isBlockquote || isMarkdownTable || isEmailHeader;
  const isSingleLongDoc = !isExplicitDoc && (charLen >= 450 || wordCount >= 75 || (lineCount >= 8 && charLen >= 300));
  const endsWithCue = /[?:]$/.test(text);
  const startsWithInstruction = INSTRUCTION_OPENER_RE.test(text);
  const isShortHumanCue = !isExplicitDoc && !isHeading && !isDivider && charLen <= 280 && (endsWithCue || startsWithInstruction);

  return {
    text,
    charLen,
    wordCount,
    lineCount,
    isDivider,
    isHeading,
    isEmailHeader,
    isExplicitDoc,
    isSingleLongDoc,
    isShortHumanCue,
  };
}

/**
 * Strips long pasted document blocks (markdown docs, multi-paragraph prose,
 * blockquotes, tables, email forwards) while preserving surrounding instructions.
 */
function stripLongDocumentBlocks(text) {
  const rawBlocks = text.split(/\n\s*\n+/).map((b) => b.trim()).filter(Boolean);
  if (rawBlocks.length === 0) return '';

  const blocks = rawBlocks.map(classifyBlock);
  const remove = new Array(blocks.length).fill(false);

  // 1. Mark explicit document blocks, single long blocks, and email bodies.
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (b.isExplicitDoc || b.isSingleLongDoc) {
      remove[i] = true;
      if (b.isEmailHeader) {
        let k = i + 1;
        while (k < blocks.length && !blocks[k].isShortHumanCue) {
          remove[k] = true;
          k += 1;
        }
      }
    }
  }

  // 2. Mark markdown heading sections whose combined text looks like a pasted doc.
  for (let i = 0; i < blocks.length; i += 1) {
    if (!blocks[i].isHeading || remove[i]) continue;
    let j = i + 1;
    let totalChars = blocks[i].charLen;
    while (j < blocks.length && !blocks[j].isShortHumanCue) {
      totalChars += blocks[j].charLen;
      j += 1;
    }
    const spanLen = j - i;
    if (totalChars >= 250 || (spanLen >= 2 && totalChars >= 180)) {
      for (let k = i; k < j; k += 1) remove[k] = true;
    }
  }

  // 3. Mark contiguous multi-paragraph pasted prose runs (>= 2 non-instruction blocks).
  let i = 0;
  while (i < blocks.length) {
    if (remove[i] || blocks[i].isShortHumanCue) {
      i += 1;
      continue;
    }
    let j = i;
    let totalChars = 0;
    let proseBlocks = 0;
    while (j < blocks.length && !remove[j] && !blocks[j].isShortHumanCue) {
      totalChars += blocks[j].charLen;
      if (!blocks[j].isDivider) proseBlocks += 1;
      j += 1;
    }
    const avgChars = proseBlocks > 0 ? totalChars / proseBlocks : 0;
    if ((proseBlocks >= 2 && totalChars >= 400 && avgChars >= 120) || (proseBlocks >= 3 && totalChars >= 350)) {
      for (let k = i; k < j; k += 1) remove[k] = true;
    }
    i = j > i ? j : i + 1;
  }

  // 4. Clean up orphan dividers or headings adjacent to removed document blocks.
  for (let idx = 0; idx < blocks.length; idx += 1) {
    if (remove[idx]) continue;
    if (blocks[idx].isDivider || blocks[idx].isHeading) {
      const prevRemoved = idx > 0 && remove[idx - 1];
      const nextRemoved = idx + 1 < blocks.length && remove[idx + 1];
      if (prevRemoved || nextRemoved) remove[idx] = true;
    }
  }

  return blocks
    .filter((_b, idx) => !remove[idx])
    .map((b) => b.text)
    .join('\n\n');
}

/**
 * Extracts the human instruction / intent from a raw user prompt by stripping
 * fenced code blocks, structured JSON payloads, log/stack-trace runs, and
 * long pasted document blocks while preserving surrounding instructions.
 *
 * Pure, fast, zero-dependency, and returns `''` when no human intent remains.
 */
export function extractUserIntent(prompt) {
  const normalized = String(prompt ?? '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return '';

  let text = stripFencedCodeBlocks(normalized);
  text = stripTaggedDocumentBlocks(text);
  text = stripStructuredJson(text);
  text = stripLogRuns(text);
  text = stripLongDocumentBlocks(text);

  const cleaned = text
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!cleaned || !/[\p{L}\p{N}]/u.test(cleaned)) {
    return '';
  }

  return cleaned;
}
