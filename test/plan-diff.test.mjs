import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { checkDiffAgainstPlan } from '../src/domain/plan-diff.mjs';

describe('checkDiffAgainstPlan', () => {
  it('passes when all changed files are owned and within budget', () => {
    const numstat = [
      '20\t5\tsrc/domain/batch-plan.mjs',
      '15\t0\ttest/batch-plan.test.mjs',
    ].join('\n');

    const res = checkDiffAgainstPlan({
      numstat,
      ownedFiles: ['src/domain/batch-plan.mjs', 'test/batch-plan.test.mjs'],
      budget: { files: 5, lines: 100 },
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.outsideFiles, []);
    assert.deepEqual(res.totals, { files: 2, added: 35, deleted: 5, lines: 40 });
    assert.deepEqual(res.generated, { files: 0, added: 0, deleted: 0, lines: 0, paths: [] });
    assert.equal(res.overBudget, false);
    assert.match(res.summary, /^OK: 2 files, 40 lines/);
  });

  it('flags files outside ownedFiles', () => {
    const numstat = [
      '10\t2\tsrc/domain/batch-plan.mjs',
      '8\t1\tsrc/unrelated.mjs',
    ].join('\n');

    const res = checkDiffAgainstPlan({
      numstat,
      ownedFiles: ['src/domain/batch-plan.mjs'],
      budget: { files: 5, lines: 100 },
    });

    assert.equal(res.ok, false);
    assert.deepEqual(res.outsideFiles, ['src/unrelated.mjs']);
    assert.equal(res.overBudget, false);
    assert.match(res.summary, /outside owned files/i);
  });

  it('flags overBudget when files or lines exceed budget', () => {
    const numstat = [
      '60\t50\tsrc/a.mjs',
      '10\t5\tsrc/b.mjs',
    ].join('\n');

    const overLines = checkDiffAgainstPlan({
      numstat,
      ownedFiles: ['src/a.mjs', 'src/b.mjs'],
      budget: { files: 5, lines: 100 },
    });
    assert.equal(overLines.ok, false);
    assert.equal(overLines.overBudget, true);
    assert.match(overLines.summary, /125 lines > 100 lines/);

    const overFiles = checkDiffAgainstPlan({
      numstat,
      ownedFiles: ['src/a.mjs', 'src/b.mjs'],
      budget: { files: 1, lines: 500 },
    });
    assert.equal(overFiles.ok, false);
    assert.equal(overFiles.overBudget, true);
    assert.match(overFiles.summary, /2 files > 1 files/);
  });

  it('counts generated files separately and excludes them from budget and outsideFiles', () => {
    const numstat = [
      '12\t3\tsrc/Form1.cs',
      '500\t200\tsrc/Form1.Designer.cs',
      '300\t0\tobj/Debug/App.g.cs',
      '1200\t800\tpackage-lock.json',
      '90\t10\tdist/bundle.js',
    ].join('\n');

    const res = checkDiffAgainstPlan({
      numstat,
      ownedFiles: ['src/Form1.cs'],
      budget: { files: 2, lines: 50, generated: ['dist/**'] },
      generatedGlobs: ['*.snap'],
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.outsideFiles, []);
    assert.equal(res.overBudget, false);
    assert.deepEqual(res.totals, { files: 1, added: 12, deleted: 3, lines: 15 });
    assert.deepEqual(res.generated, {
      files: 4,
      added: 2090,
      deleted: 1010,
      lines: 3100,
      paths: ['src/Form1.Designer.cs', 'obj/Debug/App.g.cs', 'package-lock.json', 'dist/bundle.js'],
    });
    assert.match(res.summary, /4 generated/);
  });

  it('handles binary numstat entries, renames, and array numstat inputs', () => {
    const numstat = [
      '-\t-\tassets/icon.png',
      '4\t2\tsrc/{old.mjs => new.mjs}',
    ].join('\n');

    const res = checkDiffAgainstPlan({
      numstat,
      ownedFiles: ['assets/icon.png', 'src/new.mjs'],
      budget: { files: 3, lines: 20 },
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.totals, { files: 2, added: 4, deleted: 2, lines: 6 });

    const arrRes = checkDiffAgainstPlan({
      numstat: [{ file: 'src/a.mjs', added: 5, deleted: 1 }],
      ownedFiles: ['src/a.mjs'],
    });
    assert.equal(arrRes.ok, true);
    assert.deepEqual(arrRes.totals, { files: 1, added: 5, deleted: 1, lines: 6 });
  });
});
