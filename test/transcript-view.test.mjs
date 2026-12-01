import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderTranscript, transcriptKey } from '../src/app/views/transcript.mjs';

function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

const FIXTURE_SESSION = {
  id: 'sess-1',
  title: 'Auth middleware',
  engine: 'claude',
  status: 'running',
};

const FIXTURE_TURNS = [
  {
    id: 1,
    role: 'user',
    text: 'Please inspect the authentication middleware and explain how token refresh works across requests.',
  },
  {
    id: 2,
    role: 'assistant',
    text: 'The middleware validates the bearer token first.\n\nWhen expired, it calls refreshToken() and retries once with the new credential.',
  },
  {
    id: 3,
    role: 'tool',
    text: 'supercalifragilisticexpialidocious_long_identifier_without_spaces',
  },
];

describe('renderTranscript', () => {
  it('renders header with title, engine, status, role-labelled wrapped turns, and footer', () => {
    const frame = renderTranscript({
      session: FIXTURE_SESSION,
      turns: FIXTURE_TURNS,
      scroll: 0,
      height: 20,
      width: 40,
    });

    assert.match(frame, /\x1b\[/);

    const plain = stripAnsi(frame);
    const lines = plain.split('\n');

    assert.equal(lines.length, 20);
    assert.match(lines[0], /Auth middleware \[claude\] \(running\)/);
    assert.equal(lines[19], '↑/↓ PgUp/PgDn scroll · Esc back');

    assert.ok(lines.some((l) => l === 'user:'));
    assert.ok(lines.some((l) => l === 'assistant:'));
    assert.ok(lines.some((l) => l === 'tool:'));

    for (const line of lines) {
      assert.ok(line.length <= 40, `line exceeded width 40: ${line}`);
    }
  });

  it('prefers shortTitle over title and handles empty turns', () => {
    const frame = renderTranscript({
      session: { id: 's2', title: 'Very long full title', shortTitle: 'Short', engine: 'codex', status: 'idle' },
      turns: [],
      scroll: 0,
      height: 10,
      width: 50,
    });

    const plain = stripAnsi(frame);
    const lines = plain.split('\n');
    assert.equal(lines.length, 10);
    assert.match(lines[0], /Short \[codex\] \(idle\)/);
    assert.ok(lines.some((l) => l === '(no turns)'));
    assert.equal(lines[9], '↑/↓ PgUp/PgDn scroll · Esc back');
  });

  it('scrolls through wrapped lines and clamps out-of-bounds scroll', () => {
    const top = stripAnsi(
      renderTranscript({
        session: FIXTURE_SESSION,
        turns: FIXTURE_TURNS,
        scroll: -5,
        height: 8,
        width: 36,
      })
    ).split('\n');

    const scrolled = stripAnsi(
      renderTranscript({
        session: FIXTURE_SESSION,
        turns: FIXTURE_TURNS,
        scroll: 4,
        height: 8,
        width: 36,
      })
    ).split('\n');

    const bottomA = stripAnsi(
      renderTranscript({
        session: FIXTURE_SESSION,
        turns: FIXTURE_TURNS,
        scroll: 999,
        height: 8,
        width: 36,
      })
    );
    const bottomB = stripAnsi(
      renderTranscript({
        session: FIXTURE_SESSION,
        turns: FIXTURE_TURNS,
        scroll: 1000,
        height: 8,
        width: 36,
      })
    );

    assert.equal(top[2], 'user:');
    assert.notEqual(scrolled[2], 'user:');
    assert.equal(bottomA, bottomB);
  });
});

describe('transcriptKey', () => {
  it('handles up, down, pageup, and pagedown without mutating input state', () => {
    const base = {
      scroll: 2,
      height: 10,
      width: 36,
      turns: FIXTURE_TURNS,
    };

    const down = transcriptKey(base, { name: 'down' });
    assert.equal(down.scroll, 3);
    assert.equal(base.scroll, 2);

    const up = transcriptKey(down, { name: 'up' });
    assert.equal(up.scroll, 2);

    const clampZero = transcriptKey({ ...base, scroll: 0 }, { name: 'up' });
    assert.equal(clampZero.scroll, 0);

    const clampPageUp = transcriptKey({ ...base, scroll: 2 }, { name: 'pageup' });
    assert.equal(clampPageUp.scroll, 0);

    const pageDown = transcriptKey({ ...base, scroll: 0 }, { name: 'pagedown' });
    assert.ok(pageDown.scroll > 0);

    const atMax = transcriptKey({ scroll: 999, maxScroll: 5, height: 10 }, { name: 'down' });
    assert.equal(atMax.scroll, 5);
  });

  it('returns { back: true } on Escape and preserves state on unhandled keys', () => {
    const state = { scroll: 1, height: 10, maxScroll: 5 };

    assert.deepEqual(transcriptKey(state, { name: 'escape' }), { back: true });
    assert.deepEqual(transcriptKey(state, { sequence: '\x1b' }), { back: true });
    assert.deepEqual(transcriptKey(state, 'escape'), { back: true });

    const unchanged = transcriptKey(state, { name: 'x' });
    assert.equal(unchanged, state);
  });
});
