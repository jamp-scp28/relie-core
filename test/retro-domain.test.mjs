import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_HARD_STOPS } from '../src/domain/coordinator.mjs';
import {
  LOOP_RETRO_INSTRUCTIONS,
  RETRO_CAPS,
  buildRetroPrompt,
  parseRetroAnalysis,
  parseRetroProposal,
  trimSummary,
  validateProposal,
} from '../src/domain/retro.mjs';

describe('domain/retro', () => {
  describe('buildRetroPrompt', () => {
    it('lists goal and session IDs only, never transcripts, and includes CLI inspection commands', () => {
      const prompt = buildRetroPrompt({
        target: { type: 'loop', id: 3, name: 'ticket-to-prod', project: 'relie-core' },
        template: {
          id: 3,
          name: 'ticket-to-prod',
          description: 'Deliver ticket end-to-end',
          doneWhen: 'Tests green and ready for review',
          steps: [
            { id: 'plan', prompt: 'Inspect ticket and write plan' },
            { id: 'verify', prompt: 'Run node --test' },
          ],
          hardStops: ['merge', 'prod release', 'force push'],
        },
        entries: [
          { id: 'e1', kind: 'lesson', title: 'Test first', content: 'Run unit tests before commit' },
        ],
        window: {
          since: '2026-12-01',
          until: '2026-12-10',
          goals: [
            {
              id: 42,
              title: 'SECRET_GOAL_TITLE_SHOULD_NOT_LEAK',
              doneWhen: 'SECRET_GOAL_DONE_WHEN',
              turns: [{ text: 'SECRET_GOAL_TURN' }],
              transcript: 'SECRET_GOAL_TRANSCRIPT',
            },
            { id: 43, title: 'ANOTHER_SECRET_GOAL_TITLE' },
          ],
          sessions: [
            {
              id: 'sess-101',
              goalId: 42,
              title: 'SECRET_SESSION_TITLE',
              last: 'SECRET_SESSION_LAST_OUTPUT',
              transcript: 'SECRET_SESSION_TRANSCRIPT',
              turns: [
                { role: 'user', text: 'SECRET_USER_PROMPT' },
                { role: 'assistant', text: 'SECRET_ASSISTANT_REPLY' },
              ],
              messages: [{ content: 'SECRET_MESSAGE_BODY' }],
            },
          ],
          goalIds: [42, 44],
          sessionIds: ['sess-101', 'sess-202'],
          runs: [{ goalId: 45, sessionIds: ['sess-303'] }],
        },
        skillText: 'Always ground revisions in concrete goal/session IDs.',
      });

      assert.match(prompt, /## Target/);
      assert.match(prompt, /ticket-to-prod/);
      assert.match(prompt, /## Current Loop Template/);
      assert.match(prompt, /## Current Playbook Entries/);
      assert.match(prompt, /\[e1\]/);
      assert.match(prompt, /Run unit tests before commit/);
      assert.match(prompt, /## Retro Skill/);
      assert.match(prompt, /Always ground revisions in concrete goal\/session IDs\./);

      assert.ok(prompt.includes('relie session <id>'));
      assert.ok(prompt.includes('relie goal show <id>'));

      for (const id of ['42', '43', '44', '45', 'sess-101', 'sess-202', 'sess-303']) {
        assert.ok(prompt.includes(id), `expected ID ${id} in prompt`);
      }

      for (const secret of [
        'SECRET_GOAL_TITLE_SHOULD_NOT_LEAK',
        'SECRET_GOAL_DONE_WHEN',
        'SECRET_GOAL_TURN',
        'SECRET_GOAL_TRANSCRIPT',
        'ANOTHER_SECRET_GOAL_TITLE',
        'SECRET_SESSION_TITLE',
        'SECRET_SESSION_LAST_OUTPUT',
        'SECRET_SESSION_TRANSCRIPT',
        'SECRET_USER_PROMPT',
        'SECRET_ASSISTANT_REPLY',
        'SECRET_MESSAGE_BODY',
      ]) {
        assert.equal(prompt.includes(secret), false, `prompt leaked ${secret}`);
      }

      assert.match(prompt, /<loop-revision>/);
    });

    it('handles empty or omitted inputs safely', () => {
      const prompt = buildRetroPrompt();
      assert.match(prompt, /## Target/);
      assert.match(prompt, /## Current Loop Template/);
      assert.match(prompt, /## Current Playbook Entries/);
      assert.match(prompt, /## Observation Window/);
      assert.ok(prompt.includes('relie session <id> --full'));
      assert.ok(prompt.includes('relie goal show <id>'));
      assert.match(prompt, /<loop-analysis>/);
      assert.match(prompt, /<loop-revision>/);
      assert.ok(prompt.indexOf('<loop-analysis>') < prompt.indexOf('<loop-revision>'));
    });

    it('includes digests, custom cliCommand --full turn command, and <loop-analysis> before <loop-revision>', () => {
      const prompt = buildRetroPrompt({
        target: { type: 'loop', id: 7, name: 'bugfix' },
        template: { id: 7, name: 'bugfix', steps: ['reproduce', 'fix'] },
        digests: ['sess-1: failed at test step (exit 1)', 'sess-2: passed after 1 retry'],
        cliCommand: 'custom-cli',
      });

      assert.match(prompt, /## Session Digests/);
      assert.ok(prompt.includes('sess-1: failed at test step (exit 1)'));
      assert.ok(prompt.includes('sess-2: passed after 1 retry'));
      assert.ok(prompt.includes('custom-cli session <id> --full'));
      assert.ok(prompt.includes('custom-cli goal show <id>'));
      assert.equal(prompt.includes('relie session <id> --full'), false);

      assert.match(prompt, /<loop-analysis>/);
      for (const key of ['"gaps"', '"bugs"', '"interventions"', '"wentWell"']) {
        assert.ok(prompt.includes(key), `expected ${key} in analysis schema`);
      }
      assert.ok(prompt.indexOf('<loop-analysis>') < prompt.indexOf('<loop-revision>'));
      assert.match(prompt, /## Guardrails & Caps/);
    });

    it('instructs loopless targets to propose playbook entries only while keeping guardrails', () => {
      const prompt = buildRetroPrompt({
        target: { type: 'project', project: 'relie-core' },
        template: null,
        entries: [{ id: 'e1', title: 'Rule', content: 'Keep tests fast' }],
      });

      assert.match(prompt, /loopless target/i);
      assert.match(prompt, /propose playbook `entries` only/i);
      assert.match(prompt, /## Guardrails & Caps/);
      assert.match(prompt, /Never remove default hard stops/);
      assert.match(prompt, /<loop-analysis>/);
      assert.match(prompt, /<loop-revision>/);

      const revBlock = prompt.slice(prompt.indexOf('<loop-revision>'));
      assert.equal(revBlock.includes('"steps":'), false);
      assert.equal(revBlock.includes('"doneWhen":'), false);
      assert.equal(revBlock.includes('"hardStops":'), false);
      assert.ok(revBlock.includes('"entries":'));
    });
  });

  describe('parseRetroAnalysis', () => {
    it('parses a complete <loop-analysis> JSON block with session/turn evidence', () => {
      const reply = [
        '<loop-analysis>',
        JSON.stringify({
          gaps: [
            { summary: 'Missing timeout flag in verify step', evidence: [{ sessionId: 's-1', turn: 4 }] },
          ],
          bugs: [
            { summary: 'Parser crashed on empty block', evidence: [{ sessionId: 's-2', turn: 2 }] },
          ],
          interventions: [
            { summary: 'User aborted hung test run', evidence: [{ sessionId: 's-1', turn: 5 }] },
          ],
          wentWell: [
            { summary: 'Subagent scoped diff cleanly', evidence: [{ sessionId: 's-3', turn: 1 }] },
          ],
        }),
        '</loop-analysis>',
        '<loop-revision>{"summary":"ok"}</loop-revision>',
      ].join('\n');

      const parsed = parseRetroAnalysis(reply);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.error, null);
      assert.deepEqual(parsed.gaps, [
        { summary: 'Missing timeout flag in verify step', evidence: [{ sessionId: 's-1', turn: 4 }] },
      ]);
      assert.deepEqual(parsed.bugs, [
        { summary: 'Parser crashed on empty block', evidence: [{ sessionId: 's-2', turn: 2 }] },
      ]);
      assert.deepEqual(parsed.interventions, [
        { summary: 'User aborted hung test run', evidence: [{ sessionId: 's-1', turn: 5 }] },
      ]);
      assert.deepEqual(parsed.wentWell, [
        { summary: 'Subagent scoped diff cleanly', evidence: [{ sessionId: 's-3', turn: 1 }] },
      ]);
    });

    it('uses the last <loop-analysis> block, strips code fences, and normalizes variants', () => {
      const reply = [
        '<loop-analysis>{"gaps":["stale"]}</loop-analysis>',
        '<loop-analysis>',
        '```json',
        JSON.stringify({
          gaps: [{ description: 'No retry rule', sessionId: 's-9', turn: 7 }],
          went_well: [{ title: 'Fast check', evidence: 'session:s-8#turn:2' }],
        }),
        '```',
        '</loop-analysis>',
      ].join('\n');

      const parsed = parseRetroAnalysis(reply);
      assert.equal(parsed.ok, true);
      assert.deepEqual(parsed.gaps, [
        { summary: 'No retry rule', evidence: [{ sessionId: 's-9', turn: 7 }] },
      ]);
      assert.deepEqual(parsed.bugs, []);
      assert.deepEqual(parsed.interventions, []);
      assert.deepEqual(parsed.wentWell, [
        { summary: 'Fast check', evidence: ['session:s-8#turn:2'] },
      ]);
    });

    it('fails safely on missing, empty, invalid JSON, or non-object blocks', () => {
      const badInputs = [
        null,
        undefined,
        '',
        'No analysis block here',
        '<loop-analysis>{"gaps":[]',
        '<loop-analysis></loop-analysis>',
        '<loop-analysis>{bad json}</loop-analysis>',
        '<loop-analysis>["not-an-object"]</loop-analysis>',
      ];

      for (const input of badInputs) {
        const parsed = parseRetroAnalysis(input);
        assert.equal(parsed.ok, false);
        assert.ok(typeof parsed.error === 'string' && parsed.error.length > 0);
        assert.deepEqual(parsed.gaps, []);
        assert.deepEqual(parsed.bugs, []);
        assert.deepEqual(parsed.interventions, []);
        assert.deepEqual(parsed.wentWell, []);
      }
    });
  });

  describe('parseRetroProposal', () => {
    it('parses a complete <loop-revision> JSON block', () => {
      const reply = [
        'Retrospective complete.',
        '<loop-revision>',
        JSON.stringify({
          summary: 'Add dedicated verify step and tighten playbook',
          steps: [
            { id: 'plan', prompt: 'Scope change' },
            { id: 'verify', prompt: 'Run node --test --test-timeout=300000' },
          ],
          doneWhen: 'All unit tests pass without skipped assertions',
          hardStops: ['merge', 'prod release', 'delete', 'goal close', '2 consecutive failures'],
          entries: {
            add: [{ title: 'Timeout flag', content: 'Always pass --test-timeout=300000', kind: 'lesson' }],
            edit: [{ id: 'e1', title: 'Updated rule', content: 'Check stderr logs too' }],
            retire: ['e0'],
          },
          changes: [
            {
              id: 'chg-1',
              area: 'steps',
              why: 'Tests were skipped before commit',
              evidence: ['goal:42', 'session:sess-101'],
            },
          ],
        }),
        '</loop-revision>',
      ].join('\n');

      const parsed = parseRetroProposal(reply);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.error, null);
      assert.equal(parsed.summary, 'Add dedicated verify step and tighten playbook');
      assert.deepEqual(parsed.steps, [
        { id: 'plan', prompt: 'Scope change' },
        { id: 'verify', prompt: 'Run node --test --test-timeout=300000' },
      ]);
      assert.equal(parsed.doneWhen, 'All unit tests pass without skipped assertions');
      assert.deepEqual(parsed.hardStops, [
        'merge',
        'prod release',
        'delete',
        'goal close',
        '2 consecutive failures',
      ]);
      assert.deepEqual(parsed.entries, {
        add: [{ title: 'Timeout flag', content: 'Always pass --test-timeout=300000', kind: 'lesson' }],
        edit: [{ id: 'e1', title: 'Updated rule', content: 'Check stderr logs too' }],
        retire: ['e0'],
      });
      assert.deepEqual(parsed.changes, [
        {
          id: 'chg-1',
          area: 'steps',
          why: 'Tests were skipped before commit',
          evidence: ['goal:42', 'session:sess-101'],
        },
      ]);
    });

    it('uses the last <loop-revision> block, strips code fences, and preserves null for omitted optional fields', () => {
      const reply = [
        '<loop-revision>{"summary":"draft"}</loop-revision>',
        '<loop-revision>',
        '```json',
        JSON.stringify({
          summary: '  Final retro  ',
          entries: {
            add: ['Single string entry'],
          },
          changes: [
            { area: 'entries', reason: 'Repeated mistake', evidence: 'session:s-9' },
          ],
        }),
        '```',
        '</loop-revision>',
      ].join('\n');

      const parsed = parseRetroProposal(reply);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.summary, 'Final retro');
      assert.equal(parsed.steps, null);
      assert.equal(parsed.doneWhen, null);
      assert.equal(parsed.hardStops, null);
      assert.deepEqual(parsed.entries, {
        add: [{ content: 'Single string entry' }],
        edit: [],
        retire: [],
      });
      assert.deepEqual(parsed.changes, [
        {
          id: 'c1',
          area: 'entries',
          why: 'Repeated mistake',
          evidence: ['session:s-9'],
        },
      ]);
    });

    it('fails safely on missing, empty, invalid JSON, or non-object blocks', () => {
      const badInputs = [
        null,
        undefined,
        '',
        'No revision block here',
        '<loop-revision>{"summary":"unclosed"}',
        '<loop-revision></loop-revision>',
        '<loop-revision>{bad json}</loop-revision>',
        '<loop-revision>["not-an-object"]</loop-revision>',
      ];

      for (const input of badInputs) {
        const parsed = parseRetroProposal(input);
        assert.equal(parsed.ok, false);
        assert.ok(typeof parsed.error === 'string' && parsed.error.length > 0);
        assert.deepEqual(parsed.entries, { add: [], edit: [], retire: [] });
        assert.deepEqual(parsed.changes, []);
      }
    });

    it('trims summary over maxSummaryChars with "…" and parses issues:[{title, body, area}]', () => {
      const longSummary = 'a'.repeat(RETRO_CAPS.maxSummaryChars + 40);
      assert.equal(trimSummary(longSummary).length, RETRO_CAPS.maxSummaryChars);
      assert.ok(trimSummary(longSummary).endsWith('…'));

      const parsed = parseRetroProposal(
        `<loop-revision>${JSON.stringify({
          summary: longSummary,
          issues: [
            { title: 'Slow test runner', body: 'Tests hang without timeout', area: 'ci' },
            { title: 'Missing lint check', description: 'Run eslint before merge', category: 'workflow' },
          ],
        })}</loop-revision>`,
      );

      assert.equal(parsed.ok, true);
      assert.equal(parsed.summary.length, RETRO_CAPS.maxSummaryChars);
      assert.ok(parsed.summary.endsWith('…'));
      assert.deepEqual(parsed.issues, [
        { title: 'Slow test runner', body: 'Tests hang without timeout', area: 'ci' },
        { title: 'Missing lint check', body: 'Run eslint before merge', area: 'workflow' },
      ]);

      const prompt = buildRetroPrompt({ target: { type: 'project', project: 'relie' } });
      assert.match(prompt, /"issues":/);
      assert.match(LOOP_RETRO_INSTRUCTIONS, /"issues":/);
    });
  });

  describe('validateProposal', () => {
    const allDefaultLabels = DEFAULT_HARD_STOPS.map((s) => s.label);

    it('accepts a valid proposal that keeps default hard stops and respects caps', () => {
      const current = {
        template: {
          steps: ['plan', 'implement'],
          doneWhen: 'Done',
          hardStops: [...allDefaultLabels, 'force push'],
        },
        entries: [{ id: 'e1', content: 'Existing entry' }],
      };

      const proposal = {
        ok: true,
        summary: 'Refined verification and removed obsolete custom stop',
        steps: ['plan', 'implement', 'verify'],
        doneWhen: 'All tests pass',
        hardStops: [...allDefaultLabels],
        entries: {
          add: [{ title: 'New', content: 'Check logs' }],
          edit: [{ id: 'e1', content: 'Updated existing entry' }],
          retire: [],
        },
        changes: [{ id: 'c1', area: 'steps', why: 'Needed verify', evidence: ['goal:1'] }],
      };

      const res = validateProposal(current, proposal);
      assert.equal(res.ok, true);
      assert.equal(res.valid, true);
      assert.deepEqual(res.errors, []);
      assert.equal(res.reason, null);
    });

    it('rejects removing any default hard stop (including weakening consecutive failures)', () => {
      const current = {
        template: {
          steps: ['plan'],
          hardStops: [...allDefaultLabels],
        },
        entries: [],
      };

      for (const stopToDrop of allDefaultLabels) {
        const reduced = allDefaultLabels.filter((s) => s !== stopToDrop);
        const res = validateProposal(current, { hardStops: reduced });
        assert.equal(res.ok, false, `expected rejection when dropping "${stopToDrop}"`);
        assert.match(res.reason, /default hard stop/i);
      }

      // Weakening `2 consecutive failures` to `>= 5` must also be rejected.
      const weakened = allDefaultLabels.map((s) =>
        s === '2 consecutive failures' ? 'consecutive failures >= 5' : s,
      );
      const weakenedRes = validateProposal(current, { hardStops: weakened });
      assert.equal(weakenedRes.ok, false);
      assert.match(weakenedRes.reason, /default hard stop/i);

      // Explicit removal syntax even when current.hardStops has no defaults listed.
      const explicitNegation = validateProposal(
        { template: { hardStops: [] }, entries: [] },
        { hardStops: ['!merge'] },
      );
      assert.equal(explicitNegation.ok, false);
      assert.match(explicitNegation.reason, /default hard stop/i);
    });

    it('accepts proposals that omit hardStops or keep empty custom hardStops when current has none', () => {
      const current = { template: { steps: ['plan'], hardStops: [] }, entries: [] };
      assert.equal(validateProposal(current, { hardStops: null, steps: ['plan', 'verify'] }).ok, true);
      assert.equal(validateProposal(current, { hardStops: [], steps: ['plan', 'verify'] }).ok, true);
    });

    it('accepts 2,000 characters per step prompt and rejects 2,001', () => {
      const base = { template: { steps: ['a'], hardStops: [] }, entries: [] };
      const prompt = 'x'.repeat(2_000);
      assert.equal(validateProposal(base, { steps: [{ id: 's1', prompt }] }).ok, true);
      const over = validateProposal(base, { steps: [{ id: 's1', prompt: prompt + 'x' }] });
      assert.equal(over.ok, false);
      assert.match(over.reason, /step #1 length \(2001\) exceeds cap \(2000\)/);
    });

    it('rejects breaking caps on hardStops, summary/doneWhen, entries, and changes', () => {
      const base = { template: { steps: ['a'], hardStops: [] }, entries: [] };

      // Too many hard stops
      const tooManyStops = Array.from({ length: RETRO_CAPS.maxHardStops + 1 }, (_, i) => `stop-${i}`);
      assert.equal(validateProposal(base, { hardStops: tooManyStops }).ok, false);

      // Summary / doneWhen too long
      assert.equal(
        validateProposal(base, { summary: 's'.repeat(RETRO_CAPS.maxSummaryChars + 1) }).ok,
        false,
      );
      assert.equal(
        validateProposal(base, { doneWhen: 'd'.repeat(RETRO_CAPS.maxDoneWhenChars + 1) }).ok,
        false,
      );

      // Too many adds in one retro
      const tooManyAdds = Array.from({ length: RETRO_CAPS.maxEntryAdds + 1 }, (_, i) => ({
        title: `Add ${i}`,
        content: 'Short',
      }));
      assert.equal(validateProposal(base, { entries: { add: tooManyAdds } }).ok, false);

      // Entry length cap
      assert.equal(
        validateProposal(base, {
          entries: { add: [{ content: 'e'.repeat(RETRO_CAPS.maxEntryChars + 1) }] },
        }).ok,
        false,
      );

      // Active entries cap: 19 current + 2 adds without retiring => 21 > 20 (rejected);
      // retiring 1 brings resulting count to 20 => accepted.
      const nineteenEntries = Array.from({ length: RETRO_CAPS.maxEntries - 1 }, (_, i) => ({
        id: `e${i}`,
        content: 'Rule',
      }));
      assert.equal(
        validateProposal(
          { template: { hardStops: [] }, entries: nineteenEntries },
          { entries: { add: [{ content: 'A' }, { content: 'B' }], retire: [] } },
        ).ok,
        false,
      );
      assert.equal(
        validateProposal(
          { template: { hardStops: [] }, entries: nineteenEntries },
          { entries: { add: [{ content: 'A' }, { content: 'B' }], retire: ['e0'] } },
        ).ok,
        true,
      );

      // Total entries chars cap
      const largeEntries = Array.from({ length: 10 }, (_, i) => ({
        id: `big-${i}`,
        content: 'c'.repeat(390),
      }));
      assert.equal(
        validateProposal(
          { template: { hardStops: [] }, entries: largeEntries },
          { entries: { add: [{ content: 'c'.repeat(150) }] } },
        ).ok,
        false,
      );

      // Too many changes
      const tooManyChanges = Array.from({ length: RETRO_CAPS.maxChanges + 1 }, (_, i) => ({
        id: `c${i}`,
        area: 'steps',
        why: 'Reason',
        evidence: ['goal:1'],
      }));
      assert.equal(validateProposal(base, { changes: tooManyChanges }).ok, false);

      // Custom cap override
      assert.equal(
        validateProposal(base, { steps: ['abc'] }, { caps: { maxStepPromptChars: 2 } }).ok,
        false,
      );
    });

    it('rejects failed or malformed proposal inputs', () => {
      assert.equal(validateProposal({}, null).ok, false);
      assert.equal(validateProposal({}, parseRetroProposal('no tag')).ok, false);
    });
  });

  describe('LOOP_RETRO_INSTRUCTIONS', () => {
    it('documents ID-only inspection and <loop-revision>, and has no frontmatter', () => {
      const body = LOOP_RETRO_INSTRUCTIONS;

      assert.doesNotMatch(body, /^---/);
      assert.ok(body.includes('goal show <id>'));
      assert.ok(body.includes('session <id> --full'));
      assert.match(body, /step prompt concise \(max 2000 characters\)/);
      assert.ok(body.includes('<loop-analysis>'));
      assert.ok(body.includes('<loop-revision>'));

      const prompt = buildRetroPrompt({
        target: { id: 1, name: 'delivery' },
        skillText: body,
      });
      assert.match(prompt, /## Retro Skill/);
      assert.match(prompt, /maxStepPromptChars=2000\b/);
      assert.ok(prompt.includes('relie session <id>'));
      assert.ok(prompt.includes('relie goal show <id>'));
    });
  });
});
