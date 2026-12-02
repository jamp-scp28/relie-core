import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildInbox, inboxSummary, nextInboxItem } from '../src/app/inbox.mjs';

describe('buildInbox', () => {
  it('returns empty array when called with no items', () => {
    assert.deepEqual(buildInbox(), []);
    assert.deepEqual(buildInbox({}), []);
  });

  it('orders approvals, then goals passing needsYou, then unseen sessions, oldest first within each kind', () => {
    const approvals = [
      { id: 'a2', summary: 'Run tests', createdAt: '2026-12-01T10:05:00Z' },
      { id: 'a1', prompt: 'Approve edit', createdAt: '2026-12-01T10:01:00Z' },
    ];
    const goals = [
      { id: 2, title: 'Goal active', status: 'active', lastEventAt: '2026-12-01T08:00:00Z' },
      { id: 3, shortTitle: 'Goal gated', status: 'active', gates: 1, lastEventAt: '2026-12-01T09:30:00Z' },
      { id: 1, title: 'Goal blocked', status: 'blocked', lastEventAt: '2026-12-01T09:00:00Z' },
      { id: 4, title: 'Goal waiting', status: 'waiting', createdAt: '2026-12-01T09:15:00Z' },
    ];
    const sessions = [
      { id: 's2', shortTitle: 'Second finished', status: 'idle', updatedAt: '2026-12-01T12:00:00Z' },
      { id: 's3', title: 'Seen session', status: 'idle', updatedAt: '2026-12-01T07:00:00Z' },
      { id: 's1', firstPrompt: 'goal: First finished', status: 'idle', updatedAt: '2026-12-01T11:00:00Z' },
    ];

    const items = buildInbox({
      approvals,
      goals,
      sessions,
      isUnseen: (s) => s.id !== 's3',
    });

    assert.deepEqual(items, [
      {
        kind: 'approval',
        key: 'approval:a1',
        id: 'a1',
        label: 'Approve edit',
        at: '2026-12-01T10:01:00Z',
      },
      {
        kind: 'approval',
        key: 'approval:a2',
        id: 'a2',
        label: 'Run tests',
        at: '2026-12-01T10:05:00Z',
      },
      {
        kind: 'goal',
        key: 'goal:1',
        id: 1,
        label: 'Goal blocked',
        at: '2026-12-01T09:00:00Z',
      },
      {
        kind: 'goal',
        key: 'goal:4',
        id: 4,
        label: 'Goal waiting',
        at: '2026-12-01T09:15:00Z',
      },
      {
        kind: 'goal',
        key: 'goal:3',
        id: 3,
        label: 'Goal gated',
        at: '2026-12-01T09:30:00Z',
      },
      {
        kind: 'session',
        key: 'session:s1',
        id: 's1',
        label: 'First finished',
        at: '2026-12-01T11:00:00Z',
      },
      {
        kind: 'session',
        key: 'session:s2',
        id: 's2',
        label: 'Second finished',
        at: '2026-12-01T12:00:00Z',
      },
    ]);
  });

  it('produces distinct keys when different kinds share the same id and places missing timestamps last', () => {
    const items = buildInbox({
      approvals: [
        { id: 1, tool: 'Bash' },
        { id: 2, tool: 'Edit', createdAt: '2026-12-01T01:00:00Z' },
      ],
      goals: [{ id: 1, title: 'Blocked goal', status: 'blocked', createdAt: '2026-12-01T02:00:00Z' }],
      sessions: [{ id: 1, title: 'Unseen', updatedAt: '2026-12-01T03:00:00Z' }],
      isUnseen: () => true,
    });

    assert.deepEqual(
      items.map((i) => i.key),
      ['approval:2', 'approval:1', 'goal:1', 'session:1'],
    );
  });
});

describe('nextInboxItem', () => {
  const items = [
    { kind: 'approval', key: 'approval:1', id: 1, label: 'A', at: null },
    { kind: 'goal', key: 'goal:2', id: 2, label: 'G', at: null },
    { kind: 'session', key: 'session:3', id: 3, label: 'S', at: null },
  ];

  it('returns null for empty list', () => {
    assert.equal(nextInboxItem([], 'approval:1'), null);
    assert.equal(nextInboxItem(null, undefined), null);
  });

  it('returns first item when lastKey is missing or not found', () => {
    assert.equal(nextInboxItem(items), items[0]);
    assert.equal(nextInboxItem(items, null), items[0]);
    assert.equal(nextInboxItem(items, 'unknown:99'), items[0]);
  });

  it('advances to the next item and wraps around', () => {
    assert.equal(nextInboxItem(items, 'approval:1'), items[1]);
    assert.equal(nextInboxItem(items, 'goal:2'), items[2]);
    assert.equal(nextInboxItem(items, 'session:3'), items[0]);
  });

  it('wraps single-item list to itself', () => {
    const single = [items[0]];
    assert.equal(nextInboxItem(single, 'approval:1'), items[0]);
  });
});

describe('inboxSummary', () => {
  it('returns empty string when empty', () => {
    assert.equal(inboxSummary([]), '');
    assert.equal(inboxSummary(null), '');
  });

  it('formats plural and singular counts across all kinds', () => {
    const items = [
      { kind: 'approval' },
      { kind: 'approval' },
      { kind: 'goal' },
      { kind: 'session' },
      { kind: 'session' },
      { kind: 'session' },
    ];
    assert.equal(inboxSummary(items), '⚑ 2 approvals · 1 goal · 3 finished');
  });

  it('omits zero-count kinds and uses singular approval / plural goals', () => {
    assert.equal(
      inboxSummary([{ kind: 'approval' }, { kind: 'goal' }, { kind: 'goal' }]),
      '⚑ 1 approval · 2 goals',
    );
    assert.equal(inboxSummary([{ kind: 'session' }]), '⚑ 1 finished');
  });
});
