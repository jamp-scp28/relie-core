import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTurnNote, skillBody, skillRefs } from '../src/app/turn-note.mjs';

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
});
