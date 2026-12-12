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

    it('matches custom string stops only against declared effects/stepEffects or outcomes, never prose', () => {
      // "Jorge merges" is prose; declared effects [write] must not trip the merge stop.
      assert.equal(matchesHardStop({ nextPrompt: 'Jorge merges', effects: ['write'] }, ['merge']), false);
      assert.equal(matchesHardStop({ nextPrompt: 'Jorge merges', stepEffects: ['write'] }, ['merge']), false);
      // A declared merge effect does stop, even without prose mentioning merge.
      assert.equal(matchesHardStop({ effects: ['merge'] }, ['merge']), true);
      // Declared outcomes match custom outcome stops; prose is ignored.
      assert.equal(
        matchesHardStop({ nextPrompt: 'Jorge says ticket mismatch', outcomes: ['ticket_mismatch'] }, ['ticket mismatch']),
        true,
      );
      assert.equal(
        matchesHardStop({ nextPrompt: 'Jorge says blocking finding', outcomes: ['ok'] }, ['blocking finding']),
        false,
      );
    });
  });

  describe('buildCoordinatorPrompt', () => {
    it('renders goal, loop, template, trigger, hard stops, memories, and playbook (loop + current step)', () => {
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
        playbook: [
          { kind: 'rule', loopId: 1, title: 'Loop invariant', body: 'Keep ledger accurate' },
          { kind: 'pitfall', loopId: 1, stepKey: 'verify', title: 'flaky-db', body: 'Close sqlite handle in finally' },
          { kind: 'pitfall', loopId: 1, stepKey: 'plan', title: 'plan-only', body: 'Should not appear on verify step' },
          { kind: 'rule', loopId: 99, title: 'other-loop', body: 'Should not appear' },
          { kind: 'rule', loopId: 1, title: 'retired-rule', body: 'Should not appear', status: 'retired' },
        ],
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
      assert.match(prompt, /## Playbook/);
      assert.match(prompt, /### Rules \(must follow\)\n- Loop invariant: Keep ledger accurate/);
      assert.match(prompt, /### Pitfalls\n- flaky-db: Close sqlite handle in finally/);
      assert.doesNotMatch(prompt, /plan-only/);
      assert.doesNotMatch(prompt, /other-loop/);
      assert.doesNotMatch(prompt, /retired-rule/);
      assert.doesNotMatch(prompt, /## Postmortems/);
      assert.match(prompt, /<loop-decision>/);
    });

    it('uses the next unfinished ledger item stepKey when selecting step playbook entries', () => {
      const prompt = buildCoordinatorPrompt({
        goal: { id: 8, title: 'Ledger step playbook' },
        loop: { templateId: 2, currentStep: 0, state: { stepKey: 'plan' } },
        template: {
          id: 2,
          name: 'delivery',
          steps: [
            { id: 'plan', prompt: 'Plan' },
            { id: 'implement', prompt: 'Implement' },
          ],
        },
        ledger: [
          { key: 'plan', title: 'Plan', status: 'done', attempts: 1 },
          { key: 'implement', title: 'Implement', status: 'pending', attempts: 0 },
        ],
        playbook: [
          { kind: 'rule', loopId: 2, stepKey: 'plan', text: 'Plan-only guidance' },
          { kind: 'rule', loopId: 2, stepKey: 'implement', text: 'Implement-step guidance' },
          { kind: 'pitfall', loopId: 2, text: 'Loop-wide pitfall' },
        ],
      });

      assert.match(prompt, /## Playbook/);
      assert.match(prompt, /Implement-step guidance/);
      assert.match(prompt, /Loop-wide pitfall/);
      assert.doesNotMatch(prompt, /Plan-only guidance/);
    });

    it('handles empty or omitted inputs safely', () => {
      const prompt = buildCoordinatorPrompt();
      assert.match(prompt, /## Goal/);
      assert.match(prompt, /## Hard Stops/);
      assert.match(prompt, /<loop-decision>/);
      assert.match(prompt, /## Decision Format[\s\S]*"stepKey"/);
      assert.match(prompt, /## Decision Format[\s\S]*"progress"/);
      assert.match(prompt, /## Decision Format[\s\S]*\[\{step,\s*status,\s*summary,\s*title\?,\s*add\?,\s*notes\?,\s*subtasks\?\}\]/);
    });

    it('renders Progress Ledger instead of raw steps when ledger items are provided', () => {
      const prompt = buildCoordinatorPrompt({
        goal: { id: 9, title: 'Implement ledger' },
        loop: { currentStep: 1, consecutiveFailures: 0 },
        template: {
          name: 'delivery',
          steps: [
            { id: 'plan', prompt: 'Raw plan step' },
            { id: 'implement', prompt: 'Raw implement step' },
          ],
        },
        ledger: [
          {
            key: 'legacy',
            title: 'Retired step',
            status: 'pending',
            attempts: 1,
            summary: 'Should be skipped',
            refs: { sessions: ['s0'], batches: [1], prUrl: null },
            retired: true,
          },
          {
            key: 'plan',
            title: 'Plan changes',
            status: 'done',
            attempts: 1,
            summary: 'Scoped target files',
            refs: { sessions: ['s1'], batches: [], prUrl: null },
            retired: false,
          },
          {
            key: 'skip-me',
            title: 'Optional check',
            status: 'skipped',
            attempts: 0,
            summary: '',
            refs: { sessions: [], batches: [], prUrl: null },
            retired: false,
          },
          {
            key: 'implement',
            title: 'Implement feature',
            status: 'in_progress',
            attempts: 2,
            summary: 'Opened PR for review',
            refs: {
              sessions: ['s2'],
              batches: [42],
              prUrl: 'https://github.com/org/repo/pull/99',
            },
            retired: false,
          },
          {
            key: 'verify',
            title: 'Verify tests',
            status: 'pending',
            attempts: 0,
            summary: '',
            refs: { sessions: [], batches: [], prUrl: null },
            retired: false,
          },
        ],
      });

      assert.doesNotMatch(prompt, /- steps:/);
      assert.doesNotMatch(prompt, /Raw plan step/);
      assert.doesNotMatch(prompt, /Retired step/);
      assert.match(prompt, /## Progress Ledger/);
      assert.match(prompt, /\[done\] plan: Plan changes \(attempts: 1, sessions s1\) — Scoped target files/);
      assert.match(prompt, /\[skipped\] skip-me: Optional check \(attempts: 0\)/);
      assert.match(
        prompt,
        /-> \[in_progress, next\] implement: Implement feature \(attempts: 2, batch #42, PR https:\/\/github\.com\/org\/repo\/pull\/99, sessions s2\) — Opened PR for review/,
      );
      assert.match(prompt, /-  \[pending\] verify: Verify tests \(attempts: 0\)/);
      // Only the first unfinished item is marked next
      assert.equal((prompt.match(/next\]/g) ?? []).length, 1);
    });

    it('falls back to raw steps when all ledger items are retired or empty', () => {
      const prompt = buildCoordinatorPrompt({
        template: {
          name: 'delivery',
          steps: [{ id: 'plan', prompt: 'Raw plan step' }],
        },
        ledger: [
          {
            key: 'old',
            title: 'Old step',
            status: 'pending',
            attempts: 1,
            summary: '',
            retired: true,
          },
        ],
      });

      assert.doesNotMatch(prompt, /## Progress Ledger/);
      assert.match(prompt, /- steps:/);
      assert.match(prompt, /Raw plan step/);
    });

    it('includes Goal References & Release Info and multi-line notes', () => {
      const prompt = buildCoordinatorPrompt({
        goal: {
          id: 5,
          title: 'Promote QA',
          context: 'QA link: https://qa.example/build-5\nRelease notes: v1.2',
        },
        notes: [{ data: 'First line\nSecond line with https://ticket.example/9' }],
      });

      assert.match(prompt, /## Goal References & Release Info/);
      assert.match(prompt, /QA link: https:\/\/qa\.example\/build-5/);
      assert.match(prompt, /## Task Notes & Context/);
      assert.match(prompt, /- First line\n  Second line with https:\/\/ticket\.example\/9/);
    });

    it('renders Human follow-up since pause capped at 1500 chars and includes loop-questions rule', () => {
      const longFollowUp = 'f'.repeat(1800);
      const prompt = buildCoordinatorPrompt({
        followUp: `  ${longFollowUp}  `,
      });

      assert.match(prompt, /## Human follow-up since pause/);
      const sectionMatch = prompt.match(/## Human follow-up since pause\n([\s\S]*?)\n\n## /);
      assert.ok(sectionMatch);
      assert.equal(sectionMatch[1].length, 1500);

      const plain = buildCoordinatorPrompt({ followUp: '   ' });
      assert.doesNotMatch(plain, /## Human follow-up since pause/);
      assert.match(plain, /## Decision Format[\s\S]*pause[\s\S]*escalate[\s\S]*<loop-questions>/);
    });

    it('renders Canonical PRs (excluding superseded), Facts, Goal Jobs, cycle, and requires effects', () => {
      const prompt = buildCoordinatorPrompt({
        goal: { id: 10, title: 'Stacked PRs' },
        loop: { currentStep: 0, consecutiveFailures: 0 },
        cycle: '2/3',
        prs: [
          {
            repo: 'relie-core',
            ticket: 'PRF-971',
            number: 147,
            branch: 'feat/PRF-971-old',
            base: 'main',
            status: 'superseded',
          },
          {
            repo: 'relie-core',
            ticket: 'PRF-971',
            layers: [
              { number: 148, branch: 'feat/PRF-971-a', base: 'main' },
              { number: 149, branch: 'feat/PRF-971-b', base: 'feat/PRF-971-a' },
            ],
          },
        ],
        facts: [
          { key: 'branch', value: 'main', source: 'git', age: '5m' },
          { key: 'env', value: 'qa' },
        ],
        goalJobs: [
          { id: 7, name: 'nightly-sync', kind: 'agent', prompt: 'Sync goals' },
        ],
      });

      assert.match(prompt, /## Canonical PRs/);
      assert.match(prompt, /push to the existing one for that repo and ticket/);
      assert.doesNotMatch(prompt, /#147/);
      assert.match(prompt, /#148/);
      assert.match(prompt, /#149/);
      assert.match(prompt, /stack of 2:/);
      assert.match(prompt, /1\/2 #148 feat\/PRF-971-a → main/);
      assert.match(prompt, /2\/2 #149 feat\/PRF-971-b → feat\/PRF-971-a/);

      assert.match(prompt, /## Facts/);
      assert.match(prompt, /- branch: main \(source: git, age: 5m\)/);
      assert.match(prompt, /- env: qa/);

      assert.match(prompt, /## Goal Jobs/);
      assert.match(prompt, /- nightly-sync #7 agent: Sync goals/);

      assert.match(prompt, /- cycle: round 2\/3/);
      assert.match(prompt, /Declare "effects" \(required\)/);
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
      assert.equal(decision.stepKey, null);
      assert.equal(decision.nextPrompt, 'Run full suite');
      assert.equal(decision.reason, 'Step 1 passed');
      assert.equal(decision.requiresApproval, false);
      assert.deepEqual(decision.progress, []);
      assert.equal(decision.error, null);
    });

    it('parses stepKey and progress updates, filtering malformed entries', () => {
      const reply = `<loop-decision>${JSON.stringify({
        action: 'continue',
        step: 1,
        stepKey: '  implement  ',
        nextPrompt: 'Run tests',
        reason: 'Advancing ledger',
        progress: [
          { step: 'plan', status: 'DONE', summary: 'Scoped changes' },
          {
            step: 'verify',
            status: 'in-progress',
            summary: 'Added verify step',
            title: 'Verify suite',
            add: true,
          },
          { step: 'added-default-status', summary: 'Added without explicit status', add: true },
          null,
          { step: '', status: 'done', summary: 'Missing key' },
          { step: 'missing-status', summary: 'No status and not add' },
        ],
      })}</loop-decision>`;

      const decision = parseLoopDecision(reply);
      assert.equal(decision.ok, true);
      assert.equal(decision.stepKey, 'implement');
      assert.deepEqual(decision.progress, [
        { step: 'plan', status: 'done', summary: 'Scoped changes' },
        {
          step: 'verify',
          status: 'in_progress',
          summary: 'Added verify step',
          title: 'Verify suite',
          add: true,
        },
        {
          step: 'added-default-status',
          status: 'pending',
          summary: 'Added without explicit status',
          add: true,
        },
      ]);
    });

    it('defaults progress to [] when non-array is provided', () => {
      const decision = parseLoopDecision(
        '<loop-decision>{"action":"continue","stepKey":"  ","progress":"bad"}</loop-decision>',
      );
      assert.equal(decision.ok, true);
      assert.equal(decision.stepKey, null);
      assert.deepEqual(decision.progress, []);
    });

    it('parses waitFor labels and jobs specs', () => {
      const decision = parseLoopDecision(
        `<loop-decision>${JSON.stringify({
          action: 'continue',
          step: 0,
          waitFor: [' approval ', 'green-tests'],
          jobs: [{ name: 'nightly-sync', prompt: 'Sync goals', everyMin: 60 }],
        })}</loop-decision>`,
      );

      assert.equal(decision.ok, true);
      assert.deepEqual(decision.waitFor, ['approval', 'green-tests']);
      assert.deepEqual(decision.jobs, [
        { name: 'nightly-sync', prompt: 'Sync goals', everyMin: 60 },
      ]);
    });

    it('defaults waitFor to [] and jobs to null when omitted', () => {
      const decision = parseLoopDecision(
        '<loop-decision>{"action":"continue","step":0}</loop-decision>',
      );
      assert.deepEqual(decision.waitFor, []);
      assert.equal(decision.jobs, null);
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
        assert.equal(decision.stepKey, null);
        assert.deepEqual(decision.progress, []);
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
