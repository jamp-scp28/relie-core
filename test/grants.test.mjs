import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mentions, resolveGrants } from '../src/domain/grants.mjs';

describe('mentions', () => {
  it('extracts @mentions in lowercase without repeats and skips emails', () => {
    assert.deepEqual(
      mentions('Fix @Relie-Core and @relie, email ana@mail.com, repeat @relie-core!'),
      ['relie-core', 'relie'],
    );
    assert.deepEqual(mentions('Trailing dash @foo-- and bare @'), ['foo']);
    assert.deepEqual(mentions(''), []);
  });
});

describe('resolveGrants', () => {
  const links = [
    { name: 'relie-core', path: 'C:\\repos\\relie-core' },
    { name: 'relie', path: 'C:\\repos\\relie' },
    { name: 'lumigna', path: 'C:\\repos\\Lumigna' },
  ];

  it('grants @mentioned links and merges with existing dirs case-insensitively', () => {
    const res = resolveGrants({
      prompt: 'Fix @relie-core bugs',
      links,
      dirs: ['c:\\repos\\relie-core', 'C:\\repos\\other'],
    });
    assert.deepEqual(res.linked, [{ name: 'relie-core', path: 'C:\\repos\\relie-core' }]);
    assert.deepEqual(res.dirs, ['c:\\repos\\relie-core', 'C:\\repos\\other']);
  });

  it('matches plain-text link names except relie outside relie project and out-of-project links', () => {
    // No project: plain-text `lumigna` matches, `relie` does not
    const noProj = resolveGrants({
      prompt: 'Check lumigna and relie code',
      links,
    });
    assert.deepEqual(noProj.linked, [{ name: 'lumigna', path: 'C:\\repos\\Lumigna' }]);

    // Assigned project = Engineering: plain-text `lumigna` is ignored unless @mentioned
    const withProj = resolveGrants({
      prompt: 'Check lumigna code',
      project: 'Engineering',
      links,
    });
    assert.deepEqual(withProj.linked, []);

    // Project = relie: plain-text `relie` matches
    const relieProj = resolveGrants({
      prompt: 'Inspect relie server',
      project: 'relie',
      links,
    });
    assert.deepEqual(relieProj.linked, [{ name: 'relie', path: 'C:\\repos\\relie' }]);
  });

  it('grants project link items, a link named like the project, and ref:Project', () => {
    const res = resolveGrants({
      prompt: 'Also check ref:Lumigna for reference',
      project: 'engineering',
      links,
      projectItems: [{ kind: 'link', ref: 'relie-core' }],
      refProjectItems: (name) => (name === 'Lumigna' ? [{ kind: 'link', ref: 'lumigna' }] : []),
    });
    assert.deepEqual(res.linked, [
      { name: 'relie-core', path: 'C:\\repos\\relie-core' },
      { name: 'lumigna', path: 'C:\\repos\\Lumigna' },
    ]);
    assert.deepEqual(res.dirs, ['C:\\repos\\relie-core', 'C:\\repos\\Lumigna']);
  });
});
