import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createFixture } from './fixtures/schema.mjs';
import {
  attachGoalLoop,
  createLoopTemplate,
  ensureLoopsSchema,
  getGoalLoop,
  listLoopTemplates,
  updateLoopTemplate,
} from '../src/infra/db/loops.mjs';
import { addEntry, ensurePlaybookSchema, getEntry, listEntries } from '../src/infra/db/playbook.mjs';
import { createPostmortem, ensurePostmortemsSchema } from '../src/infra/db/postmortems.mjs';
import { ensureMemoriesSchema, upsertMemory } from '../src/infra/db/memories.mjs';
import {
  deleteItem,
  fieldsFor,
  listRevisions,
  restoreRevision,
  retireItem,
  saveItem,
} from '../src/app/config-actions.mjs';

describe('src/app/config-actions (loops, playbook, memories, plans)', () => {
  let db;
  let workspace;

  beforeEach(() => {
    db = createFixture();
    workspace = mkdtempSync(join(tmpdir(), 'relie-config-loops-'));
  });

  afterEach(() => {
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  });

  it('fieldsFor supports loops, playbook, memories and rejects plans', () => {
    assert.deepStrictEqual(fieldsFor('loops', null), [
      { key: 'name', label: 'Name', value: '' },
      { key: 'description', label: 'Description', value: '' },
      { key: 'steps', label: 'Steps', value: '' },
      { key: 'doneWhen', label: 'Done when', value: '' },
      { key: 'hardStops', label: 'Hard stops', value: '' },
    ]);

    assert.deepStrictEqual(
      fieldsFor('loops', {
        name: 'tdd',
        description: 'Red green refactor',
        steps: ['test', 'code'],
        doneWhen: 'all pass',
        hardStops: ['dirty tree'],
      }),
      [
        { key: 'name', label: 'Name', value: 'tdd' },
        { key: 'description', label: 'Description', value: 'Red green refactor' },
        { key: 'steps', label: 'Steps', value: 'test, code' },
        { key: 'doneWhen', label: 'Done when', value: 'all pass' },
        { key: 'hardStops', label: 'Hard stops', value: 'dirty tree' },
      ],
    );

    assert.deepStrictEqual(fieldsFor('playbook', null), [
      { key: 'title', label: 'Title', value: '' },
      { key: 'kind', label: 'Kind', value: 'rule' },
      { key: 'status', label: 'Status', value: 'active' },
      { key: 'body', label: 'Body', value: '' },
      { key: 'project', label: 'Project', value: '' },
      { key: 'repo', label: 'Repo', value: '' },
      { key: 'stepKey', label: 'Step key', value: '' },
      { key: 'goalId', label: 'Goal ID', value: '' },
      { key: 'loopId', label: 'Loop ID', value: '' },
    ]);

    assert.deepStrictEqual(fieldsFor('memories', null), [
      { key: 'key', label: 'Key', value: '' },
      { key: 'content', label: 'Content', value: '' },
      { key: 'kind', label: 'Kind', value: 'memory' },
      { key: 'project', label: 'Project', value: '' },
      { key: 'repo', label: 'Repo', value: '' },
    ]);

    assert.throws(() => fieldsFor('plans', null), /read-only/i);
  });

  it('loops CRUD: creates, edits, prevents attached delete, and deletes', () => {
    const created = saveItem({ db, workspace }, 'loops', null, {
      name: 'release',
      description: 'Release checklist',
      steps: 'build, test, tag',
      doneWhen: 'tag pushed',
      hardStops: 'failing tests',
    });
    assert.equal(created.name, 'release');
    assert.deepStrictEqual(created.steps, ['build', 'test', 'tag']);
    assert.deepStrictEqual(created.hardStops, ['failing tests']);

    assert.throws(
      () => saveItem({ db, workspace }, 'loops', null, { name: 'release' }),
      /already exists/i,
    );

    const updated = saveItem({ db, workspace }, 'loops', created, {
      name: 'release-v2',
      steps: '[{"id":"build","prompt":"Run build"}]',
    });
    assert.equal(updated.name, 'release-v2');
    assert.deepStrictEqual(updated.steps, [{ id: 'build', prompt: 'Run build' }]);

    // Attached loop cannot be deleted while referenced by goal_loops
    attachGoalLoop(db, { goalId: 42, templateId: updated.id });
    assert.throws(
      () => deleteItem({ db, workspace }, 'loops', updated),
      /attached to one or more goals/i,
    );

    db.prepare('DELETE FROM goal_loops WHERE goal_id = 42').run();
    deleteItem({ db, workspace }, 'loops', updated);
    assert.equal(listLoopTemplates(db).length, 0);
  });

  it('playbook CRUD + retire: creates, edits, retires, and deletes', () => {
    const created = saveItem({ db, workspace }, 'playbook', null, {
      title: 'Cache stampede',
      kind: 'pitfall',
      body: 'Concurrent misses hit DB',
      project: 'core',
      stepKey: 'verify',
    });
    assert.equal(created.status, 'active');
    assert.equal(created.kind, 'pitfall');
    assert.equal(created.project, 'core');
    assert.equal(created.stepKey, 'verify');

    const edited = saveItem({ db, workspace }, 'playbook', created, {
      body: 'Add singleflight lock',
    });
    assert.equal(edited.body, 'Add singleflight lock');
    assert.equal(edited.status, 'active');

    const retired = retireItem({ db, workspace }, 'playbook', edited, {
      reason: 'Fixed in cache layer',
    });
    assert.equal(retired.status, 'retired');
    assert.equal(retired.retiredReason, 'Fixed in cache layer');
    assert.equal(getEntry(db, created.id).status, 'retired');

    assert.throws(() => retireItem({ db, workspace }, 'loops', {}), /only supported for playbook/i);

    deleteItem({ db, workspace }, 'playbook', retired);
    assert.equal(listEntries(db).length, 0);
  });

  it('lists and restores loop revisions via config-actions', () => {
    ensureLoopsSchema(db);
    const tpl = createLoopTemplate(db, { name: 'ship', steps: ['plan', 'test'] });
    updateLoopTemplate(db, tpl.id, { steps: ['plan', 'lint', 'test'], summary: 'Added lint' });

    const revs = listRevisions({ db, workspace }, tpl);
    assert.deepStrictEqual(
      revs.map((r) => r.revision),
      [2, 1],
    );

    const restored = restoreRevision({ db, workspace }, tpl, 1);
    assert.equal(restored.revision, 3);
    assert.deepStrictEqual(restored.steps, ['plan', 'test']);
  });

  it('memories CRUD: creates, edits scope/key in place, and deletes', () => {
    const created = saveItem({ db, workspace }, 'memories', null, {
      key: 'test-cmd',
      content: 'node --test',
      kind: 'fact',
      project: 'relie',
      repo: 'relie-core',
    });
    assert.equal(created.key, 'test-cmd');
    assert.equal(created.project, 'relie');
    assert.equal(created.repo, 'relie-core');

    const edited = saveItem({ db, workspace }, 'memories', created, {
      key: 'verify-cmd',
      content: 'npm test',
      project: '',
      repo: '',
    });
    assert.equal(edited.id, created.id);
    assert.equal(edited.key, 'verify-cmd');
    assert.equal(edited.project, null);
    assert.equal(edited.repo, null);

    const rows = db.prepare('SELECT id FROM memories').all();
    assert.equal(rows.length, 1);

    deleteItem({ db, workspace }, 'memories', edited);
    assert.equal(db.prepare('SELECT id FROM memories').all().length, 0);
  });

  it('plans are read-only in saveItem and deleteItem', () => {
    assert.throws(() => saveItem({ db, workspace }, 'plans', null, { title: 'x' }), /read-only/i);
    assert.throws(() => deleteItem({ db, workspace }, 'plans', { id: 'plan:1' }), /read-only/i);
  });
});
