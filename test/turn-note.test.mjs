import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildTurnNote,
  LOOP_QUESTIONS_RULE,
  CHAT_REVIEW_RULE,
  skillBody,
  skillNote,
  skillRefs,
  STACK_PLAN_RULE,
} from '../src/app/turn-note.mjs';

it('requests target-only map refresh and architecture ownership for manual and auto plans', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'relie-map-'));
  try {
    const build = prompt => buildTurnNote({ workspace, prompt, includeNextSteps: true });
    assert.doesNotMatch(build('ordinary request'), /CODEMAP.md/);
    assert.match(build('/batch-plan x'), /targeted symbol searches/);
    assert.match(build('/batch-plan x'), /Planner fallback.*Preserve generated maps/);
    const tools = join(workspace, 'plugins', 'codemap', 'tools');
    mkdirSync(tools, { recursive: true });
    writeFileSync(join(tools, 'codemap.ps1'), '');
    for (const prompt of ['/batch-plan x', '/batch-plan --auto x']) {
      const note = build(prompt);
      // EDR first: even with a map tool present, never tell agents to run scripts.
      assert.doesNotMatch(note, /codemap\.ps|PowerShell/i);
      assert.match(note, /exactly one first-wave owner.*ARCHITECTURE\.md/);
      assert.match(note, /starting files and symbols/);
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

describe('skillRefs and skillBody', () => {
  it('parses /skill references and skips paths and reserved commands', () => {
    assert.deepEqual(skillRefs('Run /lint then /docs:plan. Ignore /api/v1 and /help'), [
      'lint',
      'docs:plan',
    ]);
  });

  it('strips YAML frontmatter from SKILL.md', () => {
    assert.equal(skillBody('---\nname: demo\n---\n\nDo the thing.'), 'Do the thing.');
    assert.equal(skillBody('Plain body'), 'Plain body');
  });
});

describe('buildTurnNote', () => {
  it('returns empty string when nothing applies', () => {
    assert.equal(buildTurnNote({ prompt: 'Hello' }), '');
  });

  it('includes approved folders, project context, brief, and /skill expansion', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-turn-note-'));
    try {
      mkdirSync(join(ws, 'library', 'Engineering'), { recursive: true });
      mkdirSync(join(ws, 'plugins', 'demo', 'skills', 'audit'), { recursive: true });
      writeFileSync(
        join(ws, 'plugins', 'demo', 'skills', 'audit', 'SKILL.md'),
        '---\nname: audit\n---\n\nInspect: $ARGUMENTS\n',
      );

      const note = buildTurnNote({
        workspace: ws,
        prompt: 'Check @relie-core /audit',
        project: 'Engineering',
        linked: [{ name: 'relie-core', path: 'C:\\repos\\relie-core' }],
        brief: 'project: Engineering\ngoal #1 [open]',
      });

      assert.match(note, /Approved project folders & repositories/);
      assert.match(note, /"relie-core" \(path: C:\\repos\\relie-core\)/);
      assert.match(note, /Project context: This task is assigned to project "Engineering"\./);
      assert.match(note, /library\/Engineering\/README\.md/);
      assert.match(note, /State of "Engineering":\nproject: Engineering/);
      assert.match(note, /### Skill \/audit/);
      assert.match(note, /Inspect: Check @relie-core \/audit/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('includes goal metadata and clips prior session summaries without over-saturating', () => {
    const longLast = 'word '.repeat(80);
    const note = buildTurnNote({
      goal: {
        id: 42,
        status: 'working',
        title: 'Fix goal context',
        doneWhen: 'New sessions inherit goal metadata',
        nonGoals: 'Full transcript dumps',
      },
      priorSessions: [
        { id: 's1', status: 'idle', title: 'First pass', last: longLast },
        { id: 's2', status: 'idle', shortTitle: 'Second pass', last: 'Added helper' },
        { id: 's3', status: 'closed', title: 'Third pass', last: '' },
        { id: 's4', status: 'closed', title: 'Fourth pass should be omitted', last: 'Ignored' },
      ],
    });

    assert.match(note, /Goal context:\nGoal #42 \[working\]: Fix goal context/);
    assert.match(note, /Done when: New sessions inherit goal metadata/);
    assert.match(note, /Non-goals: Full transcript dumps/);
    assert.match(note, /Recent sessions in this goal:/);
    assert.match(note, /- \[idle\] First pass: .*\u2026$/m);
    assert.match(note, /- \[idle\] Second pass: Added helper/);
    assert.match(note, /- \[closed\] Third pass: \(no output yet\)/);
    assert.doesNotMatch(note, /Fourth pass should be omitted/);
  });

  it('appends brainBlock when provided, skips when blank, and ignores legacy memoriesBlock/playbookBlock/playbook', () => {
    assert.equal(buildTurnNote({ brainBlock: '   ' }), '');
    assert.equal(
      buildTurnNote({
        memoriesBlock: '## Memories\n- Legacy memory',
        playbookBlock: '## Playbook\n- Legacy playbook',
        playbook: [{ kind: 'rule', title: 'Legacy entry', body: 'Should not inject' }],
      }),
      '',
    );

    const note = buildTurnNote({
      brief: 'project: Core',
      memoriesBlock: '## Memories\n- Legacy memory',
      playbookBlock: '## Playbook\n- Legacy playbook',
      brainBlock: '## Playbook & Brain context\n- [B#1] (rule) Prefer node:test',
    });
    assert.match(note, /State of ".*":\nproject: Core/);
    assert.match(note, /\n\n## Playbook & Brain context\n- \[B#1\] \(rule\) Prefer node:test$/);
    assert.doesNotMatch(note, /Legacy memory/);
    assert.doesNotMatch(note, /Legacy playbook/);
  });

  it('scans learned-skills and appends memory CLI note when /remember is invoked', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-turn-note-learned-'));
    try {
      mkdirSync(join(ws, 'learned-skills', 'triage'), { recursive: true });
      writeFileSync(
        join(ws, 'learned-skills', 'triage', 'SKILL.md'),
        '---\nname: triage\n---\n\nTriage: $ARGUMENTS\n',
      );

      const learnedNote = buildTurnNote({ workspace: ws, prompt: 'Run /triage on bug' });
      assert.match(learnedNote, /### Skill \/triage/);
      assert.match(learnedNote, /Triage: Run \/triage on bug/);
      assert.doesNotMatch(learnedNote, /relie memory/);

      const rememberNote = skillNote(ws, '/remember always run tests');
      assert.match(rememberNote, /relie memory save\|list\|rm/);
      assert.match(rememberNote, /relie memory save/);
      assert.match(rememberNote, /relie memory list/);
      assert.match(rememberNote, /relie memory rm/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('includes the max 5-minute background/test timeout rule when includeNextSteps is enabled', () => {
    const note = buildTurnNote({ prompt: 'Run tests', includeNextSteps: true });
    assert.match(note, /System rule \(max 5-minute timeout\)/);
    assert.match(note, /cancel\/kill it, inspect its logs/);
  });

  it('includes goal.context references and multi-line notes without 240-char truncation', () => {
    const longContext = `QA: https://qa.example/release\n${'r'.repeat(2100)}`;
    const longNote = `Line 1: https://notes.example/1\nLine 2: ${'n'.repeat(400)}`;
    const note = buildTurnNote({
      goal: { id: 12, status: 'working', title: 'QA Release', context: longContext },
      goalNotes: [{ data: longNote }],
    });

    assert.match(note, /Goal references & release info/);
    assert.match(note, /QA: https:\/\/qa\.example\/release/);
    assert.match(note, /- Line 1: https:\/\/notes\.example\/1\n  Line 2: n{400}/);
  });

  it('includes LOOP_QUESTIONS_RULE only when loop is set', () => {
    const withoutLoop = buildTurnNote({ prompt: 'Hello', brief: 'project: Core' });
    assert.doesNotMatch(withoutLoop, /<loop-questions>/);

    const withLoop = buildTurnNote({ loop: { currentStep: 0 } });
    assert.ok(withLoop.includes(LOOP_QUESTIONS_RULE));
    assert.match(withLoop, /<loop-questions>/);
  });

  it('does not inject legacy playbookBlock or playbook entries even when brainBlock is absent', () => {
    const note = buildTurnNote({
      project: 'Engineering',
      linked: [{ name: 'relie-core', path: 'C:\\repos\\relie-core' }],
      goal: { id: 10, status: 'working', title: 'Add playbook', project: 'Engineering' },
      loop: { templateId: 3, currentStep: 1 },
      loopTemplate: {
        id: 3,
        name: 'delivery',
        steps: [{ id: 'plan' }, { id: 'verify' }],
      },
      playbookBlock: '## Playbook\n\n### Rules (must follow)\n- Always verify',
      playbook: [
        { kind: 'rule', goalId: 10, title: 'Goal rule', body: 'Check all scopes' },
      ],
    });

    assert.doesNotMatch(note, /## Playbook/);
    assert.doesNotMatch(note, /Always verify/);
    assert.doesNotMatch(note, /Goal rule/);
  });

  it('appends STACK_PLAN_RULE on /batch-plan turns only when stackedPrs is enabled and reflects stackMaxFiles', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-turn-note-stack-'));
    try {
      // Off by default
      const offNote = buildTurnNote({ workspace: ws, prompt: '/batch-plan ship it', includeNextSteps: true });
      assert.equal(offNote.includes(STACK_PLAN_RULE), false);
      assert.doesNotMatch(offNote, /\*\*Landing:\*\* stacked/);

      // Enabled with default maxFiles (30) matches STACK_PLAN_RULE
      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ stackedPrs: true }));
      const defaultNote = buildTurnNote({ workspace: ws, prompt: '/batch-plan ship it', includeNextSteps: true });
      assert.ok(defaultNote.includes(STACK_PLAN_RULE));
      assert.match(defaultNote, /more than 30 files/);
      assert.match(defaultNote, /sequential waves \(implementation, then tests, then wiring\)/);
      assert.match(defaultNote, /\*\*Landing:\*\* stacked/);

      // Non-/batch-plan turns do not get STACK_PLAN_RULE even when enabled
      const ordinary = buildTurnNote({ workspace: ws, prompt: 'Just fix a bug', includeNextSteps: true });
      assert.equal(ordinary.includes(STACK_PLAN_RULE), false);
      assert.doesNotMatch(ordinary, /\*\*Landing:\*\* stacked/);

      // Custom stackMaxFiles updates the limit in the rule
      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ stackedPrs: true, stackMaxFiles: 12 }));
      const customNote = buildTurnNote({ workspace: ws, prompt: '/batch-plan --auto big refactor', includeNextSteps: true });
      assert.match(customNote, /more than 12 files/);
      assert.match(customNote, /12-file limit/);
      assert.match(customNote, /sequential waves \(implementation, then tests, then wiring\)/);
      assert.match(customNote, /\*\*Landing:\*\* stacked/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('chat review rule', () => {
  it('is opt-in and keeps batch rules intact', () => {
    assert.doesNotMatch(buildTurnNote({ prompt: 'hi' }), /<review>/);
    const note = buildTurnNote({ prompt: 'hi', includeChatReview: true });
    assert.ok(note.includes(CHAT_REVIEW_RULE));
    assert.doesNotMatch(note, /<next-steps>\n- \[W1\]/);
  });
});
