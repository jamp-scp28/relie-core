import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CliError, parseCliArgs } from '../src/api/cli/args.mjs';
import { handleBrain } from '../src/api/cli/brain-commands.mjs';
import { assembleBrainForTurn, ensureCollapsedOnce } from '../src/app/brain.mjs';
import {
  addBrainItem,
  approveBrainItem,
  collapseLegacyKnowledge,
  ensureBrainSchema,
  getBrainItem,
  listBrainItems,
  retireBrainItem,
  searchBrainFts,
  updateBrainItem,
} from '../src/infra/db/brain.mjs';
import { addGoal, ensureGoalRulesColumn } from '../src/infra/db/goals.mjs';
import { ensureMemoriesSchema, upsertMemory } from '../src/infra/db/memories.mjs';
import {
  addEntry as addPlaybookEntry,
  ensurePlaybookSchema,
  retireEntry as retirePlaybookEntry,
} from '../src/infra/db/playbook.mjs';
import { createPostmortem, ensurePostmortemsSchema } from '../src/infra/db/postmortems.mjs';
import { createFixture } from './fixtures/schema.mjs';

function setupFullDb() {
  const db = createFixture();
  ensureMemoriesSchema(db);
  ensurePlaybookSchema(db);
  ensurePostmortemsSchema(db);
  ensureGoalRulesColumn(db);
  ensureBrainSchema(db);
  return db;
}

describe('brain/legacy-sync', () => {
  it('updates existing brain_items rows when legacy updated_at is newer and skips when older/equal', () => {
    const db = setupFullDb();
    try {
      const t1 = '2026-12-10T10:00:00.000Z';
      const t2 = '2026-12-10T12:00:00.000Z';
      const t0 = '2026-12-10T08:00:00.000Z';

      upsertMemory(db, { key: 'deploy-key', content: 'Old deploy note', project: 'relie', now: t1 });
      const pb = addPlaybookEntry(db, {
        title: 'Check migrations',
        body: 'Old migration body',
        project: 'relie',
        kind: 'rule',
        now: t1,
      });
      const pm = createPostmortem(db, {
        title: 'Lock timeout',
        summary: 'Old summary',
        lesson: 'Old lesson',
        project: 'relie',
        now: t1,
      });
      const goalId = addGoal(db, {
        title: 'Sync test goal',
        project: 'relie',
        rules: 'Initial goal rule',
        now: t1,
      });

      const first = collapseLegacyKnowledge(db, { now: t1 });
      assert.equal(first.memories, 1);
      assert.equal(first.playbook, 1);
      assert.equal(first.postmortems, 1);
      assert.equal(first.goalRules, 1);

      // Second run with no changes does nothing.
      const noop = collapseLegacyKnowledge(db, { now: t2 });
      assert.equal(noop.memories, 0);
      assert.equal(noop.playbook, 0);
      assert.equal(noop.postmortems, 0);
      assert.equal(noop.goalRules, 0);

      // Update legacy rows with newer updated_at (and update goals.rules).
      db.prepare('UPDATE memories SET content = ?1, updated_at = ?2 WHERE key = ?3').run(
        'New deploy note',
        t2,
        'deploy-key',
      );
      db.prepare('UPDATE playbook_entries SET body = ?1, updated_at = ?2 WHERE id = ?3').run(
        'New migration body',
        t2,
        pb.id,
      );
      db.prepare('UPDATE postmortems SET summary = ?1, lesson = ?2, updated_at = ?3 WHERE id = ?4').run(
        'New summary',
        'New lesson',
        t2,
        pm.id,
      );
      db.prepare('UPDATE goals SET rules = ?1 WHERE id = ?2').run('Updated goal rule', goalId);

      const second = collapseLegacyKnowledge(db, { now: t2 });
      assert.equal(second.memories, 1);
      assert.equal(second.playbook, 1);
      assert.equal(second.postmortems, 1);
      assert.equal(second.goalRules, 1);

      const items = listBrainItems(db, { status: 'approved', limit: 50 });
      assert.equal(items.length, 4);
      const memItem = items.find((i) => i.sourceKind === 'memory_migration');
      const pbItem = items.find((i) => i.sourceKind === 'playbook_migration');
      const pmItem = items.find((i) => i.sourceKind === 'postmortem_migration');
      const goalItem = items.find((i) => i.sourceKind === 'goal_rule_migration');

      assert.equal(memItem.body, 'New deploy note');
      assert.equal(pbItem.body, 'New migration body');
      assert.equal(pmItem.body, 'New summary\nLesson: New lesson');
      assert.equal(goalItem.body, 'Updated goal rule');

      // Older updated_at must NOT overwrite newer brain_items.
      db.prepare('UPDATE memories SET content = ?1, updated_at = ?2 WHERE key = ?3').run(
        'Stale deploy note',
        t0,
        'deploy-key',
      );
      const third = collapseLegacyKnowledge(db, { now: t2 });
      assert.equal(third.memories, 0);
      const afterStale = listBrainItems(db, { status: 'approved', limit: 50 }).find(
        (i) => i.sourceKind === 'memory_migration',
      );
      assert.equal(afterStale.body, 'New deploy note');
    } finally {
      db.close();
    }
  });

  it('does not overwrite brain_items marked retired even when legacy updated_at is newer', () => {
    const db = setupFullDb();
    try {
      const t1 = '2026-12-10T10:00:00.000Z';
      const t2 = '2026-12-10T12:00:00.000Z';

      upsertMemory(db, { key: 'retired-key', content: 'Original content', project: 'relie', now: t1 });
      addPlaybookEntry(db, {
        title: 'Retired playbook',
        body: 'Original body',
        project: 'relie',
        kind: 'rule',
        now: t1,
      });

      collapseLegacyKnowledge(db, { now: t1 });

      const items = listBrainItems(db, { status: 'approved', limit: 50 });
      for (const item of items) {
        retireBrainItem(db, item.id, 'no longer needed');
      }

      db.prepare('UPDATE memories SET content = ?1, updated_at = ?2 WHERE key = ?3').run(
        'Should not overwrite',
        t2,
        'retired-key',
      );
      db.prepare('UPDATE playbook_entries SET body = ?1, updated_at = ?2').run('Should not overwrite', t2);

      const res = collapseLegacyKnowledge(db, { now: t2 });
      assert.equal(res.memories, 0);
      assert.equal(res.playbook, 0);

      const retiredItems = listBrainItems(db, { status: 'retired', limit: 50 });
      assert.equal(retiredItems.length, 2);
      assert.ok(retiredItems.every((i) => i.body !== 'Should not overwrite'));
      assert.ok(retiredItems.every((i) => i.status === 'retired'));
    } finally {
      db.close();
    }
  });

  it('ensureCollapsedOnce uses brain_meta fingerprint and re-syncs only when legacy tables change', () => {
    const db = setupFullDb();
    try {
      const t1 = '2026-12-10T10:00:00.000Z';
      const t2 = '2026-12-10T12:00:00.000Z';

      upsertMemory(db, { key: 'fp-mem', content: 'Initial alpha memory', project: 'relie', now: t1 });

      // First call syncs and records fingerprint in brain_meta.
      assert.equal(ensureCollapsedOnce(db), true);
      const meta1 = db.prepare("SELECT value FROM brain_meta WHERE key = 'legacy_sync_fingerprint'").get();
      assert.ok(meta1?.value);

      // Second call without changes is a no-op.
      assert.equal(ensureCollapsedOnce(db), false);

      // Updating legacy memory changes fingerprint and triggers re-sync via assembleBrainForTurn.
      db.prepare('UPDATE memories SET content = ?1, updated_at = ?2 WHERE key = ?3').run(
        'Updated beta memory',
        t2,
        'fp-mem',
      );

      const turn = assembleBrainForTurn(db, {
        sessionId: 'sess-sync',
        prompt: 'beta memory',
        project: 'relie',
        record: false,
      });
      assert.ok(turn.block.includes('Updated beta memory'));
      assert.ok(!turn.block.includes('Initial alpha memory'));

      const meta2 = db.prepare("SELECT value FROM brain_meta WHERE key = 'legacy_sync_fingerprint'").get();
      assert.notEqual(meta2.value, meta1.value);

      // Subsequent ensureCollapsedOnce skips re-sync again.
      assert.equal(ensureCollapsedOnce(db), false);

      // FTS5 index was updated too.
      const fts = searchBrainFts(db, 'beta memory');
      assert.ok(fts.size >= 1);

      // Same-length goals.rules edit also changes fingerprint and re-syncs.
      const goalId = addGoal(db, {
        title: 'Fingerprint goal',
        project: 'relie',
        rules: 'Rule A',
        now: t1,
      });
      assert.equal(ensureCollapsedOnce(db), true);
      assert.equal(ensureCollapsedOnce(db), false);

      db.prepare('UPDATE goals SET rules = ?1 WHERE id = ?2').run('Rule B', goalId);
      assert.equal(ensureCollapsedOnce(db), true);
      const goalItem = listBrainItems(db, { status: 'approved', limit: 50 }).find(
        (i) => i.sourceKind === 'goal_rule_migration' && i.sourceRef === `goal_rules:${goalId}`,
      );
      assert.equal(goalItem?.body, 'Rule B');
    } finally {
      db.close();
    }
  });

  it('requires explicit revival to approve retired items via API and CLI (--revive)', async () => {
    const db = setupFullDb();
    try {
      const draft = addBrainItem(db, { title: 'Inbox draft', body: 'Draft body', status: 'inbox' });
      const approvedDraft = approveBrainItem(db, draft.id);
      assert.equal(approvedDraft.status, 'approved');

      const item = addBrainItem(db, { title: 'Retired rule', body: 'Old rule', status: 'approved' });
      retireBrainItem(db, item.id, 'no longer valid');

      // Direct API rejects approving a retired item without explicit { revive: true }.
      assert.throws(() => approveBrainItem(db, item.id), /retired/i);
      assert.equal(getBrainItem(db, item.id).status, 'retired');

      // CLI rejects `brain approve <id>` without --revive.
      const withoutRevive = parseCliArgs(['brain', 'approve', String(item.id), '--json']);
      assert.equal(withoutRevive.values.revive, false);
      await assert.rejects(
        () => handleBrain(db, withoutRevive.positionals, withoutRevive.values, true),
        (err) => err instanceof CliError && /retired/i.test(err.message),
      );
      assert.equal(getBrainItem(db, item.id).status, 'retired');

      // CLI accepts `brain approve <id> --revive` and revives the item.
      const withRevive = parseCliArgs(['brain', 'approve', String(item.id), '--revive', '--json']);
      assert.equal(withRevive.values.revive, true);
      const out = await handleBrain(db, withRevive.positionals, withRevive.values, true);
      const parsed = JSON.parse(out);
      assert.equal(parsed.status, 'approved');
      assert.equal(parsed.retiredAt, null);
      assert.equal(parsed.retiredReason, null);
      assert.equal(getBrainItem(db, item.id).status, 'approved');

      // Direct API with { revive: true } also revives retired items.
      retireBrainItem(db, item.id, 'retired again');
      const revived = approveBrainItem(db, item.id, { revive: true });
      assert.equal(revived.status, 'approved');
      assert.equal(revived.retiredAt, null);
      assert.equal(revived.retiredReason, null);

      // Non-existent id still returns null.
      assert.equal(approveBrainItem(db, 999999), null);
    } finally {
      db.close();
    }
  });

  it('playbook retirement overrides newer Brain timestamps and repairs revived source-linked rows idempotently', () => {
    const db = setupFullDb();
    try {
      const t1 = '2026-12-10T10:00:00.000Z';
      const t2 = '2026-12-10T12:00:00.000Z';
      const t3 = '2026-12-10T14:00:00.000Z';
      const t4 = '2026-12-10T16:00:00.000Z';

      // Case 1: Brain row was edited at a newer timestamp (t3) than playbook retirement (t2).
      const pbEdited = addPlaybookEntry(db, {
        title: 'Deprecated rule',
        body: 'Old playbook rule',
        project: 'relie',
        kind: 'rule',
        now: t1,
      });
      collapseLegacyKnowledge(db, { now: t1 });

      const brainItem1 = listBrainItems(db, { status: 'approved', limit: 50 }).find(
        (i) => i.sourceKind === 'playbook_migration' && i.sourceRef === `playbook:${pbEdited.id}`,
      );
      assert.ok(brainItem1);

      retirePlaybookEntry(db, pbEdited.id, { reason: 'superseded in playbook', now: t2 });
      updateBrainItem(db, brainItem1.id, { body: 'Edited later in brain' }, t3);
      assert.equal(getBrainItem(db, brainItem1.id).status, 'approved');
      assert.equal(getBrainItem(db, brainItem1.id).updatedAt, t3);

      const overrideRun = collapseLegacyKnowledge(db, { now: t3 });
      assert.equal(overrideRun.playbook, 1);
      const afterOverride = getBrainItem(db, brainItem1.id);
      assert.equal(afterOverride.status, 'retired');
      assert.equal(afterOverride.retiredReason, 'superseded in playbook');
      assert.ok(afterOverride.retiredAt);

      // Idempotent on repeat run.
      const overrideRepeat = collapseLegacyKnowledge(db, { now: t4 });
      assert.equal(overrideRepeat.playbook, 0);

      // Case 2: Retired playbook row that was revived in Brain is repaired idempotently.
      const pbRevived = addPlaybookEntry(db, {
        title: 'Revived playbook rule',
        body: 'Should stay retired',
        project: 'relie',
        kind: 'pitfall',
        status: 'retired',
        retiredReason: 'invalidated',
        now: t1,
      });
      const initialCollapse = collapseLegacyKnowledge(db, { now: t1 });
      assert.equal(initialCollapse.playbook, 1);

      const brainItem2 = listBrainItems(db, { status: 'retired', limit: 50 }).find(
        (i) => i.sourceKind === 'playbook_migration' && i.sourceRef === `playbook:${pbRevived.id}`,
      );
      assert.ok(brainItem2);
      assert.equal(brainItem2.status, 'retired');

      // Revive the source-linked row explicitly (giving it a newer updated_at than playbook).
      const revived = approveBrainItem(db, brainItem2.id, { revive: true, now: t3 });
      assert.equal(revived.status, 'approved');
      assert.equal(revived.updatedAt, t3);

      // collapseLegacyKnowledge repairs the revived source-linked row back to retired.
      const repairRun = collapseLegacyKnowledge(db, { now: t4 });
      assert.equal(repairRun.playbook, 1);
      const repaired = getBrainItem(db, brainItem2.id);
      assert.equal(repaired.status, 'retired');
      assert.equal(repaired.retiredReason, 'invalidated');
      assert.ok(repaired.retiredAt);

      // Subsequent collapseLegacyKnowledge call is a no-op (idempotent).
      const repairRepeat = collapseLegacyKnowledge(db, { now: t4 });
      assert.equal(repairRepeat.playbook, 0);
      assert.equal(getBrainItem(db, brainItem2.id).status, 'retired');
    } finally {
      db.close();
    }
  });
});
