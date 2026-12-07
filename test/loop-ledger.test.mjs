import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  LEDGER_STATUSES,
  mergeLedger,
  nextLedgerItem,
  normalizeLedgerStatus,
  normalizeProgressUpdates,
  normalizeTemplateSteps,
} from '../src/domain/loop-ledger.mjs';

describe('domain/loop-ledger', () => {
  it('exposes frozen LEDGER_STATUSES', () => {
    assert.ok(Object.isFrozen(LEDGER_STATUSES));
    assert.deepEqual(LEDGER_STATUSES, [
      'pending',
      'in_progress',
      'interrupted',
      'done',
      'failed',
      'blocked',
      'skipped',
    ]);
  });

  it('nextLedgerItem resumes an interrupted step before new pending work', () => {
    const items = [
      { key: 'a', status: 'pending', retired: false },
      { key: 'b', status: 'interrupted', retired: false },
    ];
    assert.equal(nextLedgerItem(items).key, 'b');
    assert.equal(nextLedgerItem([{ key: 'c', status: 'in_progress' }, ...items]).key, 'c');
    assert.equal(normalizeLedgerStatus('Interrupted'), 'interrupted');
  });

  describe('normalizeTemplateSteps', () => {
    it('returns [] for nullish, empty, or non-array inputs', () => {
      assert.deepEqual(normalizeTemplateSteps(null), []);
      assert.deepEqual(normalizeTemplateSteps(undefined), []);
      assert.deepEqual(normalizeTemplateSteps('plan: do work'), []);
      assert.deepEqual(normalizeTemplateSteps([]), []);
    });

    it('uses object id/key first, then key: prefix matching /^[\\w-]{1,40}$/, else step-<index>', () => {
      const longPrefix = `${'a'.repeat(41)}: Too long prefix`;
      const exact40 = `${'k'.repeat(40)}: Exactly 40 chars`;

      const result = normalizeTemplateSteps([
        { id: 'scan', title: 'Scan Repo', prompt: 'Inspect files' },
        { key: 'fix-bug', description: 'Apply minimal patch' },
        'plan:/batch-plan --auto the feature',
        'verify_1-a: Run test suite',
        'Run linter across src',
        'Step 1: Spaces prevent key prefix match',
        'https://example.com/status',
        longPrefix,
        exact40,
        { title: 'Wrap up', prompt: 'Summarize changes' },
      ]);

      assert.deepEqual(result, [
        { key: 'scan', title: 'Scan Repo', prompt: 'Inspect files', index: 0 },
        { key: 'fix-bug', title: 'fix-bug', prompt: 'Apply minimal patch', index: 1 },
        { key: 'plan', title: 'plan', prompt: '/batch-plan --auto the feature', index: 2 },
        { key: 'verify_1-a', title: 'verify_1-a', prompt: 'Run test suite', index: 3 },
        { key: 'step-4', title: 'Run linter across src', prompt: 'Run linter across src', index: 4 },
        {
          key: 'step-5',
          title: 'Step 1: Spaces prevent key prefix match',
          prompt: 'Step 1: Spaces prevent key prefix match',
          index: 5,
        },
        {
          key: 'step-6',
          title: 'https://example.com/status',
          prompt: 'https://example.com/status',
          index: 6,
        },
        { key: 'step-7', title: longPrefix, prompt: longPrefix, index: 7 },
        { key: 'k'.repeat(40), title: 'k'.repeat(40), prompt: 'Exactly 40 chars', index: 8 },
        { key: 'step-9', title: 'Wrap up', prompt: 'Summarize changes', index: 9 },
      ]);
    });

    it('handles minimal object steps, skips blank entries, and deduplicates colliding keys', () => {
      const result = normalizeTemplateSteps([
        '',
        null,
        { id: 'scan' },
        { id: 'scan', prompt: 'Second scan' },
        { prompt: 'Unnamed prompt' },
      ]);

      assert.deepEqual(result, [
        { key: 'scan', title: 'scan', prompt: '', index: 0 },
        { key: 'scan-1', title: 'scan', prompt: 'Second scan', index: 1 },
        { key: 'step-2', title: 'Unnamed prompt', prompt: 'Unnamed prompt', index: 2 },
      ]);
    });
  });

  describe('mergeLedger', () => {
    it('creates pending items for missing rows and marks unmatched rows as retired', () => {
      const steps = [
        'plan: Create batch plan',
        { id: 'implement', title: 'Implement', prompt: 'Write code' },
        'Run tests',
      ];
      const rows = [
        {
          key: 'plan',
          status: 'done',
          attempts: 1,
          summary: 'Planned 2 waves',
          refs: ['sess-1', 'sess-1'],
          source: 'coordinator',
        },
        {
          step_key: 'legacy-step',
          title: 'Legacy Step',
          prompt: 'Old work',
          status: 'completed',
          attempts: 2,
          summary: 'Finished before template edit',
          refs_json: '["commit:abc123"]',
          source: 'worker',
        },
      ];

      const merged = mergeLedger(steps, rows);

      assert.deepEqual(merged, [
        {
          key: 'plan',
          title: 'plan',
          prompt: 'Create batch plan',
          status: 'done',
          attempts: 1,
          summary: 'Planned 2 waves',
          refs: ['sess-1'],
          source: 'coordinator',
          retired: false,
        },
        {
          key: 'implement',
          title: 'Implement',
          prompt: 'Write code',
          status: 'pending',
          attempts: 0,
          summary: '',
          refs: [],
          source: 'template',
          retired: false,
        },
        {
          key: 'step-2',
          title: 'Run tests',
          prompt: 'Run tests',
          status: 'pending',
          attempts: 0,
          summary: '',
          refs: [],
          source: 'template',
          retired: false,
        },
        {
          key: 'legacy-step',
          title: 'Legacy Step',
          prompt: 'Old work',
          status: 'done',
          attempts: 2,
          summary: 'Finished before template edit',
          refs: ['commit:abc123'],
          source: 'worker',
          retired: true,
        },
      ]);
    });

    it('un-retires a previously retired row if its key returns to the template and accepts pre-normalized steps', () => {
      const normalized = normalizeTemplateSteps([{ id: 'verify', prompt: 'Run node --test' }]);
      const rows = [
        { key: 'verify', status: 'failed', attempts: 1, summary: '1 test failed', retired: true },
        { key: 'dropped', status: 'pending', attempts: 0 },
      ];

      const merged = mergeLedger(normalized, rows);

      assert.equal(merged.length, 2);
      assert.deepEqual(merged[0], {
        key: 'verify',
        title: 'verify',
        prompt: 'Run node --test',
        status: 'failed',
        attempts: 1,
        summary: '1 test failed',
        refs: [],
        source: 'template',
        retired: false,
      });
      assert.equal(merged[1].key, 'dropped');
      assert.equal(merged[1].source, 'ledger');
      assert.equal(merged[1].retired, true);
    });

    it('does not mutate caller input arrays or objects', () => {
      const steps = [{ id: 'a', prompt: 'Do A' }];
      const refs = ['ref-1'];
      const rows = [{ key: 'a', status: 'done', refs }];

      const merged = mergeLedger(steps, rows);
      merged[0].refs.push('ref-2');

      assert.deepEqual(refs, ['ref-1']);
    });
  });

  describe('nextLedgerItem', () => {
    it('returns null when empty or when only done, skipped, blocked, or retired items remain', () => {
      assert.equal(nextLedgerItem(null), null);
      assert.equal(nextLedgerItem([]), null);
      assert.equal(
        nextLedgerItem([
          { key: 'a', status: 'done', retired: false },
          { key: 'b', status: 'skipped', retired: false },
          { key: 'c', status: 'blocked', retired: false },
          { key: 'd', status: 'pending', retired: true },
          { key: 'e', status: 'in_progress', retired: true },
        ]),
        null,
      );
    });

    it('prefers active in_progress items before pending or failed items', () => {
      const items = [
        { key: 'plan', status: 'done', retired: false },
        { key: 'prep', status: 'pending', retired: false },
        { key: 'build', status: 'in_progress', retired: false },
      ];
      assert.equal(nextLedgerItem(items)?.key, 'build');
    });

    it('picks the first non-retired pending or failed item in order when none are in_progress', () => {
      const withFailed = [
        { key: 'plan', status: 'done', retired: false },
        { key: 'old', status: 'pending', retired: true },
        { key: 'build', status: 'failed', retired: false },
        { key: 'verify', status: 'pending', retired: false },
      ];
      assert.equal(nextLedgerItem(withFailed)?.key, 'build');

      const withBlockedThenPending = [
        { key: 'plan', status: 'done', retired: false },
        { key: 'manual', status: 'blocked', retired: false },
        { key: 'verify', status: 'pending', retired: false },
      ];
      assert.equal(nextLedgerItem(withBlockedThenPending)?.key, 'verify');
    });
  });

  describe('normalizeProgressUpdates', () => {
    it('returns [] for empty, nullish, or unparseable inputs', () => {
      assert.deepEqual(normalizeProgressUpdates(null), []);
      assert.deepEqual(normalizeProgressUpdates(undefined), []);
      assert.deepEqual(normalizeProgressUpdates(''), []);
      assert.deepEqual(normalizeProgressUpdates('Just some prose with no updates.'), []);
      assert.deepEqual(normalizeProgressUpdates({ updates: [] }), []);
      assert.deepEqual(normalizeProgressUpdates([{ key: 'plan', status: 'not-a-status' }]), []);
    });

    it('normalizes arrays of objects with field and status aliases, and merges duplicate keys', () => {
      const updates = normalizeProgressUpdates([
        {
          key: 'plan',
          status: 'running',
          note: 'Drafting plan',
          refs: ['sess-1'],
        },
        {
          step: 'plan',
          state: 'completed',
          summary: 'Plan ready',
          refs: ['sess-1', 'batch-4'],
        },
        {
          step: 1,
          status: 'fail',
          message: 'Exit code 1',
          refs_json: '["test/foo.test.mjs"]',
          attempts: 2,
          source: 'worker',
        },
      ]);

      assert.deepEqual(updates, [
        {
          key: 'plan',
          status: 'done',
          summary: 'Plan ready',
          refs: ['sess-1', 'batch-4'],
        },
        {
          key: 'step-1',
          status: 'failed',
          summary: 'Exit code 1',
          refs: ['test/foo.test.mjs'],
          attempts: 2,
          source: 'worker',
        },
      ]);
    });

    it('normalizes single objects, wrapper objects, and key-status map objects', () => {
      assert.deepEqual(
        normalizeProgressUpdates({ key: 'verify', status: 'passed', summary: 'All green', refs: 'run-9' }),
        [{ key: 'verify', status: 'done', summary: 'All green', refs: ['run-9'] }],
      );

      assert.deepEqual(
        normalizeProgressUpdates({
          progress: [{ step_key: 'lint', summary: '2 warnings fixed' }],
        }),
        [{ key: 'lint', status: null, summary: '2 warnings fixed', refs: [] }],
      );

      assert.deepEqual(
        normalizeProgressUpdates({
          plan: 'done',
          build: { status: 'in-progress', summary: 'Compiling', refs: ['s-2'] },
        }),
        [
          { key: 'plan', status: 'done', summary: '', refs: [] },
          { key: 'build', status: 'in_progress', summary: 'Compiling', refs: ['s-2'] },
        ],
      );
    });

    it('parses JSON strings, fenced blocks, <loop-progress> tags, and status lines', () => {
      assert.deepEqual(
        normalizeProgressUpdates('```json\n[{"key":"scan","status":"done"}]\n```'),
        [{ key: 'scan', status: 'done', summary: '', refs: [] }],
      );

      assert.deepEqual(
        normalizeProgressUpdates(
          'Summary text\n<loop-progress>{"updates":[{"key":"fix","status":"done","summary":"Patched"}]}</loop-progress>',
        ),
        [{ key: 'fix', status: 'done', summary: 'Patched', refs: [] }],
      );

      assert.deepEqual(
        normalizeProgressUpdates(
          '- plan: done — 3 waves planned\n- build: in progress: compiling\n- [failed] verify: 1 assertion failed',
        ),
        [
          { key: 'plan', status: 'done', summary: '3 waves planned', refs: [] },
          { key: 'build', status: 'in_progress', summary: 'compiling', refs: [] },
          { key: 'verify', status: 'failed', summary: '1 assertion failed', refs: [] },
        ],
      );
    });

    it('normalizes status aliases via normalizeLedgerStatus', () => {
      assert.equal(normalizeLedgerStatus('completed'), 'done');
      assert.equal(normalizeLedgerStatus('in-progress'), 'in_progress');
      assert.equal(normalizeLedgerStatus('RUNNING'), 'in_progress');
      assert.equal(normalizeLedgerStatus('paused'), 'blocked');
      assert.equal(normalizeLedgerStatus('unknown'), null);
    });
  });
});
