import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { charWidth, stringWidth, truncate, wrap } from '../src/app/term/width.mjs';

const OSC8_CLOSE = '\x1b]8;;\x1b\\';
const link = (url, text, params = '', st = '\x1b\\') =>
  `\x1b]8;${params};${url}${st}${text}\x1b]8;;${st}`;

describe('width OSC 8 support', () => {
  it('treats OSC 8 sequences as zero width', () => {
    const s = link('https://example.com/very/long/path', 'click');
    assert.equal(stringWidth(s), 5);
    assert.equal(charWidth('\x1b]8;;https://example.com\x1b\\'), 0);
    assert.equal(charWidth('\x1b]8;id=1;https://example.com\x07'), 0);
    assert.equal(stringWidth(link('https://example.com', 'hi', 'id=42', '\x07')), 2);
  });

  it('truncate closes an open OSC 8 link at the cut point', () => {
    const url = 'https://example.com';
    const input = link(url, 'hello world');
    const out = truncate(input, 6);
    assert.equal(out, `\x1b]8;;${url}\x1b\\hello…${OSC8_CLOSE}`);
    assert.equal(stringWidth(out), 6);
  });

  it('truncate closes a BEL-terminated OSC 8 link with ST close sequence', () => {
    const url = 'https://example.com';
    const input = link(url, 'hello world', 'id=7', '\x07');
    const out = truncate(input, 6);
    assert.equal(out, `\x1b]8;id=7;${url}\x07hello…${OSC8_CLOSE}`);
    assert.equal(stringWidth(out), 6);
  });

  it('truncate closes both SGR and OSC 8 when both are active at cut', () => {
    const url = 'https://example.com';
    const input = `\x1b[36m${link(url, 'hello world')}\x1b[0m`;
    const out = truncate(input, 6);
    assert.equal(out, `\x1b[36m\x1b]8;;${url}\x1b\\hello…\x1b[0m${OSC8_CLOSE}`);
    assert.equal(stringWidth(out), 6);
  });

  it('truncate does not emit extra close when link already closed before cut or string fits', () => {
    const url = 'https://example.com';
    const fit = link(url, 'hello');
    assert.equal(truncate(fit, 10), fit);

    const closedBeforeCut = `${link(url, 'hi')} there world`;
    assert.equal(truncate(closedBeforeCut, 8), `${link(url, 'hi')} ther…`);
  });

  it('wrap closes OSC 8 at line end and reopens it on the next wrapped line', () => {
    const url = 'https://example.com';
    const input = link(url, 'hello world');
    assert.deepEqual(wrap(input, 5), [
      `\x1b]8;;${url}\x1b\\hello${OSC8_CLOSE}`,
      `\x1b]8;;${url}\x1b\\world${OSC8_CLOSE}`,
    ]);
  });

  it('wrap hard-wraps a long word inside an OSC 8 link', () => {
    const url = 'https://example.com';
    const input = link(url, 'abcdefgh');
    assert.deepEqual(wrap(input, 3), [
      `\x1b]8;;${url}\x1b\\abc${OSC8_CLOSE}`,
      `\x1b]8;;${url}\x1b\\def${OSC8_CLOSE}`,
      `\x1b]8;;${url}\x1b\\gh${OSC8_CLOSE}`,
    ]);
  });

  it('wrap preserves surrounding plain text and SGR alongside OSC 8', () => {
    const url = 'https://example.com';
    const open = `\x1b]8;id=1;${url}\x1b\\`;
    const input = `see \x1b[32m${open}alpha beta${OSC8_CLOSE}\x1b[0m now`;
    assert.deepEqual(wrap(input, 9), [
      `see \x1b[32m${open}alpha\x1b[0m${OSC8_CLOSE}`,
      `\x1b[32m${open}beta${OSC8_CLOSE}\x1b[0m now`,
    ]);
  });

  it('leaves plain strings unchanged in truncate and wrap', () => {
    assert.equal(truncate('hello world', 6), 'hello…');
    assert.equal(truncate('hello', 10), 'hello');
    assert.deepEqual(wrap('hello world', 5), ['hello', 'world']);
    assert.deepEqual(wrap('plain text', 20), ['plain text']);
  });
});
