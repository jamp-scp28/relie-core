import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PLAYBOOK_KINDS,
  PLAYBOOK_LIMITS,
  checkCaps,
  formatPlaybookBlock,
  normalizeEntry,
  selectForPrompt,
} from '../src/domain/playbook.mjs';

describe('domain/playbook: constants & purity', () => {
  it('exports frozen PLAYBOOK_KINDS in canonical order', () => {
    assert.ok(Object.isFrozen(PLAYBOOK_KINDS));
    assert.deepEqual(PLAYBOOK_KINDS, ['rule', 'pitfall', 'decision', 'reference']);
  });

  it('exports frozen PLAYBOOK_LIMITS', () => {
    assert.ok(Object.isFrozen(PLAYBOOK_LIMITS));
    assert.deepEqual(PLAYBOOK_LIMITS, {
      text: 280,
      loop: 12,
      project: 12,
      step: 4,
      goal: 8,
      repo: 8,
    });
  });

  it('has no database or infra imports', () => {
    const src = readFileSync(new URL('../src/domain/playbook.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /node:sqlite|infra\/db/);
  });
});

describe('domain/playbook: normalizeEntry', () => {
  it('returns null for invalid or incomplete inputs', () => {
    assert.equal(normalizeEntry(null), null);
    assert.equal(normalizeEntry(undefined), null);
    assert.equal(normalizeEntry('rule: do x'), null);
    assert.equal(normalizeEntry([]), null);
    assert.equal(normalizeEntry({ text: 'missing kind' }), null);
    assert.equal(normalizeEntry({ kind: 'unknown', text: 'bad kind' }), null);
    assert.equal(normalizeEntry({ kind: 'rule', text: '   \n\t  ' }), null);
    assert.equal(normalizeEntry({ kind: 'rule', text: 'ok', scope: 'bogus' }), null);
  });

  it('normalizes kinds, aliases, whitespace, and truncates text to 280 chars', () => {
    assert.equal(normalizeEntry({ kind: 'RULE', text: '  Must pass  ' }).kind, 'rule');
    assert.equal(normalizeEntry({ kind: 'gotcha', text: 'Watch out' }).kind, 'pitfall');
    assert.equal(normalizeEntry({ kind: 'standing-decision', text: 'Use ESM' }).kind, 'decision');
    assert.equal(normalizeEntry({ kind: 'refs', content: 'See docs/PORTING.md' }).kind, 'reference');

    const longText = `  ${'a'.repeat(300)}  `;
    const normalized = normalizeEntry({ kind: 'rule', text: longText });
    assert.equal(normalized.text.length, PLAYBOOK_LIMITS.text);
    assert.equal(normalized.text, 'a'.repeat(280));
  });

  it('infers scope and normalizes camelCase / snake_case scope identifiers', () => {
    assert.deepEqual(normalizeEntry({ kind: 'rule', text: 'Unscoped' }), {
      kind: 'rule',
      text: 'Unscoped',
      scope: null,
      scopeId: null,
      stepKey: null,
    });

    const stepEntry = normalizeEntry({
      id: 9,
      kind: 'pitfall',
      text: 'CRLF breaks grep\r\non Windows',
      loop_id: 3,
      step_key: 'verify',
      created_at: '2026-12-10T00:00:00Z',
    });
    assert.deepEqual(stepEntry, {
      id: 9,
      kind: 'pitfall',
      text: 'CRLF breaks grep\non Windows',
      scope: 'step',
      scopeId: 'verify',
      stepKey: 'verify',
      loopId: 3,
      createdAt: '2026-12-10T00:00:00Z',
    });

    const explicitScope = normalizeEntry({
      kind: 'decision',
      text: 'Prefer pure helpers',
      scopeType: 'repo',
      scopeId: 'relie-core',
    });
    assert.equal(explicitScope.scope, 'repo');
    assert.equal(explicitScope.scopeId, 'relie-core');
    assert.equal(explicitScope.repo, 'relie-core');

    const goalEntry = normalizeEntry({ kind: 'reference', text: 'Spec link', goalId: 42 });
    assert.equal(goalEntry.scope, 'goal');
    assert.equal(goalEntry.scopeId, 42);
    assert.equal(goalEntry.goalId, 42);

    const projectEntry = normalizeEntry({ kind: 'rule', text: 'No deps', project: 'relie' });
    assert.equal(projectEntry.scope, 'project');
    assert.equal(projectEntry.scopeId, 'relie');
    assert.equal(projectEntry.project, 'relie');

    const dbRowWithBody = normalizeEntry({
      id: 10,
      kind: 'pitfall',
      title: 'Stale lock',
      body: 'Check worker.lock age',
      status: 'active',
      loopId: 2,
    });
    assert.equal(dbRowWithBody.text, 'Stale lock: Check worker.lock age');
    assert.equal(dbRowWithBody.scope, 'loop');

    const dbRowTitleOnly = normalizeEntry({
      id: 11,
      kind: 'rule',
      title: 'Keep tests deterministic',
      body: '',
      status: 'retired',
      project: 'Relie',
    });
    assert.equal(dbRowTitleOnly.text, 'Keep tests deterministic');
    assert.equal(dbRowTitleOnly.active, false);
  });
});

describe('domain/playbook: checkCaps', () => {
  it('returns ok: true for empty or within-limit entries across distinct buckets', () => {
    assert.deepEqual(checkCaps(null), { ok: true, violations: [], counts: {} });
    assert.deepEqual(checkCaps([]), { ok: true, violations: [], counts: {} });

    const entries = [
      ...Array.from({ length: 12 }, (_, i) => ({ kind: 'rule', scope: 'loop', loopId: 1, text: `Loop ${i}` })),
      ...Array.from({ length: 12 }, (_, i) => ({ kind: 'rule', scope: 'project', project: 'p1', text: `Proj ${i}` })),
      ...Array.from({ length: 4 }, (_, i) => ({ kind: 'pitfall', scope: 'step', stepKey: 'plan', text: `Plan ${i}` })),
      ...Array.from({ length: 4 }, (_, i) => ({ kind: 'pitfall', scope: 'step', stepKey: 'verify', text: `Verify ${i}` })),
      ...Array.from({ length: 8 }, (_, i) => ({ kind: 'decision', scope: 'goal', goalId: 7, text: `Goal ${i}` })),
      ...Array.from({ length: 8 }, (_, i) => ({ kind: 'reference', scope: 'repo', repo: 'r1', text: `Repo ${i}` })),
      { kind: 'rule', scope: 'step', stepKey: 'plan', text: 'Archived extra', active: false },
    ];

    const res = checkCaps(entries);
    assert.equal(res.ok, true);
    assert.deepEqual(res.violations, []);
    assert.equal(res.counts['loop:1'], 12);
    assert.equal(res.counts['project:p1'], 12);
    assert.equal(res.counts['step:plan'], 4);
    assert.equal(res.counts['step:verify'], 4);
    assert.equal(res.counts['goal:7'], 8);
    assert.equal(res.counts['repo:r1'], 8);
  });

  it('reports scope cap violations and over-280 text violations', () => {
    const tooManySteps = Array.from({ length: 5 }, (_, i) => ({
      kind: 'rule',
      scope: 'step',
      stepKey: 'implement',
      text: `Step rule ${i}`,
    }));
    const tooManyGoals = Array.from({ length: 9 }, (_, i) => ({
      kind: 'decision',
      goalId: 10,
      text: `Goal decision ${i}`,
    }));
    const tooLong = { kind: 'rule', scope: 'loop', loopId: 2, text: 'x'.repeat(281) };

    const res = checkCaps([...tooManySteps, ...tooManyGoals, tooLong]);
    assert.equal(res.ok, false);
    assert.equal(res.violations.length, 3);

    const byKey = Object.fromEntries(res.violations.map((v) => [v.key, v]));
    assert.equal(byKey['step:implement'].type, 'scope');
    assert.equal(byKey['step:implement'].limit, 4);
    assert.equal(byKey['step:implement'].count, 5);

    assert.equal(byKey['goal:10'].type, 'scope');
    assert.equal(byKey['goal:10'].limit, 8);
    assert.equal(byKey['goal:10'].count, 9);

    assert.equal(byKey['text:14'].type, 'text');
    assert.equal(byKey['text:14'].limit, 280);
    assert.equal(byKey['text:14'].count, 281);
  });
});

describe('domain/playbook: selectForPrompt', () => {
  const sampleEntries = [
    { kind: 'reference', text: 'Project ref', project: 'relie' },
    { kind: 'decision', text: 'Repo decision', repo: 'relie-core' },
    { kind: 'pitfall', text: 'Loop pitfall', loopId: 1 },
    { kind: 'rule', text: 'Goal rule', goalId: 5 },
    { kind: 'rule', text: 'Verify step rule', stepKey: 'verify' },
    { kind: 'pitfall', text: 'Plan step pitfall', stepKey: 'plan' },
    { kind: 'rule', text: 'Inactive rule', active: false },
    { kind: 'rule', text: 'Goal rule', project: 'relie' }, // duplicate text/kind
  ];

  it('excludes step-scoped entries when stepKey is omitted', () => {
    const selected = selectForPrompt({ entries: sampleEntries });
    assert.deepEqual(
      selected.map((e) => e.text),
      ['Goal rule', 'Loop pitfall', 'Repo decision', 'Project ref'],
    );
  });

  it('includes matching stepKey entries and filters non-matching steps', () => {
    const selected = selectForPrompt({ entries: sampleEntries, stepKey: 'verify' });
    assert.deepEqual(
      selected.map((e) => e.text),
      ['Verify step rule', 'Goal rule', 'Loop pitfall', 'Repo decision', 'Project ref'],
    );
    // More specific scope (goal) wins over project for duplicate (rule, "Goal rule")
    assert.equal(selected.find((e) => e.text === 'Goal rule').scope, 'goal');
  });

  it('applies optional scope filters and enforces per-scope limits', () => {
    const filtered = selectForPrompt({
      entries: [
        { kind: 'rule', text: 'Goal 5', goalId: 5 },
        { kind: 'rule', text: 'Goal 6', goalId: 6 },
        { kind: 'rule', text: 'Proj A', project: 'a' },
        { kind: 'rule', text: 'Proj B', project: 'b' },
        { kind: 'rule', title: 'Retired DB rule', body: 'Skip me', status: 'retired', project: 'a' },
      ],
      goalId: 5,
      project: 'A',
    });
    assert.deepEqual(
      filtered.map((e) => e.text),
      ['Goal 5', 'Proj A'],
    );

    const overCapSteps = Array.from({ length: 6 }, (_, i) => ({
      kind: 'rule',
      stepKey: 'build',
      text: `Build rule ${i}`,
    }));
    const capped = selectForPrompt({ entries: overCapSteps, stepKey: 'build' });
    assert.equal(capped.length, PLAYBOOK_LIMITS.step);
  });
});

describe('domain/playbook: formatPlaybookBlock', () => {
  it('returns empty string for empty or invalid entries', () => {
    assert.equal(formatPlaybookBlock([]), '');
    assert.equal(formatPlaybookBlock(null), '');
    assert.equal(formatPlaybookBlock([{ kind: 'rule', text: 'Inactive', active: false }]), '');
  });

  it('groups entries by kind with exact group titles and omits empty groups', () => {
    const block = formatPlaybookBlock(
      [
        { kind: 'reference', text: 'See docs/PORTING.md' },
        { kind: 'rule', text: 'Never force-push' },
        { kind: 'decision', text: 'Use ESM modules' },
        { kind: 'pitfall', text: 'Check Windows paths\nwith forward slashes' },
        { kind: 'rule', text: 'Run tests first' },
      ],
      { heading: '## Loop Playbook' },
    );

    assert.equal(
      block,
      [
        '## Loop Playbook',
        '',
        '### Rules (must follow)',
        '- Never force-push',
        '- Run tests first',
        '',
        '### Pitfalls',
        '- Check Windows paths',
        '  with forward slashes',
        '',
        '### Standing decisions (decide without asking)',
        '- Use ESM modules',
        '',
        '### References',
        '- See docs/PORTING.md',
      ].join('\n'),
    );
  });

  it('uses default heading when omitted, skips empty groups, and allows omitting top heading', () => {
    const withDefault = formatPlaybookBlock([{ kind: 'pitfall', text: 'Watch timeouts' }]);
    assert.equal(
      withDefault,
      ['## Playbook', '', '### Pitfalls', '- Watch timeouts'].join('\n'),
    );
    assert.doesNotMatch(withDefault, /Rules \(must follow\)|Standing decisions|References/);

    const withoutHeading = formatPlaybookBlock(
      [{ kind: 'decision', text: 'Keep pure' }],
      { heading: '' },
    );
    assert.equal(
      withoutHeading,
      ['### Standing decisions (decide without asking)', '- Keep pure'].join('\n'),
    );
  });
});
