import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { applyPlanToTasks, extractExpectedResult, extractLanding, extractTargetRepo, extractWavePlan, planFromTurns } from '../src/domain/batch-plan.mjs';

describe('extractTargetRepo', () => {
  it('reads the **Target Repository:** line in its common shapes', () => {
    assert.equal(extractTargetRepo('**Target Repository:** `relie-core` (`C:\\repos\\relie-core`, base `main`)'), 'relie-core');
    assert.equal(extractTargetRepo('- **Target Repository:** relie-core, base main'), 'relie-core');
    assert.equal(extractTargetRepo('Target Repo: flowmap'), 'flowmap');
  });

  it('falls back to the repo most wave-plan rows name, else empty', () => {
    assert.equal(extractTargetRepo('no header', [{ repo: 'a' }, { repo: 'b' }, { repo: 'b' }]), 'b');
    assert.equal(extractTargetRepo('no header', []), '');
  });

  it('planFromTurns exposes targetRepo and keeps wave-plan repo per row', () => {
    const text = [
      '**Target Repository:** `relie-core`',
      '<wave-plan>',
      '[{"wave":1,"task":"Do it","repo":"relie-core","ownedFiles":["a.mjs"]}]',
      '</wave-plan>',
    ].join('\n');
    const plan = planFromTurns([{ role: 'assistant', text }]);
    assert.equal(plan.targetRepo, 'relie-core');
    assert.equal(plan.landing, '');
    assert.equal(plan.rows[0].repo, 'relie-core');
  });
});

describe('extractLanding', () => {
  it('reads **Landing:** stacked|pr|merge in common markdown shapes', () => {
    assert.equal(extractLanding('**Landing:** stacked'), 'stack');
    assert.equal(extractLanding('- **Landing:** `stacked` (1 PR per wave)'), 'stack');
    assert.equal(extractLanding('**Landing:** stack'), 'stack');
    assert.equal(extractLanding('**Landing:** pr'), 'pr');
    assert.equal(extractLanding('Landing: PR'), 'pr');
    assert.equal(extractLanding('**Landing:** merge'), 'merge');
    assert.equal(extractLanding('**Landing:** unknown'), '');
    assert.equal(extractLanding('no landing line'), '');
  });

  it('planFromTurns returns landing from the selected plan turn', () => {
    const text = [
      '**Target Repository:** `relie-core`',
      '**Landing:** stacked',
      '<wave-plan>',
      '[{"wave":1,"task":"Do it","ownedFiles":["a.mjs"]}]',
      '</wave-plan>',
    ].join('\n');
    const plan = planFromTurns([{ role: 'assistant', text }]);
    assert.equal(plan.landing, 'stack');
  });
});

const PLAN = `Some analysis first.

---

**Target Repository:** \`relie-core\`

**What You Are Approving (Expected Result):**
- Links in chat become clickable.
- In the Files tab, Enter on a \`.md\` file shows it rendered.

- Everything stays on \`relie/goal-*\` until you approve the merge.

## Wave-by-Wave Plan

| Wave | Task | Owned Files | Expected Outcome | Verification |
|---|---|---|---|---|
| 1 | OSC 8 in markdown | \`src/app/markdown.mjs\`, \`test/markdown.test.mjs\` | Links get OSC 8 wrappers | \`node --test test/markdown.test.mjs\` |
| Wave 1 | Link picker | \`src/app/views/link-picker.mjs\` | Pure picker \`a|b\` state | node --test |
| 2 | Wire chat | src/app/chat.mjs, test/chat-links.test.mjs | Ctrl+O opens picker | full suite |
`;

describe('extractExpectedResult', () => {
  it('reads the bullets under a bold label, across a blank line between bullets, up to the next heading', () => {
    assert.equal(
      extractExpectedResult(PLAN),
      [
        '- Links in chat become clickable.',
        '- In the Files tab, Enter on a `.md` file shows it rendered.',
        '- Everything stays on `relie/goal-*` until you approve the merge.',
      ].join('\n'),
    );
  });

  it('reads a heading form and inline text, and returns empty when absent', () => {
    assert.equal(extractExpectedResult('### What You Are Approving (Expected Result)\n- a\n- b\n\n### Next\n- c'), '- a\n- b');
    assert.equal(extractExpectedResult('**Expected Result:** it just works\n\n**Target:** x'), 'it just works');
    assert.equal(extractExpectedResult('no plan here'), '');
  });
});

describe('extractWavePlan', () => {
  it('parses the wave table by header names, keeps pipes inside code, splits owned files', () => {
    const rows = extractWavePlan(PLAN);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[0], {
      wave: 1,
      task: 'OSC 8 in markdown',
      ownedFiles: ['src/app/markdown.mjs', 'test/markdown.test.mjs'],
      expectedOutcome: 'Links get OSC 8 wrappers',
      verification: '`node --test test/markdown.test.mjs`',
    });
    assert.equal(rows[1].wave, 1);
    assert.equal(rows[1].expectedOutcome, 'Pure picker `a|b` state');
    assert.deepEqual(rows[2].ownedFiles, ['src/app/chat.mjs', 'test/chat-links.test.mjs']);
    assert.deepEqual(extractWavePlan('| a | b |\n|---|---|\n| 1 | 2 |'), []);
  });
});

describe('planFromTurns', () => {
  it('uses the newest assistant turn holding a plan and ignores user turns', () => {
    const turns = [
      { role: 'assistant', text: '**Expected Result:**\n- old' },
      { role: 'assistant', text: PLAN },
      { role: 'user', text: '**Expected Result:**\n- from user' },
      { role: 'assistant', text: 'Launched the batch.' },
    ];
    const plan = planFromTurns(turns);
    assert.match(plan.expectedResult, /Links in chat/);
    assert.equal(plan.rows.length, 3);
    assert.equal(planFromTurns([{ role: 'assistant', text: 'hi' }]), null);
    assert.equal(planFromTurns(null), null);
  });
});

describe('applyPlanToTasks', () => {
  it('pairs tasks with rows of the same wave by owned files and words, not by position', () => {
    const rows = extractWavePlan(PLAN);
    const tasks = [
      { id: 1, wave: 1, title: 'Picker', prompt: 'Create `src/app/views/link-picker.mjs` with pure state.' },
      { id: 2, wave: 1, title: 'Markdown', prompt: 'Add OSC 8 wrappers to src/app/markdown.mjs' },
      { id: 3, wave: 2, title: 'Chat', prompt: 'Wire Ctrl+O in src/app/chat.mjs' },
      { id: 4, wave: 3, title: 'Unrelated', prompt: 'nothing in common' },
    ];
    const out = applyPlanToTasks(tasks, rows);
    assert.equal(out[0].expectedOutcome, 'Pure picker `a|b` state');
    assert.deepEqual(out[1].ownedFiles, ['src/app/markdown.mjs', 'test/markdown.test.mjs']);
    assert.equal(out[2].verification, 'full suite');
    assert.equal(out[3], tasks[3]);
  });

  it('keeps values the task already has', () => {
    const rows = extractWavePlan(PLAN);
    const [t] = applyPlanToTasks(
      [{ wave: 1, prompt: 'src/app/markdown.mjs', expectedOutcome: 'mine', ownedFiles: ['x.mjs'] }],
      rows,
    );
    assert.equal(t.expectedOutcome, 'mine');
    assert.deepEqual(t.ownedFiles, ['x.mjs']);
    assert.equal(t.verification, '`node --test test/markdown.test.mjs`');
  });
});
