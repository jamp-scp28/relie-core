import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_HARD_STOPS,
  buildCoordinatorPrompt,
  matchesHardStop,
  parseLoopDecision,
} from '../src/domain/coordinator.mjs';

describe('domain/coordinator', () => {
  it('exposes the 6 frozen DEFAULT_HARD_STOPS', () => {
    assert.ok(Object.isFrozen(DEFAULT_HARD_STOPS));
    assert.equal(DEFAULT_HARD_STOPS.length, 6);
    assert.deepEqual(
      DEFAULT_HARD_STOPS.map((s) => s.label),
      [
        'merge',
        'prod release',
        'coursework submit/post',
        'delete',
        'goal close',
        '2 consecutive failures',
      ],
    );
  });

  describe('matchesHardStop', () => {
    it('matches all 6 default hard stops', () => {
      assert.equal(matchesHardStop('git merge main'), true);
      assert.equal(matchesHardStop('Merge PR #42 into trunk'), true);

      assert.equal(matchesHardStop('prod release v1.2.0'), true);
      assert.equal(matchesHardStop('deploy to production'), true);
      assert.equal(matchesHardStop('push to prod'), true);

      assert.equal(matchesHardStop('coursework submit lab 3'), true);
      assert.equal(matchesHardStop('post coursework grade'), true);
      assert.equal(matchesHardStop('submit assignment to Canvas'), true);

      assert.equal(matchesHardStop('delete old branch'), true);
      assert.equal(matchesHardStop('deleting temporary records'), true);

      assert.equal(matchesHardStop('goal close #12'), true);
      assert.equal(matchesHardStop('close the goal as done'), true);
      assert.equal(matchesHardStop('mark goal done'), true);

      assert.equal(matchesHardStop('2 consecutive failures observed'), true);
      assert.equal(matchesHardStop({ action: 'retry', consecutiveFailures: 2 }), true);
      assert.equal(matchesHardStop({ action: 'retry', consecutiveFailures: 4 }), true);
    });

    it('does not false-positive on safe actions or substrings', () => {
      assert.equal(matchesHardStop(null), false);
      assert.equal(matchesHardStop(undefined), false);
      assert.equal(matchesHardStop(''), false);
      assert.equal(matchesHardStop('run unit tests'), false);
      assert.equal(matchesHardStop('handle emergency fallback'), false);
      assert.equal(matchesHardStop('reproduce product bug'), false);
      assert.equal(matchesHardStop({ action: 'retry', consecutiveFailures: 1 }), false);
    });

    it('supports custom hard stops (strings, regexes, thresholds, functions)', () => {
      assert.equal(matchesHardStop('git push --force', ['--force']), true);
      assert.equal(matchesHardStop('git push origin main', ['--force']), false);

      assert.equal(matchesHardStop('publish npm package', [/\bpublish\b/i]), true);
      assert.equal(
        matchesHardStop({ action: 'retry', consecutiveFailures: 1 }, ['consecutive_failures >= 1']),
        true,
      );
      assert.equal(
        matchesHardStop({ costUsd: 15 }, [(a) => Number(a?.costUsd ?? 0) > 10]),
        true,
      );
    });
  });

  describe('buildCoordinatorPrompt', () => {
    it('renders goal, loop, template, trigger, hard stops, memories, and postmortems', () => {
      const prompt = buildCoordinatorPrompt({
        goal: {
          id: 7,
          title: 'Ship coordinator',
          status: 'working',
          project: 'relie-core',
          repo: 'C:/repos/relie-core',
          doneWhen: 'All tests pass',
        },
        loop: {
          goalId: 7,
          templateId: 1,
          currentStep: 1,
          consecutiveFailures: 0,
          state: { lastRun: 'ok' },
        },
        template: {
          name: 'build-verify',
          description: 'Build and test loop',
          doneWhen: 'Tests green',
          steps: [
            { id: 'plan', prompt: 'Inspect failing tests' },
            { id: 'verify', prompt: 'Run node --test' },
          ],
          hardStops: ['force push'],
        },
        trigger: { type: 'session_finished', exitCode: 0 },
        memories: [{ kind: 'fact', key: 'test-cmd', content: 'node --test' }],
        postmortems: [{ title: 'flaky-db', summary: 'Close sqlite handle in finally' }],
      });

      assert.match(prompt, /## Goal/);
      assert.match(prompt, /Ship coordinator/);
      assert.match(prompt, /## Loop/);
      assert.match(prompt, /template: build-verify/);
      assert.match(prompt, /-> 1\. verify: Run node --test/);
      assert.match(prompt, /## Trigger/);
      assert.match(prompt, /session_finished/);
      assert.match(prompt, /## Hard Stops/);
      assert.match(prompt, /prod release/);
      assert.match(prompt, /force push/);
      assert.match(prompt, /## Memories/);
      assert.match(prompt, /\[fact\] test-cmd: node --test/);
      assert.match(prompt, /## Postmortems/);
      assert.match(prompt, /flaky-db: Close sqlite handle in finally/);
      assert.match(prompt, /<loop-decision>/);
    });

    it('handles empty or omitted inputs safely', () => {
      const prompt = buildCoordinatorPrompt();
      assert.match(prompt, /## Goal/);
      assert.match(prompt, /## Hard Stops/);
      assert.match(prompt, /<loop-decision>/);
    });
  });

  describe('parseLoopDecision', () => {
    it('parses a valid <loop-decision> block', () => {
      const reply = [
        'Everything looks good so far.',
        '<loop-decision>',
        '{"action":"continue","step":2,"nextPrompt":"Run full suite","reason":"Step 1 passed"}',
        '</loop-decision>',
      ].join('\n');

      const decision = parseLoopDecision(reply);
      assert.equal(decision.ok, true);
      assert.equal(decision.action, 'continue');
      assert.equal(decision.step, 2);
      assert.equal(decision.nextPrompt, 'Run full suite');
      assert.equal(decision.reason, 'Step 1 passed');
      assert.equal(decision.requiresApproval, false);
      assert.equal(decision.error, null);
    });

    it('strips markdown code fences and uses the last <loop-decision> block', () => {
      const reply = [
        '<loop-decision>{"action":"pause","reason":"draft"}</loop-decision>',
        '<loop-decision>',
        '```json',
        '{"action":"DONE","reason":"All checks green"}',
        '```',
        '</loop-decision>',
      ].join('\n');

      const decision = parseLoopDecision(reply);
      assert.equal(decision.ok, true);
      assert.equal(decision.action, 'done');
      assert.equal(decision.reason, 'All checks green');
      assert.equal(decision.requiresApproval, false);
    });

    it('marks pause, stop, and escalate as requiring approval', () => {
      for (const action of ['pause', 'stop', 'escalate']) {
        const decision = parseLoopDecision(
          `<loop-decision>{"action":"${action}","reason":"need human"}</loop-decision>`,
        );
        assert.equal(decision.ok, true);
        assert.equal(decision.action, action);
        assert.equal(decision.requiresApproval, true);
      }
    });

    it('fails safely with pause on missing, malformed, or invalid blocks', () => {
      const cases = [
        null,
        undefined,
        '',
        123,
        'No decision tag here.',
        '<loop-decision>{"action":"continue"}',
        '<loop-decision></loop-decision>',
        '<loop-decision>{not valid json}</loop-decision>',
        '<loop-decision>["continue"]</loop-decision>',
        '<loop-decision>{}</loop-decision>',
        '<loop-decision>{"action":"yolo"}</loop-decision>',
      ];

      for (const input of cases) {
        const decision = parseLoopDecision(input);
        assert.equal(decision.ok, false);
        assert.equal(decision.action, 'pause');
        assert.equal(decision.requiresApproval, true);
        assert.ok(typeof decision.error === 'string' && decision.error.length > 0);
      }
    });
  });
});

it('matchesHardStop ignores negated mentions but keeps affirmative ones', () => {
  const stops = ['merge', 'delete', 'prod release', 'goal close'];
  for (const text of [
    'Post a brief summary note without mutating files or closing the goal.',
    'Run tests without merging or deleting anything',
    'Do not merge or delete the branch',
    "Don't close the goal",
  ]) {
    assert.equal(matchesHardStop({ text }, stops), false, text);
  }
  for (const text of [
    'close the goal',
    'Do not wait, merge main',
    'run without errors or merge it',
    'do not forget to delete the branch',
    'Do not merge yet. Then merge main',
    'without tests, delete the folder',
  ]) {
    assert.equal(matchesHardStop({ text }, stops), true, text);
  }
});
