import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSeenStore } from '../src/app/seen.mjs';
import { buildSessionList, renderSessionList } from '../src/app/views/sessions.mjs';
import { goalsKey, renderGoalsView } from '../src/app/views/goals.mjs';

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

describe('seen store', () => {
  it('flags sessions that finished after tracking started until they are opened', () => {
    let clock = Date.parse('2026-01-01T10:00:00Z');
    const seen = createSeenStore({ now: () => clock });
    const old = { id: 'a', status: 'idle', updatedAt: '2026-01-01T09:00:00Z' };
    const fresh = { id: 'b', status: 'idle', updatedAt: '2026-01-01T10:05:00Z' };
    const running = { id: 'c', status: 'running', updatedAt: '2026-01-01T10:05:00Z' };
    const closed = { id: 'd', status: 'closed', updatedAt: '2026-01-01T10:05:00Z' };

    assert.equal(seen.isUnseen(old), false, 'activity before tracking started counts as seen');
    assert.equal(seen.isUnseen(fresh), true);
    assert.equal(seen.isUnseen(running), false);
    assert.equal(seen.isUnseen(closed), false);

    clock = Date.parse('2026-01-01T10:06:00Z');
    seen.markSeen(fresh);
    assert.equal(seen.isUnseen(fresh), false);

    // A new turn finishing later makes it new again
    assert.equal(seen.isUnseen({ ...fresh, updatedAt: '2026-01-01T10:30:00Z' }), true);
  });

  it('persists to a file and survives a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-seen-'));
    try {
      const file = join(dir, 'nested', 'seen.json');
      const now = () => Date.parse('2026-01-01T10:00:00Z');
      const first = createSeenStore({ file, now });
      const s = { id: 'x', status: 'idle', updatedAt: '2026-01-01T11:00:00Z' };
      assert.equal(first.isUnseen(s), true);
      first.markSeen(s);
      assert.ok(JSON.parse(readFileSync(file, 'utf8')).seen.x);

      const second = createSeenStore({ file, now: () => Date.parse('2026-02-01T00:00:00Z') });
      assert.equal(second.isUnseen(s), false);
      assert.equal(second.isUnseen({ id: 'y', status: 'idle', updatedAt: '2026-01-01T10:30:00Z' }), true, 'keeps the original start time');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sessions list with unseen highlighting', () => {
  const tree = [
    {
      category: 'Engineering',
      projects: [
        {
          name: 'Relie',
          archived: false,
          sessions: [
            { id: 's1', title: 'Done one', engine: 'claude', status: 'idle', updatedAt: '2026-01-01T10:00:00Z' },
            { id: 's2', title: 'Working', engine: 'claude', status: 'running', updatedAt: '2026-01-01T10:00:00Z' },
            { id: 's3', title: 'Old one', engine: 'codex', status: 'idle', updatedAt: '2026-01-01T09:00:00Z' },
          ],
        },
      ],
    },
  ];
  const isUnseen = (s) => s.id === 's1';

  it('marks finished-unseen sessions yellow and drops IDLE/RUNNING labels', () => {
    const list = buildSessionList(tree, { isUnseen });
    const raw = renderSessionList(list, { cursor: 2, isUnseen, badgeForSession: () => '' });
    const plain = raw.map(stripAnsi);
    assert.ok(plain.includes('    ● Done one [claude]'));
    assert.ok(plain.includes('    ⠋ Working [claude]'));
    assert.ok(plain.includes('  > ○ Old one [codex]'));
    assert.doesNotMatch(plain.join('\n'), /IDLE|RUNNING|\(idle\)|\(running\)/);
    const doneLine = raw.find((l) => l.includes('Done one'));
    assert.match(doneLine, /\x1b\[33m●/, 'unseen bullet is yellow');
    const workingLine = raw.find((l) => l.includes('Working'));
    assert.match(workingLine, /\x1b\[36m⠋/, 'running spinner is cyan, not green');
  });

  it('counts new sessions on a collapsed project', () => {
    const list = buildSessionList(tree, { isUnseen, collapsed: new Set(['engineering\u0000relie']) });
    const plain = renderSessionList(list, { cursor: 0, isUnseen }).map(stripAnsi);
    assert.ok(plain.some((l) => /▸ Relie \(3\) 1 running 1 finished/.test(l)));
  });
});

describe('goals view grouped by project', () => {
  const goals = [
    { id: 1, title: 'Alpha', status: 'working', kind: 'goal', project: 'Relie', category: 'Engineering' },
    { id: 2, title: 'Beta', status: 'waiting', kind: 'goal', project: 'Relie', category: 'Engineering' },
    { id: 3, title: 'Gamma', status: 'working', kind: 'goal', project: 'RedHuellas', category: 'Engineering' },
    { id: 4, title: 'Loose', status: 'working', kind: 'goal', project: null },
  ];

  it('renders category → project sections with needs-you goals first and flagged', () => {
    const plain = stripAnsi(renderGoalsView({ goals, cursor: 0 }));
    assert.equal(
      plain,
      [
        'Engineering',
        '  RedHuellas (1)',
        '    >   #3 [working] Gamma',
        '  Relie (2 · 1 needs you)',
        '      ! #2 [waiting] Beta',
        '        #1 [working] Alpha',
        '',
        'General',
        '  (no project) (1)',
        '        #4 [working] Loose',
      ].join('\n')
    );
  });

  it('d/f jump between projects', () => {
    let state = { goals, cursor: 0 };
    state = goalsKey(state, 'f').state;
    assert.equal(state.cursor, 1);
    state = goalsKey(state, 'f').state;
    assert.equal(state.cursor, 3);
    state = goalsKey(state, 'f').state;
    assert.equal(state.cursor, 0, 'wraps');
    state = goalsKey({ goals, cursor: 2 }, 'd').state;
    assert.equal(state.cursor, 1, 'start of current project first');
    state = goalsKey(state, 'd').state;
    assert.equal(state.cursor, 0);
  });
});
