import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPORT_SCHEMA_VERSION,
  buildPortableExport,
  parsePortableImport,
} from '../src/domain/brain/hooks.mjs';

describe('brain/portable export & import (v2)', () => {
  it('bumps EXPORT_SCHEMA_VERSION to 2', () => {
    assert.equal(EXPORT_SCHEMA_VERSION, 2);
  });

  it('defaults to scope="global", filtering out entries with goalId or loopId', () => {
    const entries = [
      { id: 1, kind: 'rule', status: 'approved', title: 'Global rule', body: 'Always verify' },
      { id: 2, kind: 'gotcha', status: 'active', title: 'Global gotcha', body: 'Watch out' },
      { id: 3, kind: 'rule', status: 'approved', title: 'Goal-scoped', goalId: 12, goalTitle: 'Ship v2' },
      { id: 4, kind: 'rule', status: 'approved', title: 'Loop-scoped', loopId: 7, loopTitle: 'Cycle 1' },
      { id: 5, kind: 'rule', status: 'inbox', title: 'Unapproved global' },
      { id: 6, kind: 'rule', status: 'retired', title: 'Retired global' },
    ];

    const payload = buildPortableExport(entries, '2026-12-14T10:00:00.000Z');
    assert.equal(payload.schemaVersion, 2);
    assert.equal(payload.exportedAt, '2026-12-14T10:00:00.000Z');
    assert.deepEqual(payload.counts, { global: 2, scoped: 0 });
    assert.deepEqual(
      payload.entries.map((e) => e.title),
      ['Global rule', 'Global gotcha'],
    );
    for (const e of payload.entries) {
      assert.equal('goalId' in e, false);
      assert.equal('loopId' in e, false);
      assert.equal('scoped' in e, false);
    }
  });

  it('includes scoped entries with scoped:{goalTitle,loopTitle} and no ids when scope="all"', () => {
    const entries = [
      { id: 1, kind: 'rule', status: 'approved', title: 'Global rule', body: 'Domain-free' },
      {
        id: 2,
        kind: 'rule',
        status: 'approved',
        title: 'Goal-only rule',
        goalId: 42,
        goalTitle: 'Launch CLI',
      },
      {
        id: 3,
        kind: 'gotcha',
        status: 'active',
        title: 'Goal+Loop gotcha',
        goalId: 42,
        loopId: 9,
        goalTitle: 'Launch CLI',
        loopTitle: 'Beta polish',
      },
      {
        id: 4,
        kind: 'rule',
        status: 'approved',
        title: 'Loop-only untitled',
        loopId: 11,
      },
    ];

    const payload = buildPortableExport(entries, '2026-12-14T10:00:00.000Z', { scope: 'all' });
    assert.equal(payload.schemaVersion, 2);
    assert.deepEqual(payload.counts, { global: 1, scoped: 3 });
    assert.equal(payload.entries.length, 4);

    assert.equal('scoped' in payload.entries[0], false);
    assert.deepEqual(payload.entries[1].scoped, { goalTitle: 'Launch CLI', loopTitle: null });
    assert.deepEqual(payload.entries[2].scoped, { goalTitle: 'Launch CLI', loopTitle: 'Beta polish' });
    assert.deepEqual(payload.entries[3].scoped, { goalTitle: null, loopTitle: null });

    for (const e of payload.entries) {
      assert.equal('id' in e, false);
      assert.equal('goalId' in e, false);
      assert.equal('loopId' in e, false);
    }
  });

  it('parsePortableImport reads both v1 and v2 payloads and keeps scoped', () => {
    const v1Payload = {
      schemaVersion: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      entries: [
        { kind: 'rule', title: 'Legacy v1 rule', body: 'Works in v1' },
      ],
    };
    const parsedV1 = parsePortableImport(v1Payload);
    assert.equal(parsedV1.length, 1);
    assert.equal(parsedV1[0].title, 'Legacy v1 rule');
    assert.equal(parsedV1[0].sourceKind, 'import');
    assert.equal(parsedV1[0].scoped, null);

    const v2Payload = buildPortableExport(
      [
        { kind: 'rule', status: 'approved', title: 'Global v2' },
        { kind: 'gotcha', status: 'approved', title: 'Scoped v2', goalId: 5, goalTitle: 'Core', loopId: 2, loopTitle: 'Pass 1' },
      ],
      '2026-12-14T10:00:00.000Z',
      { scope: 'all' },
    );
    const parsedV2 = parsePortableImport(JSON.stringify(v2Payload));
    assert.equal(parsedV2.length, 2);
    assert.equal(parsedV2[0].scoped, null);
    assert.deepEqual(parsedV2[1].scoped, { goalTitle: 'Core', loopTitle: 'Pass 1' });

    assert.throws(
      () => parsePortableImport({ schemaVersion: 3, entries: [] }),
      /Unsupported brain export schemaVersion: 3/,
    );
  });
});
