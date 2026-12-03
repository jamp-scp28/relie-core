import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  renderMarkdown, renderMarkdownCached, renderInline, wrapAnsi, visibleLength, stripAnsi,
} from '../src/app/markdown.mjs';

const plain = (md, width = 40) => renderMarkdown(md, width, { ansi: false });
const lines = (md, width = 40) => plain(md, width).split('\n');

describe('visibleLength / stripAnsi', () => {
  it('ignores SGR sequences', () => {
    assert.equal(visibleLength('\x1b[1mbold\x1b[22m'), 4);
    assert.equal(stripAnsi('\x1b[36;1mx\x1b[0m'), 'x');
  });
  it('ignores OSC 8 hyperlink sequences', () => {
    assert.equal(visibleLength('\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\'), 4);
    assert.equal(stripAnsi('\x1b]8;;https://example.com\x07link\x1b]8;;\x07'), 'link');
  });
  it('counts code points, not UTF-16 units', () => {
    assert.equal(visibleLength('a😀b'), 3);
  });
});

describe('wrapAnsi', () => {
  it('wraps on word boundaries within width', () => {
    assert.deepEqual(wrapAnsi('one two three four', 9), ['one two', 'three', 'four']);
  });
  it('hard-breaks words longer than width', () => {
    assert.deepEqual(wrapAnsi('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
  });
  it('does not count escape codes toward width', () => {
    const out = wrapAnsi('\x1b[1maaaa\x1b[22m bbbb', 9);
    assert.equal(out.length, 1);
    assert.equal(stripAnsi(out[0]), 'aaaa bbbb');
  });
  it('closes styles at line end and reopens them on the next line', () => {
    const out = wrapAnsi('\x1b[1maaa bbb ccc\x1b[22m', 7);
    assert.deepEqual(out.map(stripAnsi), ['aaa bbb', 'ccc']);
    assert.ok(out[0].endsWith('\x1b[0m'), 'first line resets');
    assert.ok(out[1].startsWith('\x1b[1m'), 'second line reopens bold');
    for (const l of out) assert.ok(visibleLength(l) <= 7);
  });
  it('closes and reopens OSC 8 links across wrapped lines', () => {
    const out = wrapAnsi('\x1b]8;;https://x.io\x1b\\\x1b[4maaa bbb ccc\x1b[24m\x1b]8;;\x1b\\', 7);
    assert.deepEqual(out.map(stripAnsi), ['aaa bbb', 'ccc']);
    assert.ok(out[0].endsWith('\x1b[0m\x1b]8;;\x1b\\'), 'first line closes SGR and OSC 8');
    assert.ok(out[1].startsWith('\x1b]8;;https://x.io\x1b\\\x1b[4m'), 'second line reopens OSC 8 and SGR');
    assert.ok(out[1].endsWith('\x1b]8;;\x1b\\'), 'last line closes OSC 8');
    for (const l of out) assert.ok(visibleLength(l) <= 7);
  });
  it('returns one empty line for empty input', () => {
    assert.deepEqual(wrapAnsi('', 10), ['']);
  });
});

describe('renderInline', () => {
  it('styles bold, italic, strike and inline code', () => {
    const s = renderInline('**b** *i* _u_ ~~s~~ `c`');
    assert.ok(s.includes('\x1b[1mb\x1b[22m'));
    assert.ok(s.includes('\x1b[3mi\x1b[23m'));
    assert.ok(s.includes('\x1b[3mu\x1b[23m'));
    assert.ok(s.includes('\x1b[9ms\x1b[29m'));
    assert.ok(s.includes('\x1b[36mc\x1b[39m'));
    assert.equal(stripAnsi(s), 'b i u s c');
  });
  it('leaves markup inside code spans untouched', () => {
    assert.equal(renderInline('`**not bold**`', { ansi: false }), '**not bold**');
  });
  it('renders links with their url and protects url characters', () => {
    const s = renderInline('[docs](https://x.io/a_b_c*d)', { ansi: false });
    assert.equal(s, 'docs (https://x.io/a_b_c*d)');
    assert.equal(renderInline('<https://x.io>', { ansi: false }), 'https://x.io');
    assert.ok(renderInline('[docs](u)').includes('\x1b[4m'));
  });
  it('honors backslash escapes and intraword underscores', () => {
    assert.equal(renderInline('\\*lit\\* snake_case_name', { ansi: false }), '*lit* snake_case_name');
  });
});

describe('renderMarkdown blocks', () => {
  it('renders headings (ATX and setext) without markers', () => {
    assert.deepEqual(lines('# Title\n\n### Sub ###'), ['Title', '', 'Sub']);
    assert.deepEqual(lines('Big\n==='), ['Big']);
    const ansi = renderMarkdown('# T', 40);
    assert.ok(ansi.includes('\x1b[1m') && ansi.includes('\x1b[4m'));
  });

  it('wraps paragraphs and joins soft line breaks', () => {
    assert.deepEqual(lines('alpha beta\ngamma delta epsilon', 16), ['alpha beta gamma', 'delta epsilon']);
  });

  it('separates blocks with exactly one blank line', () => {
    assert.deepEqual(lines('a\n\n\n\nb'), ['a', '', 'b']);
  });

  it('indents fenced code and never reflows it', () => {
    const out = lines('```js\nif (x) {\n  y  =  1;\n}\n```\nafter');
    assert.deepEqual(out, ['    if (x) {', '      y  =  1;', '    }', '', 'after']);
  });

  it('supports ~~~ fences and unclosed fences run to the end', () => {
    assert.deepEqual(lines('~~~\n# not a heading\n~~~'), ['    # not a heading']);
    assert.deepEqual(lines('```\nopen'), ['    open']);
  });

  it('hard-breaks overlong code lines inside the width', () => {
    const out = lines('```\n' + 'x'.repeat(20) + '\n```', 14);
    assert.deepEqual(out, ['    xxxxxxxxxx', '    xxxxxxxxxx']);
  });

  it('renders horizontal rules at full width', () => {
    assert.deepEqual(lines('---', 12), ['─'.repeat(12)]);
    assert.deepEqual(lines('* * *', 12), ['─'.repeat(12)]);
  });

  it('renders bullet lists with hanging indents', () => {
    const out = lines('- first item wraps here\n- second', 14);
    assert.deepEqual(out, ['• first item', '  wraps here', '• second']);
  });

  it('renders ordered lists, keeping the start number and aligning markers', () => {
    const md = Array.from({ length: 10 }, (_, k) => `${k + 1}. i${k + 1}`).join('\n');
    const out = lines(md);
    assert.equal(out[0], ' 1. i1');
    assert.equal(out[9], '10. i10');
    assert.deepEqual(lines('3. a\n4. b'), ['3. a', '4. b']);
  });

  it('nests lists with a different bullet and deeper hanging indent', () => {
    const out = lines('- top\n  - child wraps around here\n- next', 18);
    assert.deepEqual(out, ['• top', '  ◦ child wraps', '    around here', '• next']);
  });

  it('starts a new list when the marker kind changes', () => {
    assert.deepEqual(lines('- a\n1. b'), ['• a', '', '1. b']);
  });

  it('keeps fenced code inside list items', () => {
    const out = lines('- run:\n  ```\n  npm test\n  ```');
    assert.deepEqual(out, ['• run:', '      npm test']);
  });

  it('accepts lazy continuation lines in list items', () => {
    assert.deepEqual(lines('- one\ntwo'), ['• one two']);
  });

  it('renders blockquotes with a bar, wrapping inside the reduced width', () => {
    const out = lines('> quoted text that wraps', 14);
    assert.deepEqual(out, ['│ quoted text', '│ that wraps']);
  });

  it('nests blockquotes and allows lists inside them', () => {
    assert.deepEqual(lines('> a\n>\n> > b'), ['│ a', '│', '│ │ b']);
    assert.deepEqual(lines('> - x\n> - y'), ['│ • x', '│ • y']);
  });

  it('keeps every line within width, including styled ones', () => {
    const md = '# A heading that is quite long indeed\n\nSome **bold text that runs** on and *on* with `code` and [a link](https://example.com/very/long/path) too.\n\n> - quoted **list** item that is long\n\n```\n' + 'z'.repeat(80) + '\n```';
    for (const w of [20, 33, 50]) {
      for (const l of renderMarkdown(md, w).split('\n')) {
        assert.ok(visibleLength(l) <= w, `width ${w}: ${JSON.stringify(l)}`);
      }
    }
  });

  it('handles empty/nullish input, CRLF and tabs', () => {
    assert.equal(renderMarkdown('', 40), '');
    assert.equal(renderMarkdown(undefined, 40), '');
    assert.deepEqual(lines('a\r\nb\r\n\r\nc'), ['a b', '', 'c']);
    assert.deepEqual(lines('```\n\tx\n```'), ['        x']);
  });

  it('defaults width to 80 and clamps tiny widths', () => {
    assert.equal(renderMarkdown('---', undefined, { ansi: false }).length, 80);
    assert.equal(renderMarkdown('---').length > 80, true); // ANSI dim wrapper around 80 cols
    assert.equal(visibleLength(renderMarkdown('---')), 80);
    assert.equal(plain('---', 2).length, 10);
  });

  it('emits no escape codes with ansi:false', () => {
    const s = plain('# h\n\n**b** `c` [l](u)\n\n> q\n\n---\n\n```\nx\n```');
    assert.ok(!s.includes('\x1b'));
  });
});

describe('hyperlinks and baseDirs', () => {
  it('wraps [label](url), <autolinks>, and bare https?:// URLs in OSC 8', () => {
    const mdLink = renderInline('[docs](https://x.io/a_b)');
    assert.ok(mdLink.includes('\x1b]8;;https://x.io/a_b\x1b\\'));
    assert.ok(mdLink.includes('\x1b]8;;\x1b\\'));
    assert.equal(stripAnsi(mdLink), 'docs (https://x.io/a_b)');

    const auto = renderInline('<https://x.io/auto>');
    assert.ok(auto.startsWith('\x1b]8;;https://x.io/auto\x1b\\'));
    assert.ok(auto.endsWith('\x1b]8;;\x1b\\'));
    assert.equal(stripAnsi(auto), 'https://x.io/auto');

    const bare = renderInline('see https://x.io/a_(b). and `https://ignored.io`');
    assert.ok(bare.includes('\x1b]8;;https://x.io/a_(b)\x1b\\'));
    assert.ok(!bare.includes('\x1b]8;;https://ignored.io'));
    assert.equal(stripAnsi(bare), 'see https://x.io/a_(b). and https://ignored.io');
  });

  it('resolves relative targets against opts.baseDirs to file:/// URLs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-link-'));
    try {
      const d1 = path.join(tmp, 'd1');
      const d2 = path.join(tmp, 'd2');
      fs.mkdirSync(d1);
      fs.mkdirSync(d2);
      const target = path.join(d2, 'notes.md');
      fs.writeFileSync(target, 'hi');

      const out = renderInline('[notes](notes.md#L5)', { baseDirs: [d1, d2] });
      const expected = pathToFileURL(target).href + '#L5';
      assert.ok(out.includes(`\x1b]8;;${expected}\x1b\\`), `expected ${expected} in ${JSON.stringify(out)}`);
      assert.equal(stripAnsi(out), 'notes (notes.md#L5)');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('respects opts.hyperlinks and defaults it to ansi', () => {
    const noLinks = renderMarkdown('[docs](https://x.io) https://y.io', 40, { hyperlinks: false });
    assert.ok(noLinks.includes('\x1b[4m'));
    assert.ok(!noLinks.includes('\x1b]8;;'));

    const noAnsi = renderMarkdown('[docs](https://x.io) https://y.io', 40, { ansi: false });
    assert.ok(!noAnsi.includes('\x1b'));
  });
});

describe('renderMarkdown tables', () => {
  const plain = (text, width) => renderMarkdown(text, width, { ansi: false });

  it('aligns columns, keeps pipes in code or escaped, and ends at the next paragraph', () => {
    assert.equal(
      plain('intro\n| Name | N |\n| :--- | --: |\n| a \\| b | 1 |\n| `x|y` | 200 |\nafter', 40),
      ['intro', '', 'Name  │   N', '──────┼────', 'a | b │   1', 'x|y   │ 200', '', 'after'].join('\n'),
    );
  });

  it('wraps long cells inside their column and never exceeds the width', () => {
    const out = renderMarkdown(`| Wave | Task |\n|---|---|\n| 1 | **${'long words '.repeat(12)}** |\n| 2 | short |`, 50);
    const lines = out.split('\n').map(stripAnsi);
    assert.ok(lines.every((l) => l.length <= 50));
    assert.ok(lines.slice(3, 5).every((l) => l.includes('│')));
  });

  it('stacks rows as "Header: value" when columns would be too narrow', () => {
    const cell = 'some long text in here';
    const out = plain(`| A | B | C |\n|---|---|---|\n| ${cell} | ${cell} | ${cell} |`, 30);
    assert.equal(out, [`A: ${cell}`, `B: ${cell}`, `C: ${cell}`].join('\n'));
  });

  it('leaves piped text without a delimiter row alone', () => {
    assert.equal(plain('a | b\nc | d', 40), 'a | b c | d');
  });
});

describe('renderMarkdownCached', () => {
  it('matches renderMarkdown and caches up to 200 entries by width+text', () => {
    const a = renderMarkdownCached('hello **world**', 40);
    assert.equal(a, renderMarkdown('hello **world**', 40));
    assert.equal(renderMarkdownCached('hello **world**', 40), a);
    assert.notEqual(renderMarkdownCached('hello **world**', 12), renderMarkdownCached('hello', 12));

    for (let i = 0; i < 205; i++) {
      renderMarkdownCached(`item ${i}`, 40);
    }
    assert.equal(renderMarkdownCached('item 0', 40), renderMarkdown('item 0', 40));
  });
});

it('wrapped lines reopen each style as its own SGR sequence', () => {
  const out = renderMarkdown('[a-very-long-link-label.test.mjs](https://example.com)', 12, { ansi: true, hyperlinks: false });
  assert.ok(out.split('\n').length > 1);
  assert.doesNotMatch(out, /\x1b\[\d+;\d+m/);
});
