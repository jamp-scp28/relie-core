import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  canonicalPrFor,
  mayOpenPr,
  syncFromSignalPrs,
  ticketFromText,
  visiblePrs,
} from '../src/domain/goal-prs.mjs';
import { normalizeTemplateSteps } from '../src/domain/loop-ledger.mjs';

describe('domain/goal-prs', () => {
  describe('ticketFromText', () => {
    it('extracts a conventional ticket key and returns "" otherwise', () => {
      assert.equal(ticketFromText('Fix ABC-123 login bug'), 'ABC-123');
      assert.equal(ticketFromText('chore: (XYZ-42) cleanup'), 'XYZ-42');
      assert.equal(ticketFromText('no ticket here'), '');
      assert.equal(ticketFromText(null), '');
      assert.equal(ticketFromText(''), '');
    });
  });

  describe('visiblePrs', () => {
    it('keeps open and merged PRs and drops superseded ones', () => {
      const prs = [
        { repo: 'r', branch: 'a', state: 'open' },
        { repo: 'r', branch: 'b', state: 'merged' },
        { repo: 'r', branch: 'c', state: 'superseded' },
      ];
      assert.deepEqual(
        visiblePrs(prs).map((p) => p.branch),
        ['a', 'b'],
      );
      assert.deepEqual(visiblePrs(null), []);
    });
  });

  describe('canonicalPrFor', () => {
    it('returns null for empty or fully-superseded input', () => {
      assert.equal(canonicalPrFor([]), null);
      assert.equal(canonicalPrFor(null), null);
      assert.equal(canonicalPrFor([{ repo: 'r', branch: 'b', state: 'superseded' }]), null);
    });

    it('returns a single PR for one open PR', () => {
      const pr = { repo: 'r', ticket: 'T-1', branch: 'b', number: 5, state: 'open' };
      assert.deepEqual(canonicalPrFor([pr]), { kind: 'single', pr });
    });

    it('resolves a 4-layer stack in layer order (the 4-layer stack case)', () => {
      const prs = [
        { repo: 'r', ticket: 'T-1', branch: 'b3', number: 13, stackKey: 'stack-1', layerIndex: 3, layerCount: 4, state: 'open' },
        { repo: 'r', ticket: 'T-1', branch: 'b0', number: 10, stackKey: 'stack-1', layerIndex: 0, layerCount: 4, state: 'open' },
        { repo: 'r', ticket: 'T-1', branch: 'b2', number: 12, stackKey: 'stack-1', layerIndex: 2, layerCount: 4, state: 'open' },
        { repo: 'r', ticket: 'T-1', branch: 'b1', number: 11, stackKey: 'stack-1', layerIndex: 1, layerCount: 4, state: 'open' },
      ];

      const canonical = canonicalPrFor(prs);
      assert.equal(canonical.kind, 'stack');
      assert.equal(canonical.stackKey, 'stack-1');
      assert.deepEqual(
        canonical.layers.map((l) => [l.layerIndex, l.branch, l.number]),
        [
          [0, 'b0', 10],
          [1, 'b1', 11],
          [2, 'b2', 12],
          [3, 'b3', 13],
        ],
      );
    });

    it('picks the highest-numbered single when several unrelated PRs are visible', () => {
      const canonical = canonicalPrFor([
        { repo: 'r', ticket: 'T-1', branch: 'a', number: 2, state: 'open' },
        { repo: 'r', ticket: 'T-2', branch: 'b', number: 9, state: 'open' },
      ]);
      assert.equal(canonical.kind, 'single');
      assert.equal(canonical.pr.number, 9);
    });
  });

  describe('mayOpenPr', () => {
    it('allows opening when nothing is open', () => {
      assert.deepEqual(mayOpenPr([], { repo: 'r', ticket: 'T-1', branch: 'b', stackKey: 's' }), {
        allowed: true,
        existing: null,
      });
    });

    it('blocks a second unrelated PR when a single PR is already open', () => {
      const prs = [{ repo: 'r', ticket: 'T-1', branch: 'b0', number: 1, state: 'open' }];
      const res = mayOpenPr(prs, { repo: 'r', ticket: 'T-1', branch: 'b1' });
      assert.equal(res.allowed, false);
      assert.equal(res.existing.kind, 'single');
    });

    it('allows another layer of the same open stack', () => {
      const prs = [
        { repo: 'r', ticket: 'T-1', branch: 'b0', number: 1, stackKey: 's', layerIndex: 0, layerCount: 2, state: 'open' },
      ];
      const res = mayOpenPr(prs, { repo: 'r', ticket: 'T-1', branch: 'b1', stackKey: 's' });
      assert.equal(res.allowed, true);
      assert.equal(res.existing.kind, 'stack');
    });

    it('blocks reopening a layer that is already open, and blocks a different stack', () => {
      const prs = [
        { repo: 'r', ticket: 'T-1', branch: 'b0', number: 1, stackKey: 's', layerIndex: 0, layerCount: 2, state: 'open' },
        { repo: 'r', ticket: 'T-1', branch: 'b1', number: 2, stackKey: 's', layerIndex: 1, layerCount: 2, state: 'open' },
      ];
      assert.equal(mayOpenPr(prs, { repo: 'r', ticket: 'T-1', branch: 'b1', stackKey: 's' }).allowed, false);
      assert.equal(mayOpenPr(prs, { repo: 'r', ticket: 'T-1', branch: 'b2', stackKey: 'other' }).allowed, false);
    });
  });

  describe('syncFromSignalPrs', () => {
    it('normalizes open/merged and marks closed-but-not-merged as superseded', () => {
      const out = syncFromSignalPrs([
        { repo: 'r', branch: 'a', number: 1, state: 'open' },
        { repo: 'r', branch: 'b', number: 2, state: 'merged' },
        { repo: 'r', branch: 'c', number: 3, state: 'open', mergeCommit: 'abc123' },
        { repo: 'r', branch: 'd', number: 4, state: 'closed' },
        { repo: 'r', branch: 'e', number: 5, state: 'closed', mergeCommit: 'def456' },
      ]);
      assert.deepEqual(
        out.map((p) => [p.branch, p.state]),
        [
          ['a', 'open'],
          ['b', 'merged'],
          ['c', 'merged'],
          ['d', 'superseded'],
          ['e', 'merged'],
        ],
      );
    });

    it('drops entries without a repo and branch and translates stack aliases', () => {
      const out = syncFromSignalPrs([
        { number: 1, state: 'open' },
        { repo: 'r', branch: 'b', number: 2, stack_key: 's', layer_index: 1, layer_count: 3, state: 'open' },
      ]);
      assert.equal(out.length, 1);
      assert.equal(out[0].stackKey, 's');
      assert.equal(out[0].layerIndex, 1);
      assert.equal(out[0].layerCount, 3);
    });
  });

  describe('normalizeTemplateSteps keeps effects and jobs', () => {
    it('retains effects and jobs arrays on object steps', () => {
      const steps = [
        { id: 'plan', prompt: 'Plan', effects: ['read'], jobs: [{ name: 'watch', prompt: 'Watch' }] },
        { id: 'build', prompt: 'Build' },
      ];
      const normalized = normalizeTemplateSteps(steps);
      assert.deepEqual(normalized[0], {
        key: 'plan',
        title: 'plan',
        prompt: 'Plan',
        index: 0,
        effects: ['read'],
        jobs: [{ name: 'watch', prompt: 'Watch' }],
      });
      assert.deepEqual(normalized[1], { key: 'build', title: 'build', prompt: 'Build', index: 1 });
    });
  });
});
