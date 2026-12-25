import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  classifyCardSubmission,
  classifySuggestionResponse,
  computeFollowRate,
} from '../src/domain/brain/suggestions.mjs';

const SKYDIVE_U6863_REVIEW = {
  v: 1,
  id: 'skydive_next',
  rev: 1,
  thesis: 'Investigate Skydive click pacing before designing the widget.',
  blocks: [{ kind: 'bullets', target_id: 'plan', items: ['Three paths forward.'] }],
  questions: [
    {
      id: 'next',
      target_id: 'plan',
      kind: 'single_choice',
      text: 'Next step?',
      impact: 'Decides whether we confirm the guesses or start building.',
      options: [
        "Decompile Skydive's pointer/click-pacing code with REA + Ghidra",
        'Time actions at runtime with a process capture',
        'Draft a Relie Core design: resident UIA-first helper plus an overlay cursor',
      ],
      recommended: 'Draft a Relie Core design: resident UIA-first helper plus an overlay cursor',
    },
  ],
};

const SKYDIVE_U6865_REVIEW = {
  v: 1,
  id: 'skydive_proto',
  rev: 2,
  thesis: 'Compare prototype latency before committing.',
  blocks: [{ kind: 'bullets', target_id: 'plan', items: ['Measure real latency.'] }],
  questions: [
    {
      id: 'next',
      target_id: 'plan',
      kind: 'single_choice',
      text: 'Next step before committing?',
      impact: 'Real numbers instead of estimates.',
      options: [
        'Prototype: one long-running CLI process + a click tool + UIA tree, timed on a real 10-step task',
        "Time Skydive's real per-action latency first",
        'Both',
      ],
      recommended: 'Prototype: one long-running CLI process + a click tool + UIA tree, timed on a real 10-step task',
    },
    {
      id: 'voice',
      target_id: 'plan',
      kind: 'confirm',
      text: 'Reopen voice input (Parakeet) for the widget, reversing the 2026-12-23 skip?',
      impact: 'Changes the Relie Core scope.',
    },
  ],
};

const SKYDIVE_U6868_REVIEW = {
  v: 1,
  id: 'skydive_path',
  rev: 3,
  thesis: 'Pick the widget architecture.',
  blocks: [{ kind: 'bullets', target_id: 'arch', items: ['Three options.'] }],
  questions: [
    {
      id: 'path',
      target_id: 'arch',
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
};

const RETRY_REVIEW = {
  v: 1,
  id: 'retry_policy',
  rev: 1,
  thesis: 'Use idempotency keys.',
  blocks: [{ kind: 'bullets', target_id: 'write', items: ['Avoid duplicates.'] }],
  questions: [
    {
      id: 'ttl',
      target_id: 'write',
      kind: 'single_choice',
      text: 'Key lifetime?',
      impact: 'Longer is safer but uses more storage.',
      options: ['24h', '48h'],
      recommended: '24h',
    },
    {
      id: 'migrate',
      target_id: 'write',
      kind: 'confirm',
      text: 'Run the prod migration?',
      impact: 'Required before deploy.',
    },
  ],
};

describe('brain/suggestions classifySuggestionResponse', () => {
  it('classifies the real U6870 changed-mind turn as changed_mind (neutral)', () => {
    const shortRes = classifySuggestionResponse({
      message: 'nah i think is fine fornow, lets keep improving what we already have',
      review: SKYDIVE_U6868_REVIEW,
    });
    assert.equal(shortRes.outcome, 'changed_mind');
    assert.equal(shortRes.option, null);
    assert.equal(shortRes.followedRecommended, null);
    assert.ok(shortRes.reasons.length > 0);

    const fullU6870 = classifySuggestionResponse({
      message:
        "nah i think is fine fornow, lets keep improving what we already have: [image: downloads/attachments/pasted-1798198987139.png] , \n\nI'mlikinga lot! our response format its concise and helpful",
      review: SKYDIVE_U6868_REVIEW,
    });
    assert.equal(fullU6870.outcome, 'changed_mind');
  });

  it('classifies other changed-mind / deferral variants in English and Spanish', () => {
    const cases = [
      'never mind, forget about that',
      'changed my mind, leave it as is',
      'park this for now, no need',
      'good enough for now',
      'por ahora está bien, sigamos con lo que ya tenemos',
      'olvídalo, cambié de opinión',
    ];
    for (const message of cases) {
      const res = classifySuggestionResponse({ message, review: SKYDIVE_U6868_REVIEW });
      assert.equal(res.outcome, 'changed_mind', `expected changed_mind for: ${message}`);
    }
  });

  it('classifies real U6865 and U6868 bypass turns as redirect', () => {
    const u6865 = classifySuggestionResponse({
      message:
        'lets do somethingeven beforecommiting to this: rn latency and click actions in skydive are in seconds right, assume for the thing widget we use rust and parketer for voice input and any model spawning the cli stuff instead of the apis, how slow will that implementation be in comparison with skydive? considering an sceneario where the tooling forclicking interacting with windows is thesame',
      review: SKYDIVE_U6863_REVIEW,
    });
    assert.equal(u6865.outcome, 'redirect');
    assert.equal(u6865.option, null);
    assert.equal(u6865.followedRecommended, null);

    const u6868 = classifySuggestionResponse({
      message: 'what about taking over skydive change the setting and apis it calls and use a cheaper one?',
      review: SKYDIVE_U6865_REVIEW,
    });
    assert.equal(u6868.outcome, 'redirect');
    assert.equal(u6868.option, null);
    assert.equal(u6868.followedRecommended, null);
  });

  it('classifies steering pushback and counter-proposals as redirect', () => {
    const cases = [
      'no, instead build a quick benchmark script first',
      'skip that, check the SQLite schema first',
      'not right now, let us use SQLite instead',
      "stop guessing and verify the latency first, that's not what I asked",
    ];
    for (const message of cases) {
      const res = classifySuggestionResponse({ message, review: SKYDIVE_U6863_REVIEW });
      assert.equal(res.outcome, 'redirect', `expected redirect for: ${message}`);
    }
  });

  it('classifies chat answers matching recommended or alternate options', () => {
    const acceptedAffirm = classifySuggestionResponse({
      message: 'yes',
      review: RETRY_REVIEW,
    });
    assert.equal(acceptedAffirm.outcome, 'answered_in_chat');
    assert.equal(acceptedAffirm.option, '24h');
    assert.equal(acceptedAffirm.followedRecommended, true);

    const acceptedPhrase = classifySuggestionResponse({
      message: 'go with the recommended option',
      review: SKYDIVE_U6863_REVIEW,
    });
    assert.equal(acceptedPhrase.outcome, 'answered_in_chat');
    assert.equal(acceptedPhrase.option, SKYDIVE_U6863_REVIEW.questions[0].recommended);
    assert.equal(acceptedPhrase.followedRecommended, true);

    const pickedIndex = classifySuggestionResponse({
      message: 'option 2',
      review: RETRY_REVIEW,
    });
    assert.equal(pickedIndex.outcome, 'answered_in_chat');
    assert.equal(pickedIndex.option, '48h');
    assert.equal(pickedIndex.followedRecommended, false);

    const pickedShort = classifySuggestionResponse({
      message: '48h',
      review: RETRY_REVIEW,
    });
    assert.equal(pickedShort.outcome, 'answered_in_chat');
    assert.equal(pickedShort.option, '48h');
    assert.equal(pickedShort.followedRecommended, false);

    const pickedOverlap = classifySuggestionResponse({
      message: "let's decompile skydive with ghidra",
      review: SKYDIVE_U6863_REVIEW,
    });
    assert.equal(pickedOverlap.outcome, 'answered_in_chat');
    assert.equal(pickedOverlap.option, SKYDIVE_U6863_REVIEW.questions[0].options[0]);
    assert.equal(pickedOverlap.followedRecommended, false);

    const pickedFineForNow = classifySuggestionResponse({
      message: 'option 2 is fine for now',
      review: RETRY_REVIEW,
    });
    assert.equal(pickedFineForNow.outcome, 'answered_in_chat');
    assert.equal(pickedFineForNow.option, '48h');
    assert.equal(pickedFineForNow.followedRecommended, false);

    const pickedBoth = classifySuggestionResponse({
      message: 'both',
      review: SKYDIVE_U6865_REVIEW,
    });
    assert.equal(pickedBoth.outcome, 'answered_in_chat');
    assert.equal(pickedBoth.option, 'Both');
    assert.equal(pickedBoth.followedRecommended, false);
  });

  it('does not falsely match negated options or ambiguous shared prefixes', () => {
    const negated = classifySuggestionResponse({
      message: 'not 24h, let us think about something else',
      review: RETRY_REVIEW,
    });
    assert.notEqual(negated.outcome, 'answered_in_chat');

    const sharedPrefix = classifySuggestionResponse({
      message: 'let us talk about the rust helper',
      review: SKYDIVE_U6868_REVIEW,
    });
    assert.notEqual(sharedPrefix.outcome, 'answered_in_chat');
  });

  it('classifies empty, payload-only, non-committal, and clarification messages as unclear', () => {
    const cases = [
      '',
      '   ',
      '```js\nconst x = 1;\n```',
      '{\n  "a": 1,\n  "b": 2\n}',
      'hmm not sure',
      'let me think',
      'thanks!',
      'can you explain option 2?',
      'what does that mean?',
      'no sé',
    ];
    for (const message of cases) {
      const res = classifySuggestionResponse({ message, review: SKYDIVE_U6863_REVIEW });
      assert.equal(res.outcome, 'unclear', `expected unclear for: ${JSON.stringify(message)}`);
      assert.equal(res.option, null);
      assert.equal(res.followedRecommended, null);
    }

    const noReview = classifySuggestionResponse({ message: 'option 1', review: null });
    assert.equal(noReview.outcome, 'unclear');
    assert.deepEqual(noReview.reasons, ['no_review_questions']);
  });

  it('handles confirm-only reviews for both yes and no', () => {
    const confirmReview = {
      v: 1,
      id: 'confirm_only',
      rev: 1,
      thesis: 'Deploy now.',
      blocks: [],
      questions: [
        {
          id: 'go',
          target_id: 'deploy',
          kind: 'confirm',
          text: 'Deploy?',
          impact: 'Ships to prod.',
          recommended: true,
        },
      ],
    };

    const yesRes = classifySuggestionResponse({ message: 'yes', review: confirmReview });
    assert.equal(yesRes.outcome, 'answered_in_chat');
    assert.equal(yesRes.option, true);
    assert.equal(yesRes.followedRecommended, true);

    const noRes = classifySuggestionResponse({ message: 'no', review: confirmReview });
    assert.equal(noRes.outcome, 'answered_in_chat');
    assert.equal(noRes.option, false);
    assert.equal(noRes.followedRecommended, false);
  });
});

describe('brain/suggestions classifyCardSubmission', () => {
  it('logs accept_defaults as accepted for recommended questions only', () => {
    const outcomes = classifyCardSubmission(RETRY_REVIEW, {
      artifact_id: 'retry_policy',
      rev: 1,
      accept_defaults: true,
      answers: { migrate: true },
    });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].questionId, 'ttl');
    assert.equal(outcomes[0].outcome, 'accepted');
    assert.equal(outcomes[0].option, '24h');
    assert.equal(outcomes[0].followedRecommended, true);
    assert.deepEqual(outcomes[0].reasons, ['accept_defaults']);
  });

  it('distinguishes recommended choice vs other choice vs custom other', () => {
    const rec = classifyCardSubmission(RETRY_REVIEW, {
      artifact_id: 'retry_policy',
      rev: 1,
      answers: { ttl: '24h' },
    });
    assert.equal(rec[0].outcome, 'accepted');
    assert.equal(rec[0].followedRecommended, true);

    const other = classifyCardSubmission(RETRY_REVIEW, {
      artifact_id: 'retry_policy',
      rev: 1,
      answers: { ttl: '48h' },
    });
    assert.equal(other[0].outcome, 'other_choice');
    assert.equal(other[0].followedRecommended, false);

    const custom = classifyCardSubmission(RETRY_REVIEW, {
      artifact_id: 'retry_policy',
      rev: 1,
      answers: { ttl: { other: '72h' } },
    });
    assert.equal(custom[0].outcome, 'other_choice');
    assert.equal(custom[0].followedRecommended, false);
    assert.deepEqual(custom[0].reasons, ['custom_other']);
  });

  it('handles explicit override inside accept_defaults, false confirm recommendations, and multi_choice order independence', () => {
    const multiReview = {
      v: 1,
      id: 'multi_rec',
      rev: 1,
      thesis: 'Pick flags.',
      blocks: [],
      questions: [
        {
          id: 'flags',
          target_id: 't1',
          kind: 'multi_choice',
          text: 'Flags?',
          impact: 'Enables features.',
          options: ['a', 'b', 'c'],
          recommended: ['a', 'b'],
        },
        {
          id: 'risky',
          target_id: 't1',
          kind: 'confirm',
          text: 'Skip checks?',
          impact: 'Unsafe.',
          recommended: false,
        },
      ],
    };

    const res = classifyCardSubmission(multiReview, {
      artifact_id: 'multi_rec',
      rev: 1,
      accept_defaults: true,
      answers: { flags: ['b', 'a'] },
    });
    assert.equal(res.length, 2);
    assert.equal(res[0].outcome, 'accepted');
    assert.equal(res[0].followedRecommended, true);
    assert.equal(res[1].outcome, 'accepted');
    assert.equal(res[1].option, false);
    assert.equal(res[1].followedRecommended, true);

    const overridden = classifyCardSubmission(RETRY_REVIEW, {
      artifact_id: 'retry_policy',
      rev: 1,
      accept_defaults: true,
      answers: { ttl: '48h' },
    });
    assert.equal(overridden[0].outcome, 'other_choice');
    assert.equal(overridden[0].followedRecommended, false);
  });

  it('returns empty array when no recommended question was answered', () => {
    assert.deepEqual(classifyCardSubmission(RETRY_REVIEW, { artifact_id: 'retry_policy', rev: 1, answers: { migrate: true } }), []);
    assert.deepEqual(classifyCardSubmission(null, null), []);
  });
});

describe('brain/suggestions computeFollowRate', () => {
  it('computes (accepted + answered_in_chat) / (shown - neutral) and ignores neutral rows in denominator', () => {
    const result = computeFollowRate([
      { outcome: 'accepted' },
      { outcome: 'answered_in_chat' },
      { outcome: 'other_choice' },
      { outcome: 'redirect' },
      { outcome: 'changed_mind' },
      { outcome: 'unclear' },
    ]);

    assert.equal(result.shown, 6);
    assert.equal(result.neutral, 2);
    assert.equal(result.eligible, 4);
    assert.equal(result.followed, 2);
    assert.equal(result.rate, 0.5);
    assert.deepEqual(result.counts, {
      accepted: 1,
      other_choice: 1,
      answered_in_chat: 1,
      redirect: 1,
      changed_mind: 1,
      unclear: 1,
    });
  });

  it('honors manual relabels (snake_case, camelCase, and DB relabel) over rule outcomes', () => {
    const result = computeFollowRate([
      { outcome: 'redirect', manual_outcome: 'changed_mind' },
      { outcome: 'unclear', manualOutcome: 'answered_in_chat' },
      { outcome: 'other_choice', relabel: 'accepted' },
      { outcome: 'other_choice' },
    ]);

    // Effective outcomes: changed_mind (neutral), answered_in_chat, accepted, other_choice
    assert.equal(result.shown, 4);
    assert.equal(result.neutral, 1);
    assert.equal(result.eligible, 3);
    assert.equal(result.followed, 2);
    assert.equal(result.rate, 2 / 3);
  });

  it('returns null rate when empty or all neutral, and skips unknown outcomes', () => {
    const empty = computeFollowRate([]);
    assert.equal(empty.rate, null);
    assert.equal(empty.shown, 0);
    assert.equal(empty.eligible, 0);

    const onlyNeutral = computeFollowRate([
      { outcome: 'changed_mind' },
      { outcome: 'unclear' },
      { outcome: 'unknown_value' },
    ]);
    assert.equal(onlyNeutral.rate, null);
    assert.equal(onlyNeutral.shown, 2);
    assert.equal(onlyNeutral.neutral, 2);
    assert.equal(onlyNeutral.eligible, 0);
  });
});
