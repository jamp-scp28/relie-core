import { parseReplySections, replyToReview, REVIEW_LIMITS as L } from '../../web/public/lib/reply-sections.mjs';
import { QUESTION_KINDS, validQuestionValue } from './loop-questions.mjs';

export const REVIEW_EXAMPLE = '<review>' + JSON.stringify({
  v: 1, id: 'rollout', rev: 1, thesis: 'Start with a pilot.',
  blocks: [{ kind: 'bullets', target_id: 'plan', items: ['Monitor errors before expanding.'] }],
  risks: [{ target_id: 'coverage', severity: 'high', text: 'Rare errors may go undetected.' }],
}) + '</review>';

function check(condition, field) {
  if (!condition) throw new TypeError(`Invalid review ${field}`);
}

function record(value, field, keys) {
  check(value && typeof value === 'object' && !Array.isArray(value), field);
  if (keys) {
    for (const key of Object.keys(value)) check(keys.includes(key), `${field}.${key}`);
  }
}

function text(value, field, max = L.text) {
  check(typeof value === 'string' && value.length <= max && value.trim(), field);
}

function list(value, field, max, min = 0) {
  check(Array.isArray(value) && value.length >= min && value.length <= max, field);
  return value;
}

function id(value, field, seen) {
  check(typeof value === 'string' && /^[a-zA-Z0-9][\w.:-]{0,79}$/.test(value) &&
    !Object.hasOwn(Object.prototype, value), field);
  if (seen) {
    check(!seen.has(value), `duplicate ${field}`);
    seen.add(value);
  }
}

function optionalFlag(obj, key) {
  if (Object.hasOwn(obj, key)) check(typeof obj[key] === 'boolean', key);
}

const targetFields = ['target_id', 'detail', 'evidence', 'assumption'];
const blockFields = new Map([
  ['comparison', ['criteria', 'options', 'recommended']],
  ['flow', ['nodes', 'edges']],
  ['sequence', ['participants', 'messages']],
  ['diff', ['before', 'after']],
  ['metrics', ['items']],
  ['bullets', ['items']],
]);

function target(obj, targets) {
  id(obj.target_id, 'target_id', targets);
  for (const key of ['detail', 'evidence', 'assumption']) {
    if (Object.hasOwn(obj, key)) text(obj[key], key, L.detail);
  }
}

function validateComparison(block, targets) {
  const criteria = list(block.criteria, 'criteria', 6, 1);
  for (const name of criteria) text(name, 'criterion', L.criterion);
  const ids = new Set();
  for (const option of list(block.options, 'comparison options', 6, 2)) {
    record(option, 'option', [...targetFields, 'id', 'label', 'values']);
    id(option.id, 'option id', ids);
    text(option.label, 'option label', L.label);
    if ('target_id' in option) target(option, targets);
    for (const cell of list(option.values, 'values', criteria.length, criteria.length)) {
      if (typeof cell === 'string') text(cell, 'cell');
      else {
        record(cell, 'cell', [...targetFields, 'value']);
        target(cell, targets);
        text(cell.value, 'cell value');
      }
    }
  }
  if ('recommended' in block) check(ids.has(block.recommended), 'comparison recommendation');
}

function validateBlock(block, targets) {
  const fields = blockFields.get(block?.kind);
  check(fields, 'block kind');
  record(block, 'block', [...targetFields, 'kind', 'title', ...fields]);
  target(block, targets);
  if ('title' in block) text(block.title, 'title', L.title);
  switch (block.kind) {
    case 'comparison':
      validateComparison(block, targets);
      break;
    case 'flow': {
      const nodes = new Set();
      for (const node of list(block.nodes, 'nodes', 12, 1)) {
        record(node, 'node', [...targetFields, 'label']);
        target(node, targets);
        nodes.add(node.target_id);
        text(node.label, 'node label');
      }
      for (const edge of list(block.edges === undefined ? [] : block.edges, 'edges', 20)) {
        record(edge, 'edge', [...targetFields, 'from', 'to', 'label']);
        if ('target_id' in edge) target(edge, targets);
        check(nodes.has(edge.from) && nodes.has(edge.to), 'edge endpoint');
        if ('label' in edge) text(edge.label, 'edge label');
      }
      break;
    }
    case 'sequence': {
      const participants = new Set();
      for (const participant of list(block.participants, 'participants', 12, 1)) {
        record(participant, 'participant', [...targetFields, 'label']);
        target(participant, targets);
        participants.add(participant.target_id);
        text(participant.label, 'participant label');
      }
      for (const message of list(block.messages === undefined ? [] : block.messages, 'messages', 20)) {
        record(message, 'message', [...targetFields, 'from', 'to', 'label']);
        if ('target_id' in message) target(message, targets);
        check(participants.has(message.from) && participants.has(message.to), 'message endpoint');
        if ('label' in message) text(message.label, 'message label');
      }
      break;
    }
    case 'diff':
      text(block.before, 'before', L.diff);
      text(block.after, 'after', L.diff);
      break;
    case 'metrics':
      for (const metric of list(block.items, 'metrics', 6, 1)) {
        record(metric, 'metric', [...targetFields, 'label', 'value']);
        if ('target_id' in metric) target(metric, targets);
        text(metric.label, 'metric label', L.label);
        if (!Number.isFinite(metric.value)) text(metric.value, 'metric value', L.label);
      }
      break;
    case 'bullets':
      for (const bullet of list(block.items, 'bullets', 4, 1)) text(bullet, 'bullet');
      break;
  }
}

function validateQuestion(q, targets, ids) {
  record(q, 'question', ['id', 'target_id', 'kind', 'text', 'impact', 'options',
    'recommended', 'default', 'allowOther', 'requires_consent']);
  id(q.id, 'question id', ids);
  check(targets.has(q.target_id), 'question target_id');
  check(QUESTION_KINDS.includes(q.kind), 'question kind');
  text(q.text, 'question text');
  text(q.impact, 'impact');
  optionalFlag(q, 'allowOther');
  optionalFlag(q, 'requires_consent');
  if (q.kind === 'single_choice' || q.kind === 'multi_choice') {
    for (const label of list(q.options, 'options', 8, 1)) text(label, 'option', L.label);
    check(new Set(q.options).size === q.options.length, 'duplicate option');
  } else if ('options' in q) list(q.options, 'options', 0);
  for (const key of ['default', 'recommended']) {
    if (key in q) check(validQuestionValue(q, q[key]), key);
  }
}

function validateNotes(notes, targets) {
  for (const note of list(notes, 'notes', 12)) {
    record(note, 'note', ['target_id', 'text']);
    check(targets.has(note.target_id), 'note target_id');
    text(note.text, 'note text', 500);
  }
}

function reviewTargets(review) {
  record(review, 'artifact', ['v', 'id', 'rev', 'provenance', 'thesis', 'blocks', 'risks', 'disclosures', 'questions', 'notes']);
  check(review.v === 1, 'version');
  id(review.id, 'id');
  check(Number.isSafeInteger(review.rev) && review.rev > 0, 'rev');
  text(review.thesis, 'thesis', L.thesis);
  check(review.thesis.split(/\r\n?|\n/).length <= 3, 'thesis lines');
  if ('provenance' in review) text(review.provenance, 'provenance');

  const targets = new Set();
  // Sectioned replies may carry only a TL;DR (no visual), so zero blocks is valid.
  for (const block of list(review.blocks, 'blocks', 2, 0)) validateBlock(block, targets);
  const { risks = [], disclosures = [], questions = [], notes = [] } = review;
  for (const risk of list(risks, 'risks', 6)) {
    record(risk, 'risk', [...targetFields, 'severity', 'text', 'requires_consent']);
    target(risk, targets);
    check(['low', 'medium', 'high', 'critical'].includes(risk.severity), 'severity');
    optionalFlag(risk, 'requires_consent');
    text(risk.text, 'risk text');
  }
  for (const section of list(disclosures, 'disclosures', 8)) {
    record(section, 'disclosure', ['target_id', 'title', 'summary']);
    target(section, targets);
    text(section.title, 'disclosure title', L.title);
    text(section.summary, 'summary');
    check(!/[\r\n]/.test(section.summary), 'summary lines');
  }
  const ids = new Set();
  for (const q of list(questions, 'questions', 3)) validateQuestion(q, targets, ids);
  validateNotes(notes, targets);
  check(JSON.stringify(review).length <= 16384, 'size');
  return targets;
}

/** Return the checked v1 JSON object or throw TypeError. Never repair IDs. */
export function validateReview(review) {
  reviewTargets(review);
  return review;
}

/**
 * Sectioned streaming reply example for `reviewCards: always` (see web/public/lib/reply-sections.mjs,
 * shared with the browser so server validation and UI rendering use one parser).
 */
export const REPLY_EXAMPLE = [
  '<reply id="retry_policy" rev="1" sections="tldr,flow,risks,questions">',
  '<tldr>',
  'Use idempotency keys so retries never double-write.',
  '</tldr>',
  '<flow title="Write path">',
  'Client -> API -> Key store -> DB',
  'Key store -duplicate-> Cached response',
  '</flow>',
  '<risks>',
  'high: Keys can expire before slow retries finish.',
  'medium: Schema change needs a migration on prod. (consent)',
  '</risks>',
  '<questions>',
  '[{"id":"ttl","kind":"single_choice","text":"Key lifetime?","impact":"Longer is safer but uses more storage.","options":["24h","48h"],"recommended":"24h"},{"id":"migrate","kind":"confirm","text":"Run the prod migration?","impact":"Required before deploy."}]',
  '</questions>',
  '</reply>',
].join('\n');

/** Convert the latest closed `<reply>` into a validated v1 review, or null. */
export function parseReplyReview(text) {
  if (typeof text !== 'string' || !text.includes('<reply')) return null;
  try {
    const review = replyToReview(parseReplySections(text));
    return review ? validateReview(review) : null;
  } catch {
    return null;
  }
}

/** Parse only the latest review (or closed sectioned `<reply>`). Leave malformed or streaming text to Markdown. */
export function parseReview(text) {
  if (typeof text !== 'string') return null;
  const start = text.lastIndexOf('<review>');
  if (start < 0) return parseReplyReview(text);
  const end = text.indexOf('</review>', start);
  if (end < 0 || end - start > 32768) return null;
  const inner = text.slice(start + '<review>'.length, end).trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(inner);
  try {
    return validateReview(JSON.parse(fenced?.[1] ?? inner));
  } catch {
    return null;
  }
}

/** Validate a minimal submission against the server's current artifact. */
export function validateReviewDelta(review, delta) {
  const targets = reviewTargets(review);
  record(delta, 'delta', ['artifact_id', 'rev', 'answers', 'accept_defaults', 'notes', 'override']);
  check(delta.artifact_id === review.id && delta.rev === review.rev, 'stale artifact_id or rev');
  optionalFlag(delta, 'accept_defaults');
  const { answers = {}, notes = [] } = delta;
  record(answers, 'answers');
  const questions = new Map((review.questions ?? []).map(q => [q.id, q]));
  for (const [key, value] of Object.entries(answers)) {
    const q = questions.get(key);
    check(q, 'answer id');
    if (q.allowOther && q.options?.length && value && typeof value === 'object' && !Array.isArray(value)) {
      record(value, 'custom answer', ['other']);
      text(value.other, 'other', 500);
    } else {
      check(validQuestionValue(q, value), 'answer');
    }
  }
  if (delta.accept_defaults) {
    check(questions.size > 0, 'defaults without questions');
    const consent = (review.risks ?? []).filter(r => r.requires_consent);
    for (const risk of consent) {
      check([...questions.values()].some(q => q.target_id === risk.target_id && Object.hasOwn(answers, q.id)),
        'missing explicit risk consent answer');
    }
    for (const q of questions.values()) {
      if (Object.hasOwn(answers, q.id)) continue;
      check(!q.requires_consent && !consent.some(r => r.target_id === q.target_id), 'explicit consent required');
      check('default' in q || 'recommended' in q, 'missing default');
    }
  }
  validateNotes(notes, targets);
  if ('override' in delta) text(delta.override, 'override', 1000);
  check(delta.accept_defaults || Object.keys(answers).length || notes.length || delta.override, 'empty delta');
  return delta;
}
