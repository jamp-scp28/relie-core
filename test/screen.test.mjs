import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createScreen } from '../src/app/term/screen.mjs';

function makeFakeStdout({ isTTY = true } = {}) {
  const writes = [];
  return {
    isTTY,
    writes,
    write(chunk) {
      writes.push(String(chunk));
      return true;
    },
  };
}

describe('createScreen', () => {
  it('enter and leave write alternate screen and cursor sequences on TTY', () => {
    const stdout = makeFakeStdout({ isTTY: true });
    const screen = createScreen({ stdout });

    screen.enter();
    screen.leave();

    assert.deepEqual(stdout.writes, [
      '\x1b[?1049h\x1b[?25l',
      '\x1b[?1049l\x1b[?25h',
    ]);
  });

  it('draws all rows on first draw and rewrites only changed rows on subsequent draws', () => {
    const stdout = makeFakeStdout({ isTTY: true });
    const screen = createScreen({ stdout });

    screen.draw('alpha\nbeta\ngamma');
    assert.equal(stdout.writes.length, 1);
    assert.equal(
      stdout.writes[0],
      '\x1b[1;1H\x1b[2Kalpha\x1b[2;1H\x1b[2Kbeta\x1b[3;1H\x1b[2Kgamma',
    );

    // Identical frame should produce no write.
    screen.draw('alpha\nbeta\ngamma');
    assert.equal(stdout.writes.length, 1);

    // Only row 2 changed.
    screen.draw('alpha\nBETA\ngamma');
    assert.equal(stdout.writes.length, 2);
    assert.equal(stdout.writes[1], '\x1b[2;1H\x1b[2KBETA');
  });

  it('clears extra old rows when the new frame has fewer lines', () => {
    const stdout = makeFakeStdout({ isTTY: true });
    const screen = createScreen({ stdout });

    screen.draw('one\ntwo\nthree\nfour');
    screen.draw('one\nTWO');

    assert.equal(stdout.writes.length, 2);
    assert.equal(
      stdout.writes[1],
      '\x1b[2;1H\x1b[2KTWO\x1b[3;1H\x1b[2K\x1b[4;1H\x1b[2K',
    );
  });

  it('draws newly added rows when the new frame has more lines', () => {
    const stdout = makeFakeStdout({ isTTY: true });
    const screen = createScreen({ stdout });

    screen.draw('one\ntwo');
    screen.draw('one\ntwo\nthree');

    assert.equal(stdout.writes.length, 2);
    assert.equal(stdout.writes[1], '\x1b[3;1H\x1b[2Kthree');
  });

  it('invalidate forces full redraw on the next draw', () => {
    const stdout = makeFakeStdout({ isTTY: true });
    const screen = createScreen({ stdout });

    screen.draw('row1\nrow2');
    screen.invalidate();
    screen.draw('row1\nrow2');

    assert.equal(stdout.writes.length, 2);
    assert.equal(
      stdout.writes[1],
      '\x1b[1;1H\x1b[2Krow1\x1b[2;1H\x1b[2Krow2',
    );
  });

  it('falls back to clear-screen + frame and skips alt-screen sequences when !stdout.isTTY', () => {
    const stdout = makeFakeStdout({ isTTY: false });
    const screen = createScreen({ stdout });

    screen.enter();
    screen.draw('hello\nworld');
    screen.draw('hello\nworld');
    screen.leave();

    assert.deepEqual(stdout.writes, [
      '\x1b[2J\x1b[Hhello\nworld',
      '\x1b[2J\x1b[Hhello\nworld',
    ]);
  });
});
