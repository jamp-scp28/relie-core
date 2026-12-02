import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTranscriptLines,
  createTranscriptCache,
  findTranscriptMatches,
  findTurnOffsets,
  lastAssistantReply,
} from '../src/app/views/transcript.mjs';
import { stripAnsi } from '../src/app/markdown.mjs';

describe('findTurnOffsets', () => {
  it('returns [] for empty or non-array turns', () => {
    assert.deepEqual(findTurnOffsets([]), []);
    assert.deepEqual(findTurnOffsets(null), []);
    assert.deepEqual(findTurnOffsets(undefined), []);
  });

  it('returns exact 0-based starting line indices matching buildTranscriptLines', () => {
    const turns = [
      { role: 'user', text: 'First question that wraps across multiple lines at narrow width.' },
      { role: 'assistant', text: 'Line one.\n\nLine two.' },
      { role: 'tool', text: 'done' },
    ];
    const width = 30;
    const lines = buildTranscriptLines(turns, width);
    const offsets = findTurnOffsets(turns, width);

    assert.equal(offsets.length, 3);
    assert.equal(offsets[0], 0);
    assert.match(stripAnsi(lines[offsets[0]]), /^▎ First question/);
    assert.equal(lines[offsets[1] - 1], '');
    assert.match(stripAnsi(lines[offsets[1]]), /^● Line one\./);
    assert.equal(lines[offsets[2] - 1], '');
    assert.match(stripAnsi(lines[offsets[2]]), /^· done/);
  });

  it('works with createTranscriptCache and updates when width or turns change', () => {
    const cache = createTranscriptCache();
    const turns = [
      { role: 'user', text: 'Hello world from the user turn' },
      { role: 'assistant', text: 'Assistant reply here' },
    ];

    const lines40 = buildTranscriptLines(turns, 40, { cache });
    const offsets40 = findTurnOffsets(turns, 40, { cache });
    assert.equal(offsets40.length, 2);
    assert.match(stripAnsi(lines40[offsets40[1]]), /^● Assistant reply/);

    const offsets16 = findTurnOffsets(turns, 16, { cache });
    const lines16 = buildTranscriptLines(turns, 16, { cache });
    assert.ok(offsets16[1] > offsets40[1]);
    assert.match(stripAnsi(lines16[offsets16[1]]), /^● Assistant/);
  });
});

describe('findTranscriptMatches', () => {
  it('returns [] for empty lines or empty/missing query', () => {
    assert.deepEqual(findTranscriptMatches([], 'hello'), []);
    assert.deepEqual(findTranscriptMatches(null, 'hello'), []);
    assert.deepEqual(findTranscriptMatches(['hello'], ''), []);
    assert.deepEqual(findTranscriptMatches(['hello'], null), []);
    assert.deepEqual(findTranscriptMatches(['hello'], undefined), []);
  });

  it('matches case-insensitively across visible text while ignoring ANSI and OSC-8 sequences', () => {
    const turns = [
      { role: 'user', text: 'Check **AuthToken** handling' },
      { role: 'assistant', text: 'See `authtoken` in config.' },
      { role: 'system', text: 'unrelated line' },
    ];
    const lines = [
      ...buildTranscriptLines(turns, 80),
      '\x1b]8;;file:///secret/hidden-url\x07visible-link\x1b]8;;\x07',
    ];

    const tokenMatches = findTranscriptMatches(lines, 'AUTHTOKEN');
    assert.equal(tokenMatches.length, 2);
    assert.match(stripAnsi(lines[tokenMatches[0]]), /AuthToken/);
    assert.match(stripAnsi(lines[tokenMatches[1]]), /authtoken/);

    assert.deepEqual(findTranscriptMatches(lines, 'VISIBLE-LINK'), [lines.length - 1]);

    // Must not match ANSI SGR parameters like "36m" or OSC-8 hidden target URLs.
    assert.deepEqual(findTranscriptMatches(lines, '36m'), []);
    assert.deepEqual(findTranscriptMatches(lines, 'hidden-url'), []);
  });
});

describe('lastAssistantReply', () => {
  it('returns empty string when there is no assistant reply', () => {
    assert.equal(lastAssistantReply([]), '');
    assert.equal(lastAssistantReply(null), '');
    assert.equal(lastAssistantReply([{ role: 'user', text: 'hi' }, { role: 'tool', text: 'ok' }]), '');
    assert.equal(lastAssistantReply([{ role: 'assistant', text: '   \n  ' }]), '');
  });

  it('returns the latest non-empty assistant turn text', () => {
    const turns = [
      { role: 'user', text: 'first' },
      { role: 'assistant', text: 'older reply' },
      { role: 'user', text: 'second' },
      { role: 'Assistant', text: '  latest reply\nwith details' },
      { role: 'assistant', text: '   ' },
      { role: 'tool', text: 'tool output' },
    ];
    assert.equal(lastAssistantReply(turns), '  latest reply\nwith details');
  });
});
