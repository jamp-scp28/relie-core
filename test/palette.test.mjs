import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PALETTE_FOOTER_HINT,
  buildPaletteItems,
  filterPaletteItems,
  paletteKey,
  paletteState,
  renderPalette,
} from '../src/app/palette.mjs';
import { HIGHLIGHT, visLen } from '../src/app/views/style.mjs';

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

const SAMPLE_GOALS = [
  { id: 'g1', title: 'Deploy production server', status: 'active', project: 'infra' },
  { id: 'g2', title: 'Fix login race condition', status: 'blocked' },
];

const SAMPLE_SESSIONS = [
  { id: 's1', title: 'Auth refactor chat', project: 'relie-core' },
  { id: 's2', name: 'Database migration', status: 'idle' },
];

const SAMPLE_ACTIONS = [
  { id: 'new-session', label: 'New session', hint: 'n' },
  { id: 'open-logs', label: 'Open logs', shortcut: 'L' },
  { id: 'quit', label: 'Quit cockpit', hint: 'q' },
];

describe('buildPaletteItems', () => {
  it('handles missing or empty sources', () => {
    assert.deepEqual(buildPaletteItems(), []);
    assert.deepEqual(buildPaletteItems({}), []);
    assert.deepEqual(buildPaletteItems({ goals: null, sessions: [null], actions: [{}] }), []);
  });

  it('normalizes goals, sessions, and actions into palette items', () => {
    const items = buildPaletteItems({
      goals: SAMPLE_GOALS,
      sessions: SAMPLE_SESSIONS,
      actions: SAMPLE_ACTIONS,
    });
    assert.equal(items.length, 7);
    assert.deepEqual(items[0], {
      kind: 'goal',
      id: 'g1',
      label: 'Deploy production server',
      hint: 'infra',
      item: SAMPLE_GOALS[0],
    });
    assert.deepEqual(items[2], {
      kind: 'session',
      id: 's1',
      label: 'Auth refactor chat',
      hint: 'relie-core',
      item: SAMPLE_SESSIONS[0],
    });
    assert.deepEqual(items[4], {
      kind: 'action',
      id: 'new-session',
      label: 'New session',
      hint: 'n',
      item: SAMPLE_ACTIONS[0],
    });
    assert.equal(items[5].hint, 'L');
  });
});

describe('paletteState', () => {
  it('initializes query and cursor to empty/0', () => {
    const items = buildPaletteItems({ actions: SAMPLE_ACTIONS });
    const state = paletteState(items);
    assert.equal(state.query, '');
    assert.equal(state.cursor, 0);
    assert.deepEqual(state.items, items);
  });

  it('handles missing or null items', () => {
    assert.deepEqual(paletteState(), { items: [], query: '', cursor: 0 });
    assert.deepEqual(paletteState(null), { items: [], query: '', cursor: 0 });
  });
});

describe('filterPaletteItems', () => {
  it('ranks matches using fuzzyScore (prefix > word-start > substring > subsequence)', () => {
    const items = buildPaletteItems({
      actions: [
        { id: 'none', label: 'Open logs' },
        { id: 'subseq', label: 'Quick exit' },
        { id: 'sub', label: 'Requite' },
        { id: 'word', label: 'App quit' },
        { id: 'prefix', label: 'Quit' },
      ],
    });
    const filtered = filterPaletteItems(items, 'quit');
    assert.deepEqual(
      filtered.map((it) => it.id),
      ['prefix', 'word', 'sub', 'subseq'],
    );
  });

  it('matches #id, hint, and kind, ranking label matches first', () => {
    const items = buildPaletteItems({
      goals: [
        { id: 'g1', title: 'Deploy production server', project: 'infra' },
        { id: 'g2', title: 'Fix login race condition', project: 'auth' },
      ],
      sessions: [{ id: 's1', title: 'Review PR', project: 'relie-core' }],
      actions: [{ id: 'action:goal-word', label: 'My goal helper', hint: 'x' }],
    });

    assert.deepEqual(
      filterPaletteItems(items, '#g1').map((it) => it.id),
      ['g1'],
    );
    assert.deepEqual(
      filterPaletteItems(items, 'infra').map((it) => it.id),
      ['g1'],
    );
    assert.deepEqual(
      filterPaletteItems(items, 'session').map((it) => it.id),
      ['s1'],
    );

    const goalMatches = filterPaletteItems(items, 'goal');
    assert.equal(goalMatches[0].id, 'action:goal-word');
    assert.ok(goalMatches.some((it) => it.id === 'g1'));
    assert.ok(goalMatches.some((it) => it.id === 'g2'));
  });
});

describe('paletteKey', () => {
  it('updates query on printable input and resets cursor without mutating state', () => {
    const items = buildPaletteItems({
      goals: SAMPLE_GOALS,
      sessions: SAMPLE_SESSIONS,
      actions: SAMPLE_ACTIONS,
    });
    const s0 = { ...paletteState(items), cursor: 2 };
    const r1 = paletteKey(s0, 'l', { name: 'l' });
    assert.equal(r1.cancel, false);
    assert.equal(r1.pick, null);
    assert.equal(r1.state.query, 'l');
    assert.equal(r1.state.cursor, 0);
    assert.equal(s0.query, '');
    assert.equal(s0.cursor, 2);

    const r2 = paletteKey(r1.state, 'o', { name: 'o' });
    const r3 = paletteKey(r2.state, 'g', { name: 'g' });
    assert.equal(r3.state.query, 'log');
    const filtered = filterPaletteItems(r3.state.items, r3.state.query);
    assert.ok(filtered.length >= 1);
    assert.ok(filtered.some((it) => it.id === 'g2'));
  });

  it('supports backspace, Ctrl+W, and Ctrl+U', () => {
    const items = buildPaletteItems({ actions: SAMPLE_ACTIONS });
    let st = paletteState(items);
    for (const ch of 'new sess') {
      st = paletteKey(st, ch, { name: ch === ' ' ? 'space' : ch }).state;
    }
    assert.equal(st.query, 'new sess');

    st = paletteKey(st, '\x7f', { name: 'backspace' }).state;
    assert.equal(st.query, 'new ses');

    st = paletteKey(st, undefined, { name: 'w', ctrl: true }).state;
    assert.equal(st.query, 'new');

    st = paletteKey(st, undefined, { name: 'u', ctrl: true }).state;
    assert.equal(st.query, '');
  });

  it('navigates filtered items with up/down and Ctrl+P/Ctrl+N and picks on Enter', () => {
    const items = buildPaletteItems({ actions: SAMPLE_ACTIONS });
    const s0 = paletteState(items);

    const r1 = paletteKey(s0, '', { name: 'down' });
    assert.equal(r1.state.cursor, 1);

    const r2 = paletteKey(r1.state, '', { name: 'n', ctrl: true });
    assert.equal(r2.state.cursor, 2);

    // Wraps around
    const r3 = paletteKey(r2.state, '\x1b[B', {});
    assert.equal(r3.state.cursor, 0);

    const r4 = paletteKey(r3.state, '', { name: 'up' });
    assert.equal(r4.state.cursor, 2);

    const r5 = paletteKey(r4.state, '', { name: 'p', ctrl: true });
    assert.equal(r5.state.cursor, 1);

    const picked = paletteKey(r5.state, '\r', { name: 'return' });
    assert.equal(picked.cancel, false);
    assert.equal(picked.pick?.id, 'open-logs');
  });

  it('cancels on Escape (including readline meta: true) and Ctrl+C', () => {
    const items = buildPaletteItems({ actions: SAMPLE_ACTIONS });
    const s0 = paletteState(items);

    assert.equal(paletteKey(s0, '\x1b', { name: 'escape', meta: true }).cancel, true);
    assert.equal(paletteKey(s0, '\x1b\x1b', { name: 'escape', meta: true }).cancel, true);
    assert.equal(paletteKey(s0, '\x1b', {}).cancel, true);
    assert.equal(paletteKey(s0, undefined, { name: 'c', ctrl: true }).cancel, true);
  });

  it('returns pick: null when pressing Enter with no matches and ignores meta keys', () => {
    const items = buildPaletteItems({ actions: SAMPLE_ACTIONS });
    const noMatch = { ...paletteState(items), query: 'zzzzzz' };
    const enterRes = paletteKey(noMatch, '\r', { name: 'return' });
    assert.equal(enterRes.pick, null);
    assert.equal(enterRes.cancel, false);

    const metaRes = paletteKey(paletteState(items), 'j', { name: 'j', meta: true });
    assert.equal(metaRes.state.query, '');
    assert.equal(metaRes.pick, null);
    assert.equal(metaRes.cancel, false);
  });
});

describe('renderPalette', () => {
  it('renders prompt, badges, highlighted row, and footer hint within bounds', () => {
    const items = buildPaletteItems({
      goals: SAMPLE_GOALS,
      sessions: SAMPLE_SESSIONS,
      actions: SAMPLE_ACTIONS,
    });
    let st = paletteState(items);
    st = paletteKey(st, 's', { name: 's' }).state;
    st = paletteKey(st, '', { name: 'down' }).state;

    const frame = renderPalette(st, { width: 60, height: 10 });
    const lines = frame.split('\n');
    assert.equal(lines.length, 10);
    for (const line of lines) {
      assert.ok(visLen(line) <= 59, `line exceeded width: ${stripAnsi(line)}`);
    }

    const plain = stripAnsi(frame);
    assert.match(plain, /› s/);
    assert.match(plain, /\[action\]|\[goal\]|\[session\]/);
    assert.ok(plain.includes(PALETTE_FOOTER_HINT));

    const highlighted = lines.filter((l) => l.includes(HIGHLIGHT));
    assert.equal(highlighted.length, 1);
    assert.match(stripAnsi(highlighted[0]), />/);
  });

  it('scrolls viewport when height is small so selected item remains visible', () => {
    const items = buildPaletteItems({
      actions: Array.from({ length: 12 }, (_, i) => ({ id: `a${i}`, label: `Action ${i}` })),
    });
    const st = { ...paletteState(items), cursor: 10 };
    const frame = renderPalette(st, { width: 50, height: 7 });
    const lines = frame.split('\n');
    assert.equal(lines.length, 7);
    const plain = stripAnsi(frame);
    assert.match(plain, /Action 10/);
  });

  it('renders empty states for no items and no matches', () => {
    const emptyFrame = stripAnsi(renderPalette(paletteState([]), { width: 40, height: 6 }));
    assert.match(emptyFrame, /\(no items\)/);

    const items = buildPaletteItems({ actions: SAMPLE_ACTIONS });
    const noMatchFrame = stripAnsi(
      renderPalette({ ...paletteState(items), query: 'zzzz' }, { width: 40, height: 6 }),
    );
    assert.match(noMatchFrame, /\(no matches\)/);
  });
});
