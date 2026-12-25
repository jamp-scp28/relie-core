import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { assembleBrainForTurn, captureCorrectionIfNeeded } from '../src/app/brain.mjs';
import { createReviewActions } from '../src/app/review-actions.mjs';
import { buildDistillPrompt } from '../src/domain/brain/hooks.mjs';
import {
  addBrainItem,
  ensureBrainSchema,
  listBrainCases,
  listSessionInjectedIds,
} from '../src/infra/db/brain.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';
import {
  listSuggestionOutcomes,
  recordSuggestionOutcome,
  relabelSuggestionOutcome,
} from '../src/infra/db/suggestions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeReview(rev = 1, extra = {}) {
  return {
    v: 1,
    id: 'r1',
    rev,
    thesis: 'Use keys.',
    blocks: [{ kind: 'bullets', target_id: 'plan', items: ['a'] }],
    risks: [],
    disclosures: [],
    questions: [
      {
        id: 'mode',
        target_id: 'plan',
        kind: 'single_choice',
        text: 'Which way should we go?',
        impact: 'Sets the path.',
        options: ['a', 'b'],
        recommended: 'a',
      },
    ],
    ...extra,
  };
}

const wrapReview = (r) => `Summary\n<review>${JSON.stringify(r)}</review>`;

const SKYDIVE_U6868_REVIEW = makeReview(1, {
  id: 'skydive_u6868',
  questions: [
    {
      id: 'path',
      target_id: 'plan',
      kind: 'single_choice',
      text: 'Which way should we go?',
      impact: 'Sets the Relie Core widget design.',
      options: [
        'Own Rust helper + CLI session kept running now, realtime API module later',
        'Own Rust helper + realtime API module from the start',
        'Local benchmark only: drive codex-computer-use.exe with Claude to measure the loop',
      ],
      recommended: 'Own Rust helper + CLI session kept running now, realtime API module later',
    },
  ],
});

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeRunner(db) {
  return {
    sessionIds: () => [],
    stop: () => true,
    getQueue: () => [],
    removeQueueItem: () => [],
    send: async (id, prompt, opts = {}) => {
      const turnId = addTurn(db, { session: id, role: 'user', text: prompt });
      opts.onPromptDelivered?.({ sessionId: id, turnId });
      return { status: 'idle' };
    },
  };
}

describe('review-actions suggestion outcome capture', () => {
  it('records accepted for accept_defaults and matching recommended choice', async () => {
    const db = createFixture();
    try {
      const goalId = addGoal(db, { project: 'core', title: 'Track suggestions' });
      createSession(db, { id: 's-def', title: 'Defaults', engine: 'claude', project: 'core', goalId });
      const revTurn1 = addTurn(db, { session: 's-def', role: 'assistant', text: wrapReview(makeReview(1)) });

      createSession(db, { id: 's-rec', title: 'Rec', engine: 'claude', project: 'core', goalId });
      const revTurn2 = addTurn(db, { session: 's-rec', role: 'assistant', text: wrapReview(makeReview(1, { id: 'r2' })) });

      const actions = createReviewActions({
        db,
        sendMessage: async () => ({ ok: true }),
      });

      await actions.submit('s-def', { artifact_id: 'r1', rev: 1, accept_defaults: true });
      await actions.submit('s-rec', { artifact_id: 'r2', rev: 1, answers: { mode: 'a' } });

      const defRows = listSuggestionOutcomes(db, { sessionId: 's-def' });
      assert.equal(defRows.length, 1);
      assert.equal(defRows[0].goalId, goalId);
      assert.equal(defRows[0].turnId, revTurn1);
      assert.equal(defRows[0].artifactId, 'r1');
      assert.equal(defRows[0].rev, 1);
      assert.equal(defRows[0].outcome, 'accepted');
      assert.equal(defRows[0].option, 'a');
      assert.equal(defRows[0].followedRecommended, true);
      assert.deepEqual(defRows[0].reasons, ['accept_defaults']);

      const recRows = listSuggestionOutcomes(db, { sessionId: 's-rec' });
      assert.equal(recRows.length, 1);
      assert.equal(recRows[0].turnId, revTurn2);
      assert.equal(recRows[0].outcome, 'accepted');
      assert.equal(recRows[0].option, 'a');
      assert.equal(recRows[0].followedRecommended, true);
      assert.deepEqual(recRows[0].reasons, ['matched_recommended']);
    } finally {
      db.close();
    }
  });

  it('records other_choice for differing, custom other, confirm false, and mixed multi-question submissions', async () => {
    const db = createFixture();
    try {
      const actions = createReviewActions({
        db,
        sendMessage: async () => ({ ok: true }),
      });

      createSession(db, { id: 's-other', title: 'Other', engine: 'claude', project: 'core' });
      addTurn(db, { session: 's-other', role: 'assistant', text: wrapReview(makeReview(1)) });
      await actions.submit('s-other', { artifact_id: 'r1', rev: 1, answers: { mode: 'b' } });

      createSession(db, { id: 's-custom', title: 'Custom', engine: 'claude', project: 'core' });
      addTurn(db, {
        session: 's-custom',
        role: 'assistant',
        text: wrapReview(
          makeReview(1, {
            id: 'rc',
            questions: [
              {
                id: 'mode',
                target_id: 'plan',
                kind: 'single_choice',
                text: 'Mode?',
                impact: 'x',
                options: ['a', 'b'],
                recommended: 'a',
                allowOther: true,
              },
            ],
          }),
        ),
      });
      await actions.submit('s-custom', { artifact_id: 'rc', rev: 1, answers: { mode: { other: 'custom' } } });

      createSession(db, { id: 's-confirm', title: 'Confirm', engine: 'claude', project: 'core' });
      addTurn(db, {
        session: 's-confirm',
        role: 'assistant',
        text: wrapReview(
          makeReview(1, {
            id: 'rconf',
            questions: [
              { id: 'ok', target_id: 'plan', kind: 'confirm', text: 'Proceed?', impact: 'x', recommended: true },
            ],
          }),
        ),
      });
      await actions.submit('s-confirm', { artifact_id: 'rconf', rev: 1, answers: { ok: false } });

      createSession(db, { id: 's-multi', title: 'Multi', engine: 'claude', project: 'core' });
      addTurn(db, {
        session: 's-multi',
        role: 'assistant',
        text: wrapReview(
          makeReview(1, {
            id: 'rm',
            questions: [
              { id: 'q1', target_id: 'plan', kind: 'single_choice', text: 'Q1?', impact: 'x', options: ['a', 'b'], recommended: 'a' },
              { id: 'q2', target_id: 'plan', kind: 'single_choice', text: 'Q2?', impact: 'x', options: ['x', 'y'], recommended: 'x' },
            ],
          }),
        ),
      });
      await actions.submit('s-multi', { artifact_id: 'rm', rev: 1, answers: { q1: 'a', q2: 'y' } });

      const otherRow = listSuggestionOutcomes(db, { sessionId: 's-other' })[0];
      assert.equal(otherRow.outcome, 'other_choice');
      assert.equal(otherRow.option, 'b');
      assert.equal(otherRow.followedRecommended, false);

      const customRow = listSuggestionOutcomes(db, { sessionId: 's-custom' })[0];
      assert.equal(customRow.outcome, 'other_choice');
      assert.equal(customRow.option, JSON.stringify({ other: 'custom' }));
      assert.deepEqual(customRow.reasons, ['custom_other']);

      const confirmRow = listSuggestionOutcomes(db, { sessionId: 's-confirm' })[0];
      assert.equal(confirmRow.outcome, 'other_choice');
      assert.equal(confirmRow.option, 'false');
      assert.equal(confirmRow.followedRecommended, false);

      const multiRow = listSuggestionOutcomes(db, { sessionId: 's-multi' })[0];
      assert.equal(multiRow.outcome, 'other_choice');
      assert.equal(multiRow.followedRecommended, false);
      assert.deepEqual(JSON.parse(multiRow.option), { q1: 'a', q2: 'y' });
    } finally {
      db.close();
    }
  });

  it('skips recording when there are no recommended questions or delivery fails', async () => {
    const db = createFixture();
    try {
      let shouldFail = true;
      const actions = createReviewActions({
        db,
        sendMessage: async () => {
          if (shouldFail) throw new Error('send failed');
          return { ok: true };
        },
      });

      createSession(db, { id: 's-norec', title: 'NoRec', engine: 'claude', project: 'core' });
      addTurn(db, {
        session: 's-norec',
        role: 'assistant',
        text: wrapReview(
          makeReview(1, {
            questions: [{ id: 'q1', target_id: 'plan', kind: 'confirm', text: 'Ok?', impact: 'x' }],
          }),
        ),
      });
      shouldFail = false;
      await actions.submit('s-norec', { artifact_id: 'r1', rev: 1, answers: { q1: true } });
      assert.equal(listSuggestionOutcomes(db, { sessionId: 's-norec' }).length, 0);

      createSession(db, { id: 's-fail', title: 'Fail', engine: 'claude', project: 'core' });
      addTurn(db, { session: 's-fail', role: 'assistant', text: wrapReview(makeReview(1, { id: 'rf' })) });
      shouldFail = true;
      await assert.rejects(
        actions.submit('s-fail', { artifact_id: 'rf', rev: 1, answers: { mode: 'a' } }),
        /send failed/,
      );
      assert.equal(listSuggestionOutcomes(db, { sessionId: 's-fail' }).length, 0);

      shouldFail = false;
      await actions.submit('s-fail', { artifact_id: 'rf', rev: 1, answers: { mode: 'b' } });
      const rows = listSuggestionOutcomes(db, { sessionId: 's-fail' });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].outcome, 'other_choice');
    } finally {
      db.close();
    }
  });
});

describe('standalone-api human message suggestion capture', () => {
  it('classifies U6870 changed_mind message as neutral and suppresses brain_cases capture', async () => {
    const db = createFixture();
    try {
      ensureBrainSchema(db);
      const goalId = addGoal(db, { project: 'core', title: 'Relie Core' });
      const sid = 's-u6870';
      createSession(db, { id: sid, title: 'U6870', engine: 'claude', project: 'core', goalId });
      const reviewTurnId = addTurn(db, {
        session: sid,
        role: 'assistant',
        text: `Here are the options.\n${wrapReview(SKYDIVE_U6868_REVIEW)}`,
      });

      const api = createStandaloneApi({ db, runner: makeRunner(db) });
      await api.sendMessage(sid, 'nah i think is fine fornow, lets keep improving what we already have');
      await flushMicrotasks();

      const outcomes = listSuggestionOutcomes(db, { sessionId: sid });
      assert.equal(outcomes.length, 1);
      assert.equal(outcomes[0].goalId, goalId);
      assert.equal(outcomes[0].turnId, reviewTurnId);
      assert.equal(outcomes[0].artifactId, 'skydive_u6868');
      assert.equal(outcomes[0].rev, 1);
      assert.equal(outcomes[0].outcome, 'changed_mind');
      assert.equal(outcomes[0].followedRecommended, null);

      const cases = listBrainCases(db, { sessionId: sid });
      assert.equal(cases.length, 0);
    } finally {
      db.close();
    }
  });

  it('classifies redirect message and logs a suggestion_redirect brain case', async () => {
    const db = createFixture();
    try {
      ensureBrainSchema(db);
      const goalId = addGoal(db, { project: 'core', title: 'Relie Core' });
      const sid = 's-redir';
      createSession(db, { id: sid, title: 'Redirect', engine: 'claude', project: 'core', goalId });
      const reviewTurnId = addTurn(db, {
        session: sid,
        role: 'assistant',
        text: `Options below.\n${wrapReview(SKYDIVE_U6868_REVIEW)}`,
      });

      const msg = 'what about taking over skydive change the setting and apis it calls and use a cheaper one?';
      const api = createStandaloneApi({ db, runner: makeRunner(db) });
      await api.sendMessage(sid, msg);
      await flushMicrotasks();

      const outcomes = listSuggestionOutcomes(db, { sessionId: sid });
      assert.equal(outcomes.length, 1);
      assert.equal(outcomes[0].outcome, 'redirect');
      assert.equal(outcomes[0].followedRecommended, null);

      const cases = listBrainCases(db, { sessionId: sid });
      assert.equal(cases.length, 1);
      assert.equal(cases[0].category, 'suggestion_redirect');
      assert.equal(cases[0].signalSource, 'suggestion_redirect');
      assert.equal(cases[0].goalId, goalId);
      assert.equal(cases[0].turnNId, reviewTurnId);
      assert.equal(cases[0].correctionText, msg);

      const parsedExcerpt = JSON.parse(cases[0].replyNExcerpt);
      assert.equal(parsedExcerpt.question, 'Which way should we go?');
      assert.equal(parsedExcerpt.options.length, 3);
      assert.equal(
        parsedExcerpt.recommended,
        'Own Rust helper + CLI session kept running now, realtime API module later',
      );
      const distillPrompt = buildDistillPrompt([cases[0]]);
      assert.match(distillPrompt, /Question offered: "Which way should we go\?"/);
      assert.match(distillPrompt, /Options offered: "Own Rust helper \+ CLI session kept running now, realtime API module later"/);
      assert.match(distillPrompt, /Recommended option: "Own Rust helper \+ CLI session kept running now, realtime API module later"/);
      assert.doesNotMatch(distillPrompt, /\(none recorded\)/);
    } finally {
      db.close();
    }
  });

  it('keeps structured redirect excerpts valid JSON within 800 chars even for very long option labels', () => {
    const db = createFixture();
    try {
      ensureBrainSchema(db);
      const longOpt = (tag) => `${tag} ${'x'.repeat(300)}`;
      const longReview = makeReview(1, {
        id: 'long_opts',
        questions: [
          {
            id: 'choice',
            target_id: 'plan',
            kind: 'single_choice',
            text: `Pick the best architecture ${'q'.repeat(200)}`,
            impact: 'Sets the architecture.',
            options: [longOpt('A'), longOpt('B'), longOpt('C')],
            recommended: longOpt('A'),
          },
        ],
      });
      const captured = captureCorrectionIfNeeded(db, {
        sessionId: 's-long',
        prompt: 'what about doing something else instead?',
        prevReplyTail: 'trailing prose',
        suggestion: {
          outcome: 'redirect',
          reasons: ['alternative_proposal'],
          review: longReview,
        },
      });
      assert.equal(captured.logged, true);
      assert.ok(captured.brainCase.replyNExcerpt.length <= 800);
      const parsed = JSON.parse(captured.brainCase.replyNExcerpt);
      assert.ok(parsed.question);
      assert.ok(parsed.recommended);
      assert.ok(Array.isArray(parsed.options) && parsed.options.length > 0);
      const distillPrompt = buildDistillPrompt([captured.brainCase]);
      assert.doesNotMatch(distillPrompt, /\(none recorded\)/);
    } finally {
      db.close();
    }
  });

  it('classifies answered_in_chat and unclear without logging brain_cases, and skips follow-up turns', async () => {
    const db = createFixture();
    try {
      ensureBrainSchema(db);
      const api = createStandaloneApi({ db, runner: makeRunner(db) });

      createSession(db, { id: 's-ans', title: 'Ans', engine: 'claude', project: 'core' });
      addTurn(db, { session: 's-ans', role: 'assistant', text: wrapReview(SKYDIVE_U6868_REVIEW) });
      await api.sendMessage('s-ans', 'go with the recommended option');
      await api.sendMessage('s-ans', 'actually wait what about something else');
      await flushMicrotasks();

      const ansOutcomes = listSuggestionOutcomes(db, { sessionId: 's-ans' });
      assert.equal(ansOutcomes.length, 1);
      assert.equal(ansOutcomes[0].outcome, 'answered_in_chat');
      assert.equal(ansOutcomes[0].followedRecommended, true);
      assert.equal(listBrainCases(db, { sessionId: 's-ans' }).length, 0);

      createSession(db, { id: 's-unc', title: 'Unclear', engine: 'claude', project: 'core' });
      addTurn(db, { session: 's-unc', role: 'assistant', text: wrapReview(SKYDIVE_U6868_REVIEW) });
      await api.sendMessage('s-unc', 'hmm let me think');
      await flushMicrotasks();

      const uncOutcomes = listSuggestionOutcomes(db, { sessionId: 's-unc' });
      assert.equal(uncOutcomes.length, 1);
      assert.equal(uncOutcomes[0].outcome, 'unclear');
      assert.equal(uncOutcomes[0].followedRecommended, null);
      assert.equal(listBrainCases(db, { sessionId: 's-unc' }).length, 0);
    } finally {
      db.close();
    }
  });

  it('routes reviewAction submit through sendMessage without duplicate or correction noise', async () => {
    const db = createFixture();
    try {
      ensureBrainSchema(db);
      const sid = 's-e2e';
      createSession(db, { id: sid, title: 'E2E', engine: 'claude', project: 'core' });
      addTurn(db, { session: sid, role: 'assistant', text: wrapReview(makeReview(1, { id: 're2e' })) });

      const api = createStandaloneApi({ db, runner: makeRunner(db) });
      const res = await api.reviewAction(sid, {
        action: 'submit',
        artifact_id: 're2e',
        rev: 1,
        accept_defaults: true,
        override: 'No, do not delete unknown keys!',
      });
      await flushMicrotasks();

      assert.equal(res.ok, true);
      const outcomes = listSuggestionOutcomes(db, { sessionId: sid });
      assert.equal(outcomes.length, 1);
      assert.equal(outcomes[0].outcome, 'accepted');
      assert.equal(outcomes[0].option, 'a');
      assert.equal(listBrainCases(db, { sessionId: sid }).length, 0);
    } finally {
      db.close();
    }
  });
});

describe('captureCorrectionIfNeeded {suggestion} option', () => {
  it('logs suggestion_redirect, suppresses changed_mind and answered, and falls back on unclear/null', () => {
    const db = createFixture();
    try {
      ensureBrainSchema(db);

      const redir = captureCorrectionIfNeeded(db, {
        sessionId: 's1',
        prompt: 'what about using a simpler approach instead?',
        prevReplyTail: 'I recommend the complex pipeline.',
        suggestion: { outcome: 'redirect', reasons: ['alternative_proposal'] },
      });
      assert.equal(redir.logged, true);
      assert.equal(redir.brainCase.category, 'suggestion_redirect');
      assert.equal(redir.brainCase.signalSource, 'suggestion_redirect');
      assert.ok(redir.brainCase.reasons.includes('alternative_proposal'));

      const changed = captureCorrectionIfNeeded(db, {
        sessionId: 's1',
        prompt: 'no, that is not what I asked, never mind',
        prevReplyTail: 'Here is option A.',
        suggestion: { outcome: 'changed_mind', reasons: ['abandoned_topic'] },
      });
      assert.equal(changed.logged, false);
      assert.equal(changed.brainCase, null);

      const answered = captureCorrectionIfNeeded(db, {
        sessionId: 's1',
        prompt: 'no, that is wrong, pick option 2',
        prevReplyTail: 'Here are options 1 and 2.',
        suggestion: { outcome: 'answered_in_chat', reasons: ['explicit_option_index'] },
      });
      assert.equal(answered.logged, false);
      assert.equal(answered.brainCase, null);

      const answeredShort = captureCorrectionIfNeeded(db, {
        sessionId: 's1',
        prompt: 'no, that is wrong, pick option 2',
        suggestion: { outcome: 'answered' },
      });
      assert.equal(answeredShort.logged, false);

      const fallback = captureCorrectionIfNeeded(db, {
        sessionId: 's1',
        prompt: 'No, do not delete unknown keys! Keep them intact instead.',
        suggestion: { outcome: 'unclear' },
      });
      assert.equal(fallback.logged, true);
      assert.notEqual(fallback.brainCase.category, 'suggestion_redirect');

      assert.equal(listBrainCases(db, { sessionId: 's1' }).length, 2);
    } finally {
      db.close();
    }
  });
});

describe('assembleBrainForTurn suggestion calibration line', () => {
  it('injects one calibration line only when >=5 eligible outcomes have <50% follow rate', () => {
    const db = createFixture();
    try {
      ensureBrainSchema(db);
      const goalLow = addGoal(db, { project: 'core', title: 'Low follow' });
      const goalOk = addGoal(db, { project: 'core', title: 'Ok follow' });

      // 4 redirects + 3 neutral rows = 7 total, only 4 eligible -> NO calibration line.
      for (let i = 1; i <= 4; i += 1) {
        recordSuggestionOutcome(db, {
          sessionId: `sl-${i}`,
          goalId: goalLow,
          artifactId: 'art',
          rev: i,
          outcome: 'redirect',
        });
      }
      for (let i = 5; i <= 7; i += 1) {
        recordSuggestionOutcome(db, {
          sessionId: `sl-${i}`,
          goalId: goalLow,
          artifactId: 'art',
          rev: i,
          outcome: i === 7 ? 'unclear' : 'changed_mind',
        });
      }

      const before5 = assembleBrainForTurn(db, {
        sessionId: 's-cal',
        prompt: 'continue',
        goal: { id: goalLow, project: 'core' },
        record: false,
      });
      assert.doesNotMatch(before5.block, /calibration/i);

      // 5th eligible outcome = accepted -> 1/5 = 20% < 50% -> injects ONE calibration line even with 0 user-added brain items.
      const r5 = recordSuggestionOutcome(db, {
        sessionId: 'sl-8',
        goalId: goalLow,
        artifactId: 'art',
        rev: 8,
        outcome: 'accepted',
      });
      const withNoUserItems = assembleBrainForTurn(db, {
        sessionId: 's-cal',
        prompt: 'continue',
        goal: { id: goalLow, project: 'core' },
        record: false,
      });
      assert.match(withNoUserItems.block, /Suggestion calibration:/);
      assert.match(withNoUserItems.block, /1\/5 \(20%\)/);
      assert.equal((withNoUserItems.block.match(/Suggestion calibration:/g) ?? []).length, 1);
      // Calibration line never adds a fake entry to items or injectedIds (only real brain items appear).
      assert.equal(withNoUserItems.injectedIds.length, withNoUserItems.items.length);
      assert.ok(withNoUserItems.tokenEst > 0);

      // With an approved brain item present, appends cleanly and keeps injectedIds strictly to real items.
      const item = addBrainItem(db, {
        kind: 'rule',
        status: 'approved',
        title: 'Verify tests',
        body: 'Run targeted tests before commit.',
        triggers: { always: true },
      });
      const withItems = assembleBrainForTurn(db, {
        sessionId: 's-cal-2',
        prompt: 'continue',
        goal: { id: goalLow, project: 'core' },
        record: true,
      });
      assert.match(withItems.block, /Verify tests/);
      assert.match(withItems.block, /Suggestion calibration:/);
      assert.equal((withItems.block.match(/Suggestion calibration:/g) ?? []).length, 1);
      assert.deepEqual(listSessionInjectedIds(db, 's-cal-2'), withItems.injectedIds);
      assert.ok(withItems.injectedIds.includes(item.id));
      assert.equal(withItems.injectedIds.length, withItems.items.length);

      // Exact 50% follow rate (3/6) on another goal -> NO calibration line.
      for (let i = 1; i <= 6; i += 1) {
        recordSuggestionOutcome(db, {
          sessionId: `so-${i}`,
          goalId: goalOk,
          artifactId: 'art',
          rev: i,
          outcome: i <= 3 ? (i === 3 ? 'answered_in_chat' : 'accepted') : 'redirect',
        });
      }
      const at50 = assembleBrainForTurn(db, {
        sessionId: 's-ok',
        prompt: 'continue',
        goal: { id: goalOk, project: 'core' },
        record: false,
      });
      assert.doesNotMatch(at50.block, /Suggestion calibration:/);

      // Manual relabels override rule outcomes and clear calibration once >=50%.
      const lowRows = listSuggestionOutcomes(db, { goalId: goalLow, outcome: 'redirect' });
      relabelSuggestionOutcome(db, lowRows[0].id, 'accepted');
      relabelSuggestionOutcome(db, lowRows[1].id, 'answered_in_chat');
      assert.ok(r5.id);
      const afterRelabel = assembleBrainForTurn(db, {
        sessionId: 's-cal-3',
        prompt: 'continue',
        goal: { id: goalLow, project: 'core' },
        record: false,
      });
      assert.doesNotMatch(afterRelabel.block, /Suggestion calibration:/);

      // Calibration scans past 100 newer neutral rows to still find eligible outcomes.
      const goalManyNeutrals = addGoal(db, { project: 'core', title: 'Many neutrals' });
      for (let i = 1; i <= 5; i += 1) {
        recordSuggestionOutcome(db, {
          sessionId: `smn-r-${i}`,
          goalId: goalManyNeutrals,
          artifactId: 'art',
          rev: i,
          outcome: 'redirect',
          now: `2026-12-01T00:0${i}:00Z`,
        });
      }
      for (let i = 1; i <= 110; i += 1) {
        recordSuggestionOutcome(db, {
          sessionId: `smn-n-${i}`,
          goalId: goalManyNeutrals,
          artifactId: 'art',
          rev: i,
          outcome: i % 2 === 0 ? 'changed_mind' : 'unclear',
          now: `2026-12-02T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`,
        });
      }
      const past100 = assembleBrainForTurn(db, {
        sessionId: 's-cal-neutrals',
        prompt: 'continue',
        goal: { id: goalManyNeutrals, project: 'core' },
        record: false,
      });
      assert.match(past100.block, /Suggestion calibration: 0\/5 \(0%\)/);
    } finally {
      db.close();
    }
  });
});
