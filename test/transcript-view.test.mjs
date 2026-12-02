import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildTranscriptLines, renderTranscript, stripRelieContext, transcriptKey } from '../src/app/views/transcript.mjs';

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
    assert.match(lines[19], /^↑\/↓ scroll · Enter chat/);

    assert.ok(lines.some((l) => l.startsWith('▎ Please inspect')), 'user turn carries the bar gutter');
    assert.ok(lines.some((l) => l.startsWith('● The middleware')), 'assistant turn carries the dot marker');
    assert.ok(lines.some((l) => l.startsWith('· supercal')), 'tool turn carries the quiet marker');
    assert.ok(!lines.some((l) => /^(user|assistant|tool):$/.test(l)), 'no role label lines');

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
    assert.equal(lines[9], '↑/↓ scroll · Enter chat · w window · X close · Esc');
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

    assert.match(top[2], /^▎ Please/);
    assert.doesNotMatch(scrolled[2], /^▎ Please/);
    assert.equal(bottomA, bottomB);
  });

  it('renders Markdown formatting in turn bodies via renderMarkdown', () => {
    const lines = buildTranscriptLines(
      [
        {
          role: 'assistant',
          text: '# Summary\n\nUse **bold** and `inline()`.\n\n- first item\n- second item\n\n```js\nconst x = 1;\n```',
        },
      ],
      50
    );

    const joined = lines.join('\n');
    assert.match(joined, /\x1b\[1m/);
    assert.match(joined, /\x1b\[36m/);
    assert.match(joined, /\x1b\[33m/);

    const plain = stripAnsi(joined).split('\n');
    assert.equal(plain[0], '● Summary');
    assert.ok(plain.includes('  Use bold and inline().'));
    assert.ok(plain.some((l) => l.includes('• first item')));
    assert.ok(plain.some((l) => l.includes('const x = 1;')));
    for (const line of plain) {
      assert.ok(line.length <= 50, `line exceeded width 50: ${line}`);
    }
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

  it('returns { back: true } on Escape (including raw \\x1b), { closeSession: true } on X, and preserves state on unhandled keys', () => {
    const state = { scroll: 1, height: 10, maxScroll: 5 };

    assert.deepEqual(transcriptKey(state, { name: 'escape' }), { back: true });
    assert.deepEqual(transcriptKey(state, { sequence: '\x1b' }), { back: true });
    assert.deepEqual(transcriptKey(state, 'escape'), { back: true });
    assert.deepEqual(transcriptKey(state, '\x1b'), { back: true });

    assert.deepEqual(transcriptKey(state, 'X'), { closeSession: true });
    assert.deepEqual(transcriptKey(state, { sequence: 'X', name: 'x', shift: true }), { closeSession: true });
    assert.deepEqual(transcriptKey(state, { name: 'x', shift: true }), { closeSession: true });

    assert.equal(transcriptKey(state, { name: 'x' }), state);
    assert.equal(transcriptKey(state, 'x'), state);
  });
});

describe('stripRelieContext', () => {
  const goalBlock = '\n\n[A new chat the user started for the goal "evaluate relie-core". The last chat on it, "fix W\n\n[A new chat the user started for the goal "x", ended with:]\nDone.';

  it('drops the goal-context tail Relie appends to a user prompt', () => {
    assert.equal(stripRelieContext(`remove the event list${goalBlock}`), 'remove the event list');
    assert.equal(stripRelieContext('do it\n\n[An approved next step for this goal, continued in this session.]'), 'do it');
  });

  it('keeps plain text, user brackets, and prompts that are only context', () => {
    assert.equal(stripRelieContext('see\n\n[1] option one'), 'see\n\n[1] option one');
    const onlyContext = '[Parallel batch worker #1 (wave 1) in isolated git worktree]';
    assert.equal(stripRelieContext(onlyContext), onlyContext);
  });

  it('puts the bar on every line of a wrapped user turn, but only marks the first assistant line', () => {
    const plain = buildTranscriptLines([
      { role: 'user', text: 'one two three four five six seven eight nine ten' },
      { role: 'assistant', text: 'alpha beta gamma delta epsilon zeta eta theta' },
    ], 20).map(stripAnsi);
    const sep = plain.indexOf('');
    const user = plain.slice(0, sep);
    const assistant = plain.slice(sep + 1);
    assert.ok(user.length > 1 && user.every((l) => l.startsWith('▎ ')));
    assert.ok(assistant[0].startsWith('● '));
    assert.ok(assistant.length > 1 && assistant.slice(1).every((l) => l.startsWith('  ')));
  });

  it('hides the context only in user turns of the transcript', () => {
    const plain = buildTranscriptLines([
      { role: 'user', text: `hello${goalBlock}` },
      { role: 'assistant', text: 'hi' },
    ], 80).join('\n').replace(/\x1b\[[0-9;]*m/g, '');
    assert.match(plain, /hello/);
    assert.doesNotMatch(plain, /A new chat the user started/);
  });
});
