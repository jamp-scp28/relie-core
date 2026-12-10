import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
import { DEFAULT_HARD_STOPS } from '../src/domain/coordinator.mjs';
import {
  applyRetro,
  collectRetro,
  retroWindow,
  startRetro,
} from '../src/app/retro.mjs';
import { addEvent, addGoal, closeGoal } from '../src/infra/db/goals.mjs';
import {
  attachGoalLoop,
  createLoopTemplate,
  ensureLoopsSchema,
  getLoopTemplate,
  listLoopRevisions,
  restoreLoopRevision,
} from '../src/infra/db/loops.mjs';
import {
  addEntry,
  ensurePlaybookSchema,
  getEntry,
  listEntries,
} from '../src/infra/db/playbook.mjs';
import { getRetro } from '../src/infra/db/retros.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';

const DEFAULT_STOP_LABELS = DEFAULT_HARD_STOPS.map((s) => s.label);

describe('app/retro', () => {
  describe('retroWindow', () => {
    it('finds loop goals updated after reviewed_until with their session IDs, ordered newest first and capped at limit', () => {
      const db = createFixture();
      try {
        ensureLoopsSchema(db);

        const tpl = createLoopTemplate(db, {
          name: 'delivery-loop',
          steps: ['plan', 'implement', 'verify'],
          doneWhen: 'Tests pass',
          hardStops: [...DEFAULT_STOP_LABELS],
          reviewedUntil: '2026-12-02T00:00:00Z',
          now: '2026-12-01T00:00:00Z',
        });
        const otherTpl = createLoopTemplate(db, {
          name: 'other-loop',
          steps: ['scan'],
          now: '2026-12-01T00:00:00Z',
        });

        // Goal before reviewed_until -> excluded
        const gOld = addGoal(db, {
          project: 'relie',
          title: 'SECRET_OLD_GOAL',
          now: '2026-12-01T10:00:00Z',
        });
        attachGoalLoop(db, {
          goalId: gOld,
          templateId: tpl.id,
          now: '2026-12-01T10:00:00Z',
        });
        createSession(db, {
          id: 'sess-old',
          title: 'SECRET_OLD_SESSION',
          engine: 'claude',
          project: 'relie',
          goalId: gOld,
          now: '2026-12-01T11:00:00Z',
        });

        // Goal exactly at reviewed_until -> excluded
        const gBoundary = addGoal(db, {
          project: 'relie',
          title: 'Boundary goal',
          now: '2026-12-02T00:00:00Z',
        });
        attachGoalLoop(db, {
          goalId: gBoundary,
          templateId: tpl.id,
          now: '2026-12-02T00:00:00Z',
        });

        // Goal on another loop -> excluded
        const gOther = addGoal(db, {
          project: 'relie',
          title: 'Other loop goal',
          now: '2026-12-05T00:00:00Z',
        });
        attachGoalLoop(db, {
          goalId: gOther,
          templateId: otherTpl.id,
          now: '2026-12-05T00:00:00Z',
        });

        // 4 goals after reviewed_until (created at 03, 04, 05, 06)
        const g1 = addGoal(db, {
          project: 'relie',
          title: 'SECRET_GOAL_1',
          now: '2026-12-03T10:00:00Z',
        });
        attachGoalLoop(db, {
          goalId: g1,
          templateId: tpl.id,
          coordinatorSessionId: 'coord-1',
          now: '2026-12-03T10:00:00Z',
        });
        createSession(db, {
          id: 'sess-1a',
          title: 'SECRET_SESS_1A',
          engine: 'claude',
          project: 'relie',
          goalId: g1,
          now: '2026-12-03T11:00:00Z',
        });
        addTurn(db, {
          session: 'sess-1a',
          role: 'assistant',
          text: 'SECRET_TRANSCRIPT_TEXT',
          now: '2026-12-03T12:00:00Z',
        });

        const g2 = addGoal(db, {
          project: 'relie',
          title: 'Goal 2',
          now: '2026-12-04T10:00:00Z',
        });
        attachGoalLoop(db, {
          goalId: g2,
          templateId: tpl.id,
          now: '2026-12-04T10:00:00Z',
        });
        createSession(db, {
          id: 'sess-2a',
          title: 'S2A',
          engine: 'claude',
          project: 'relie',
          goalId: g2,
          now: '2026-12-04T11:00:00Z',
        });

        const g3 = addGoal(db, {
          project: 'relie',
          title: 'Goal 3',
          now: '2026-12-05T10:00:00Z',
        });
        attachGoalLoop(db, {
          goalId: g3,
          templateId: tpl.id,
          now: '2026-12-05T10:00:00Z',
        });

        const g4 = addGoal(db, {
          project: 'relie',
          title: 'Goal 4',
          now: '2026-12-06T10:00:00Z',
        });
        attachGoalLoop(db, {
          goalId: g4,
          templateId: tpl.id,
          now: '2026-12-06T10:00:00Z',
        });
        closeGoal(db, g4, 'done', '2026-12-06T15:00:00Z');

        // Default limit = 5 returns all 4, newest first
        const winAll = retroWindow(db, { loopId: tpl.id });
        assert.equal(winAll.loopId, tpl.id);
        assert.equal(winAll.reviewedUntil, '2026-12-02T00:00:00Z');
        assert.equal(winAll.until, '2026-12-06T15:00:00Z');
        assert.deepEqual(winAll.goalIds, [g4, g3, g2, g1]);
        assert.deepEqual(
          winAll.goals.find((g) => g.id === g1).sessionIds,
          ['sess-1a', 'coord-1'],
        );
        assert.deepEqual(winAll.sessionIds, ['sess-2a', 'sess-1a', 'coord-1']);

        // Never leaks titles or transcripts
        const serialized = JSON.stringify(winAll);
        assert.equal(serialized.includes('SECRET_GOAL_1'), false);
        assert.equal(serialized.includes('SECRET_SESS_1A'), false);
        assert.equal(serialized.includes('SECRET_TRANSCRIPT_TEXT'), false);

        // Limit = 2 returns the 2 newest goals
        const win2 = retroWindow(db, { loopId: 'delivery-loop', limit: 2 });
        assert.deepEqual(win2.goalIds, [g4, g3]);
        assert.equal(win2.limit, 2);

        // Old goal updated via new event after reviewed_until reappears
        addEvent(db, {
          goal: gOld,
          kind: 'note',
          data: 'Revisited',
          now: '2026-12-07T00:00:00Z',
        });
        const winAfterEvent = retroWindow(db, { loopId: tpl.id, limit: 5 });
        assert.equal(winAfterEvent.goalIds[0], gOld);
        assert.ok(winAfterEvent.sessionIds.includes('sess-old'));

        // Missing loop returns empty window
        const missing = retroWindow(db, { loopId: 'no-such-loop' });
        assert.deepEqual(missing.goals, []);
        assert.deepEqual(missing.goalIds, []);
        assert.deepEqual(missing.sessionIds, []);
      } finally {
        db.close();
      }
    });

    it('supports project-scoped window without loopId', () => {
      const db = createFixture();
      try {
        const gAlpha = addGoal(db, {
          project: 'Alpha',
          title: 'Alpha goal',
          now: '2026-12-05T10:00:00Z',
        });
        createSession(db, {
          id: 's-alpha',
          title: 'Alpha session',
          engine: 'claude',
          project: 'Alpha',
          goalId: gAlpha,
          now: '2026-12-05T11:00:00Z',
        });
        addGoal(db, {
          project: 'Beta',
          title: 'Beta goal',
          now: '2026-12-05T12:00:00Z',
        });

        const win = retroWindow(db, { project: 'alpha', limit: 5 });
        assert.equal(win.loopId, null);
        assert.deepEqual(win.goalIds, [gAlpha]);
        assert.deepEqual(win.sessionIds, ['s-alpha']);
      } finally {
        db.close();
      }
    });
  });

  describe('startRetro', () => {
    it('reads skill text, passes ID-only prompt to api.createSession, and saves retro as running', async () => {
      const db = createFixture();
      try {
        ensureLoopsSchema(db);
        ensurePlaybookSchema(db);

        const tpl = createLoopTemplate(db, {
          name: 'ticket-to-prod',
          description: 'Ship tickets cleanly',
          steps: [
            { id: 'plan', prompt: 'Inspect ticket' },
            { id: 'verify', prompt: 'Run tests' },
          ],
          doneWhen: 'All tests green',
          hardStops: [...DEFAULT_STOP_LABELS],
          now: '2026-12-01T00:00:00Z',
        });

        const entry = addEntry(db, {
          loopId: tpl.id,
          kind: 'rule',
          title: 'Timeout flag',
          body: 'Pass --test-timeout=300000',
          now: '2026-12-01T01:00:00Z',
        });

        const goalId = addGoal(db, {
          project: 'relie-core',
          title: 'SECRET_GOAL_TITLE_NO_LEAK',
          now: '2026-12-05T10:00:00Z',
        });
        attachGoalLoop(db, {
          goalId,
          templateId: tpl.id,
          now: '2026-12-05T10:00:00Z',
        });
        createSession(db, {
          id: 'sess-work-1',
          title: 'SECRET_SESSION_TITLE_NO_LEAK',
          engine: 'claude',
          project: 'relie-core',
          goalId,
          now: '2026-12-05T11:00:00Z',
        });
        addTurn(db, {
          session: 'sess-work-1',
          role: 'assistant',
          text: 'SECRET_TRANSCRIPT_NO_LEAK',
          now: '2026-12-05T11:05:00Z',
        });

        const createCalls = [];
        const api = {
          createSession: async (payload) => {
            createCalls.push(payload);
            createSession(db, {
              id: 'sess-retro-1',
              title: 'Retro session',
              engine: 'claude',
              project: payload.project,
              now: '2026-12-06T00:00:00Z',
            });
            return { id: 'sess-retro-1', project: payload.project };
          },
        };

        const retro = await startRetro({
          db,
          api,
          target: { loopId: tpl.id, project: 'relie-core' },
          limit: 5,
          now: '2026-12-06T00:00:00Z',
        });

        assert.equal(createCalls.length, 1);
        const [{ prompt, project }] = createCalls;
        assert.equal(project, 'relie-core');

        // Skill text included without YAML frontmatter
        assert.match(prompt, /## Retro Skill/);
        assert.match(prompt, /Inspect IDs On Demand/);
        assert.equal(prompt.includes('---\nname: loop-retro'), false);

        // Template, playbook entry, and window IDs included
        assert.match(prompt, /ticket-to-prod/);
        assert.ok(prompt.includes(`[${entry.id}]`));
        assert.ok(prompt.includes('Pass --test-timeout=300000'));
        assert.ok(prompt.includes(String(goalId)));
        assert.ok(prompt.includes('sess-work-1'));

        // Transcripts and goal/session titles must NOT be leaked
        assert.equal(prompt.includes('SECRET_GOAL_TITLE_NO_LEAK'), false);
        assert.equal(prompt.includes('SECRET_SESSION_TITLE_NO_LEAK'), false);
        assert.equal(prompt.includes('SECRET_TRANSCRIPT_NO_LEAK'), false);

        // Saved as running in retros table
        assert.equal(retro.status, 'running');
        assert.equal(retro.loopId, tpl.id);
        assert.equal(retro.project, 'relie-core');
        assert.equal(retro.sessionId, 'sess-retro-1');
        assert.deepEqual(retro.metrics.window.goalIds, [goalId]);
        assert.deepEqual(retro.metrics.window.sessionIds, ['sess-work-1']);
        assert.deepEqual(getRetro(db, retro.id), retro);
      } finally {
        db.close();
      }
    });

    it('throws when target loopId does not exist or api.createSession returns no id', async () => {
      const db = createFixture();
      try {
        await assert.rejects(
          () =>
            startRetro({
              db,
              api: { createSession: async () => ({ id: 's1' }) },
              target: { loopId: 9999 },
            }),
          /Loop template not found/,
        );

        await assert.rejects(
          () =>
            startRetro({
              db,
              api: { createSession: async () => ({}) },
              target: { project: 'relie' },
            }),
          /did not return a session id/,
        );
      } finally {
        db.close();
      }
    });
  });

  describe('collectRetro', () => {
    it('parses the last assistant turn, validates it, and marks retro ready', async () => {
      const db = createFixture();
      try {
        ensureLoopsSchema(db);
        const tpl = createLoopTemplate(db, {
          name: 'verify-flow',
          steps: [{ id: 'plan', prompt: 'Plan' }],
          doneWhen: 'Done',
          hardStops: [...DEFAULT_STOP_LABELS],
          now: '2026-12-01T00:00:00Z',
        });

        const api = {
          createSession: async () => {
            createSession(db, {
              id: 'sess-retro-ready',
              title: 'Retro',
              engine: 'claude',
              project: 'relie',
              now: '2026-12-06T00:00:00Z',
            });
            return { id: 'sess-retro-ready', project: 'relie' };
          },
        };

        const retro = await startRetro({
          db,
          api,
          target: { loopId: tpl.id, project: 'relie' },
          now: '2026-12-06T00:00:00Z',
        });

        addTurn(db, {
          session: 'sess-retro-ready',
          role: 'user',
          text: 'Prompt turn',
          now: '2026-12-06T00:00:01Z',
        });
        addTurn(db, {
          session: 'sess-retro-ready',
          role: 'assistant',
          text: 'Inspecting goal 1 first...',
          now: '2026-12-06T00:01:00Z',
        });
        addTurn(db, {
          session: 'sess-retro-ready',
          role: 'assistant',
          text: [
            'Findings complete.',
            '<loop-revision>',
            JSON.stringify({
              summary: 'Add verification step and rule',
              steps: [
                { id: 'plan', prompt: 'Plan' },
                { id: 'verify', prompt: 'Run node --test' },
              ],
              doneWhen: 'All tests pass',
              hardStops: [...DEFAULT_STOP_LABELS],
              entries: {
                add: [{ title: 'Timeout flag', content: 'Use --test-timeout=300000', kind: 'lesson' }],
                edit: [],
                retire: [],
              },
              changes: [
                { id: 'c1', area: 'steps', why: 'Prevent unverified commits', evidence: ['goal:1'] },
              ],
            }),
            '</loop-revision>',
          ].join('\n'),
          now: '2026-12-06T00:02:00Z',
        });

        const collected = collectRetro(db, retro.id, { now: '2026-12-06T00:03:00Z' });
        assert.equal(collected.status, 'ready');
        assert.equal(collected.outcome, 'ready');
        assert.equal(collected.summary, 'Add verification step and rule');
        assert.equal(collected.metrics.validation.ok, true);
        assert.equal(collected.metrics.proposal.steps.length, 2);
        assert.equal(collected.metrics.proposal.entries.add.length, 1);
        assert.deepEqual(getRetro(db, retro.id), collected);
      } finally {
        db.close();
      }
    });

    it('marks retro failed on missing <loop-revision>, invalid JSON, or hard-stop violation', async () => {
      const db = createFixture();
      try {
        ensureLoopsSchema(db);
        const tpl = createLoopTemplate(db, {
          name: 'strict-loop',
          steps: ['plan'],
          hardStops: [...DEFAULT_STOP_LABELS],
          now: '2026-12-01T00:00:00Z',
        });

        let seq = 0;
        const api = {
          createSession: async () => {
            seq += 1;
            const id = `sess-fail-${seq}`;
            createSession(db, { id, title: 'Retro', engine: 'claude', project: 'relie' });
            return { id, project: 'relie' };
          },
        };

        // 1. Missing <loop-revision>
        const r1 = await startRetro({ db, api, target: { loopId: tpl.id } });
        addTurn(db, { session: r1.sessionId, role: 'assistant', text: 'Nothing to emit' });
        const c1 = collectRetro(db, r1.id);
        assert.equal(c1.status, 'failed');
        assert.match(c1.metrics.error, /Missing <loop-revision>/);

        // 2. Drops a default hard stop -> fails validation
        const r2 = await startRetro({ db, api, target: { loopId: tpl.id } });
        addTurn(db, {
          session: r2.sessionId,
          role: 'assistant',
          text: `<loop-revision>${JSON.stringify({
            summary: 'Drop merge stop',
            hardStops: DEFAULT_STOP_LABELS.filter((s) => s !== 'merge'),
          })}</loop-revision>`,
        });
        const c2 = collectRetro(db, r2.id);
        assert.equal(c2.status, 'failed');
        assert.match(c2.metrics.error, /default hard stop/i);

        // 3. Unknown retroId returns null
        assert.equal(collectRetro(db, 99999), null);
      } finally {
        db.close();
      }
    });
  });

  describe('applyRetro', () => {
    it('applies only accepted parts, sets reviewed_until, and snapshots revision with origin retro', async () => {
      const db = createFixture();
      try {
        ensureLoopsSchema(db);
        ensurePlaybookSchema(db);

        const tpl = createLoopTemplate(db, {
          name: 'build-ship',
          description: 'Build and ship',
          steps: [{ id: 'plan', prompt: 'Plan' }],
          doneWhen: 'Original doneWhen',
          hardStops: [...DEFAULT_STOP_LABELS],
          now: '2026-12-01T00:00:00Z',
        });

        const eEditKeep = addEntry(db, {
          loopId: tpl.id,
          kind: 'rule',
          title: 'Rule 1',
          body: 'Old body 1',
          now: '2026-12-01T01:00:00Z',
        });
        const eEditSkip = addEntry(db, {
          loopId: tpl.id,
          kind: 'rule',
          title: 'Rule 2',
          body: 'Old body 2',
          now: '2026-12-01T01:00:00Z',
        });
        const eRetireKeep = addEntry(db, {
          loopId: tpl.id,
          kind: 'pitfall',
          title: 'Stale pitfall',
          body: 'No longer applies',
          now: '2026-12-01T01:00:00Z',
        });
        const eRetireSkip = addEntry(db, {
          loopId: tpl.id,
          kind: 'pitfall',
          title: 'Active pitfall',
          body: 'Still relevant',
          now: '2026-12-01T01:00:00Z',
        });

        const g1 = addGoal(db, {
          project: 'relie',
          title: 'Goal 1',
          now: '2026-12-04T10:00:00Z',
        });
        attachGoalLoop(db, { goalId: g1, templateId: tpl.id, now: '2026-12-04T10:00:00Z' });

        const api = {
          createSession: async () => {
            createSession(db, {
              id: 'sess-retro-apply',
              title: 'Retro',
              engine: 'claude',
              project: 'relie',
              now: '2026-12-05T00:00:00Z',
            });
            return { id: 'sess-retro-apply', project: 'relie' };
          },
        };

        const retro = await startRetro({
          db,
          api,
          target: { loopId: tpl.id, project: 'relie' },
          now: '2026-12-05T00:00:00Z',
        });

        addTurn(db, {
          session: retro.sessionId,
          role: 'assistant',
          text: `<loop-revision>${JSON.stringify({
            summary: 'Tighten verification and prune stale pitfall',
            steps: [
              { id: 'plan', prompt: 'Plan' },
              { id: 'verify', prompt: 'Run node --test --test-timeout=300000' },
            ],
            doneWhen: 'Proposed doneWhen',
            hardStops: [...DEFAULT_STOP_LABELS, 'force push'],
            entries: {
              add: [
                { title: 'Add A (accept)', content: 'Accepted new lesson', kind: 'lesson' },
                { title: 'Add B (reject)', content: 'Rejected gotcha', kind: 'gotcha' },
              ],
              edit: [
                { id: eEditKeep.id, title: 'Rule 1 updated', content: 'New body 1' },
                { id: eEditSkip.id, title: 'Rule 2 updated', content: 'Should not apply' },
              ],
              retire: [
                { id: eRetireKeep.id, reason: 'Obsolete' },
                { id: eRetireSkip.id, reason: 'Should stay active' },
              ],
            },
            changes: [{ id: 'c1', area: 'steps', why: 'Tests skipped', evidence: [`goal:${g1}`] }],
          })}</loop-revision>`,
          now: '2026-12-05T00:01:00Z',
        });

        const ready = collectRetro(db, retro.id, { now: '2026-12-05T00:02:00Z' });
        assert.equal(ready.status, 'ready');

        // Accept ONLY steps, add[0], edit[eEditKeep.id], retire[eRetireKeep.id]; reject doneWhen, hardStops, add[1], edit[eEditSkip.id], retire[eRetireSkip.id]
        const applied = applyRetro(db, retro.id, {
          steps: true,
          doneWhen: false,
          hardStops: false,
          entries: {
            add: [0],
            edit: [eEditKeep.id],
            retire: [eRetireKeep.id],
          },
          now: '2026-12-05T00:05:00Z',
        });

        assert.equal(applied.status, 'applied');
        assert.equal(applied.metrics.reviewedUntil, '2026-12-04T10:00:00Z');
        assert.equal(applied.metrics.applied.steps, true);
        assert.equal(applied.metrics.applied.doneWhen, false);
        assert.equal(applied.metrics.applied.hardStops, false);
        assert.equal(applied.metrics.applied.addedIds.length, 1);
        assert.deepEqual(applied.metrics.applied.editedIds, [eEditKeep.id]);
        assert.deepEqual(applied.metrics.applied.retiredIds, [eRetireKeep.id]);

        // Verify template updated selectively + reviewedUntil set
        const updatedTpl = getLoopTemplate(db, tpl.id);
        assert.deepEqual(updatedTpl.steps, [
          { id: 'plan', prompt: 'Plan' },
          { id: 'verify', prompt: 'Run node --test --test-timeout=300000' },
        ]);
        assert.equal(updatedTpl.doneWhen, 'Original doneWhen');
        assert.deepEqual(updatedTpl.hardStops, DEFAULT_STOP_LABELS);
        assert.equal(updatedTpl.reviewedUntil, '2026-12-04T10:00:00Z');
        assert.equal(updatedTpl.revision, 2);

        // Verify revision snapshot with origin 'retro' and baseline rev 1 preserved
        const revs = listLoopRevisions(db, tpl.id);
        assert.equal(revs.length, 2);
        assert.equal(revs[0].revision, 2);
        assert.equal(revs[0].origin, 'retro');
        assert.equal(revs[0].retroId, retro.id);
        assert.equal(revs[0].summary, 'Tighten verification and prune stale pitfall');
        assert.equal(revs[0].entries.length, 3);
        assert.equal(revs[1].revision, 1);
        assert.equal(revs[1].origin, 'initial');

        // Verify playbook mutations
        const addedEntry = getEntry(db, applied.metrics.applied.addedIds[0]);
        assert.equal(addedEntry.title, 'Add A (accept)');
        assert.equal(addedEntry.kind, 'rule');
        assert.equal(addedEntry.body, 'Accepted new lesson');
        assert.equal(addedEntry.loopId, tpl.id);
        assert.equal(addedEntry.sourceRetroId, retro.id);

        assert.equal(
          listEntries(db, { loopId: tpl.id }).some((e) => e.title === 'Add B (reject)'),
          false,
        );
        assert.equal(getEntry(db, eEditKeep.id).body, 'New body 1');
        assert.equal(getEntry(db, eEditSkip.id).body, 'Old body 2');
        assert.equal(getEntry(db, eRetireKeep.id).status, 'retired');
        assert.equal(getEntry(db, eRetireKeep.id).retiredReason, 'Obsolete');
        assert.equal(getEntry(db, eRetireSkip.id).status, 'active');

        // Subsequent retroWindow excludes g1, until a newer goal appears
        assert.deepEqual(retroWindow(db, { loopId: tpl.id }).goalIds, []);
        const g2 = addGoal(db, {
          project: 'relie',
          title: 'Goal 2',
          now: '2026-12-06T10:00:00Z',
        });
        attachGoalLoop(db, { goalId: g2, templateId: tpl.id, now: '2026-12-06T10:00:00Z' });
        assert.deepEqual(retroWindow(db, { loopId: tpl.id }).goalIds, [g2]);

        // Re-applying an already applied retro throws
        assert.throws(() => applyRetro(db, retro.id, true), /not ready to apply/);

        // Can restore to revision 1
        const restored = restoreLoopRevision(db, tpl.id, 1, '2026-12-06T12:00:00Z');
        assert.deepEqual(restored.steps, [{ id: 'plan', prompt: 'Plan' }]);
      } finally {
        db.close();
      }
    });

    it('supports retro-modal.mjs payload shape and project-only retros without double-applying', async () => {
      const db = createFixture();
      try {
        ensureLoopsSchema(db);
        ensurePlaybookSchema(db);

        const tpl = createLoopTemplate(db, {
          name: 'modal-shape-loop',
          steps: ['plan'],
          doneWhen: 'Initial',
          hardStops: [...DEFAULT_STOP_LABELS],
          now: '2026-12-01T00:00:00Z',
        });
        const existing = addEntry(db, {
          loopId: tpl.id,
          kind: 'pitfall',
          title: 'Watch locks',
          body: 'Old text',
          now: '2026-12-01T00:00:00Z',
        });

        let seq = 0;
        const api = {
          createSession: async () => {
            seq += 1;
            const id = `sess-modal-${seq}`;
            createSession(db, { id, title: 'Retro', engine: 'claude', project: 'proj-x' });
            return { id, project: 'proj-x' };
          },
        };

        const rLoop = await startRetro({
          db,
          api,
          target: { loopId: tpl.id, project: 'proj-x' },
        });
        addTurn(db, {
          session: rLoop.sessionId,
          role: 'assistant',
          text: `<loop-revision>${JSON.stringify({
            summary: 'Update doneWhen and edit entry',
            steps: ['plan', 'verify'],
            doneWhen: 'Updated doneWhen',
            hardStops: [...DEFAULT_STOP_LABELS],
            entries: {
              add: [{ title: 'New pitfall', content: 'Check stderr', kind: 'gotcha' }],
              edit: [{ id: existing.id, content: 'New text' }],
              retire: [],
            },
          })}</loop-revision>`,
        });
        collectRetro(db, rLoop.id);

        // Simulate retro-modal.mjs payload where steps was UNCHECKED (equals beforeSteps) and doneWhen was CHECKED
        const applied = applyRetro(db, rLoop.id, {
          steps: ['plan'],
          doneWhen: 'Updated doneWhen',
          hardStops: [...DEFAULT_STOP_LABELS],
          add: [0],
          edit: [existing.id],
          retire: [],
          now: '2026-12-07T00:00:00Z',
        });

        assert.equal(applied.metrics.applied.steps, false);
        assert.equal(applied.metrics.applied.doneWhen, true);
        assert.equal(applied.metrics.applied.hardStops, false);

        const afterTpl = getLoopTemplate(db, tpl.id);
        assert.deepEqual(afterTpl.steps, ['plan']);
        assert.equal(afterTpl.doneWhen, 'Updated doneWhen');
        assert.equal(getEntry(db, existing.id).body, 'New text');
        const added = getEntry(db, applied.metrics.applied.addedIds[0]);
        assert.equal(added.kind, 'pitfall');

        // Project-only retro advances project window
        const gProj1 = addGoal(db, {
          project: 'proj-x',
          title: 'Proj goal 1',
          now: '2026-12-08T10:00:00Z',
        });
        const rProj = await startRetro({ db, api, target: { project: 'proj-x' } });
        addTurn(db, {
          session: rProj.sessionId,
          role: 'assistant',
          text: `<loop-revision>${JSON.stringify({
            summary: 'Project rule',
            entries: { add: [{ title: 'Proj rule', content: 'Keep commits small' }] },
          })}</loop-revision>`,
        });
        collectRetro(db, rProj.id);
        const appliedProj = applyRetro(db, rProj.id, true);
        assert.equal(appliedProj.status, 'applied');
        assert.equal(appliedProj.metrics.reviewedUntil, '2026-12-08T10:00:00Z');
        assert.deepEqual(retroWindow(db, { project: 'proj-x' }).goalIds, []);

        const gProj2 = addGoal(db, {
          project: 'proj-x',
          title: 'Proj goal 2',
          now: '2026-12-09T10:00:00Z',
        });
        assert.deepEqual(retroWindow(db, { project: 'proj-x' }).goalIds, [gProj2]);
        assert.ok(gProj1 !== gProj2);
      } finally {
        db.close();
      }
    });

    it('rejects applying failed retro or invalid hard-stop removal without mutating DB', async () => {
      const db = createFixture();
      try {
        ensureLoopsSchema(db);
        const tpl = createLoopTemplate(db, {
          name: 'guarded-loop',
          steps: ['plan'],
          hardStops: [...DEFAULT_STOP_LABELS],
          now: '2026-12-01T00:00:00Z',
        });

        const api = {
          createSession: async () => {
            createSession(db, { id: 'sess-guard', title: 'Retro', engine: 'claude' });
            return { id: 'sess-guard' };
          },
        };

        const retro = await startRetro({ db, api, target: { loopId: tpl.id } });
        assert.throws(() => applyRetro(db, retro.id, true), /not ready to apply/);

        addTurn(db, {
          session: retro.sessionId,
          role: 'assistant',
          text: `<loop-revision>${JSON.stringify({
            summary: 'Valid proposal',
            steps: ['plan', 'verify'],
          })}</loop-revision>`,
        });
        collectRetro(db, retro.id);

        // Attempting to pass invalid hardStops via accept must throw and leave retro ready
        assert.throws(
          () => applyRetro(db, retro.id, { hardStops: ['only-one'] }),
          /default hard stop/i,
        );
        assert.equal(getRetro(db, retro.id).status, 'ready');
        assert.equal(getLoopTemplate(db, tpl.id).revision, 1);
      } finally {
        db.close();
      }
    });
  });
});
