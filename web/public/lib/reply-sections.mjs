/**
 * Sectioned streaming replies (`reviewCards: always`).
 *
 * The agent declares its section plan first, then writes each section as its own tag, so the UI can
 * show queued slots, stream the section being written, and render finished sections in place:
 *
 *   <reply id="retry_policy" rev="1" sections="tldr,flow,risks,questions">
 *   <tldr>Use idempotency keys; retries become safe.</tldr>
 *   <flow title="Write path">Client -> API -> Key store -> DB</flow>
 *   <risks>high: Keys expire before slow retries finish.</risks>
 *   <questions>[{"id":"ttl","kind":"single_choice","text":"Key TTL?","impact":"Longer uses more storage.","options":["24h","48h"],"recommended":"24h"}]</questions>
 *   </reply>
 *
 * Bodies use stream-friendly line syntax (see SECTION_SYNTAX). A closed reply converts to a
 * normalized v1 review object (`replyToReview`) so validation, questions, notes, lazy evidence and
 * replay protection reuse the existing review pipeline. Pure ESM: shared by the browser and Node.
 */

export const REPLY_SECTION_KINDS = Object.freeze([
  'tldr', 'bullets', 'flow', 'sequence', 'comparison', 'metrics', 'diff', 'risks', 'details', 'questions',
]);
export const VISUAL_SECTION_KINDS = Object.freeze(['bullets', 'flow', 'sequence', 'comparison', 'metrics', 'diff']);
/** Sections whose partial body is readable as it streams; the rest show a "Preparing…" skeleton. */
export const TEXT_SECTION_KINDS = Object.freeze(['tldr', 'bullets', 'risks', 'details', 'metrics']);

export const SECTION_LABELS = Object.freeze({
  tldr: 'TL;DR', bullets: 'Key points', flow: 'Diagram', sequence: 'Sequence', comparison: 'Comparison', metrics: 'Numbers',
  diff: 'Change', risks: 'Risks', details: 'Details', questions: 'Questions',
});

export const SECTION_SYNTAX = Object.freeze({
  tldr: '1-3 short lines: the answer itself',
  bullets: 'up to 4 lines starting with "- "',
  flow: 'one chain per line, "A -> B -> C" (use "A -label-> B" for edge labels), or one step per line; labels of 6 words or fewer, put explanations/prose in <details>',
  sequence: 'one message per line, "A -msg-> B" (same arrow syntax as flow); labels of 6 words or fewer, put explanations/prose in <details>',
  comparison: 'markdown table: header "| Option | Criterion | ... |", one row per option (2-6), mark the pick with recommended="<option>"',
  metrics: 'up to 6 lines "label: value"',
  diff: 'lines starting "- " (before) and "+ " (after)',
  risks: 'up to 6 lines "severity: text" (low|medium|high|critical); end with "(consent)" when the user must approve',
  details: '"## Title :: one-line summary" then the supporting evidence lines (expands on demand)',
  questions: 'JSON array: [{"id","kind":"single_choice|multi_choice|confirm|short_text","text","impact","options"?,"recommended"?}]',
});

const KIND_SET = new Set(REPLY_SECTION_KINDS);
const MAX_VISUALS = 2;
const clean = (v) => (typeof v === 'string' ? v.trim() : '');

/**
 * Per-field character limits of a v1 review (enforced by src/domain/review.mjs).
 * Sectioned replies never tell the model these limits, so replyToReview fits every
 * field to them; one long line must not discard the whole review card.
 */
export const REVIEW_LIMITS = Object.freeze({
  text: 240,
  thesis: 480,
  title: 120,
  criterion: 80,
  label: 100,
  diff: 800,
  detail: 500,
  shortAnswer: 500,
});

/** Trim `value` to at most `max` characters, cutting at a word boundary and marking the cut with `…`. */
export function fitText(value, max) {
  const s = clean(value);
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
const slug = (v, fallback) => {
  const s = clean(v).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  return /^[a-z0-9]/.test(s) ? s : fallback;
};

function parseAttrs(raw) {
  const attrs = {};
  for (const m of String(raw ?? '').matchAll(/([a-zA-Z_][\w-]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    attrs[m[1]] = m[3] ?? m[4] ?? m[5] ?? '';
  }
  return attrs;
}

/** Locate fenced code ranges so examples inside ``` are never parsed as live replies. */
function fencedRanges(text) {
  const ranges = [];
  const re = /^ {0,3}```/gm;
  let open = null;
  for (let m; (m = re.exec(text)); ) {
    if (open == null) open = m.index;
    else { ranges.push([open, m.index]); open = null; }
  }
  if (open != null) ranges.push([open, text.length]);
  return ranges;
}

/**
 * Progressive parse of the latest `<reply>` (tolerates streaming / truncation).
 * @returns {null | { id, rev, plan: string[], sections: Array<{kind, attrs, body, closed}>, closed: boolean,
 *   active: string|null, before: string, after: string }}
 */
export function parseReplySections(input) {
  const text = String(input ?? '').replace(/\r\n?/g, '\n');
  const fences = fencedRanges(text);
  const inFence = (i) => fences.some(([a, b]) => i > a && i < b);
  let start = -1;
  let openMatch = null;
  for (const m of text.matchAll(/<reply(\s[^>]*)?>/g)) {
    if (!inFence(m.index)) { start = m.index; openMatch = m; }
  }
  if (start < 0) {
    // A tag still streaming in ("<reply sect") counts as a reply being prepared.
    const tail = /<reply(\s[^>]*)?$/.exec(text);
    if (tail && !inFence(tail.index)) {
      return { id: null, rev: 1, plan: [], sections: [], closed: false, active: null, before: text.slice(0, tail.index), after: '' };
    }
    return null;
  }
  const attrs = parseAttrs(openMatch[1]);
  const bodyStart = start + openMatch[0].length;
  const endIdx = text.indexOf('</reply>', bodyStart);
  const closed = endIdx >= 0;
  const body = text.slice(bodyStart, closed ? endIdx : text.length);
  const plan = clean(attrs.sections).split(/[\s,]+/).map((k) => k.toLowerCase()).filter((k) => KIND_SET.has(k));
  const sections = [];
  const re = /<([a-z]+)(\s[^>]*)?>/g;
  let m;
  let cursor = 0;
  while ((m = re.exec(body))) {
    if (m.index < cursor) continue;
    const kind = m[1].toLowerCase();
    if (!KIND_SET.has(kind)) continue;
    const contentStart = m.index + m[0].length;
    const close = body.indexOf(`</${kind}>`, contentStart);
    if (close < 0) {
      sections.push({ kind, attrs: parseAttrs(m[2]), body: body.slice(contentStart).replace(/<\/?[a-z]*$/i, ''), closed: false });
      cursor = body.length;
      break;
    }
    sections.push({ kind, attrs: parseAttrs(m[2]), body: body.slice(contentStart, close), closed: true });
    cursor = close + kind.length + 3;
    re.lastIndex = cursor;
  }
  const last = sections.at(-1);
  let active = !closed && last && !last.closed ? last.kind : null;
  if (!closed && !active) {
    // A section tag still streaming in ("<flow title=\"Wr") is already being prepared.
    const tail = /<([a-z]+)(\s[^>]*)?$/.exec(body.slice(cursor));
    if (tail && KIND_SET.has(tail[1])) active = tail[1];
  }
  return {
    id: clean(attrs.id) || null,
    rev: Number.isSafeInteger(Number(attrs.rev)) && Number(attrs.rev) > 0 ? Number(attrs.rev) : 1,
    plan: plan.length ? plan : [...new Set(sections.map((s) => s.kind))],
    sections,
    closed,
    active,
    before: text.slice(0, start).trim(),
    after: closed ? text.slice(endIdx + '</reply>'.length).trim() : '',
  };
}

const lines = (body) => String(body ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
const stripBullet = (l) => l.replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim();

/** Bullets section → string items (≤4). */
export function parseBullets(body) {
  return lines(body).map(stripBullet).filter(Boolean).slice(0, 4);
}

/** Flow section → { nodes:[{label}], edges:[{from,to,label?}] } using node labels as keys. */
export function parseFlow(body) {
  const nodes = [];
  const edges = [];
  const add = (label) => { if (label && !nodes.includes(label)) nodes.push(label); return label; };
  for (const raw of lines(body)) {
    // Arrows need surrounding spaces ("A -> B", "A -retry-> B"), so hyphenated names stay intact.
    const line = stripBullet(raw).replace(/\s*→\s*/g, ' -> ');
    const parts = line.split(/\s+(-(?:[^\s>][^>\n]*?-)?>)\s+/);
    if (parts.length === 1) { add(clean(parts[0])); continue; }
    let prev = add(clean(parts[0]));
    for (let i = 1; i + 1 < parts.length; i += 2) {
      const label = clean(parts[i].slice(1, -1).replace(/-+$/, ''));
      const next = add(clean(parts[i + 1]));
      if (prev && next) edges.push(label ? { from: prev, to: next, label } : { from: prev, to: next });
      prev = next;
    }
  }
  return { nodes: nodes.slice(0, 12), edges: edges.filter((e) => nodes.indexOf(e.from) < 12 && nodes.indexOf(e.to) < 12).slice(0, 20) };
}

/** Sequence section → { participants: string[], messages: [{from,to,label?}] } using the same arrow syntax as flow. */
export function parseSequence(body) {
  const { nodes, edges } = parseFlow(body);
  return { participants: nodes, messages: edges };
}

/** Comparison section (markdown table) → { criteria, options:[{label, values}] }. */
export function parseComparison(body) {
  const rows = lines(body).filter((l) => l.includes('|') && !/^\|?\s*:?-{3,}/.test(l))
    .map((l) => l.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()));
  if (rows.length < 2) return { criteria: [], options: [] };
  const [header, ...data] = rows;
  const criteria = header.slice(1).filter(Boolean).slice(0, 6);
  const options = data.filter((r) => r[0]).slice(0, 6).map((r) => ({
    label: r[0].replace(/\s*\*+$/, '').replace(/^\*+|\*+$/g, '').trim(),
    starred: /\*\s*$/.test(r[0]),
    values: criteria.map((_, i) => r[i + 1] || '—'),
  }));
  return { criteria, options };
}

/** Metrics section → [{label, value}] (≤6). */
export function parseMetrics(body) {
  return lines(body).map(stripBullet).map((l) => {
    const i = l.indexOf(':');
    return i > 0 ? { label: l.slice(0, i).trim(), value: l.slice(i + 1).trim() } : null;
  }).filter((m) => m && m.label && m.value).slice(0, 6);
}

/** Diff section → { before, after }. */
export function parseDiff(body) {
  const before = [];
  const after = [];
  for (const l of String(body ?? '').split('\n')) {
    if (/^\s*-\s?/.test(l)) before.push(l.replace(/^\s*-\s?/, ''));
    else if (/^\s*\+\s?/.test(l)) after.push(l.replace(/^\s*\+\s?/, ''));
  }
  return { before: before.join('\n').trim(), after: after.join('\n').trim() };
}

/** Risks section → [{severity, text, requires_consent}] (≤6). */
export function parseRisks(body) {
  return lines(body).map(stripBullet).map((l) => {
    const m = /^(low|medium|high|critical)\s*(!)?\s*[:\-–]\s*(.+)$/i.exec(l);
    if (!m) return null;
    let text = m[3].trim();
    const consent = Boolean(m[2]) || /\((?:consent|approve|approval)\)\s*$/i.test(text);
    text = text.replace(/\s*\((?:consent|approve|approval)\)\s*$/i, '').trim();
    return text ? { severity: m[1].toLowerCase(), text, requires_consent: consent } : null;
  }).filter(Boolean).slice(0, 6);
}

/** Details section → [{title, summary, body}] (≤8). */
export function parseDetails(body) {
  const out = [];
  let cur = null;
  for (const raw of String(body ?? '').split('\n')) {
    const h = /^\s*#{1,6}\s+(.+)$/.exec(raw);
    if (h) {
      const [title, ...rest] = h[1].split('::');
      cur = { title: fitText(title, REVIEW_LIMITS.title), summary: clean(rest.join('::')), body: [] };
      out.push(cur);
    } else if (cur && raw.trim()) cur.body.push(raw.trim());
  }
  return out.filter((d) => d.title).slice(0, 8).map((d) => ({
    title: d.title,
    summary: fitText((d.summary || d.body[0] || d.title).replace(/[\r\n]+/g, ' '), REVIEW_LIMITS.text),
    body: d.body.join('\n'),
  }));
}

/** Questions section → raw question objects, or null while the JSON is incomplete/invalid. */
export function parseQuestionsBody(body) {
  const trimmed = clean(body).replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1').trim();
  try {
    const data = JSON.parse(trimmed);
    const list = Array.isArray(data) ? data : Array.isArray(data?.questions) ? data.questions : null;
    return list ? list.filter((q) => q && typeof q === 'object').slice(0, 3) : null;
  } catch {
    return null;
  }
}

/** Build one normalized v1 block for a finished visual section, or null when it has no content. */
export function sectionToBlock(section, index = 0) {
  const kind = section.kind;
  const id = `${kind}_${index + 1}`;
  const L = REVIEW_LIMITS;
  const title = fitText(section.attrs?.title, L.title);
  const withTitle = (block) => (title ? { ...block, title } : block);
  switch (kind) {
    case 'bullets': {
      const items = parseBullets(section.body).map((b) => fitText(b, L.text));
      return items.length ? withTitle({ kind, target_id: id, items }) : null;
    }
    case 'flow': {
      const { nodes, edges } = parseFlow(section.body);
      if (!nodes.length) return null;
      const ids = new Map(nodes.map((label, i) => [label, `${id}_n${i + 1}`]));
      return withTitle({
        kind, target_id: id,
        nodes: nodes.map((label) => ({ target_id: ids.get(label), label: fitText(label, L.text) })),
        ...(edges.length
          ? {
            edges: edges.map((e, i) => ({
              target_id: `${id}_e${i + 1}`,
              from: ids.get(e.from),
              to: ids.get(e.to),
              ...(e.label ? { label: fitText(e.label, L.text) } : {}),
            })),
          }
          : {}),
      });
    }
    case 'sequence': {
      const { participants, messages } = parseSequence(section.body);
      if (!participants.length) return null;
      const ids = new Map(participants.map((label, i) => [label, `${id}_p${i + 1}`]));
      return withTitle({
        kind, target_id: id,
        participants: participants.map((label) => ({ target_id: ids.get(label), label: fitText(label, L.text) })),
        ...(messages.length
          ? {
            messages: messages.map((m, i) => ({
              target_id: `${id}_m${i + 1}`,
              from: ids.get(m.from),
              to: ids.get(m.to),
              ...(m.label ? { label: fitText(m.label, L.text) } : {}),
            })),
          }
          : {}),
      });
    }
    case 'comparison': {
      const { criteria, options } = parseComparison(section.body);
      if (!criteria.length || options.length < 2) return null;
      const used = new Set();
      const opts = options.map((o, i) => {
        let oid = slug(o.label, `opt_${i + 1}`);
        while (used.has(oid)) oid = `${oid}_${i + 1}`;
        used.add(oid);
        return { id: oid, label: fitText(o.label, L.label), target_id: `${id}_${oid}`, values: o.values.map((v) => fitText(v, L.text) || '—'), starred: o.starred, full: o.label };
      });
      const wanted = clean(section.attrs?.recommended).toLowerCase();
      const pick = opts.find((o) => wanted && (o.full.toLowerCase() === wanted || o.label.toLowerCase() === wanted || o.id === slug(wanted, ''))) ?? opts.find((o) => o.starred);
      return withTitle({
        kind, target_id: id, criteria: criteria.map((c) => fitText(c, L.criterion)),
        options: opts.map(({ starred, full, ...o }) => o),
        ...(pick ? { recommended: pick.id } : {}),
      });
    }
    case 'metrics': {
      const items = parseMetrics(section.body);
      return items.length ? withTitle({ kind, target_id: id, items: items.map((m, i) => ({ target_id: `${id}_m${i + 1}`, label: fitText(m.label, L.label), value: fitText(m.value, L.label) })) }) : null;
    }
    case 'diff': {
      const { before, after } = parseDiff(section.body);
      return before && after ? withTitle({ kind, target_id: id, before: fitText(before, L.diff), after: fitText(after, L.diff) }) : null;
    }
    default:
      return null;
  }
}

const QUESTION_KINDS = new Set(['single_choice', 'multi_choice', 'confirm', 'short_text']);

function normalizeQuestion(q, i, defaultTarget, consentTarget, targets) {
  const L = REVIEW_LIMITS;
  const fitOption = (o) => fitText(typeof o === 'string' ? o : o?.label, L.label);
  const options = Array.isArray(q.options) ? [...new Set(q.options.map(fitOption).filter(Boolean))].slice(0, 8) : [];
  let kind = clean(q.kind ?? q.type).toLowerCase();
  if (!QUESTION_KINDS.has(kind)) kind = options.length ? 'single_choice' : 'short_text';
  if ((kind === 'single_choice' || kind === 'multi_choice') && !options.length) kind = 'short_text';
  const consent = kind === 'confirm' || q.requires_consent === true;
  const target = targets.has(q.target_id) ? q.target_id : consent && consentTarget ? consentTarget : defaultTarget;
  const out = {
    id: slug(q.id, `q${i + 1}`),
    target_id: target,
    kind,
    text: fitText(q.text ?? q.question, L.text) || `Question ${i + 1}`,
    impact: fitText(q.impact, L.text) || 'Shapes the next step.',
  };
  if (kind === 'single_choice' || kind === 'multi_choice') {
    out.options = options;
    // Recommendations name options by their full text; map them through the same fit.
    const rec = kind === 'multi_choice'
      ? (Array.isArray(q.recommended) ? [...new Set(q.recommended.map(fitOption))] : null)
      : (typeof q.recommended === 'string' ? fitOption(q.recommended) : null);
    const valid = (v) => (kind === 'multi_choice' ? Array.isArray(v) && v.length > 0 && v.every((x) => options.includes(x)) : options.includes(v));
    if (valid(rec)) out.recommended = rec;
    if (q.allowOther === true && kind === 'single_choice') out.allowOther = true;
  } else if (kind === 'short_text' && typeof q.recommended === 'string' && q.recommended.trim()) {
    out.recommended = fitText(q.recommended, L.shortAnswer);
  }
  if (consent && kind !== 'confirm') out.requires_consent = true;
  return out;
}

/**
 * Convert a closed reply into a normalized v1 review object (validated by the caller).
 * Keeps the first two visual sections, requires a TL;DR, and assigns stable target ids.
 */
export function replyToReview(parsed) {
  if (!parsed?.closed) return null;
  const tldr = parsed.sections.find((s) => s.kind === 'tldr' && s.closed);
  const thesisLines = lines(tldr?.body).slice(0, 3);
  const perLine = Math.floor((REVIEW_LIMITS.thesis - (thesisLines.length - 1)) / Math.max(1, thesisLines.length));
  const fullThesis = thesisLines.join('\n');
  const thesis = fullThesis.length <= REVIEW_LIMITS.thesis ? fullThesis : thesisLines.map((l) => fitText(l, perLine)).join('\n');
  if (!thesis) return null;
  const blocks = [];
  let visualIndex = 0;
  for (const s of parsed.sections) {
    if (!s.closed || !VISUAL_SECTION_KINDS.includes(s.kind) || blocks.length >= MAX_VISUALS) continue;
    const block = sectionToBlock(s, visualIndex++);
    if (block) blocks.push(block);
  }
  const risks = parsed.sections.filter((s) => s.kind === 'risks' && s.closed).flatMap((s) => parseRisks(s.body)).slice(0, 6)
    .map((r, i) => ({ target_id: `risk_${i + 1}`, severity: r.severity, text: fitText(r.text, REVIEW_LIMITS.text), ...(r.requires_consent ? { requires_consent: true } : {}) }));
  const disclosures = parsed.sections.filter((s) => s.kind === 'details' && s.closed).flatMap((s) => parseDetails(s.body)).slice(0, 8)
    .map((d, i) => ({ target_id: `detail_${i + 1}`, title: fitText(d.title, REVIEW_LIMITS.title), summary: fitText(d.summary, REVIEW_LIMITS.text) }));
  const targets = new Set(['tldr']);
  const collect = (o) => { if (o?.target_id) targets.add(o.target_id); };
  for (const b of blocks) {
    collect(b);
    for (const c of [...(b.nodes ?? []), ...(b.edges ?? []), ...(b.participants ?? []), ...(b.messages ?? []), ...(b.options ?? [])]) collect(c);
    for (const m of b.items ?? []) if (typeof m === 'object') collect(m);
  }
  risks.forEach(collect);
  disclosures.forEach(collect);
  const defaultTarget = blocks[0]?.target_id ?? risks[0]?.target_id ?? disclosures[0]?.target_id ?? null;
  const consentTarget = risks.find((r) => r.requires_consent)?.target_id ?? null;
  const rawQuestions = parsed.sections.filter((s) => s.kind === 'questions' && s.closed).flatMap((s) => parseQuestionsBody(s.body) ?? []);
  const seen = new Set();
  const questions = defaultTarget || consentTarget
    ? rawQuestions.map((q, i) => normalizeQuestion(q, i, defaultTarget ?? consentTarget, consentTarget, targets))
      .filter((q) => (seen.has(q.id) ? false : seen.add(q.id))).slice(0, 3)
    : [];
  return {
    v: 1,
    id: slug(parsed.id, 'reply'),
    rev: parsed.rev,
    thesis,
    blocks,
    ...(risks.length ? { risks } : {}),
    ...(disclosures.length ? { disclosures } : {}),
    ...(questions.length ? { questions } : {}),
  };
}

/** Evidence text for one details entry of a reply (used for lazy disclosure expansion). */
export function replyDetailBody(text, title) {
  const parsed = parseReplySections(text);
  if (!parsed) return '';
  const want = clean(title).toLowerCase();
  for (const s of parsed.sections) {
    if (s.kind !== 'details' || !s.closed) continue;
    const hit = parseDetails(s.body).find((d) => d.title.toLowerCase() === want);
    if (hit) return [hit.summary, hit.body].filter(Boolean).join('\n\n');
  }
  return '';
}

/** Plain-text rendering for terminals (CLI transcripts). */
export function replyToPlainText(text) {
  const parsed = parseReplySections(text);
  if (!parsed) return String(text ?? '');
  const out = [];
  if (parsed.before) out.push(parsed.before);
  for (const s of parsed.sections) {
    const label = s.attrs?.title || SECTION_LABELS[s.kind] || s.kind;
    const qs = s.kind === 'questions' ? parseQuestionsBody(s.body) : null;
    const body = qs
      ? qs.map((q) => {
        const opts = Array.isArray(q.options) && q.options.length ? ` [${q.options.join(' / ')}]` : q.kind === 'confirm' ? ' [yes / no]' : '';
        const pick = q.recommended != null ? ` (suggested: ${Array.isArray(q.recommended) ? q.recommended.join(', ') : q.recommended})` : '';
        return `? ${clean(q.text ?? q.question)}${opts}${pick}`;
      }).join('\n')
      : s.body.trim();
    out.push(`${label}:\n${body.split('\n').map((l) => `  ${l.trim()}`).join('\n')}${s.closed ? '' : '\n  …'}`);
  }
  if (!parsed.closed) out.push('(preparing response…)');
  if (parsed.after) out.push(parsed.after);
  return out.join('\n\n');
}
