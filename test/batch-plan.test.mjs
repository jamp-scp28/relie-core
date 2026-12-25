import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  applyPlanToTasks,
  extractExpectedResult,
  extractLanding,
  extractLayers,
  extractSizeBudget,
  extractTargetRepo,
  extractWavePlan,
  planFromTurns,
  validateLayers,
} from '../src/domain/batch-plan.mjs';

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

  it('reads the <details> "## Expected Result :: summary" form of a sectioned reply (goal #173 regression)', () => {
    const reply = [
      '<details>',
      '## Expected Result :: what exists when all waves finish',
      '[R1] Card outcomes are logged. ([U6870])',
      '[R2] Free chat is classified; "nah ... fine for now" → changed mind.',
      '## Earlier turns :: not part of this batch',
      '[U6863] UNRELATED: research only.',
      '</details>',
    ].join('\n');
    assert.equal(extractExpectedResult(reply), '[R1] Card outcomes are logged. ([U6870])\n[R2] Free chat is classified; "nah ... fine for now" → changed mind.');
    assert.equal(extractExpectedResult('## Why the Expected Result changed :: notes\n- x'), '');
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

describe('extractLayers', () => {
  it('reads **Layers:** header with single waves and wave ranges', () => {
    const text = '**Layers:** 1. Domain (W1) · 2. UI & Tests (W2-W3)';
    assert.deepEqual(extractLayers(text), [
      { index: 1, name: 'Domain', waves: [1] },
      { index: 2, name: 'UI & Tests', waves: [2, 3] },
    ]);
  });

  it('falls back to a Layer table column', () => {
    const text = [
      '| Wave | Layer | Task | Owned Files |',
      '|---|---|---|---|',
      '| 1 | 1. Core | Schema | `src/a.mjs` |',
      '| 2 | 2. API | Routes | `src/b.mjs` |',
      '| 3 | 2. API | Tests | `test/b.test.mjs` |',
    ].join('\n');
    const rows = extractWavePlan(text);
    assert.equal(rows[0].layer, '1. Core');
    assert.deepEqual(extractLayers(text, rows), [
      { index: 1, name: 'Core', waves: [1] },
      { index: 2, name: 'API', waves: [2, 3] },
    ]);
  });

  it('falls back to layer in <wave-plan> JSON', () => {
    const text = [
      '<wave-plan>',
      JSON.stringify({
        tasks: [
          { wave: 1, layer: 'Domain', task: 'Model', ownedFiles: ['src/m.mjs'] },
          { wave: 2, layer: 'UI', task: 'View', ownedFiles: ['src/v.mjs'] },
        ],
      }),
      '</wave-plan>',
    ].join('\n');
    const rows = extractWavePlan(text);
    assert.deepEqual(extractLayers(text, rows), [
      { index: 1, name: 'Domain', waves: [1] },
      { index: 2, name: 'UI', waves: [2] },
    ]);
  });
});

describe('validateLayers', () => {
  it('accepts empty layers as optional', () => {
    assert.deepEqual(validateLayers([], [{ wave: 1 }, { wave: 2 }]), { ok: true, errors: [] });
  });

  it('accepts ascending, contiguous layers covering every wave once', () => {
    const layers = [
      { index: 1, name: 'Core', waves: [1] },
      { index: 2, name: 'UI', waves: [2, 3] },
    ];
    assert.deepEqual(validateLayers(layers, [{ wave: 1 }, { wave: 2 }, { wave: 3 }]), { ok: true, errors: [] });
  });

  it('rejects missing waves, duplicate waves, out-of-order waves, and gaps', () => {
    const dup = validateLayers(
      [
        { index: 1, name: 'A', waves: [1, 2] },
        { index: 2, name: 'B', waves: [2, 3] },
      ],
      [{ wave: 1 }, { wave: 2 }, { wave: 3 }],
    );
    assert.equal(dup.ok, false);
    assert.ok(dup.errors.some((e) => /multiple layers/i.test(e)));

    const missing = validateLayers(
      [{ index: 1, name: 'A', waves: [1] }],
      [{ wave: 1 }, { wave: 2 }],
    );
    assert.equal(missing.ok, false);
    assert.ok(missing.errors.some((e) => /Wave 2 is not assigned/i.test(e)));

    const nonAsc = validateLayers(
      [
        { index: 1, name: 'A', waves: [2] },
        { index: 2, name: 'B', waves: [1] },
      ],
      [{ wave: 1 }, { wave: 2 }],
    );
    assert.equal(nonAsc.ok, false);
    assert.ok(nonAsc.errors.some((e) => /ascending/i.test(e)));

    const gap = validateLayers(
      [
        { index: 1, name: 'A', waves: [1] },
        { index: 2, name: 'B', waves: [3] },
      ],
      [{ wave: 1 }, { wave: 3 }],
    );
    assert.equal(gap.ok, false);
    assert.ok(gap.errors.some((e) => /contiguous/i.test(e)));
  });
});

describe('extractLanding with layers', () => {
  it('returns stack when 2 or more layers exist', () => {
    const twoLayers = '**Layers:** 1. Core (W1) · 2. UI (W2)\n**Landing:** pr';
    assert.equal(extractLanding(twoLayers), 'stack');
    const oneLayer = '**Layers:** 1. Core (W1)\n**Landing:** pr';
    assert.equal(extractLanding(oneLayer), 'pr');
  });
});

describe('extractSizeBudget', () => {
  it('reads **Size Budget:** N files, N lines and generated globs', () => {
    const text = [
      '**Size Budget:** 12 files, 450 lines',
      '**Generated:** `*.Designer.cs`, `*.g.cs`',
    ].join('\n');
    assert.deepEqual(extractSizeBudget(text), {
      files: 12,
      lines: 450,
      generated: ['*.Designer.cs', '*.g.cs'],
    });
  });

  it('reads JSON budget from <wave-plan> and returns null when absent', () => {
    const text = [
      '<wave-plan>',
      JSON.stringify({
        budget: { files: 8, lines: 300, generated: ['dist/**'] },
        tasks: [{ wave: 1, task: 'Build', ownedFiles: ['src/a.mjs'] }],
      }),
      '</wave-plan>',
    ].join('\n');
    assert.deepEqual(extractSizeBudget(text), {
      files: 8,
      lines: 300,
      generated: ['dist/**'],
    });
    assert.equal(extractSizeBudget('plain text without budget'), null);
  });
});

describe('planFromTurns with layers and budget', () => {
  it('returns layers, layerErrors, budget, and stack landing for multi-layer plans', () => {
    const text = [
      '**Target Repository:** `relie-core`',
      '**Layers:** 1. Domain (W1) · 2. CLI (W2-W3)',
      '**Size Budget:** 10 files, 400 lines',
      '<wave-plan>',
      JSON.stringify({
        tasks: [
          { wave: 1, task: 'Domain', ownedFiles: ['src/a.mjs'] },
          { wave: 2, task: 'CLI 1', ownedFiles: ['src/b.mjs'] },
          { wave: 3, task: 'CLI 2', ownedFiles: ['src/c.mjs'] },
        ],
      }),
      '</wave-plan>',
    ].join('\n');
    const plan = planFromTurns([{ role: 'assistant', text }]);
    assert.equal(plan.landing, 'stack');
    assert.deepEqual(plan.layers, [
      { index: 1, name: 'Domain', waves: [1] },
      { index: 2, name: 'CLI', waves: [2, 3] },
    ]);
    assert.deepEqual(plan.layerErrors, []);
    assert.deepEqual(plan.budget, { files: 10, lines: 400, generated: [] });
  });
});

describe('sectioned-reply batch plans', () => {
  const reply = [
    '<reply id="p" rev="1" sections="tldr,bullets,comparison">',
    '<tldr>',
    'Target repository: relie-core.',
    '</tldr>',
    '<bullets title="What you are approving (Expected Result)">',
    '- [R1] Desk rules exist.',
    '- [R2] Settings list apps.',
    '</bullets>',
    '<comparison title="Wave-by-wave plan">',
    '| Task | Wave | Owned files | Expected outcome | Verification |',
    '|---|---|---|---|---|',
    '| T1 Desk rules | W1 | src/domain/desk.mjs | [R1] rules text | node --test test/desk-domain.test.mjs |',
    '| T2 Desk apps | W1 | src/infra/settings.mjs | [R2] app list | node --test test/desk-settings.test.mjs |',
    '</comparison>',
    '</reply>',
  ].join('\n');

  it('reads Expected Result from a section title and stops at the closing tag', () => {
    assert.equal(extractExpectedResult(reply), '- [R1] Desk rules exist.\n- [R2] Settings list apps.');
  });

  it('pairs [Rn]-tagged next steps with their table rows', () => {
    const tasks = applyPlanToTasks([
      { wave: 1, title: 'Create src/domain/desk.mjs', prompt: '[W1] Create `src/domain/desk.mjs` rules [R1]' },
      { wave: 1, title: 'Desk apps setting', prompt: '[W1] Add desk apps to `src/infra/settings.mjs` [R2]' },
    ], extractWavePlan(reply));
    assert.deepEqual(tasks.map((t) => [t.expectedOutcome, t.verification]), [
      ['[R1] rules text', 'node --test test/desk-domain.test.mjs'],
      ['[R2] app list', 'node --test test/desk-settings.test.mjs'],
    ]);
  });
});

it('selects the actual requirements over examples and parser commentary', () => {
  const label = '<bullets title="Expected Result">\n- [R1] real result\n</bullets>';
  const notes = '## Parser fix :: Expected Result in sectioned replies\n- Test changes';
  assert.equal(extractExpectedResult(['~~~','## Expected Result','example','~~~',notes,label,notes].join('\n')), '- [R1] real result');
  assert.equal(extractExpectedResult(notes), '');
});
