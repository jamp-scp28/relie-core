import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseBullets,
  parseComparison,
  parseDetails,
  parseDiff,
  parseFlow,
  parseMetrics,
  parseQuestionsBody,
  parseReplySections,
  parseRisks,
  parseSequence,
  REPLY_SECTION_KINDS,
  replyDetailBody,
  replyToPlainText,
  replyToReview,
  SECTION_LABELS,
  SECTION_SYNTAX,
  sectionToBlock,
  VISUAL_SECTION_KINDS,
} from '../web/public/lib/reply-sections.mjs';
import { extractReviewBlocks } from '../web/public/lib/review-stream.mjs';
import { renderMarkdown } from '../web/public/lib/markdown.mjs';
import { parseReview, REPLY_EXAMPLE } from '../src/domain/review.mjs';
import { buildTurnNote, CHAT_REVIEW_ALWAYS_RULE, CHAT_REVIEW_RULE } from '../src/app/turn-note.mjs';
import { createReviewActions } from '../src/app/review-actions.mjs';
import { detailFromTurn } from '../src/app/review-actions.mjs';
import { formatSession } from '../src/api/cli/format.mjs';
import { openChatModal } from '../web/public/components/chat-modal.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';
import { byClass, createReviewFlowHarness, textOf, withDom } from './fixtures/review-flow.mjs';

const REPLY_WITH_DETAILS = [
  '<reply id="cache_plan" rev="1" sections="tldr,comparison,details,questions">',
  '<tldr>Cache reads in Redis; keep writes direct.</tldr>',
  '<comparison title="Options" recommended="Redis">',
  '| Option | Latency | Cost |',
  '|---|---|---|',
  '| Redis | 2ms | $$ |',
  '| In-process | 0.1ms | $ |',
  '</comparison>',
  '<details>',
  '## Load test :: p95 dropped from 180ms to 40ms',
  'Ran 10k rps for 5 minutes against staging.',
  '</details>',
  '<questions>[{"id":"ttl","kind":"single_choice","text":"TTL?","impact":"Staleness vs hit rate.","options":["60s","300s"],"recommended":"60s"}]</questions>',
  '</reply>',
].join('\n');

describe('reply sections: line syntax parsers', () => {
  it('parses bullets, flows (labels, hyphenated names), tables, metrics, diffs, risks, details and questions', () => {
    assert.deepEqual(parseBullets('- one\n* two\n3. three\n- four\n- five'), ['one', 'two', 'three', 'four']);

    const flow = parseFlow('Client -> Key-store -retry-> DB\nDB → Cache');
    assert.deepEqual(flow.nodes, ['Client', 'Key-store', 'DB', 'Cache']);
    assert.deepEqual(flow.edges, [
      { from: 'Client', to: 'Key-store' },
      { from: 'Key-store', to: 'DB', label: 'retry' },
      { from: 'DB', to: 'Cache' },
    ]);
    assert.deepEqual(parseFlow('Scan\nPlan\nShip').edges, []);

    const seq = parseSequence('Client -request-> Key-store -retry-> DB\nDB → Client\nClient -ping-> Client\nClient -request-> Key-store');
    assert.deepEqual(seq.participants, ['Client', 'Key-store', 'DB']);
    assert.deepEqual(seq.messages, [
      { from: 'Client', to: 'Key-store', label: 'request' },
      { from: 'Key-store', to: 'DB', label: 'retry' },
      { from: 'DB', to: 'Client' },
      { from: 'Client', to: 'Client', label: 'ping' },
      { from: 'Client', to: 'Key-store', label: 'request' },
    ]);
    assert.deepEqual(parseSequence('Alice\nBob'), { participants: ['Alice', 'Bob'], messages: [] });
    assert.deepEqual(parseSequence(''), { participants: [], messages: [] });

    const many = Array.from({ length: 14 }, (_, i) => `P${i} -m${i}-> P${i + 1}`).join('\n');
    const capped = parseSequence(many);
    assert.equal(capped.participants.length, 12);
    assert.ok(capped.messages.every((m) => capped.participants.includes(m.from) && capped.participants.includes(m.to)));

    const cmp = parseComparison('| Option | Speed |\n|---|---|\n| A* | fast |\n| B | slow |');
    assert.deepEqual(cmp.criteria, ['Speed']);
    assert.equal(cmp.options[0].label, 'A');
    assert.equal(cmp.options[0].starred, true);

    assert.deepEqual(parseMetrics('p95: 40ms\nnot a metric\nerrors: 0'), [{ label: 'p95', value: '40ms' }, { label: 'errors', value: '0' }]);
    assert.deepEqual(parseDiff('- old line\n+ new line'), { before: 'old line', after: 'new line' });
    assert.deepEqual(parseRisks('high: Data loss (consent)\ncritical!: Prod outage\nnoise'), [
      { severity: 'high', text: 'Data loss', requires_consent: true },
      { severity: 'critical', text: 'Prod outage', requires_consent: true },
    ]);
    assert.deepEqual(parseDetails('## Why :: short reason\nline a\nline b'), [{ title: 'Why', summary: 'short reason', body: 'line a\nline b' }]);
    assert.equal(parseQuestionsBody('[{"id":"q1","text":"Go?"'), null); // still streaming
    assert.equal(parseQuestionsBody('[{"id":"q1","text":"Go?"}]').length, 1);
  });
});

describe('reply sections: progressive parse', () => {
  it('knows the plan up front, which section is being written, and ignores fenced examples', () => {
    const partial = REPLY_EXAMPLE.slice(0, REPLY_EXAMPLE.indexOf('Key store -duplicate'));
    const p = parseReplySections(`Checked the repo.\n${partial}`);
    assert.deepEqual(p.plan, ['tldr', 'flow', 'risks', 'questions']);
    assert.equal(p.active, 'flow');
    assert.equal(p.closed, false);
    assert.deepEqual(p.sections.map((s) => [s.kind, s.closed]), [['tldr', true], ['flow', false]]);
    assert.equal(p.before, 'Checked the repo.');

    // A section tag still arriving counts as "being prepared".
    const tagTail = REPLY_EXAMPLE.slice(0, REPLY_EXAMPLE.indexOf('<flow') + 12);
    assert.equal(parseReplySections(tagTail).active, 'flow');

    // The reply tag itself streaming in still counts as a reply.
    assert.deepEqual(parseReplySections('ok <reply sections="tl').sections, []);
    assert.equal(parseReplySections('```\n<reply sections="tldr"><tldr>x</tldr></reply>\n```'), null);
  });
});

describe('reply sections: conversion to the review pipeline', () => {
  it('converts a closed reply into a validated v1 review with stable targets', () => {
    const review = parseReview(REPLY_EXAMPLE);
    assert.ok(review);
    assert.equal(review.id, 'retry_policy');
    assert.equal(review.thesis, 'Use idempotency keys so retries never double-write.');
    assert.equal(review.blocks[0].kind, 'flow');
    assert.equal(review.blocks[0].title, 'Write path');
    assert.equal(review.blocks[0].edges[0].target_id, 'flow_1_e1');
    assert.equal(review.risks[1].requires_consent, true);
    // Confirm questions attach to the consent risk so consent is satisfied by answering them.
    assert.equal(review.questions.find((q) => q.id === 'migrate').target_id, review.risks[1].target_id);

    const cache = parseReview(REPLY_WITH_DETAILS);
    assert.equal(cache.blocks[0].recommended, 'redis');
    assert.equal(cache.disclosures[0].title, 'Load test');

    assert.deepEqual(parseReview('<reply id="x" sections="tldr"><tldr>Done.</tldr></reply>').blocks, []);
    assert.equal(replyToReview(parseReplySections('<reply sections="bullets"><bullets>- a</bullets></reply>')), null);
  });

  it('converts sequence sections into validated blocks with participant and message targets', () => {
    assert.ok(REPLY_SECTION_KINDS.includes('sequence'));
    assert.ok(VISUAL_SECTION_KINDS.includes('sequence'));
    assert.equal(SECTION_LABELS.sequence, 'Sequence');

    assert.equal(sectionToBlock({ kind: 'sequence', attrs: {}, body: '   ' }, 0), null);
    assert.deepEqual(sectionToBlock({ kind: 'sequence', attrs: {}, body: 'Client\nServer' }, 0), {
      kind: 'sequence',
      target_id: 'sequence_1',
      participants: [
        { target_id: 'sequence_1_p1', label: 'Client' },
        { target_id: 'sequence_1_p2', label: 'Server' },
      ],
    });

    const reply = [
      '<reply id="auth_seq" rev="1" sections="tldr,sequence,questions">',
      '<tldr>Token exchange runs once per login.</tldr>',
      '<sequence title="Login flow">',
      'Client -POST /login-> API',
      'API -verify-> Auth-DB',
      'Auth-DB -> API',
      '</sequence>',
      '<questions>[{"id":"cache","target_id":"sequence_1_m2","kind":"confirm","text":"Cache auth lookup?","impact":"Cuts DB reads."}]</questions>',
      '</reply>',
    ].join('\n');
    const parsed = parseReplySections(reply);
    assert.deepEqual(parsed.plan, ['tldr', 'sequence', 'questions']);
    const review = parseReview(reply);
    assert.ok(review);
    assert.deepEqual(review.blocks[0], {
      kind: 'sequence',
      target_id: 'sequence_1',
      title: 'Login flow',
      participants: [
        { target_id: 'sequence_1_p1', label: 'Client' },
        { target_id: 'sequence_1_p2', label: 'API' },
        { target_id: 'sequence_1_p3', label: 'Auth-DB' },
      ],
      messages: [
        { target_id: 'sequence_1_m1', from: 'sequence_1_p1', to: 'sequence_1_p2', label: 'POST /login' },
        { target_id: 'sequence_1_m2', from: 'sequence_1_p2', to: 'sequence_1_p3', label: 'verify' },
        { target_id: 'sequence_1_m3', from: 'sequence_1_p3', to: 'sequence_1_p2' },
      ],
    });
    assert.equal(review.questions[0].target_id, 'sequence_1_m2');
  });

  it('keeps unusable replies readable and hides reply tags from Markdown', () => {
    const noTldr = extractReviewBlocks('<reply sections="bullets"><bullets>- keep me</bullets></reply>');
    assert.equal(noTldr.blocks.length, 0);
    assert.equal(noTldr.malformed, 1);
    assert.match(noTldr.text, /keep me/);
    assert.doesNotMatch(renderMarkdown(REPLY_EXAMPLE), /&lt;reply|<tldr>|Key lifetime/);
  });

  it('expands <details> evidence and accepts review submissions on reply turns', async () => {
    assert.equal(replyDetailBody(REPLY_WITH_DETAILS, 'Load test'), 'p95 dropped from 180ms to 40ms\n\nRan 10k rps for 5 minutes against staging.');
    assert.match(detailFromTurn({ turnText: REPLY_WITH_DETAILS, target: { title: 'Load test' } }), /10k rps/);

    const db = createFixture();
    try {
      createSession(db, { id: 's1', title: 'T', engine: 'claude', project: 'core' });
      addTurn(db, { session: 's1', role: 'assistant', text: REPLY_WITH_DETAILS });
      const sent = [];
      const actions = createReviewActions({ db, sendMessage: async (sid, text) => { sent.push(text); return {}; }, generateDetail: detailFromTurn });
      const evidence = await actions.expand('s1', { artifact_id: 'cache_plan', rev: 1, target_id: 'detail_1' });
      assert.match(evidence.text, /10k rps/);
      const res = await actions.submit('s1', { artifact_id: 'cache_plan', rev: 1, answers: { ttl: '60s' } });
      assert.equal(res.ok, true);
      assert.match(sent[0], /^<review-reply>\{"artifact_id":"cache_plan"/);
    } finally {
      db.close();
    }
  });

  it('prints replies as labeled sections in the CLI', () => {
    const out = formatSession({ id: 's', title: 't', engine: 'claude', status: 'idle' }, [{ role: 'assistant', text: REPLY_EXAMPLE }], { full: true });
    assert.match(out, /TL;DR:\n {2}Use idempotency keys/);
    assert.match(out, /\? Key lifetime\? \[24h \/ 48h\] \(suggested: 24h\)/);
    assert.match(replyToPlainText(REPLY_EXAMPLE.slice(0, 120)), /preparing response/);
  });
});

describe('reply sections: always-mode prompt', () => {
  it('asks for a sectioned final reply instead of prose plus a review block', () => {
    const note = buildTurnNote({ prompt: 'hi', reviewCards: 'always' });
    assert.ok(note.includes(CHAT_REVIEW_ALWAYS_RULE));
    assert.match(CHAT_REVIEW_ALWAYS_RULE, /FINAL message must be only one sectioned <reply> block/);
    assert.match(CHAT_REVIEW_ALWAYS_RULE, /narrate briefly between tool calls/);
    assert.match(CHAT_REVIEW_ALWAYS_RULE, /<flow> one chain per line/);
    assert.match(SECTION_SYNTAX.flow, /6 words or fewer/);
    assert.match(SECTION_SYNTAX.flow, /<details>/);
    assert.match(SECTION_SYNTAX.sequence, /A -msg-> B/);
    assert.match(SECTION_SYNTAX.sequence, /6 words or fewer/);
    assert.match(SECTION_SYNTAX.sequence, /<details>/);
    assert.match(CHAT_REVIEW_ALWAYS_RULE, /<sequence> /);
    assert.ok(CHAT_REVIEW_ALWAYS_RULE.includes(REPLY_EXAMPLE));
    assert.doesNotMatch(CHAT_REVIEW_ALWAYS_RULE, /<review>/);
    assert.ok(buildTurnNote({ prompt: 'hi', reviewCards: 'auto' }).includes(CHAT_REVIEW_RULE));
  });
});

describe('reply sections: chat window', () => {
  const open = (doc, harness) => openChatModal({
    doc,
    sessionId: harness.sessionId,
    pollMs: 0,
    completionSources: { slash: [], at: [] },
    fetchJson: harness.fetchJson,
  });

  it('streams planned slots: done, being written, queued; never raw tags', async () => {
    await withDom(async (doc) => {
      const harness = createReviewFlowHarness({ approvals: [], initialTurns: [{ role: 'user', text: 'Plan retries' }] });
      const partial = REPLY_EXAMPLE.slice(0, REPLY_EXAMPLE.indexOf('Key store -duplicate'));
      harness.setActivity({ activeStep: 'Responding…', partialText: partial, logs: ['Read src/api.mjs'] });
      harness.db.prepare('UPDATE sessions SET status = ? WHERE id = ?').run('running', harness.sessionId);
      let modal;
      try {
        modal = open(doc, harness);
        await modal.ready;
        const live = byClass(modal.elements.transcript, 'reply-progress')[0];
        assert.ok(live, 'live reply view rendered');
        const slots = byClass(live, 'reply-slot');
        const state = (kind) => slots.find((s) => s.dataset.kind === kind)?.className;
        assert.match(state('tldr'), /is-done/);
        assert.match(state('flow'), /is-writing/);
        assert.match(state('risks'), /is-queued/);
        assert.match(state('questions'), /is-queued/);
        assert.match(textOf(live), /Use idempotency keys/);
        assert.match(textOf(live), /Client/);
        assert.doesNotMatch(textOf(modal.elements.transcript), /<flow|<tldr|sections=/);
      } finally {
        modal?.close();
        harness.close();
      }
    });
  });

  it('shows "Preparing questions…" for a section whose body is not readable yet', async () => {
    await withDom(async (doc) => {
      const harness = createReviewFlowHarness({ approvals: [], initialTurns: [{ role: 'user', text: 'Go' }] });
      const partial = REPLY_EXAMPLE.slice(0, REPLY_EXAMPLE.indexOf('{"id":"migrate"'));
      harness.setActivity({ activeStep: 'Responding…', partialText: partial });
      harness.db.prepare('UPDATE sessions SET status = ? WHERE id = ?').run('running', harness.sessionId);
      let modal;
      try {
        modal = open(doc, harness);
        await modal.ready;
        const slot = byClass(modal.elements.transcript, 'reply-slot').find((s) => s.dataset.kind === 'questions');
        assert.match(slot.className, /is-preparing/);
        assert.match(textOf(slot), /Preparing questions…/);
        assert.doesNotMatch(textOf(slot), /"id"/);
      } finally {
        modal?.close();
        harness.close();
      }
    });
  });

  it('renders a finished reply as the interactive card and a cut-off reply as what arrived', async () => {
    await withDom(async (doc) => {
      const harness = createReviewFlowHarness({
        approvals: [],
        initialTurns: [
          { role: 'assistant', text: REPLY_EXAMPLE.slice(0, REPLY_EXAMPLE.indexOf('<risks>')) },
          { role: 'user', text: 'again' },
          { role: 'assistant', text: REPLY_EXAMPLE },
        ],
      });
      let modal;
      try {
        modal = open(doc, harness);
        await modal.ready;
        const t = modal.elements.transcript;
        const card = byClass(t, 'review-artifact');
        assert.equal(card.length, 1);
        assert.match(textOf(card[0]), /Write path/);
        assert.equal(byClass(t, 'chat-review-questions').length, 1);
        const cut = byClass(t, 'reply-progress').find((n) => /is-final/.test(n.className));
        assert.ok(cut);
        assert.match(textOf(cut), /cut off/);
        assert.doesNotMatch(textOf(cut), /Queued|Preparing/);
      } finally {
        modal?.close();
        harness.close();
      }
    });
  });

  it('shows "Preparing response…" while a non-streaming engine works', async () => {
    await withDom(async (doc) => {
      const harness = createReviewFlowHarness({ approvals: [], initialTurns: [{ role: 'user', text: 'Go' }] });
      harness.db.prepare('UPDATE sessions SET status = ?, engine = ? WHERE id = ?').run('running', 'codex', harness.sessionId);
      let modal;
      try {
        modal = open(doc, harness);
        await modal.ready;
        assert.match(textOf(modal.elements.transcript), /Preparing response…/);
      } finally {
        modal?.close();
        harness.close();
      }
    });
  });
});

describe('reply review: long lines are fitted, not rejected', () => {
  const long = (word, n) => Array.from({ length: n }, (_, i) => `${word}${i}`).join(' ');
  const reply = [
    '<reply id="long_lines" rev="1" sections="tldr,bullets,comparison,risks,details,questions">',
    '<tldr>',
    long('thesis', 60),
    long('second', 60),
    '</tldr>',
    '<bullets title="Plan">',
    `- ${long('bullet', 90)}`,
    '- short bullet',
    '</bullets>',
    '<comparison title="Pick" recommended="' + long('option', 30) + '">',
    `| Option | ${long('criterion', 20)} |`,
    '|---|---|',
    `| ${long('option', 30)} | ${long('cell', 80)} |`,
    '| Other | fine |',
    '</comparison>',
    '<risks>',
    `high: ${long('risk', 80)} (consent)`,
    '</risks>',
    '<details>',
    `## ${long('title', 40)} :: ${long('summary', 80)}`,
    '- evidence line',
    '</details>',
    '<questions>',
    JSON.stringify([{ id: 'q1', kind: 'single_choice', text: long('question', 80), impact: long('impact', 80), options: [long('choice', 40), 'B'], recommended: long('choice', 40) }]),
    '</questions>',
    '</reply>',
  ].join('\n');

  it('keeps the review valid and marks every cut with an ellipsis', () => {
    const review = parseReview(reply);
    assert.ok(review, 'review must survive over-long lines');
    const bullets = review.blocks.find((b) => b.kind === 'bullets');
    assert.ok(bullets.items[0].length <= 240 && bullets.items[0].endsWith('…'));
    assert.equal(bullets.items[1], 'short bullet');
    const comparison = review.blocks.find((b) => b.kind === 'comparison');
    assert.ok(comparison.criteria[0].length <= 80);
    assert.equal(comparison.recommended, comparison.options[0].id);
    assert.ok(review.risks[0].text.length <= 240 && review.risks[0].requires_consent);
    assert.ok(review.disclosures[0].title.length <= 120 && review.disclosures[0].summary.length <= 240);
    const q = review.questions[0];
    assert.ok(q.text.length <= 240 && q.impact.length <= 240);
    assert.equal(q.recommended, q.options[0]);
    assert.ok(review.thesis.length <= 480 && review.thesis.split('\n').length === 2);
  });

  it('still expands a disclosure whose title was fitted', () => {
    const review = parseReview(reply);
    assert.match(replyDetailBody(reply, review.disclosures[0].title), /evidence line/);
  });
});
