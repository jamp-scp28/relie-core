import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openChatModal } from '../web/public/components/chat-modal.mjs';
import { openPauseReviewModal, renderPauseQuestions } from '../web/public/components/pause-review.mjs';
import { h } from '../web/public/lib/h.mjs';
import { extractReviewBlocks } from '../web/public/lib/review-stream.mjs';
import { renderMarkdown } from '../web/public/lib/markdown.mjs';
import { parseReview } from '../src/domain/review.mjs';
import { parseLoopQuestions, formatQuestionAnswers } from '../src/domain/loop-questions.mjs';
import { extractWavePlan } from '../src/domain/batch-plan.mjs';
import { buildTurnNote, CHAT_REVIEW_RULE, LOOP_QUESTIONS_RULE } from '../src/app/turn-note.mjs';
import { formatSession } from '../src/api/cli/format.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createRoutes } from '../web/server/routes.mjs';
import { runWeb } from '../web/server/index.mjs';
import { getSession, getTurns, createSession, addTurn } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';
import {
  CODING_REVIEW_REV2,
  LOOP_ASSISTANT_TURN,
  MALFORMED_STREAM_TURNS,
  NO_QUESTIONS_REVIEW,
  PLAIN_MARKDOWN_AND_BATCH_TURN,
  RESEARCH_REVIEW_REV1,
  byClass,
  byTag,
  createApprovalFixtures,
  createReviewFlowHarness,
  findAll,
  findButton,
  findTargetButton,
  formatReviewTurn,
  hasClass,
  makeMockRes,
  textOf,
  withDom,
} from './fixtures/review-flow.mjs';

const flush = (ms = 15) => new Promise((r) => setTimeout(r, ms));

describe('review-flow: integrated chat review, lazy evidence, notes, consent and replay', () => {
  it('renders v1 research review in openChatModal, loads lazy evidence via createRoutes on demand, anchors notes, enforces consent and submits minimal delta', async () => {
    await withDom(async (doc) => {
      const harness = createReviewFlowHarness({
        approvals: [],
        failOnceTargets: new Set(['disc_bench']),
      });
      let modal;
      try {
        modal = openChatModal({
          doc,
          sessionId: harness.sessionId,
          pollMs: 0,
          completionSources: { slash: [], at: [] },
          fetchJson: harness.fetchJson,
          loadReviewDetail: ({ artifact_id, rev, target_id }) =>
            harness.fetchJson(`/api/sessions/${encodeURIComponent(harness.sessionId)}/review`, {
              method: 'POST',
              body: JSON.stringify({ action: 'expand', artifact_id, rev, target_id }),
            }),
          onSubmitReview: (delta) =>
            harness.fetchJson(`/api/sessions/${encodeURIComponent(harness.sessionId)}/review`, {
              method: 'POST',
              body: JSON.stringify({ action: 'submit', ...delta }),
            }),
        });
        await modal.ready;

        const transcript = modal.elements.transcript;
        const artifacts = byClass(transcript, 'review-artifact');
        assert.equal(artifacts.length, 1);

        // Provenance, thesis, 2 visual blocks, always-visible risks & consent outside disclosures.
        const visibleText = artifacts[0].childNodes
          .filter((n) => n.tagName !== 'DETAILS')
          .map(textOf)
          .join(' ');
        for (const snippet of [
          'Verified · 6 files · src/infra/runner.mjs',
          'Require idempotency keys before enabling automatic write retries.',
          'Recommended',
          'critical',
          'Legacy mobile clients without keys could still duplicate writes',
          'Consent required',
          'high',
        ]) {
          assert.ok(visibleText.includes(snippet), `Expected visible review text to include "${snippet}"`);
        }
        assert.equal(byTag(artifacts[0], 'figure').length, 2);
        // Only the explicitly addressable comparison cell gets an inspect button (not plain string cells).
        const tableCells = byTag(artifacts[0], 'td');
        assert.equal(tableCells.length, 9);
        assert.equal(tableCells.flatMap((td) => byTag(td, 'button')).length, 1);
        // Inline evidence/assumption stays hidden until contextual inspect.
        assert.doesNotMatch(textOf(artifacts[0]), /Trace #42|Triggers after 4s/);

        // Lazy disclosures do not load on render.
        assert.equal(harness.generatedDetails.length, 0);
        const disclosures = byTag(artifacts[0], 'details');
        assert.equal(disclosures.length, 2);

        // First expansion calls POST /api/sessions/:id/review {action:'expand'} once and escapes untrusted HTML.
        await disclosures[0].toggle(true);
        assert.equal(harness.generatedDetails.length, 1);
        assert.equal(harness.generatedDetails[0].targetId, 'disc_trace');
        assert.match(textOf(disclosures[0]), /Timeout trace #42/);
        assert.match(textOf(disclosures[0]), /<script>window\.__xss=1<\/script>/);
        assert.equal(byTag(disclosures[0], 'script').length, 0);

        // Collapse + re-expand preserves DOM and does not re-generate.
        await disclosures[0].toggle(false);
        await disclosures[0].toggle(true);
        assert.equal(harness.generatedDetails.length, 1);

        // Server-side route cache returns cached: true on repeat expand and dedupes concurrent requests.
        const cachedRes = await harness.requestRoute('POST', `/api/sessions/${harness.sessionId}/review`, {
          action: 'expand',
          artifact_id: 'retry_policy',
          rev: 1,
          target_id: 'disc_trace',
        });
        assert.equal(cachedRes.status, 200);
        assert.equal(cachedRes.json.cached, true);
        assert.equal(harness.generatedDetails.length, 1);

        // Failed expansion shows retry UI, and clicking Retry recovers cleanly.
        await disclosures[1].toggle(true);
        assert.match(textOf(disclosures[1]), /Evidence unavailable/);
        const retryBtn = findButton(disclosures[1], 'Retry');
        assert.ok(retryBtn);
        retryBtn.click();
        await flush();
        assert.match(textOf(disclosures[1]), /p99 \+2\.1ms/);

        // Before any notes or answers, both Accept defaults & continue and Send answers are disabled.
        const defaultsBtn = () => findButton(transcript, 'Accept defaults & continue');
        const sendBtn = () => findButton(transcript, 'Send answers');
        assert.equal(defaultsBtn().disabled, true);
        assert.equal(sendBtn().disabled, true);

        // Contextual inspector opens on cell target, shows evidence/assumption, anchors a note, and restores focus on Escape.
        const cellBtn = findTargetButton(artifacts[0], 'cell_keys_safety');
        assert.ok(cellBtn);
        cellBtn.click();
        const inspector = byClass(artifacts[0], 'review-inspector')[0];
        assert.ok(inspector);
        assert.match(textOf(inspector), /Trace #42/);
        assert.match(textOf(inspector), /stable key per logical write/);
        const noteArea = byTag(inspector, 'textarea')[0];
        noteArea.input('Verify mobile v2 header mapping.');
        assert.equal(cellBtn.dataset.noted, 'true');

        // Escape inside inspector closes only the inspector (not the chat modal) and returns focus to trigger.
        inspector.keydown({ key: 'Escape' });
        assert.equal(modal.isClosed(), false);
        assert.equal(byClass(artifacts[0], 'review-inspector').length, 0);
        assert.equal(doc.activeElement, cellBtn);

        // With an anchored note, Send answers becomes enabled, while Accept defaults & continue stays disabled until consent is explicit.
        assert.equal(defaultsBtn().disabled, true);
        assert.equal(sendBtn().disabled, false);

        // Answering consent question with "No" (negative consent) enables Accept defaults & continue.
        const noBtn = findAll(transcript, (n) => n.tagName === 'BUTTON' && n.getAttribute?.('data-value') === 'No')[0];
        assert.ok(noBtn);
        noBtn.click();
        assert.equal(defaultsBtn().disabled, false);
        assert.equal(sendBtn().disabled, false);

        // Draft survives transcript refresh (poll rebuild).
        await modal.refresh();
        assert.equal(
          findAll(transcript, (n) => n.tagName === 'BUTTON' && n.getAttribute?.('data-value') === 'No')[0].getAttribute('aria-checked'),
          'true',
        );

        // Submit with Accept defaults & continue -> minimal delta wrapped as <review-reply>, preserving false consent + note.
        defaultsBtn().click();
        await flush();

        assert.equal(harness.sentMessages.length, 1);
        const match = /^<review-reply>([\s\S]+)<\/review-reply>$/.exec(harness.sentMessages[0].text);
        assert.ok(match, 'expected <review-reply> JSON wrapper');
        assert.deepEqual(JSON.parse(match[1]), {
          artifact_id: 'retry_policy',
          rev: 1,
          answers: { consent_writes: false },
          notes: [{ target_id: 'cell_keys_safety', text: 'Verify mobile v2 header mapping.' }],
          accept_defaults: true,
        });
        assert.equal(harness.approvalAnswers.length, 0, 'review submission must never grant tool permissions');
      } finally {
        modal?.close();
        harness.close();
      }
    });
  });

  it('rejects duplicate replay, missing consent defaults, stale rev 1 after rev 2, unknown targets and unavailable reviewAction', async () => {
    await withDom(async (doc) => {
      const harness = createReviewFlowHarness({ approvals: [] });
      let modal;
      try {
        // Server rejects accept_defaults without explicit consent risk answer (400).
        const noConsent = await harness.requestRoute('POST', `/api/sessions/${harness.sessionId}/review`, {
          action: 'submit',
          artifact_id: 'retry_policy',
          rev: 1,
          accept_defaults: true,
        });
        assert.equal(noConsent.status, 400);
        assert.match(noConsent.json.error, /consent/i);

        // Unknown target_id returns 404; stale turn_id returns 409.
        const unknownTarget = await harness.requestRoute('POST', `/api/sessions/${harness.sessionId}/review`, {
          action: 'expand',
          artifact_id: 'retry_policy',
          rev: 1,
          target_id: 'ghost_target',
        });
        assert.equal(unknownTarget.status, 404);

        const staleTurn = await harness.requestRoute('POST', `/api/sessions/${harness.sessionId}/review`, {
          action: 'expand',
          artifact_id: 'retry_policy',
          rev: 1,
          target_id: 'disc_trace',
          turn_id: 999999,
        });
        assert.equal(staleTurn.status, 409);

        // Valid rev 1 submit succeeds once, then replay returns 409 without duplicating delivery.
        const validRev1 = {
          action: 'submit',
          artifact_id: 'retry_policy',
          rev: 1,
          answers: { mode: 'keys', consent_writes: true },
        };
        const firstSubmit = await harness.requestRoute('POST', `/api/sessions/${harness.sessionId}/review`, validRev1);
        assert.equal(firstSubmit.status, 200);
        assert.equal(firstSubmit.json.ok, true);
        assert.equal(harness.sentMessages.length, 1);

        const replaySubmit = await harness.requestRoute('POST', `/api/sessions/${harness.sessionId}/review`, validRev1);
        assert.equal(replaySubmit.status, 409);
        assert.equal(harness.sentMessages.length, 1);

        // Rev 2 supersedes rev 1: openChatModal marks rev 1 stale and routes rev 2 short_text + custom Other.
        harness.addAssistantTurn(formatReviewTurn('Updated coding diff (rev 2):', CODING_REVIEW_REV2, { fenced: true }));

        modal = openChatModal({
          doc,
          sessionId: harness.sessionId,
          pollMs: 0,
          completionSources: { slash: [], at: [] },
          fetchJson: harness.fetchJson,
          onSubmitReview: (delta) =>
            harness.fetchJson(`/api/sessions/${encodeURIComponent(harness.sessionId)}/review`, {
              method: 'POST',
              body: JSON.stringify({ action: 'submit', ...delta }),
            }),
        });
        await modal.ready;

        assert.equal(byClass(modal.elements.transcript, 'is-stale').length, 1);
        assert.match(textOf(modal.elements.transcript), /Superseded by a newer revision/);
        assert.equal(byTag(modal.elements.transcript, 'BUTTON').filter((b) => textOf(b) === 'Send answers').length, 1);

        // Attempting expand or submit on superseded rev 1 returns 409.
        const staleExpand = await harness.requestRoute('POST', `/api/sessions/${harness.sessionId}/review`, {
          action: 'expand',
          artifact_id: 'retry_policy',
          rev: 1,
          target_id: 'disc_trace',
        });
        assert.equal(staleExpand.status, 409);

        // Fill short_text + custom Other on rev 2 and submit.
        const inputs = byTag(modal.elements.transcript, 'input');
        assert.equal(inputs.length, 2); // short_text input + segmented Other input
        inputs[0].input('X-Relie-Key');
        const otherBtn = findAll(modal.elements.transcript, (n) => n.tagName === 'BUTTON' && textOf(n) === 'Other')[0];
        otherBtn.click();
        inputs[1].input('regional-canary');
        findButton(modal.elements.transcript, 'Send answers').click();
        await flush();

        assert.equal(harness.sentMessages.length, 2);
        const rev2Delta = JSON.parse(harness.sentMessages[1].text.replace(/^<review-reply>|<\/review-reply>$/g, ''));
        assert.deepEqual(rev2Delta, {
          artifact_id: 'retry_policy',
          rev: 2,
          answers: { key_header: 'X-Relie-Key', mode: { other: 'regional-canary' } },
        });

        // After rev 2 user turn moved the conversation forward, any further submit on rev 2 returns 409.
        const movedOn = await harness.requestRoute('POST', `/api/sessions/${harness.sessionId}/review`, {
          action: 'submit',
          artifact_id: 'retry_policy',
          rev: 2,
          answers: { mode: 'full' },
        });
        assert.equal(movedOn.status, 409);

        // Route returns 501 when api.reviewAction is not wired.
        const noReviewHarness = createReviewFlowHarness({ includeReviewAction: false });
        try {
          const res501 = await noReviewHarness.requestRoute('POST', `/api/sessions/${noReviewHarness.sessionId}/review`, {
            action: 'expand',
            artifact_id: 'retry_policy',
            rev: 1,
            target_id: 'disc_trace',
          });
          assert.equal(res501.status, 501);
        } finally {
          noReviewHarness.close();
        }
      } finally {
        modal?.close();
        harness.close();
      }
    });
  });

  it('keeps AskUserQuestion answers separate from Bash tool permissions in both openChatModal and createRoutes', async () => {
    await withDom(async (doc) => {
      const harness = createReviewFlowHarness({
        approvals: createApprovalFixtures('sess-perm-1'),
        sessionId: 'sess-perm-1',
      });
      const permissionCalls = [];
      const questionCalls = [];
      let modal;
      try {
        // Server rejects review submit with a Bash permission approval_id (400).
        const badApproval = await harness.requestRoute('POST', `/api/sessions/${harness.sessionId}/review`, {
          action: 'submit',
          artifact_id: 'retry_policy',
          rev: 1,
          answers: { mode: 'keys', consent_writes: true },
          approval_id: 'apr-bash-1',
        });
        assert.equal(badApproval.status, 400);
        assert.equal(harness.approvalAnswers.length, 0);

        modal = openChatModal({
          doc,
          sessionId: harness.sessionId,
          pollMs: 0,
          completionSources: { slash: [], at: [] },
          fetchJson: harness.fetchJson,
          onAnswer: async (ap, allow, always) => {
            permissionCalls.push({ id: ap.id, tool: ap.tool, allow, always });
            await harness.fetchJson(`/api/approvals/${encodeURIComponent(ap.id)}`, {
              method: 'POST',
              body: JSON.stringify({ allow, always }),
            });
          },
          onAnswerQuestion: async (ap, answers) => {
            questionCalls.push({ id: ap.id, tool: ap.tool, answers });
            await harness.fetchJson(`/api/approvals/${encodeURIComponent(ap.id)}`, {
              method: 'POST',
              body: JSON.stringify({ allow: true, answers }),
            });
          },
        });
        await modal.ready;

        const cards = byClass(modal.elements.approvals, 'chat-modal-approval');
        assert.equal(cards.length, 2);

        // Answer AskUserQuestion card (single choice + multiSelect).
        const qCard = cards.find((c) => c.getAttribute('data-approval-id') === 'apr-question-1');
        const bashCard = cards.find((c) => c.getAttribute('data-approval-id') === 'apr-bash-1');
        assert.ok(qCard && bashCard);

        const sendQBtn = findButton(qCard, 'Send answers');
        assert.equal(sendQBtn.disabled, true);
        findAll(qCard, (n) => n.tagName === 'BUTTON' && n.getAttribute?.('data-value') === 'staging')[0].click();
        findAll(qCard, (n) => n.tagName === 'BUTTON' && n.getAttribute?.('data-value') === 'unit')[0].click();
        findAll(qCard, (n) => n.tagName === 'BUTTON' && n.getAttribute?.('data-value') === 'replay')[0].click();
        assert.equal(sendQBtn.disabled, false);

        sendQBtn.click();
        await flush();

        assert.equal(questionCalls.length, 1);
        assert.deepEqual(questionCalls[0].answers, {
          'Which environment should run the soak test?': 'staging',
          'Which suites to include?': 'unit, replay',
        });
        assert.equal(permissionCalls.length, 0, 'answering AskUserQuestion must not fire permission handler');

        // Bash permission card remains pending until explicitly denied/allowed.
        const remainingCards = byClass(modal.elements.approvals, 'chat-modal-approval');
        assert.equal(remainingCards.length, 1);
        assert.equal(remainingCards[0].getAttribute('data-approval-id'), 'apr-bash-1');

        findButton(remainingCards[0], 'Deny').click();
        await flush();
        assert.deepEqual(permissionCalls, [{ id: 'apr-bash-1', tool: 'Bash', allow: false, always: false }]);
        assert.equal(byClass(modal.elements.approvals, 'chat-modal-approval').length, 0);

        // Re-seed an AskUserQuestion approval and verify review route accepts approval_id for AskUserQuestion only.
        harness.setApprovals([createApprovalFixtures(harness.sessionId)[0]]);
        const okApproval = await harness.requestRoute('POST', `/api/sessions/${harness.sessionId}/review`, {
          action: 'submit',
          artifact_id: 'retry_policy',
          rev: 1,
          answers: { mode: 'keys', consent_writes: true },
          approval_id: 'apr-question-1',
        });
        assert.equal(okApproval.status, 200);
        const lastAns = harness.approvalAnswers.at(-1);
        assert.equal(lastAns.id, 'apr-question-1');
        assert.deepEqual(lastAns.payload.answers, { mode: 'keys', consent_writes: true });
        assert.match(lastAns.payload.message, /^<review-reply>/);
      } finally {
        modal?.close();
        harness.close();
      }
    });
  });
});

describe('review-flow: loop pause review modal, shared questions and goal pause routes', () => {
  it('exercises GET/POST /api/goals/:id/pause* with openPauseReviewModal, shared typed inputs, lazy review evidence and session draft isolation', async () => {
    await withDom(async (doc) => {
      const harness = createReviewFlowHarness({
        sessionId: 'sess-loop-1',
        withPauseGoal: true,
        approvals: [],
        initialTurns: [
          { role: 'user', text: 'Scout write retry behavior and pause with questions.' },
          { role: 'assistant', text: LOOP_ASSISTANT_TURN },
        ],
      });
      let modal;
      try {
        // Real SQLite-backed GET /api/goals/:id/pause parses <loop-questions> (legacy + typed).
        const pauseRes = await harness.requestRoute('GET', `/api/goals/${harness.goalId}/pause`);
        assert.equal(pauseRes.status, 200);
        assert.equal(pauseRes.json.paused, true);
        assert.equal(pauseRes.json.questions.length, 4);
        assert.equal(pauseRes.json.questions[0].recommended, 'enableKeyedRetries');
        assert.equal(pauseRes.json.questions[1].kind, 'multi_choice');
        assert.equal(pauseRes.json.questions[2].kind, 'short_text');
        assert.equal(pauseRes.json.questions[3].kind, 'confirm');

        // Also test inline renderPauseQuestions with the same shared component.
        const inlineSent = [];
        const inlineEl = renderPauseQuestions(
          h,
          { ...pauseRes.json, isCauseSession: true },
          { onAnswer: (p) => inlineSent.push(p) },
        );
        assert.equal(byClass(inlineEl, 'question-input').length, 4);

        // The pause route itself returns the coordinator's v1 review (G6), not just a client-side parse.
        const review = pauseRes.json.review;
        assert.ok(review);
        assert.deepEqual(review, parseReview(LOOP_ASSISTANT_TURN));

        const answerPayloads = [];
        modal = openPauseReviewModal({
          doc,
          pause: {
            ...pauseRes.json,
            goalId: harness.goalId,
            goalTitle: 'Harden Write Retries',
            loopName: 'Delivery Loop',
            stepLabel: 'step 2/3',
            lastDoneStep: 'Scout (read-only)',
            lastReply: LOOP_ASSISTANT_TURN,
            review,
          },
          loadDetail: (req) =>
            harness.fetchJson(`/api/sessions/${encodeURIComponent(harness.sessionId)}/review`, {
              method: 'POST',
              body: JSON.stringify({ action: 'expand', ...req }),
            }),
          onAnswer: async (payload) => {
            answerPayloads.push(payload);
            return harness.fetchJson(`/api/goals/${harness.goalId}/pause/answer`, {
              method: 'POST',
              body: JSON.stringify(payload),
            });
          },
          onResume: (payload) =>
            harness.fetchJson(`/api/goals/${harness.goalId}/resume`, {
              method: 'POST',
              body: JSON.stringify(payload),
            }),
        });

        // Review artifact is rendered inside pause review modal and expands lazily via POST /api/sessions/:id/review.
        assert.equal(modal.elements.artifact.hidden, false);
        assert.equal(harness.generatedDetails.length, 0);
        const [disc] = byTag(modal.elements.artifact, 'details');
        await disc.toggle(true);
        assert.equal(harness.generatedDetails.length, 1);
        assert.match(textOf(disc), /Timeout trace #42/);

        // Attach an anchored note inside the pause modal review artifact.
        findTargetButton(modal.elements.artifact, 'node_timeout').click();
        const noteArea = byTag(modal.elements.artifact, 'textarea')[0];
        noteArea.input('Keep timeout threshold configurable.');
        assert.deepEqual(modal.getArtifactNotes(), [
          { target_id: 'node_timeout', text: 'Keep timeout threshold configurable.' },
        ]);

        // Legacy Q1 preselected recommended option; confirm Q4 stays unselected -> primary button disabled.
        assert.equal(modal.getAnswers().flag, 'enableKeyedRetries');
        assert.equal(modal.getAnswers().prod_gate, undefined);
        assert.equal(modal.elements.primary.disabled, true);

        // Arrow navigation on confirm must NOT implicitly select Yes/No.
        const confirmYes = findAll(modal.elements.questions, (n) => n.tagName === 'BUTTON' && n.getAttribute?.('data-value') === 'Yes')[0];
        confirmYes.keydown({ key: 'ArrowRight' });
        assert.equal(modal.getAnswers().prod_gate, undefined);
        assert.equal(modal.elements.primary.disabled, true);

        // Answer multi_choice + short_text + explicit confirm.
        findAll(modal.elements.questions, (n) => n.tagName === 'BUTTON' && n.getAttribute?.('data-value') === 'metrics')[0].click();
        findAll(modal.elements.questions, (n) => n.tagName === 'BUTTON' && n.getAttribute?.('data-value') === 'alerts')[0].click();
        const shortTextInput = byTag(modal.elements.questions, 'input').find((el) =>
          String(el.getAttribute('aria-label') || '').includes('On-call owner'),
        );
        shortTextInput.input('  @core-oncall  ');
        const confirmNo = findAll(modal.elements.questions, (n) => n.tagName === 'BUTTON' && n.getAttribute?.('data-value') === 'No')[0];
        confirmNo.click();

        assert.deepEqual(modal.getAnswers(), {
          flag: 'enableKeyedRetries',
          safeguards: ['metrics', 'alerts'],
          owner: '@core-oncall',
          prod_gate: 'No',
        });
        assert.equal(modal.elements.primary.disabled, false);

        // "Send without resuming" posts resumeAfter: false, formats plain-text reply, keeps modal open with follow-up.
        modal.elements.discussInput.value = 'Gate legacy mobile clients first.';
        findButton(modal.dialog, 'Send without resuming').click();
        await flush();

        assert.equal(answerPayloads.length, 1);
        assert.equal(answerPayloads[0].resumeAfter, false);
        assert.equal(modal.isClosed(), false);
        assert.match(harness.sentMessages[0].text, /Q1 Feature flag name for retry gating\?: enableKeyedRetries/);
        assert.match(harness.sentMessages[0].text, /Q2 Safeguards to enable in staging\?: metrics, alerts/);
        assert.match(harness.sentMessages[0].text, /Q3 On-call owner handle\?: @core-oncall/);
        assert.match(harness.sentMessages[0].text, /Q4 Allow staging rollout.*: No/);
        assert.match(harness.sentMessages[0].text, /Gate legacy mobile clients first\./);

        // Changing confirmation terms resets explicit consent; switching session isolates drafts.
        modal.setPause({
          ...pauseRes.json,
          sessionId: harness.sessionId,
          questions: pauseRes.json.questions.map((q) =>
            q.id === 'prod_gate' ? { ...q, impact: 'Updated impact: affects billing writes.' } : q,
          ),
        });
        assert.equal(modal.getAnswers().prod_gate, undefined);
        assert.equal(modal.elements.primary.disabled, true);

        // Re-confirm explicitly and click primary "Resume loop" -> posts resumeAfter: true and closes modal.
        findAll(modal.elements.questions, (n) => n.tagName === 'BUTTON' && n.getAttribute?.('data-value') === 'Yes')[0].click();
        assert.equal(modal.elements.primary.disabled, false);
        findButton(modal.dialog, 'Resume loop').click();
        await flush();
        assert.equal(answerPayloads.length, 2);
        assert.equal(answerPayloads[1].resumeAfter, true);
        assert.equal(modal.isClosed(), true);
      } finally {
        modal?.close();
        harness.close();
      }
    });
  });
});

describe('review-flow: malformed streams, ordinary Markdown, batch plans and terminal fallback', () => {
  it('handles streaming unclosed review tags, malformed blocks, code-fence examples and batch plans without breaking Markdown', async () => {
    await withDom(async (doc) => {
      const harness = createReviewFlowHarness({
        approvals: [],
        initialTurns: [
          { role: 'user', text: '/batch-plan verify review compatibility' },
          { role: 'assistant', text: PLAIN_MARKDOWN_AND_BATCH_TURN },
          { role: 'assistant', text: MALFORMED_STREAM_TURNS.invalidJson },
          { role: 'assistant', text: MALFORMED_STREAM_TURNS.unsupportedVersion },
          { role: 'assistant', text: MALFORMED_STREAM_TURNS.incompleteBlock },
          { role: 'assistant', text: MALFORMED_STREAM_TURNS.unclosedStreaming },
        ],
      });
      // Also verify live streaming partialText with an unclosed <review> tag.
      harness.setActivity({
        activeStep: 'Writing reply',
        partialText: 'Live prose before review\n<review>{"v":1,"id":"stream_1","rev":1,"the',
        logs: ['streaming'],
      });
      harness.db.prepare('UPDATE sessions SET status = ? WHERE id = ?').run('running', harness.sessionId);

      let modal;
      try {
        modal = openChatModal({
          doc,
          sessionId: harness.sessionId,
          pollMs: 0,
          completionSources: { slash: [], at: [] },
          fetchJson: harness.fetchJson,
        });
        await modal.ready;

        const transcript = modal.elements.transcript;
        // Zero broken review-artifact widgets created from code fences or malformed blocks.
        assert.equal(byClass(transcript, 'review-artifact').length, 0);

        // Finalized unclosed stream and the live streaming bubble both render the pending indicator (G11).
        const pendingNodes = byClass(transcript, 'chat-review-pending');
        assert.equal(pendingNodes.length, 2);
        for (const node of pendingNodes) assert.equal(textOf(node), 'Preparing review…');

        // Live streaming bubble hides the partial JSON while keeping prose readable.
        const liveBubbles = byClass(transcript, 'chat-bubble--streaming');
        assert.equal(liveBubbles.length, 1);
        assert.equal(byClass(liveBubbles[0], 'chat-review-pending').length, 1);
        assert.match(textOf(liveBubbles[0]), /Live prose before review/);
        assert.doesNotMatch(textOf(liveBubbles[0]), /stream_1/);

        // Malformed turns fell back to fenced JSON text rather than dropping content.
        const fullText = textOf(transcript);
        assert.match(fullText, /Fallback prose stays visible/);
        assert.match(fullText, /not valid json/);
        assert.match(fullText, /&quot;v&quot;:2/);
        assert.match(fullText, /Should fall back to code fence/);

        // Ordinary Markdown & code-fenced <review> example stay visible; batch protocol blocks stay hidden in HTML
        // while remaining intact in raw stored turns for batch-plan extraction.
        assert.match(fullText, /normal Markdown response/);
        assert.match(fullText, /fenced_example/);
        assert.doesNotMatch(renderMarkdown(PLAIN_MARKDOWN_AND_BATCH_TURN), /next-steps|wave-plan/);
        const storedTurns = getTurns(harness.db, harness.sessionId);
        const batchTurn = storedTurns.find((t) => t.text.includes('<wave-plan>'));
        assert.ok(batchTurn);
        assert.equal(extractWavePlan(batchTurn.text).length, 1);
        assert.equal(extractReviewBlocks(batchTurn.text).blocks.length, 0);
      } finally {
        modal?.close();
        harness.close();
      }
    });
  });

  it('preserves terminal/CLI fallback readability, lossless raw transcripts, and scoped prompt rules', () => {
    const harness = createReviewFlowHarness({
      approvals: [],
      initialTurns: [
        { role: 'user', text: 'Audit write retries.' },
        { role: 'assistant', text: formatReviewTurn('Executive summary: require idempotency keys.', RESEARCH_REVIEW_REV1) },
        {
          role: 'user',
          text: '<review-reply>{"artifact_id":"retry_policy","rev":1,"answers":{"mode":"keys","consent_writes":true}}</review-reply>',
        },
        { role: 'assistant', text: LOOP_ASSISTANT_TURN },
      ],
    });
    try {
      const session = getSession(harness.db, harness.sessionId);
      const turns = getTurns(harness.db, harness.sessionId);

      // Compact CLI view leads with human prose without throwing.
      const compact = formatSession(session, turns, { full: false });
      assert.match(compact, /Executive summary: require idempotency keys\./);
      assert.match(compact, /Finished read-only scout/);

      // Full CLI view preserves full structured blocks verbatim for terminal/script consumers.
      const full = formatSession(session, turns, { full: true });
      assert.ok(full.includes('<review>'));
      assert.ok(full.includes('<review-reply>'));
      assert.ok(full.includes('<loop-questions>'));
      assert.equal(parseReview(turns[1].text)?.id, 'retry_policy');
      assert.equal(parseLoopQuestions(turns[3].text)?.questions.length, 4);

      // Plain-text formatting for terminal/non-UI answer replies handles mixed question kinds.
      const plainReply = formatQuestionAnswers(
        parseLoopQuestions(LOOP_ASSISTANT_TURN),
        { flag: { other: 'customFlag' }, safeguards: ['metrics', 'alerts'], owner: '@oncall', prod_gate: false },
        'Hold prod until telemetry lands.',
      );
      assert.match(plainReply, /customFlag/);
      assert.match(plainReply, /metrics, alerts/);
      assert.match(plainReply, /@oncall/);
      assert.match(plainReply, /false/);
      assert.match(plainReply, /Hold prod until telemetry lands\./);

      // Turn note prompt rules stay scoped: chat review in chat only, loop questions in loops, batch-plan preserved.
      const chatNote = buildTurnNote({ prompt: 'Compare caching approaches', includeChatReview: true });
      assert.ok(chatNote.includes(CHAT_REVIEW_RULE));

      const loopNote = buildTurnNote({
        prompt: 'Continue loop',
        loop: { currentStep: 0, state: {} },
        includeChatReview: true,
      });
      assert.ok(loopNote.includes(LOOP_QUESTIONS_RULE));
      assert.ok(!loopNote.includes(CHAT_REVIEW_RULE));

      const batchNote = buildTurnNote({
        prompt: '/batch-plan migrate retries',
        includeNextSteps: true,
        includeChatReview: true,
      });
      assert.ok(batchNote.includes('<next-steps>'));
      assert.ok(batchNote.includes('<wave-plan>'));
      assert.ok(batchNote.includes(CHAT_REVIEW_RULE));
    } finally {
      harness.close();
    }
  });
});

describe('review-flow: standalone API + createRoutes integration boundaries', () => {
  it('routes inline target expand, lazy disclosure evidence and review submit through createStandaloneApi', async () => {
    const db = createFixture();
    try {
      const sessionId = 'sess-standalone-1';
      createSession(db, { id: sessionId, title: 'Standalone Review', engine: 'claude', project: 'relie' });
      addTurn(db, {
        session: sessionId,
        role: 'assistant',
        text: formatReviewTurn('Standalone review turn:', RESEARCH_REVIEW_REV1),
      });

      const sent = [];
      const api = createStandaloneApi({
        db,
        workspace: null,
        runner: {
          sessionIds: () => [],
          stop: () => true,
          getQueue: () => [],
          removeQueueItem: () => [],
          send: async (sid, prompt, opts) => {
            sent.push({ sid, prompt, opts });
            addTurn(db, { session: sid, role: 'user', text: prompt });
            return { status: 'idle' };
          },
        },
      });
      const routes = createRoutes({ api, db, workspace: null });
      const callRoute = async (method, path, body) => {
        const res = makeMockRes();
        await routes({ method }, res, new URL(path, 'http://localhost'), body);
        return res;
      };

      // Inline target evidence (opt_keys.detail) expands through standalone-api with source:'inline'.
      const inlineExpand = await callRoute('POST', `/api/sessions/${sessionId}/review`, {
        action: 'expand',
        artifact_id: 'retry_policy',
        rev: 1,
        target_id: 'opt_keys',
      });
      assert.equal(inlineExpand.status, 200);
      assert.equal(inlineExpand.json.source, 'inline');
      assert.match(inlineExpand.json.text, /Persist caller-supplied keys/);

      // Lazy disclosure (no inline detail in the v1 schema) expands from the agent's own turn (G3).
      const lazyDisclosure = await callRoute('POST', `/api/sessions/${sessionId}/review`, {
        action: 'expand',
        artifact_id: 'retry_policy',
        rev: 1,
        target_id: 'disc_trace',
      });
      assert.equal(lazyDisclosure.status, 200);
      assert.equal(lazyDisclosure.json.source, 'generated');
      assert.ok(lazyDisclosure.json.text.trim().length > 0);

      // Valid submit succeeds and wraps minimal JSON in <review-reply>, then duplicate returns 409.
      const submitBody = {
        action: 'submit',
        artifact_id: 'retry_policy',
        rev: 1,
        answers: { mode: 'keys', consent_writes: true },
        notes: [{ target_id: 'risk_key_ttl', text: 'Bump TTL to 48h.' }],
      };
      const first = await callRoute('POST', `/api/sessions/${sessionId}/review`, submitBody);
      assert.equal(first.status, 200);
      assert.equal(first.json.ok, true);
      assert.equal(sent.length, 1);
      assert.match(sent[0].prompt, /^<review-reply>/);

      const dup = await callRoute('POST', `/api/sessions/${sessionId}/review`, submitBody);
      assert.equal(dup.status, 409);

      // No-questions review parses and validates notes-only delta at the route layer.
      addTurn(db, {
        session: sessionId,
        role: 'assistant',
        text: formatReviewTurn('Audit complete:', NO_QUESTIONS_REVIEW),
      });
      const notesOnly = await callRoute('POST', `/api/sessions/${sessionId}/review`, {
        action: 'submit',
        artifact_id: 'audit_summary',
        rev: 1,
        notes: [{ target_id: 'risk_memory', text: 'Add telemetry for cap hits.' }],
      });
      assert.equal(notesOnly.status, 200);
      assert.equal(notesOnly.json.ok, true);
    } finally {
      db.close();
    }
  });

  it('enforces auth, concurrent lazy expand dedupe, and replay rejection over live HTTP via runWeb', async () => {
    const harness = createReviewFlowHarness({ approvals: [] });
    let web;
    try {
      web = await runWeb({
        db: harness.db,
        workspace: null,
        api: harness.api,
        token: 'review-http-tok',
        pollMs: 60000,
        pinsFile: null,
        seenFile: null,
        getSetupStatusImpl: () => ({ needsSetup: false, ready: true, workspaceValid: true }),
      });

      const unauth = await fetch(`${web.url}/api/sessions/${harness.sessionId}/review`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'expand', artifact_id: 'retry_policy', rev: 1, target_id: 'disc_trace' }),
      });
      assert.equal(unauth.status, 401);

      const post = async (body) => {
        const res = await fetch(`${web.url}/api/sessions/${harness.sessionId}/review`, {
          method: 'POST',
          headers: { 'x-relie-token': 'review-http-tok', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: res.status, json: await res.json() };
      };

      // Three concurrent lazy expand requests share one server-side generation.
      const expands = await Promise.all(
        [0, 1, 2].map(() => post({ action: 'expand', artifact_id: 'retry_policy', rev: 1, target_id: 'disc_trace' })),
      );
      for (const res of expands) {
        assert.equal(res.status, 200);
        assert.match(res.json.text, /Timeout trace #42/);
      }
      assert.equal(harness.generatedDetails.length, 1);

      // Submit succeeds once, then replay returns 409 over HTTP.
      const body = {
        action: 'submit',
        artifact_id: 'retry_policy',
        rev: 1,
        answers: { mode: 'keys', consent_writes: true },
      };
      const first = await post(body);
      assert.equal(first.status, 200);
      assert.equal(first.json.ok, true);

      const second = await post(body);
      assert.equal(second.status, 409);
    } finally {
      await web?.close();
      harness.close();
    }
  });

  it('renders no-questions review in openChatModal with lazy disclosures and submits notes-only deltas', async () => {
    await withDom(async (doc) => {
      const harness = createReviewFlowHarness({
        approvals: [],
        initialTurns: [
          { role: 'assistant', text: formatReviewTurn('Read-only audit:', NO_QUESTIONS_REVIEW) },
        ],
      });
      let modal;
      try {
        modal = openChatModal({
          doc,
          sessionId: harness.sessionId,
          pollMs: 0,
          completionSources: { slash: [], at: [] },
          fetchJson: harness.fetchJson,
          loadReviewDetail: ({ artifact_id, rev, target_id }) =>
            harness.fetchJson(`/api/sessions/${encodeURIComponent(harness.sessionId)}/review`, {
              method: 'POST',
              body: JSON.stringify({ action: 'expand', artifact_id, rev, target_id }),
            }),
        });
        await modal.ready;

        const art = byClass(modal.elements.transcript, 'review-artifact')[0];
        assert.ok(art);
        assert.equal(byTag(art, 'li').length, 3);
        const [disc] = byTag(art, 'details');
        await disc.toggle(true);
        assert.match(textOf(disc), /EXPLAIN QUERY PLAN|idx_turns_session/);

        // Notes-only reviews get a "Send notes" action (G7) and no accept-defaults button.
        const footer = () => byClass(modal.elements.transcript, 'chat-review-questions')[0];
        const sendNotes = () => byTag(footer(), 'button').find((b) => textOf(b) === 'Send notes');
        assert.ok(sendNotes());
        assert.equal(sendNotes().disabled, true);
        assert.equal(byTag(footer(), 'button').some((b) => /Accept defaults/.test(textOf(b))), false);
        findTargetButton(art, 'risk_memory').click();
        byTag(art, 'textarea')[0].input('Watch cache cap in metrics.');
        assert.equal(findTargetButton(art, 'risk_memory').dataset.noted, 'true');
        assert.equal(sendNotes().disabled, false);
      } finally {
        modal?.close();
        harness.close();
      }
    });
  });
});
