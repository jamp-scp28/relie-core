import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lastAssistantReply, renderChat } from '../src/app/chat.mjs';
import { blockViewKey, blockViewState, extractCodeBlocks } from '../src/app/views/blocks.mjs';
import { stringWidth } from '../src/app/term/width.mjs';

const turns = [
  { role: 'user', text: 'run it' },
  { role: 'agent', text: 'Use this:\n\n```sh\nnpm test\n```\n\nDone.' },
  { role: 'user', text: 'thanks' },
];

describe('replies saved by the Relie server', () => {
  it('count as the last reply', () => {
    assert.equal(lastAssistantReply(turns), turns[1].text);
  });
});

describe('copy blocks', () => {
  it('extracts fenced code without the fences', () => {
    assert.deepEqual(extractCodeBlocks('  ```js\n  a();\n    b();\n  ```'), [{ lang: 'js', text: 'a();\n  b();' }]);
  });

  it('opens on the latest reply and steps to its code block', () => {
    const state = blockViewState(turns);
    assert.equal(blockViewKey(state, 'y', { name: 'y' }).action.text, turns[1].text);
    const next = blockViewKey(state, undefined, { name: 'down' }).state;
    assert.equal(blockViewKey(next, '\r', { name: 'return' }).action.text, 'npm test');
    assert.deepEqual(blockViewKey(next, undefined, { name: 'escape' }).action, { type: 'close' });
    assert.equal(blockViewState([]), null);
  });
});

describe('chat frame', () => {
  it('never exceeds the terminal with emoji, tabs or a multi-line status', () => {
    const frame = renderChat({
      turns: [{ role: 'user', text: `${'🎉'.repeat(90)}\n\n\`\`\`\n\tx\t${'y'.repeat(90)}\n\`\`\`` }],
      input: { text: 'a\tb\t'.repeat(40), sel: 0, dismissed: -1 },
      status: 'Not sent:\nboom\nagain',
      width: 60,
      height: 30,
    }).split('\n');
    assert.equal(frame.length, 30);
    for (const line of frame) {
      assert.ok(!line.includes('\t'), JSON.stringify(line));
      assert.ok(stringWidth(line) <= 60, JSON.stringify(line));
    }
  });
});
