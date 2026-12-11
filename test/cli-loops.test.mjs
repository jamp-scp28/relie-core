import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HELP_TEXT, parseCliArgs } from '../src/api/cli/args.mjs';
import { isReadOnlyCommand } from '../src/api/cli/commands.mjs';
import { runCli } from '../src/api/cli/index.mjs';
import { DEFAULT_HARD_STOPS } from '../src/domain/coordinator.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { attachGoalLoop, getGoalLoop, getLoopTemplate } from '../src/infra/db/loops.mjs';
import { openDb } from '../src/infra/db/mod.mjs';
import { addEntry, getEntry, listEntries } from '../src/infra/db/playbook.mjs';
import { recordSessionOrigin, recordTurnAuthor } from '../src/infra/db/provenance.mjs';
import { createRetro, getRetro } from '../src/infra/db/retros.mjs';
import { addTurn, createSession, setStatus } from '../src/infra/db/sessions.mjs';
import { createFixture, SCHEMA_SQL, SCHEMA_VERSION } from './fixtures/schema.mjs';

function makeStream() {
  let buf = '';
  return {
    write(chunk) {
      buf += String(chunk);
    },
    toString() {
      return buf;
    },
  };
}

async function invoke(db, argv, extra = {}) {
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runCli(argv, { db, stdout, stderr, ...extra });
  return { code, stdout: stdout.toString(), stderr: stderr.toString() };
}

describe('CLI loop and postmortem args & readonly classification', () => {
  it('registers loop, playbook, and postmortem in HELP_TEXT, parseCliArgs, and isReadOnlyCommand', () => {
    assert.match(HELP_TEXT, /session <id> \[--full\]/);
    assert.match(HELP_TEXT, /loop list\|show\|add\|edit\|rm\|attach <goalId> <loop>/);
    assert.match(HELP_TEXT, /retro <loop>/);
    assert.match(HELP_TEXT, /retro-apply <retroId>/);
    assert.match(HELP_TEXT, /retro list\|show <id>\|evidence <id>\|goal <goalId>/);
    assert.match(HELP_TEXT, /revisions <loop>/);
    assert.match(HELP_TEXT, /restore <loop> <rev>/);
    assert.match(HELP_TEXT, /playbook list\|add\|edit\|retire/);
    assert.match(HELP_TEXT, /postmortem list\|add\|edit\|evaluate\|rm/);

    assert.equal(isReadOnlyCommand(['loop', 'list']), true);
    assert.equal(isReadOnlyCommand(['loop', 'show']), true);
    assert.equal(isReadOnlyCommand(['loop', 'revisions']), true);
    assert.equal(isReadOnlyCommand(['loop', 'add']), false);
    assert.equal(isReadOnlyCommand(['loop', 'edit']), false);
    assert.equal(isReadOnlyCommand(['loop', 'rm']), false);
    assert.equal(isReadOnlyCommand(['loop', 'attach']), false);
    assert.equal(isReadOnlyCommand(['loop', 'retro']), false);
    assert.equal(isReadOnlyCommand(['loop', 'retro-apply']), false);
    assert.equal(isReadOnlyCommand(['loop', 'restore']), false);
    assert.equal(isReadOnlyCommand(['retro', 'list']), false);
    assert.equal(isReadOnlyCommand(['retro', 'show']), false);
    assert.equal(isReadOnlyCommand(['retro', 'evidence']), false);
    assert.equal(isReadOnlyCommand(['retro', 'goal']), false);

    assert.equal(isReadOnlyCommand(['postmortem', 'list']), true);
    assert.equal(isReadOnlyCommand(['postmortem', 'add']), false);
    assert.equal(isReadOnlyCommand(['postmortem', 'edit']), false);
    assert.equal(isReadOnlyCommand(['postmortem', 'evaluate']), false);
    assert.equal(isReadOnlyCommand(['postmortem', 'rm']), false);

    const loopAdd = parseCliArgs([
      'loop',
      'add',
      'triage',
      '--description',
      'Triage issues',
      '--steps',
      'scan,act',
      '--done-when',
      'Inbox empty',
      '--hard-stops',
      '["failures>=3"]',
      '--json',
    ]);
    assert.deepEqual(loopAdd.positionals, ['loop', 'add', 'triage']);
    assert.equal(loopAdd.values.description, 'Triage issues');
    assert.equal(loopAdd.values.steps, 'scan,act');
    assert.equal(loopAdd.values['done-when'], 'Inbox empty');
    assert.equal(loopAdd.values['hard-stops'], '["failures>=3"]');
    assert.equal(loopAdd.values.json, true);

    const retroArgs = parseCliArgs(['loop', 'retro', 'triage', '--goals', '5', '--sessions', '12', '--json']);
    assert.deepEqual(retroArgs.positionals, ['loop', 'retro', 'triage']);
    assert.equal(retroArgs.values.goals, '5');
    assert.equal(retroArgs.values.sessions, '12');
    assert.equal(retroArgs.values.json, true);

    const sessionFullArgs = parseCliArgs(['session', 's-1', '--full']);
    assert.deepEqual(sessionFullArgs.positionals, ['session', 's-1']);
    assert.equal(sessionFullArgs.values.full, true);

    const retroApplyArgs = parseCliArgs(['loop', 'retro-apply', '12', '--all']);
    assert.deepEqual(retroApplyArgs.positionals, ['loop', 'retro-apply', '12']);
    assert.equal(retroApplyArgs.values.all, true);

    const revisionsArgs = parseCliArgs(['loop', 'revisions', 'triage', '--limit', '3']);
    assert.deepEqual(revisionsArgs.positionals, ['loop', 'revisions', 'triage']);
    assert.equal(revisionsArgs.values.limit, '3');

    const restoreArgs = parseCliArgs(['loop', 'restore', 'triage', '2']);
    assert.deepEqual(restoreArgs.positionals, ['loop', 'restore', 'triage', '2']);

    const pmAdd = parseCliArgs([
      'postmortem',
      'add',
      'Missed lock',
      '--kind',
      'gotcha',
      '--project',
      'relie',
      '--repo',
      'relie-core',
      '--goal',
      '7',
      '--loop',
      'triage',
      '--summary',
      'Forgot lock',
      '--lesson',
      'Always lock',
      '--status',
      'active',
    ]);
    assert.deepEqual(pmAdd.positionals, ['postmortem', 'add', 'Missed lock']);
    assert.equal(pmAdd.values.kind, 'gotcha');
    assert.equal(pmAdd.values.project, 'relie');
    assert.equal(pmAdd.values.repo, 'relie-core');
    assert.equal(pmAdd.values.goal, '7');
    assert.equal(pmAdd.values.loop, 'triage');
    assert.equal(pmAdd.values.summary, 'Forgot lock');
    assert.equal(pmAdd.values.lesson, 'Always lock');
    assert.equal(pmAdd.values.status, 'active');
  });
});

describe('CLI loop commands', () => {
  it('supports list, add, show, edit, attach, revisions, restore, and rm in text and --json modes', async () => {
    const db = createFixture();
    try {
      const empty = await invoke(db, ['loop', 'list']);
      assert.equal(empty.code, 0);
      assert.equal(empty.stdout, '(no loops)\n');

      const emptyJson = await invoke(db, ['loop', 'list', '--json']);
      assert.equal(emptyJson.code, 0);
      assert.deepEqual(JSON.parse(emptyJson.stdout), []);

      const added = await invoke(db, [
        'loop',
        'add',
        'build-verify',
        '--description',
        'Build and test',
        '--steps',
        '[{"id":"build","prompt":"Run build"},{"id":"test","prompt":"Run tests"}]',
        '--done-when',
        'All tests pass',
        '--hard-stops',
        'consecutive_failures>=3,budget_exceeded',
        '--json',
      ]);
      assert.equal(added.code, 0, added.stderr);
      const created = JSON.parse(added.stdout);
      assert.equal(created.name, 'build-verify');
      assert.equal(created.description, 'Build and test');
      assert.deepEqual(created.steps, [
        { id: 'build', prompt: 'Run build' },
        { id: 'test', prompt: 'Run tests' },
      ]);
      assert.equal(created.doneWhen, 'All tests pass');
      assert.deepEqual(created.hardStops, ['consecutive_failures>=3', 'budget_exceeded']);
      assert.equal(created.revision, 1);

      const dup = await invoke(db, ['loop', 'add', 'BUILD-VERIFY']);
      assert.equal(dup.code, 1);
      assert.match(dup.stderr, /already exists/);

      const listed = await invoke(db, ['loop', 'list']);
      assert.equal(listed.code, 0);
      assert.match(listed.stdout, /#1 build-verify \(2 steps\)  Build and test/);

      const shown = await invoke(db, ['loop', 'show', 'build-verify']);
      assert.equal(shown.code, 0);
      assert.match(shown.stdout, /#1 build-verify/);
      assert.match(shown.stdout, /revision: r1/);
      assert.match(shown.stdout, /done_when: All tests pass/);
      assert.match(shown.stdout, /build: Run build -> test: Run tests/);

      const shownJson = await invoke(db, ['loop', 'show', '1', '--json']);
      assert.equal(shownJson.code, 0);
      assert.equal(JSON.parse(shownJson.stdout).id, created.id);

      const edited = await invoke(db, [
        'loop',
        'edit',
        'build-verify',
        '--description',
        'Updated desc',
        '--steps',
        'lint,build,test',
        '--json',
      ]);
      assert.equal(edited.code, 0, edited.stderr);
      const updated = JSON.parse(edited.stdout);
      assert.equal(updated.description, 'Updated desc');
      assert.deepEqual(updated.steps, ['lint', 'build', 'test']);
      assert.equal(updated.revision, 2);

      // List revisions in text and JSON
      const revsJson = await invoke(db, ['loop', 'revisions', 'build-verify', '--json']);
      assert.equal(revsJson.code, 0, revsJson.stderr);
      const revs = JSON.parse(revsJson.stdout);
      assert.equal(revs.length, 2);
      assert.equal(revs[0].revision, 2);
      assert.equal(revs[0].origin, 'edit');
      assert.equal(revs[1].revision, 1);
      assert.equal(revs[1].origin, 'initial');

      const revsText = await invoke(db, ['loop', 'revisions', 'build-verify', '--limit', '1']);
      assert.equal(revsText.code, 0, revsText.stderr);
      assert.match(revsText.stdout, /^r2 \[edit\] /);
      assert.doesNotMatch(revsText.stdout, /r1 \[initial\]/);

      // Restore revision 1
      const restored = await invoke(db, ['loop', 'restore', 'build-verify', '1']);
      assert.equal(restored.code, 0, restored.stderr);
      assert.match(restored.stdout, /Restored loop #1 "build-verify" to revision 1 \(now r3\)/);

      const afterRestore = getLoopTemplate(db, 'build-verify');
      assert.equal(afterRestore.revision, 3);
      assert.equal(afterRestore.description, 'Build and test');
      assert.deepEqual(afterRestore.steps, [
        { id: 'build', prompt: 'Run build' },
        { id: 'test', prompt: 'Run tests' },
      ]);

      const missingRev = await invoke(db, ['loop', 'restore', 'build-verify', '99']);
      assert.equal(missingRev.code, 1);
      assert.match(missingRev.stderr, /Revision 99 not found/);

      const goalId = addGoal(db, { project: 'relie', title: 'Ship loops' });
      const attached = await invoke(db, ['loop', 'attach', String(goalId), 'build-verify', '--json']);
      assert.equal(attached.code, 0, attached.stderr);
      const goalLoop = JSON.parse(attached.stdout);
      assert.equal(goalLoop.goalId, goalId);
      assert.equal(goalLoop.templateId, created.id);
      assert.deepEqual(getGoalLoop(db, goalId), goalLoop);

      // Removing a template attached to a goal returns a clean CLI error
      const blockedRm = await invoke(db, ['loop', 'rm', 'build-verify']);
      assert.equal(blockedRm.code, 1);
      assert.match(blockedRm.stderr, /still attached/);

      // Adding and removing an unattached template succeeds
      const tempAdd = await invoke(db, ['loop', 'add', 'temp-loop']);
      assert.equal(tempAdd.code, 0);
      assert.match(tempAdd.stdout, /Added loop #\d+ "temp-loop"/);

      const removed = await invoke(db, ['loop', 'rm', 'temp-loop', '--json']);
      assert.equal(removed.code, 0, removed.stderr);
      assert.deepEqual(JSON.parse(removed.stdout), { id: 2, name: 'temp-loop', deleted: true });

      const missingShow = await invoke(db, ['loop', 'show', 'temp-loop']);
      assert.equal(missingShow.code, 1);
      assert.match(missingShow.stderr, /Loop not found/);
    } finally {
      db.close();
    }
  });

  it('supports loop retro [--goals N] [--sessions N] (startRetro) and retro-apply [--all] (applyRetro) with hard-stop guardrails', async () => {
    const db = createFixture();
    try {
      const defaultLabels = DEFAULT_HARD_STOPS.map((s) => s.label);
      const addRes = await invoke(db, [
        'loop',
        'add',
        'delivery',
        '--description',
        'Deliver changes safely',
        '--steps',
        '[{"id":"plan","prompt":"Scope work"},{"id":"verify","prompt":"Run tests"}]',
        '--done-when',
        'Tests pass',
        '--hard-stops',
        JSON.stringify(defaultLabels),
        '--json',
      ]);
      assert.equal(addRes.code, 0, addRes.stderr);
      const loop = JSON.parse(addRes.stdout);

      const g1 = addGoal(db, { project: 'relie', title: 'GOAL_1', now: '2026-12-01T10:00:00Z' });
      const g2 = addGoal(db, { project: 'relie', title: 'GOAL_2', now: '2026-12-02T10:00:00Z' });
      const g3 = addGoal(db, { project: 'relie', title: 'GOAL_3', now: '2026-12-03T10:00:00Z' });

      attachGoalLoop(db, { goalId: g1, templateId: loop.id, now: '2026-12-01T10:00:00Z' });
      attachGoalLoop(db, { goalId: g2, templateId: loop.id, now: '2026-12-02T10:00:00Z' });
      attachGoalLoop(db, { goalId: g3, templateId: loop.id, now: '2026-12-03T10:00:00Z' });

      createSession(db, { id: 's-1', title: 'SESS_1', engine: 'claude', goalId: g1, now: '2026-12-01T11:00:00Z' });
      addTurn(db, { session: 's-1', role: 'assistant', text: 'TRANSCRIPT_1', now: '2026-12-01T11:01:00Z' });
      createSession(db, { id: 's-2', title: 'SESS_2', engine: 'claude', goalId: g2, now: '2026-12-02T11:00:00Z' });
      addTurn(db, { session: 's-2', role: 'assistant', text: 'TRANSCRIPT_2', now: '2026-12-02T11:01:00Z' });
      createSession(db, { id: 's-3', title: 'SESS_3', engine: 'claude', goalId: g3, now: '2026-12-03T11:00:00Z' });
      addTurn(db, { session: 's-3', role: 'assistant', text: 'TRANSCRIPT_3', now: '2026-12-03T11:01:00Z' });

      const existingRule = addEntry(db, {
        loopId: loop.id,
        kind: 'rule',
        title: 'Existing rule',
        body: 'Old body',
      });
      const stalePitfall = addEntry(db, {
        loopId: loop.id,
        kind: 'pitfall',
        title: 'Obsolete pitfall',
        body: 'Remove me',
      });

      let capturedPrompt = '';
      const retroRes = await invoke(
        db,
        ['loop', 'retro', 'delivery', '--goals', '2', '--sessions', '10', '--json'],
        {
          api: {
            isStandalone: true,
            createSession: async ({ prompt }) => {
              capturedPrompt = prompt;
              createSession(db, { id: 'sess-retro-1', title: 'Retro 1', engine: 'claude' });
              addTurn(db, {
                session: 'sess-retro-1',
                role: 'assistant',
                text: [
                  '<loop-analysis>',
                  JSON.stringify({
                    gaps: [{ summary: 'Missing lint step', evidence: [{ sessionId: 's-3', turn: 1 }] }],
                    bugs: [],
                    interventions: [],
                    wentWell: [],
                  }),
                  '</loop-analysis>',
                  '<loop-revision>',
                  JSON.stringify({
                    summary: 'Add lint step and refine playbook',
                    steps: [
                      { id: 'plan', prompt: 'Scope work' },
                      { id: 'lint', prompt: 'Run linter' },
                      { id: 'verify', prompt: 'Run tests' },
                    ],
                    doneWhen: 'Linter and tests pass',
                    hardStops: [...defaultLabels, 'force push'],
                    entries: {
                      add: [
                        {
                          title: 'Pass test timeout',
                          content: 'Use --test-timeout=300000',
                          kind: 'lesson',
                          stepKey: 'verify',
                        },
                      ],
                      edit: [{ id: existingRule.id, content: 'Refined body' }],
                      retire: [{ id: stalePitfall.id, reason: 'Fixed upstream' }],
                    },
                    changes: [
                      {
                        id: 'c1',
                        area: 'steps',
                        why: 'Catch lint issues early',
                        evidence: [`goal:${g3}`, 'session:s-3'],
                      },
                    ],
                  }),
                  '</loop-revision>',
                ].join('\n'),
              });
              return { id: 'sess-retro-1' };
            },
            whenIdle: async () => {},
          },
        },
      );
      assert.equal(retroRes.code, 0, retroRes.stderr);
      const retroPayload = JSON.parse(retroRes.stdout);

      // Window limited to 2 newest goals (g3, g2) and their sessions (s-3, s-2)
      assert.deepEqual(retroPayload.window.goalIds, [g3, g2]);
      assert.deepEqual(retroPayload.window.sessionIds, ['s-3', 's-2']);
      assert.equal(retroPayload.retro.metrics.settings.retroGoals, 2);
      assert.equal(retroPayload.retro.metrics.settings.retroMaxSessions, 10);
      // `relie` is not on PATH for the retro agent, so the prompt carries the full node command.
      assert.match(capturedPrompt, /relie\.mjs" goal show <id>/);
      assert.match(capturedPrompt, /relie\.mjs" session <id> --full/);

      const retroId = retroPayload.retro.id;
      assert.equal(getRetro(db, retroId).status, 'ready');
      // Not applied yet
      assert.equal(getLoopTemplate(db, loop.id).revision, 1);

      // Apply without --all: applies steps, doneWhen, playbook changes, but skips custom hardStop addition
      const applyPartial = await invoke(db, ['loop', 'retro-apply', String(retroId), '--json']);
      assert.equal(applyPartial.code, 0, applyPartial.stderr);
      const partialOut = JSON.parse(applyPartial.stdout);
      assert.equal(partialOut.loop.revision, 2);
      assert.equal(partialOut.loop.doneWhen, 'Linter and tests pass');
      assert.equal(partialOut.loop.steps.length, 3);
      assert.deepEqual(partialOut.loop.hardStops, defaultLabels);
      assert.equal(partialOut.applied.hardStopsSkipped, true);
      assert.ok(partialOut.loop.reviewedUntil);
      assert.equal(getRetro(db, retroId).status, 'applied');

      // Verify playbook mutations applied
      assert.equal(getEntry(db, existingRule.id).body, 'Refined body');
      assert.equal(getEntry(db, stalePitfall.id).status, 'retired');
      assert.equal(getEntry(db, stalePitfall.id).retiredReason, 'Fixed upstream');
      const activeLoopEntries = listEntries(db, { loopId: loop.id, status: 'active' });
      assert.equal(activeLoopEntries.length, 2);
      assert.ok(
        activeLoopEntries.some(
          (e) =>
            e.title === 'Pass test timeout' &&
            e.kind === 'rule' &&
            e.stepKey === 'verify' &&
            e.sourceRetroId === retroId,
        ),
      );

      // Verify revision history records retro origin
      const revs = await invoke(db, ['loop', 'revisions', 'delivery', '--json']);
      const revList = JSON.parse(revs.stdout);
      assert.equal(revList[0].revision, 2);
      assert.equal(revList[0].origin, 'retro');
      assert.equal(revList[0].retroId, retroId);

      // Create another retro via api.createSession + turns and apply with --all (updates custom hardStops)
      const apiRetroRes = await invoke(
        db,
        ['loop', 'retro', 'delivery', '--json'],
        {
          api: {
            isStandalone: true,
            createSession: async () => {
              createSession(db, { id: 'sess-retro-api', title: 'Retro turn', engine: 'claude' });
              addTurn(db, {
                session: 'sess-retro-api',
                role: 'assistant',
                text: `<loop-revision>${JSON.stringify({
                  summary: 'Add custom hard stop',
                  hardStops: [...defaultLabels, 'force push'],
                  entries: { add: [], edit: [], retire: [] },
                  changes: [],
                })}</loop-revision>`,
              });
              return { id: 'sess-retro-api' };
            },
            whenIdle: async () => {},
          },
        },
      );
      assert.equal(apiRetroRes.code, 0, apiRetroRes.stderr);
      const apiRetroId = JSON.parse(apiRetroRes.stdout).retro.id;

      const applyAll = await invoke(db, ['loop', 'retro-apply', String(apiRetroId), '--all']);
      assert.equal(applyAll.code, 0, applyAll.stderr);
      assert.match(applyAll.stdout, /Applied retro #\d+ to loop #\d+ "delivery" \(now r3\)/);
      assert.deepEqual(getLoopTemplate(db, loop.id).hardStops, [...defaultLabels, 'force push']);

      // Proposal removing a default hard stop is rejected even with --all
      const badRetro = createRetro(db, {
        loopId: loop.id,
        title: 'Bad retro',
        status: 'ready',
        metrics: {
          proposal: {
            summary: 'Drop merge stop',
            hardStops: defaultLabels.filter((s) => s !== 'merge'),
            entries: { add: [], edit: [], retire: [] },
          },
        },
      });
      const badApply = await invoke(db, ['loop', 'retro-apply', String(badRetro.id), '--all']);
      assert.equal(badApply.code, 1);
      assert.match(badApply.stderr, /default hard stop/i);

      // Running retro without runner/api fails cleanly
      const noRunnerRetro = await invoke(db, ['loop', 'retro', 'delivery', '--goals', '1'], { api: null });
      assert.equal(noRunnerRetro.code, 1);
      assert.match(noRunnerRetro.stderr, /No API or runner/i);
    } finally {
      db.close();
    }
  });

  it('supports retro list|show|evidence|goal (collectPendingRetros first), session --full, and goal show sessions', async () => {
    const db = createFixture();
    try {
      const addRes = await invoke(db, ['loop', 'add', 'inspect-loop', '--json']);
      assert.equal(addRes.code, 0, addRes.stderr);
      const loop = JSON.parse(addRes.stdout);

      const g1 = addGoal(db, { project: 'relie', title: 'Inspect goal', now: '2026-12-01T10:00:00Z' });
      attachGoalLoop(db, { goalId: g1, templateId: loop.id, now: '2026-12-01T10:00:00Z' });

      createSession(db, {
        id: 'sess-goal-1',
        title: 'Worker step',
        engine: 'claude',
        goalId: g1,
        now: '2026-12-01T11:00:00Z',
      });
      recordSessionOrigin(db, { sessionId: 'sess-goal-1', origin: 'loop_step', now: '2026-12-01T11:00:00Z' });
      const longText = `${'A'.repeat(160)}\nSECOND_LINE_UNTRUNCATED`;
      const t1 = addTurn(db, {
        session: 'sess-goal-1',
        role: 'user',
        text: longText,
        now: '2026-12-01T11:01:00Z',
      });
      recordTurnAuthor(db, { turnId: t1, author: 'human', now: '2026-12-01T11:01:00Z' });

      // goal show lists sessions with origin and status
      const goalShowText = await invoke(db, ['goal', 'show', String(g1)]);
      assert.equal(goalShowText.code, 0, goalShowText.stderr);
      assert.match(goalShowText.stdout, /sessions:/);
      assert.match(goalShowText.stdout, /sess-goal-1\s+\[idle\]\s+\(loop_step\)/);

      const goalShowJson = await invoke(db, ['goal', 'show', String(g1), '--json']);
      assert.equal(goalShowJson.code, 0, goalShowJson.stderr);
      const goalJson = JSON.parse(goalShowJson.stdout);
      assert.equal(goalJson.sessions.length, 1);
      assert.equal(goalJson.sessions[0].id, 'sess-goal-1');
      assert.equal(goalJson.sessions[0].origin, 'loop_step');
      assert.equal(goalJson.sessions[0].status, 'idle');

      // session --full prints untruncated turns with ids and authors
      const sessDefault = await invoke(db, ['session', 'sess-goal-1']);
      assert.equal(sessDefault.code, 0, sessDefault.stderr);
      assert.equal(sessDefault.stdout.includes('SECOND_LINE_UNTRUNCATED'), false);

      const sessFull = await invoke(db, ['session', 'sess-goal-1', '--full']);
      assert.equal(sessFull.code, 0, sessFull.stderr);
      assert.match(sessFull.stdout, new RegExp(`#${t1} \\[user\\] \\(human\\)`));
      assert.ok(sessFull.stdout.includes('SECOND_LINE_UNTRUNCATED'));
      assert.ok(sessFull.stdout.includes('A'.repeat(160)));

      // Start a retro whose session is initially running, then finishes before `retro list`
      const startRes = await invoke(
        db,
        ['loop', 'retro', 'inspect-loop', '--goals', '1', '--json'],
        {
          api: {
            createSession: async () => {
              createSession(db, { id: 'sess-retro-pending', title: 'Pending retro', engine: 'claude' });
              setStatus(db, 'sess-retro-pending', 'running');
              return { id: 'sess-retro-pending' };
            },
          },
        },
      );
      assert.equal(startRes.code, 0, startRes.stderr);
      const startedRetro = JSON.parse(startRes.stdout).retro;
      assert.equal(startedRetro.status, 'running');

      // Complete the retro session asynchronously
      addTurn(db, {
        session: 'sess-retro-pending',
        role: 'assistant',
        text: `<loop-revision>${JSON.stringify({
          summary: 'Collected on demand',
          entries: { add: [], edit: [], retire: [] },
          changes: [],
        })}</loop-revision>`,
      });
      setStatus(db, 'sess-retro-pending', 'idle');

      // retro list collects pending retros first
      const listRes = await invoke(db, ['retro', 'list']);
      assert.equal(listRes.code, 0, listRes.stderr);
      assert.match(listRes.stdout, new RegExp(`#${startedRetro.id} \\[ready\\]`));
      assert.match(listRes.stdout, /Collected on demand/);

      // retro show <id>
      const showRes = await invoke(db, ['retro', 'show', String(startedRetro.id)]);
      assert.equal(showRes.code, 0, showRes.stderr);
      assert.match(showRes.stdout, /status: ready/);
      assert.match(showRes.stdout, /summary: Collected on demand/);

      // retro evidence <id>
      const evidenceRes = await invoke(db, ['retro', 'evidence', String(startedRetro.id)]);
      assert.equal(evidenceRes.code, 0, evidenceRes.stderr);
      assert.match(evidenceRes.stdout, new RegExp(`Goal #${g1}`));

      const evidenceJson = await invoke(db, ['retro', 'evidence', String(startedRetro.id), '--json']);
      assert.equal(evidenceJson.code, 0, evidenceJson.stderr);
      const digests = JSON.parse(evidenceJson.stdout);
      assert.equal(digests.length, 1);
      assert.equal(digests[0].goalId, g1);

      // retro goal <goalId>
      const goalRetro = createRetro(db, {
        goalId: g1,
        title: 'Goal-specific retro',
        status: 'ready',
      });
      const retroGoalRes = await invoke(db, ['retro', 'goal', String(g1)]);
      assert.equal(retroGoalRes.code, 0, retroGoalRes.stderr);
      assert.match(retroGoalRes.stdout, new RegExp(`#${goalRetro.id} \\[ready\\] Goal-specific retro`));
    } finally {
      db.close();
    }
  });
});

describe('CLI postmortem alias (writes to Playbook)', () => {
  it('supports list, add, edit, evaluate, and rm writing to playbook_entries in text and --json modes', async () => {
    const db = createFixture();
    try {
      const empty = await invoke(db, ['postmortem', 'list']);
      assert.equal(empty.code, 0);
      assert.equal(empty.stdout, '(no postmortems)\n');

      const goalId = addGoal(db, { project: 'relie', title: 'Stabilize worker' });
      await invoke(db, ['loop', 'add', 'worker-loop']);

      const add1 = await invoke(db, [
        'postmortem',
        'add',
        'Lock',
        'timeout',
        '--kind',
        'gotcha',
        '--project',
        'relie',
        '--repo',
        'relie-core',
        '--goal',
        String(goalId),
        '--loop',
        'worker-loop',
        '--summary',
        'SQLite busy_timeout was too short',
        '--lesson',
        'Set busy_timeout = 5000',
        '--json',
      ]);
      assert.equal(add1.code, 0, add1.stderr);
      const pm1 = JSON.parse(add1.stdout);
      assert.equal(pm1.title, 'Lock timeout');
      assert.equal(pm1.kind, 'pitfall');
      assert.equal(pm1.status, 'active');
      assert.equal(pm1.goalId, goalId);
      assert.equal(pm1.loopId, 1);
      assert.equal(pm1.project, 'relie');
      assert.equal(pm1.repo, 'relie-core');
      assert.equal(
        pm1.body,
        'SQLite busy_timeout was too short\n\nLesson: Set busy_timeout = 5000',
      );

      // Verify it was written to Playbook and NOT legacy postmortems table
      assert.equal(listEntries(db).length, 1);
      const legacyTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'postmortems'")
        .get();
      assert.equal(legacyTable, undefined);

      const add2 = await invoke(db, [
        'postmortem',
        'add',
        'Check stderr on failure',
        '--kind',
        'lesson',
        '--project',
        'other',
      ]);
      assert.equal(add2.code, 0, add2.stderr);
      assert.match(add2.stdout, /Added rule #2: Check stderr on failure/);

      // Playbook list sees entries created via postmortem alias
      const pbListed = await invoke(db, ['playbook', 'list', '--kind', 'rule', '--json']);
      assert.equal(pbListed.code, 0, pbListed.stderr);
      const pbRows = JSON.parse(pbListed.stdout);
      assert.equal(pbRows.length, 1);
      assert.equal(pbRows[0].title, 'Check stderr on failure');

      const filtered = await invoke(db, [
        'postmortem',
        'list',
        '--project',
        'relie',
        '--kind',
        'gotcha',
        '--loop',
        'worker-loop',
        '--json',
      ]);
      assert.equal(filtered.code, 0, filtered.stderr);
      const rows = JSON.parse(filtered.stdout);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, pm1.id);

      const edited = await invoke(db, [
        'postmortem',
        'edit',
        String(pm1.id),
        '--summary',
        'Updated summary',
        '--json',
      ]);
      assert.equal(edited.code, 0, edited.stderr);
      assert.equal(JSON.parse(edited.stdout).body, 'Updated summary');

      const evaluated = await invoke(db, [
        'postmortem',
        'evaluate',
        String(pm1.id),
        '--lesson',
        'Always set busy_timeout = 5000',
        '--json',
      ]);
      assert.equal(evaluated.code, 0, evaluated.stderr);
      const evalRow = JSON.parse(evaluated.stdout);
      assert.equal(evalRow.status, 'active');
      assert.equal(evalRow.body, 'Always set busy_timeout = 5000');

      const listText = await invoke(db, ['postmortem', 'list', '--status', 'active', '--repo', 'relie-core']);
      assert.equal(listText.code, 0, listText.stderr);
      assert.match(listText.stdout, /#1 \[pitfall\/active\] Lock timeout \(.*repo:relie-core.*\)/);

      const rm = await invoke(db, ['postmortem', 'rm', String(pm1.id), '--json']);
      assert.equal(rm.code, 0, rm.stderr);
      const rmObj = JSON.parse(rm.stdout);
      assert.equal(rmObj.id, pm1.id);
      assert.equal(rmObj.status, 'retired');
      assert.equal(rmObj.retired, true);

      const missingEdit = await invoke(db, ['postmortem', 'edit', '999', '--title', 'x']);
      assert.equal(missingEdit.code, 1);
      assert.match(missingEdit.stderr, /not found/);
    } finally {
      db.close();
    }
  });

  it('handles readonly file-backed DBs gracefully when loop/revisions/playbook tables do not exist yet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-cli-loops-ro-'));
    const dbFile = join(dir, 'relie.db');
    try {
      const seed = openDb(dbFile);
      seed.exec(SCHEMA_SQL);
      seed.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      seed.close();

      const loopList = await invoke(null, ['loop', 'list', '--db', dbFile, '--json']);
      assert.equal(loopList.code, 0, loopList.stderr);
      assert.deepEqual(JSON.parse(loopList.stdout), []);

      const pbList = await invoke(null, ['playbook', 'list', '--db', dbFile, '--json']);
      assert.equal(pbList.code, 0, pbList.stderr);
      assert.deepEqual(JSON.parse(pbList.stdout), []);

      const pmList = await invoke(null, ['postmortem', 'list', '--db', dbFile, '--json']);
      assert.equal(pmList.code, 0, pmList.stderr);
      assert.deepEqual(JSON.parse(pmList.stdout), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
