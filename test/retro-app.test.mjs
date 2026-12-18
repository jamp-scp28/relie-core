import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFixture } from './fixtures/schema.mjs';
import { DEFAULT_HARD_STOPS } from '../src/domain/coordinator.mjs';
import {
  applyRetro,
  autoApplyRetro,
  collectPendingRetros,
  collectRetro,
  evaluateAutoApply,
  repairRetro,
  retroWindow,
  startRetro,
} from '../src/app/retro.mjs';
import { RETRO_CAPS } from '../src/domain/retro.mjs';
import { getLatestRetroAutoApply } from '../src/infra/db/retro-auto-applies.mjs';
import { listRetroIssues } from '../src/infra/db/retro-issues.mjs';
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
import { getSessionOrigins, recordSessionOrigin, recordTurnAuthor } from '../src/infra/db/provenance.mjs';
import { listRetroDigests } from '../src/infra/db/retro-evidence.mjs';
import { getRetro } from '../src/infra/db/retros.mjs';
import { addTurn, createSession, setStatus } from '../src/infra/db/sessions.mjs';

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
        assert.match(prompt, /Start From The Digests/);
        assert.equal(prompt.includes('---\nname: loop-retro'), false);

        // Template, playbook entry, and window IDs included
        assert.match(prompt, /ticket-to-prod/);
        assert.ok(prompt.includes(`[${entry.id}]`));
        assert.ok(prompt.includes('Pass --test-timeout=300000'));
        assert.ok(prompt.includes(String(goalId)));
        assert.ok(prompt.includes('sess-work-1'));

        // Session Digests included in prompt and persisted per retro in DB
        assert.match(prompt, /## Session Digests/);
        assert.ok(prompt.includes(`# Goal #${goalId}: SECRET_GOAL_TITLE_NO_LEAK`));

        // Saved as running in retros table with origin 'retro' and stored digests
        assert.equal(retro.status, 'running');
        assert.equal(retro.loopId, tpl.id);
        assert.equal(retro.project, 'relie-core');
        assert.equal(retro.sessionId, 'sess-retro-1');
        assert.deepEqual(retro.metrics.window.goalIds, [goalId]);
        assert.deepEqual(retro.metrics.window.sessionIds, ['sess-work-1']);
        assert.deepEqual(getRetro(db, retro.id), retro);

        const origins = getSessionOrigins(db, ['sess-retro-1']);
        assert.equal(origins.get('sess-retro-1')?.origin, 'retro');
        assert.equal(origins.get('sess-retro-1')?.inferred, false);

        const storedDigests = listRetroDigests(db, retro.id);
        assert.equal(storedDigests.length, 1);
        assert.equal(storedDigests[0].goalId, goalId);
        assert.equal(storedDigests[0].alreadyReviewed, false);
        assert.ok(storedDigests[0].digestText.includes(`# Goal #${goalId}`));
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

        await assert.rejects(
          () =>
            startRetro({
              db,
              api: { createSession: async () => ({ id: 's1' }) },
              target: { goalId: 99999 },
            }),
          /Goal not found/,
        );
      } finally {
        db.close();
      }
    });

    it('takes latest N goals from readRetroSettings (including reviewed ones, flagged), or only target.goalId, and attaches possibly related goal-less sessions', async () => {
      const db = createFixture();
      const ws = mkdtempSync(join(tmpdir(), 'retro-ws-'));
      try {
        ensureLoopsSchema(db);
        writeFileSync(
          join(ws, 'settings.json'),
          JSON.stringify({ retroGoals: 2, retroMaxSessions: 10, retroMaxChars: 8000, retroIncludeRelated: true }),
          'utf8',
        );

        const tpl = createLoopTemplate(db, {
          name: 'settings-loop',
          steps: ['plan'],
          hardStops: [...DEFAULT_STOP_LABELS],
          reviewedUntil: '2026-12-03T00:00:00Z',
          now: '2026-12-01T00:00:00Z',
        });

        // gOldest: before reviewedUntil, excluded by limit=2
        const gOldest = addGoal(db, { project: 'relie', title: 'Oldest goal', now: '2026-12-01T10:00:00Z' });
        attachGoalLoop(db, { goalId: gOldest, templateId: tpl.id, now: '2026-12-01T10:00:00Z' });

        // gReviewed: before reviewedUntil, included in latest 2 and flagged alreadyReviewed=true
        const gReviewed = addGoal(db, { project: 'relie', title: 'Reviewed goal', now: '2026-12-02T10:00:00Z' });
        attachGoalLoop(db, { goalId: gReviewed, templateId: tpl.id, now: '2026-12-02T10:00:00Z' });

        // gNewest: after reviewedUntil, included and alreadyReviewed=false
        const gNewest = addGoal(db, { project: 'relie', title: 'Newest goal', now: '2026-12-05T10:00:00Z' });
        attachGoalLoop(db, { goalId: gNewest, templateId: tpl.id, now: '2026-12-05T10:00:00Z' });
        createSession(db, {
          id: 'sess-newest-1',
          title: 'Goal work',
          engine: 'claude',
          project: 'relie',
          goalId: gNewest,
          now: '2026-12-05T11:00:00Z',
        });
        db.prepare('UPDATE sessions SET dirs = ?1 WHERE id = ?2').run(
          JSON.stringify(['C:\\repo\\relie']),
          'sess-newest-1',
        );
        const humanTurnId = addTurn(db, {
          session: 'sess-newest-1',
          role: 'user',
          text: 'Please fix the flaky test',
          now: '2026-12-05T11:01:00Z',
        });
        recordSessionOrigin(db, { sessionId: 'sess-newest-1', origin: 'user', now: '2026-12-05T11:00:00Z' });
        recordTurnAuthor(db, { turnId: humanTurnId, author: 'human', now: '2026-12-05T11:01:00Z' });

        // Goal-less sessions:
        // 1. Same project + overlapping time -> possibly related
        createSession(db, {
          id: 'sess-rel-proj',
          title: 'Ad-hoc project debug',
          engine: 'claude',
          project: 'relie',
          goalId: null,
          now: '2026-12-05T12:00:00Z',
        });
        // 2. Different project, same dirs + overlapping time -> possibly related
        createSession(db, {
          id: 'sess-rel-dirs',
          title: 'Ad-hoc dir debug',
          engine: 'claude',
          project: 'other',
          goalId: null,
          now: '2026-12-05T12:30:00Z',
        });
        db.prepare('UPDATE sessions SET dirs = ?1 WHERE id = ?2').run(
          JSON.stringify(['C:\\repo\\relie']),
          'sess-rel-dirs',
        );
        // 3. Same project, outside time window (before goal created) -> NOT related
        createSession(db, {
          id: 'sess-unrelated-time',
          title: 'Ancient debug',
          engine: 'claude',
          project: 'relie',
          goalId: null,
          now: '2026-11-01T10:00:00Z',
        });
        // 4. Different project & dirs -> NOT related
        createSession(db, {
          id: 'sess-unrelated-proj',
          title: 'Other project debug',
          engine: 'claude',
          project: 'unrelated',
          goalId: null,
          now: '2026-12-05T12:00:00Z',
        });

        let seq = 0;
        const prompts = [];
        const api = {
          createSession: async ({ prompt, project }) => {
            prompts.push(prompt);
            seq += 1;
            const id = `sess-retro-settings-${seq}`;
            createSession(db, { id, title: 'Retro', engine: 'claude', project });
            return { id, project };
          },
        };

        // 1. Latest N (retroGoals = 2) includes gNewest (unreviewed) and gReviewed (flagged)
        const rLatest = await startRetro({
          db,
          api,
          target: { loopId: tpl.id, project: 'relie' },
          workspace: ws,
          now: '2026-12-06T00:00:00Z',
        });

        assert.deepEqual(rLatest.metrics.window.goalIds, [gNewest, gReviewed]);
        assert.equal(rLatest.metrics.window.goals[0].alreadyReviewed, false);
        assert.equal(rLatest.metrics.window.goals[1].alreadyReviewed, true);

        const digestsLatest = listRetroDigests(db, rLatest.id);
        assert.equal(digestsLatest.length, 2);
        assert.equal(digestsLatest[0].goalId, gNewest);
        assert.equal(digestsLatest[0].alreadyReviewed, false);
        assert.equal(digestsLatest[1].goalId, gReviewed);
        assert.equal(digestsLatest[1].alreadyReviewed, true);
        assert.match(digestsLatest[1].digestText, /\[already reviewed\]/);

        // Related goal-less sessions attached to gNewest digest
        const relatedIds = digestsLatest[0].digest.related.map((r) => r.id);
        assert.ok(relatedIds.includes('sess-rel-proj'));
        assert.ok(relatedIds.includes('sess-rel-dirs'));
        assert.equal(relatedIds.includes('sess-unrelated-time'), false);
        assert.equal(relatedIds.includes('sess-unrelated-proj'), false);
        assert.ok(digestsLatest[0].digest.related.every((r) => r.relation.includes('possibly related')));
        assert.match(prompts[0], /possibly related/);
        assert.match(prompts[0], /Please fix the flaky test/);

        // 2. target.goalId selects ONLY that single goal
        const rSingle = await startRetro({
          db,
          api,
          target: { goalId: gOldest, project: 'relie' },
          workspace: ws,
          now: '2026-12-06T01:00:00Z',
        });
        assert.deepEqual(rSingle.metrics.window.goalIds, [gOldest]);
        const digestsSingle = listRetroDigests(db, rSingle.id);
        assert.equal(digestsSingle.length, 1);
        assert.equal(digestsSingle[0].goalId, gOldest);
      } finally {
        rmSync(ws, { recursive: true, force: true });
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

        // 1. Missing <loop-revision> -> first failure sets needs_repair and saves errors
        const r1 = await startRetro({ db, api, target: { loopId: tpl.id } });
        addTurn(db, { session: r1.sessionId, role: 'assistant', text: 'Nothing to emit' });
        const c1 = collectRetro(db, r1.id);
        assert.equal(c1.status, 'needs_repair');
        assert.match(c1.metrics.error, /Missing <loop-revision>/);
        assert.ok(c1.errors.some((e) => /Missing <loop-revision>/.test(e)));

        // 2. Drops a default hard stop -> first failure sets needs_repair and saves errors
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
        assert.equal(c2.status, 'needs_repair');
        assert.match(c2.metrics.error, /default hard stop/i);
        assert.ok(c2.errors.some((e) => /default hard stop/i.test(e)));

        // 3. Unknown retroId returns null
        assert.equal(collectRetro(db, 99999), null);
      } finally {
        db.close();
      }
    });

    it('saves <loop-analysis>, accepts valid no-changes <loop-revision>, and collectPendingRetros skips running sessions', async () => {
      const db = createFixture();
      try {
        ensureLoopsSchema(db);
        const tpl = createLoopTemplate(db, {
          name: 'analysis-loop',
          steps: ['plan'],
          hardStops: [...DEFAULT_STOP_LABELS],
          now: '2026-12-01T00:00:00Z',
        });

        let seq = 0;
        const api = {
          createSession: async () => {
            seq += 1;
            const id = `sess-pending-${seq}`;
            createSession(db, { id, title: 'Retro', engine: 'claude', project: 'relie' });
            return { id, project: 'relie' };
          },
        };

        // rDone: session is idle with <loop-analysis> and no-changes <loop-revision>
        const rDone = await startRetro({ db, api, target: { loopId: tpl.id } });
        addTurn(db, {
          session: rDone.sessionId,
          role: 'assistant',
          text: [
            '<loop-analysis>',
            JSON.stringify({
              gaps: [],
              bugs: [{ summary: 'Flaky timeout', evidence: [{ sessionId: 's-1', turn: 2 }] }],
              interventions: [],
              wentWell: [{ summary: 'Clean test run', evidence: [{ sessionId: 's-2', turn: 4 }] }],
            }),
            '</loop-analysis>',
            '<loop-revision>',
            JSON.stringify({
              summary: 'No template or playbook changes warranted',
              entries: { add: [], edit: [], retire: [] },
              changes: [],
            }),
            '</loop-revision>',
          ].join('\n'),
        });

        // rStillRunning: session is still running -> collectPendingRetros must skip it
        const rStillRunning = await startRetro({ db, api, target: { loopId: tpl.id } });
        setStatus(db, rStillRunning.sessionId, 'running');

        const collectedList = collectPendingRetros(db, { now: '2026-12-06T05:00:00Z' });
        assert.equal(collectedList.length, 1);
        assert.equal(collectedList[0].id, rDone.id);
        assert.equal(collectedList[0].status, 'ready');
        assert.deepEqual(collectedList[0].actionItems, []);
        assert.equal(collectedList[0].wentWell.length, 1);
        assert.equal(collectedList[0].wentWell[0].summary, 'Clean test run');
        assert.equal(collectedList[0].metrics.analysis.bugs.length, 1);
        assert.equal(collectedList[0].metrics.analysis.bugs[0].summary, 'Flaky timeout');

        // rStillRunning remains running
        assert.equal(getRetro(db, rStillRunning.id).status, 'running');

        // Applying a no-changes retro succeeds cleanly
        const appliedNoChanges = applyRetro(db, rDone.id, true);
        assert.equal(appliedNoChanges.status, 'applied');
        assert.deepEqual(appliedNoChanges.metrics.applied.playbookChanges, []);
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

        // Collect and apply a full revision beyond the former 12-step limit.
        const steps = Array.from({ length: 20 }, (_, i) => ({
          id: `verify-${i + 1}`,
          prompt: `Verify module ${i + 1}`,
        }));
        addTurn(db, {
          session: retro.sessionId,
          role: 'assistant',
          text: `<loop-revision>${JSON.stringify({
            summary: 'Tighten verification and prune stale pitfall',
            steps,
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

        // Verify before/after snapshots for each playbook change
        const pbChanges = applied.metrics.applied.playbookChanges;
        assert.equal(pbChanges.length, 3);
        const retireChange = pbChanges.find((c) => c.op === 'retire');
        assert.equal(retireChange.id, eRetireKeep.id);
        assert.equal(retireChange.before.status, 'active');
        assert.equal(retireChange.after.status, 'retired');
        assert.equal(retireChange.after.retiredReason, 'Obsolete');

        const editChange = pbChanges.find((c) => c.op === 'edit');
        assert.equal(editChange.id, eEditKeep.id);
        assert.equal(editChange.before.body, 'Old body 1');
        assert.equal(editChange.after.body, 'New body 1');

        const addChange = pbChanges.find((c) => c.op === 'add');
        assert.equal(addChange.id, applied.metrics.applied.addedIds[0]);
        assert.equal(addChange.before, null);
        assert.equal(addChange.after.title, 'Add A (accept)');

        // Verify template updated selectively + reviewedUntil set
        const updatedTpl = getLoopTemplate(db, tpl.id);
        assert.deepEqual(updatedTpl.steps, steps);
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
        assert.deepEqual(revs[0].steps, steps);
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

  describe('repairRetro, retro_issues, autoApplyRetro, evaluateAutoApply', () => {
    it('trims over-cap summary with "…", saves issues, repairs once via api.sendMessage, and marks failed on second failure', async () => {
      const db = createFixture();
      try {
        ensureLoopsSchema(db);
        const tpl = createLoopTemplate(db, {
          name: 'repair-loop',
          steps: ['plan'],
          hardStops: [...DEFAULT_STOP_LABELS],
          now: '2026-12-01T00:00:00Z',
        });

        const sent = [];
        let seq = 0;
        const api = {
          createSession: async () => {
            seq += 1;
            const id = `sess-rep-${seq}`;
            createSession(db, { id, title: 'Retro', engine: 'claude', project: 'relie' });
            return { id, project: 'relie' };
          },
          sendMessage: async (sessionId, prompt, opts) => {
            sent.push({ sessionId, prompt, opts });
          },
        };

        // 1. Long summary is trimmed with "…", not rejected; issues are persisted
        const rOk = await startRetro({ db, api, target: { loopId: tpl.id } });
        addTurn(db, {
          session: rOk.sessionId,
          role: 'assistant',
          text: `<loop-revision>${JSON.stringify({
            summary: 's'.repeat(RETRO_CAPS.maxSummaryChars + 25),
            issues: [{ title: 'Flaky test', body: 'Timeout in CI', area: 'tests' }],
          })}</loop-revision>`,
        });
        const cOk = collectRetro(db, rOk.id);
        assert.equal(cOk.status, 'ready');
        assert.equal(cOk.summary.length, RETRO_CAPS.maxSummaryChars);
        assert.ok(cOk.summary.endsWith('…'));
        const savedIssues = listRetroIssues(db, { retroId: rOk.id });
        assert.equal(savedIssues.length, 1);
        assert.equal(savedIssues[0].title, 'Flaky test');
        assert.equal(savedIssues[0].body, 'Timeout in CI');
        assert.equal(savedIssues[0].area, 'tests');

        // 2. First failure -> needs_repair; repairRetro sends one turn and sets running; second failure -> failed
        const rFail = await startRetro({ db, api, target: { loopId: tpl.id } });
        addTurn(db, {
          session: rFail.sessionId,
          role: 'assistant',
          text: `<loop-revision>${JSON.stringify({
            summary: 'Bad stops',
            hardStops: ['only-one'],
          })}</loop-revision>`,
        });
        const firstCollect = collectRetro(db, rFail.id);
        assert.equal(firstCollect.status, 'needs_repair');
        assert.ok(firstCollect.errors.length > 0);

        const repaired = await repairRetro(db, api, rFail.id);
        assert.equal(repaired.status, 'running');
        assert.equal(repaired.repairAttempts, 1);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].sessionId, rFail.sessionId);

        // Second failure sets failed
        addTurn(db, {
          session: rFail.sessionId,
          role: 'assistant',
          text: `<loop-revision>${JSON.stringify({
            summary: 'Still bad stops',
            hardStops: ['still-missing-defaults'],
          })}</loop-revision>`,
        });
        const secondCollect = collectRetro(db, rFail.id);
        assert.equal(secondCollect.status, 'failed');

        // collectRetro also accepts needs_repair / failed when a valid turn arrives
        addTurn(db, {
          session: rFail.sessionId,
          role: 'assistant',
          text: `<loop-revision>${JSON.stringify({
            summary: 'Fixed stops',
            hardStops: [...DEFAULT_STOP_LABELS],
          })}</loop-revision>`,
        });
        const recovered = collectRetro(db, rFail.id);
        assert.equal(recovered.status, 'ready');
      } finally {
        db.close();
      }
    });

    it('autoApplyRetro applies playbook entries and step text only (never hardStops/cycles), records revision & baseline, and evaluateAutoApply reverts via restoreLoopRevision when steering+friction rises', async () => {
      const db = createFixture();
      try {
        ensureLoopsSchema(db);
        ensurePlaybookSchema(db);

        const tpl = createLoopTemplate(db, {
          name: 'auto-loop',
          steps: [
            { id: 'plan', prompt: 'Original plan prompt', cycles: 2 },
            { id: 'verify', prompt: 'Original verify prompt', cycles: 1 },
          ],
          doneWhen: 'Original doneWhen',
          hardStops: [...DEFAULT_STOP_LABELS],
          now: '2026-12-01T00:00:00Z',
        });

        const api = {
          createSession: async () => {
            createSession(db, { id: 'sess-auto', title: 'Retro', engine: 'claude' });
            return { id: 'sess-auto' };
          },
        };

        const retro = await startRetro({ db, api, target: { loopId: tpl.id }, now: '2026-12-05T00:00:00Z' });
        addTurn(db, {
          session: retro.sessionId,
          role: 'assistant',
          text: `<loop-revision>${JSON.stringify({
            summary: 'Tighten verify prompt and add rule',
            steps: [
              { id: 'plan', prompt: 'Updated plan prompt', cycles: 99 },
              { id: 'verify', prompt: 'Updated verify prompt', cycles: 99 },
            ],
            doneWhen: 'Changed doneWhen should NOT auto-apply',
            hardStops: [...DEFAULT_STOP_LABELS, 'extra-stop-should-not-auto-apply'],
            entries: {
              add: [{ title: 'Always check logs', content: 'Inspect stderr on failure', kind: 'lesson' }],
            },
          })}</loop-revision>`,
        });
        collectRetro(db, retro.id, { now: '2026-12-05T00:01:00Z' });

        const baseline = { gate: 2, steering: 1, friction: 1 };
        const applied = autoApplyRetro(db, retro.id, { baseline, now: '2026-12-05T00:02:00Z' });
        assert.equal(applied.status, 'applied');
        assert.equal(applied.autoApply.revisionBefore, 1);
        assert.equal(applied.autoApply.revisionAfter, 2);
        assert.deepEqual(applied.autoApply.baseline, baseline);

        const updatedTpl = getLoopTemplate(db, tpl.id);
        assert.equal(updatedTpl.revision, 2);
        assert.equal(updatedTpl.steps[0].prompt, 'Updated plan prompt');
        assert.equal(updatedTpl.steps[0].cycles, 2); // cycles preserved, never 99
        assert.equal(updatedTpl.steps[1].prompt, 'Updated verify prompt');
        assert.equal(updatedTpl.steps[1].cycles, 1);
        assert.equal(updatedTpl.doneWhen, 'Original doneWhen');
        assert.deepEqual(updatedTpl.hardStops, DEFAULT_STOP_LABELS);
        assert.equal(listEntries(db, { loopId: tpl.id, status: 'active' }).length, 1);

        // Within baseline (steering + friction = 1 + 1 = 2 <= 2) -> does NOT revert
        const keep = evaluateAutoApply(db, tpl.id, { gate: 5, steering: 1, friction: 1 });
        assert.equal(keep.reverted, false);
        assert.equal(getLoopTemplate(db, tpl.id).revision, 2);

        // Steering + friction goes up (2 + 1 = 3 > 2) -> calls restoreLoopRevision to revision 1
        const revert = evaluateAutoApply(db, tpl.id, { gate: 1, steering: 2, friction: 1 });
        assert.equal(revert.reverted, true);
        assert.equal(revert.autoApply.status, 'reverted');
        const restoredTpl = getLoopTemplate(db, tpl.id);
        assert.equal(restoredTpl.revision, 3);
        assert.equal(restoredTpl.steps[0].prompt, 'Original plan prompt');
        assert.equal(restoredTpl.steps[1].prompt, 'Original verify prompt');
        assert.equal(getLatestRetroAutoApply(db, tpl.id, { status: 'applied' }), null);
      } finally {
        db.close();
      }
    });
  });
});
