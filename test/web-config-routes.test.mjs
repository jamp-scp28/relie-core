import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createFixture } from './fixtures/schema.mjs';
import { addJob } from '../src/infra/db/jobs.mjs';
import { attachGoalLoop, ensureLoopsSchema } from '../src/infra/db/loops.mjs';
import { createPostmortem, ensurePostmortemsSchema } from '../src/infra/db/postmortems.mjs';
import { readProviderSecrets } from '../src/infra/settings.mjs';
import { CONFIG_SECTIONS, createConfigRoutes, loadConfigData } from '../web/server/config-routes.mjs';
import { startWebServer } from '../web/server/http.mjs';

function makeMockRes() {
  const res = {
    status: null,
    headers: null,
    raw: '',
    json: null,
    writableEnded: false,
    headersSent: false,
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers;
      res.headersSent = true;
    },
    end(payload) {
      res.raw = payload ? String(payload) : '';
      res.json = res.raw ? JSON.parse(res.raw) : null;
      res.writableEnded = true;
    },
  };
  return res;
}

function seedWavePlan(db, { sessionId = 'sess-plan-1', goalId = 1, title = 'Ship config API' } = {}) {
  const now = '2026-12-08T10:00:00.000Z';
  db.prepare(
    `INSERT INTO goals (id, project, title, status, created_at)
     VALUES (?1, 'relie-core', ?2, 'open', ?3)`,
  ).run(goalId, title, now);
  db.prepare(
    `INSERT INTO sessions (id, title, engine, status, created_at, updated_at, goal_id)
     VALUES (?1, ?2, 'claude', 'idle', ?3, ?3, ?4)`,
  ).run(sessionId, title, now, goalId);
  db.prepare(
    `INSERT INTO proposals (session_id, text, created_at, goal_id, kind)
     VALUES (?1, '[Wave 1] Add config routes', ?2, ?3, 'step')`,
  ).run(sessionId, now, goalId);
  db.prepare(
    `INSERT INTO proposals (session_id, text, created_at, goal_id, kind)
     VALUES (?1, '[Wave 2] Wire config drawer', ?2, ?3, 'step')`,
  ).run(sessionId, now, goalId);
  db.prepare(
    `INSERT INTO turns (session_id, role, text, created_at) VALUES (?1, 'assistant', ?2, ?3)`,
  ).run(
    sessionId,
    '| Wave | Task |\n|---|---|\n| 1 | Add config routes |\n| 2 | Wire config drawer |',
    now,
  );
}

async function startTestServer({ db, workspace }) {
  const configRoutes = createConfigRoutes({ db, workspace });
  const server = await startWebServer({
    port: 0,
    token: 'test-token',
    handle: (ctx) => configRoutes(ctx),
  });

  const call = async (path, method = 'GET', body) => {
    const headers = { 'x-relie-token': 'test-token' };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(`${server.url}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };

  return { server, call };
}

describe('web/server/config-routes', () => {
  it('loadConfigData loads all 10 sections without Ink and handles null db/workspace', () => {
    assert.deepEqual(CONFIG_SECTIONS, [
      'links',
      'projects',
      'notes',
      'reminders',
      'settings',
      'loops',
      'playbook',
      'brain',
      'memories',
      'plans',
      'jobs',
    ]);

    const empty = loadConfigData(null, null);
    assert.deepEqual(Object.keys(empty), [...CONFIG_SECTIONS]);
    assert.deepEqual(empty.links, []);
    assert.deepEqual(empty.projects, []);
    assert.deepEqual(empty.notes, []);
    assert.deepEqual(empty.reminders, []);
    assert.equal(empty.settings.length, 16);
    assert.ok(empty.settings.some((s) => s.key === 'defaultAgent'));
    assert.deepEqual(empty.loops, []);
    assert.deepEqual(empty.playbook, []);
    assert.deepEqual(empty.memories, []);
    assert.deepEqual(empty.plans, []);
    assert.deepEqual(empty.jobs, []);

    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-web-config-load-'));
    try {
      seedWavePlan(db);
      ensurePostmortemsSchema(db);
      createPostmortem(db, { title: 'Legacy pitfall', kind: 'gotcha', lesson: 'Keep clean' });
      const jobId = addJob(db, {
        name: 'nightly-audit',
        project: 'relie-core',
        kind: 'agent',
        prompt: 'Check status',
        everyMin: 60,
      });
      const loaded = loadConfigData(db, workspace);
      assert.equal(loaded.plans.length, 1);
      assert.equal(loaded.plans[0].sessionId, 'sess-plan-1');
      assert.equal(loaded.plans[0].tasks.length, 2);
      assert.equal(loaded.settings.find((s) => s.key === 'permissionMode')?.value, 'auto');
      assert.equal(loaded.playbook.length, 1);
      assert.equal(loaded.playbook[0].title, 'Legacy pitfall');
      assert.equal(loaded.playbook[0].kind, 'pitfall');
      assert.equal(loaded.jobs.length, 1);
      assert.equal(loaded.jobs[0].id, jobId);
      assert.equal(loaded.jobs[0].name, 'nightly-audit');
    } finally {
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('returns false for non-/api/config routes and unhandled subpaths without writing response', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-web-config-noop-'));
    try {
      const handle = createConfigRoutes({ db, workspace });
      for (const [method, pathname] of [
        ['GET', '/'],
        ['GET', '/api/goals'],
        ['GET', '/api/sessions'],
        ['GET', '/api/config-extra'],
        ['GET', '/api/config/links'],
        ['PUT', '/api/config/notes/1'],
        ['POST', '/api/config/notes/1/toggle'],
      ]) {
        const res = makeMockRes();
        const result = await handle({ method, pathname, res });
        assert.equal(result, false, `expected false for ${method} ${pathname}`);
        assert.equal(res.status, null);
      }
    } finally {
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('supports GET /api/config and full CRUD for links, projects, notes, and reminders over HTTP', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-web-config-core-'));
    let server;
    try {
      const testEnv = await startTestServer({ db, workspace });
      server = testEnv.server;
      const { call } = testEnv;

      // Links CRUD
      const linkAdd = await call('/api/config/links', 'POST', {
        name: '@docs',
        path: 'docs-dir',
        project: 'relie-core',
      });
      assert.equal(linkAdd.status, 200);
      assert.equal(linkAdd.json.ok, true);
      assert.deepEqual(linkAdd.json.item, {
        name: 'docs',
        path: resolve(workspace, 'docs-dir'),
        project: 'relie-core',
        mapped: true,
      });

      // Duplicate link -> 409
      assert.equal(
        (await call('/api/config/links', 'POST', { name: 'docs', path: 'other' })).status,
        409,
      );

      // Partial PATCH preserves existing project
      const linkPathPatch = await call('/api/config/links/docs', 'PATCH', { path: 'docs-v2' });
      assert.equal(linkPathPatch.status, 200);
      assert.deepEqual(linkPathPatch.json.item, {
        name: 'docs',
        path: resolve(workspace, 'docs-v2'),
        project: 'relie-core',
        mapped: true,
      });

      // Rename + clear project
      const linkRename = await call('/api/config/links/docs', 'PATCH', {
        name: 'handbook',
        project: '',
      });
      assert.equal(linkRename.status, 200);
      assert.deepEqual(linkRename.json.item, {
        name: 'handbook',
        path: resolve(workspace, 'docs-v2'),
        project: null,
        mapped: false,
      });

      // Projects CRUD (including URL-encoded name with space)
      const projAdd = await call('/api/config/projects', 'POST', {
        name: 'Core Platform',
        category: 'Work',
        tools: 'git, node',
      });
      assert.equal(projAdd.status, 200);
      assert.equal(projAdd.json.item.name, 'Core Platform');
      assert.equal(projAdd.json.item.category, 'Work');
      assert.deepEqual(projAdd.json.item.tools, ['git', 'node']);
      assert.equal(projAdd.json.item.archived, false);

      // Rename-only PATCH preserves category & tools
      const projRename = await call(
        `/api/config/projects/${encodeURIComponent('Core Platform')}`,
        'PATCH',
        { name: 'Platform' },
      );
      assert.equal(projRename.status, 200);
      assert.equal(projRename.json.item.name, 'Platform');
      assert.equal(projRename.json.item.category, 'Work');
      assert.deepEqual(projRename.json.item.tools, ['git', 'node']);

      const projPatch = await call('/api/config/projects/Platform', 'PATCH', {
        category: 'Internal',
        tools: ['pnpm'],
        archived: true,
      });
      assert.equal(projPatch.status, 200);
      assert.equal(projPatch.json.item.category, 'Internal');
      assert.deepEqual(projPatch.json.item.tools, ['pnpm']);
      assert.equal(projPatch.json.item.archived, true);

      const projUnarchive = await call('/api/config/projects/Platform', 'PATCH', {
        archived: false,
      });
      assert.equal(projUnarchive.status, 200);
      assert.equal(projUnarchive.json.item.archived, false);

      // Notes CRUD
      const noteAdd = await call('/api/config/notes', 'POST', { text: 'First note\nLine 2' });
      assert.equal(noteAdd.status, 200);
      const noteId = noteAdd.json.item.id;
      assert.equal(typeof noteId, 'number');
      assert.equal(noteAdd.json.item.text, 'First note\nLine 2');

      const notePatch = await call(`/api/config/notes/${noteId}`, 'PATCH', { text: 'Updated note' });
      assert.equal(notePatch.status, 200);
      assert.equal(notePatch.json.item.text, 'Updated note');

      // Reminders CRUD + toggle
      const remAdd = await call('/api/config/reminders', 'POST', {
        title: 'Standup',
        due: '2026-12-09',
        dueTime: '09:30',
        priority: 1,
        project: 'Platform',
      });
      assert.equal(remAdd.status, 200);
      const remId = remAdd.json.item.id;
      assert.equal(remAdd.json.item.schedule, '2026-12-09 09:30');
      assert.equal(remAdd.json.item.enabled, true);

      // Partial PATCH preserves priority and clears dueTime
      const remPatch = await call(`/api/config/reminders/${remId}`, 'PATCH', {
        title: 'Daily Standup',
        dueTime: '',
      });
      assert.equal(remPatch.status, 200);
      assert.equal(remPatch.json.item.title, 'Daily Standup');
      assert.equal(remPatch.json.item.priority, 1);
      assert.equal(remPatch.json.item.due, '2026-12-09');
      assert.equal(remPatch.json.item.dueTime, null);
      assert.equal(remPatch.json.item.schedule, '2026-12-09');

      // Toggle reminder: open -> done -> open
      const toggle1 = await call(`/api/config/reminders/${remId}/toggle`, 'POST');
      assert.equal(toggle1.status, 200);
      assert.equal(toggle1.json.ok, true);
      assert.equal(toggle1.json.done, true);
      assert.equal(toggle1.json.enabled, false);
      assert.equal(toggle1.json.item.enabled, false);
      assert.ok(toggle1.json.item.doneAt);

      const toggle2 = await call(`/api/config/reminders/${remId}/toggle`, 'POST');
      assert.equal(toggle2.status, 200);
      assert.equal(toggle2.json.done, false);
      assert.equal(toggle2.json.enabled, true);
      assert.equal(toggle2.json.item.enabled, true);
      assert.equal(toggle2.json.item.doneAt, null);

      // Verify GET /api/config reflects all mutations
      const cfg = await call('/api/config');
      assert.equal(cfg.status, 200);
      assert.equal(cfg.json.links.length, 1);
      assert.equal(cfg.json.links[0].name, 'handbook');
      assert.equal(cfg.json.projects.length, 1);
      assert.equal(cfg.json.projects[0].name, 'Platform');
      assert.equal(cfg.json.notes.length, 1);
      assert.equal(cfg.json.notes[0].text, 'Updated note');
      assert.equal(cfg.json.reminders.length, 1);
      assert.equal(cfg.json.reminders[0].title, 'Daily Standup');

      // Deletes
      assert.deepEqual(await call('/api/config/links/handbook', 'DELETE'), {
        status: 200,
        json: { ok: true, id: 'handbook' },
      });
      assert.deepEqual(await call('/api/config/projects/Platform', 'DELETE'), {
        status: 200,
        json: { ok: true, id: 'Platform' },
      });
      assert.deepEqual(await call(`/api/config/notes/${noteId}`, 'DELETE'), {
        status: 200,
        json: { ok: true, id: noteId },
      });
      assert.deepEqual(await call(`/api/config/reminders/${remId}`, 'DELETE'), {
        status: 200,
        json: { ok: true, id: remId },
      });

      const after = await call('/api/config');
      assert.equal(after.json.links.length, 0);
      assert.equal(after.json.projects.length, 0);
      assert.equal(after.json.notes.length, 0);
      assert.equal(after.json.reminders.length, 0);
    } finally {
      await server?.close();
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('supports loops, playbook (+ retire), memories, settings (with secret masking), and read-only plans', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-web-config-ext-'));
    let server;
    try {
      seedWavePlan(db);
      const testEnv = await startTestServer({ db, workspace });
      server = testEnv.server;
      const { call } = testEnv;

      // Loops CRUD + attached delete conflict
      const loopAdd = await call('/api/config/loops', 'POST', {
        name: 'ship-it',
        description: 'Plan, build, verify',
        steps: 'plan, build, verify',
        doneWhen: 'tests green',
        hardStops: ['merge'],
      });
      assert.equal(loopAdd.status, 200);
      const loopId = loopAdd.json.item.id;
      assert.deepEqual(loopAdd.json.item.steps, ['plan', 'build', 'verify']);

      // Duplicate loop name -> 409
      assert.equal((await call('/api/config/loops', 'POST', { name: 'ship-it' })).status, 409);

      const loopPatch = await call(`/api/config/loops/${loopId}`, 'PATCH', {
        name: 'ship-v2',
        steps: [{ id: 'verify', prompt: 'Run test suite' }],
      });
      assert.equal(loopPatch.status, 200);
      assert.equal(loopPatch.json.item.name, 'ship-v2');
      assert.deepEqual(loopPatch.json.item.steps, [{ id: 'verify', prompt: 'Run test suite' }]);

      // Attached loop cannot be deleted -> 409
      ensureLoopsSchema(db);
      attachGoalLoop(db, { goalId: 1, templateId: loopId });
      const attachedDel = await call(`/api/config/loops/${loopId}`, 'DELETE');
      assert.equal(attachedDel.status, 409);
      assert.match(attachedDel.json.error, /attached/i);

      db.prepare('DELETE FROM goal_loops WHERE goal_id = 1').run();
      assert.equal((await call(`/api/config/loops/${loopId}`, 'DELETE')).status, 200);

      // Playbook CRUD + retire
      const pbAdd = await call('/api/config/playbook', 'POST', {
        title: 'Hung test runner',
        kind: 'pitfall',
        body: 'Interval timer leaked after assertion failure',
        project: 'relie-core',
        stepKey: 'verify',
      });
      assert.equal(pbAdd.status, 200);
      const pbId = pbAdd.json.item.id;
      assert.equal(pbAdd.json.item.status, 'active');
      assert.equal(pbAdd.json.item.kind, 'pitfall');
      assert.equal(pbAdd.json.item.stepKey, 'verify');

      const pbPatch = await call(`/api/config/playbook/${pbId}`, 'PATCH', {
        body: 'Ink interval timer leaked when test threw',
      });
      assert.equal(pbPatch.status, 200);
      assert.equal(pbPatch.json.item.body, 'Ink interval timer leaked when test threw');
      assert.equal(pbPatch.json.item.status, 'active');

      const pbRetire = await call(`/api/config/playbook/${pbId}/retire`, 'POST', {
        reason: 'Always close handles in finally',
      });
      assert.equal(pbRetire.status, 200);
      assert.equal(pbRetire.json.item.status, 'retired');
      assert.equal(pbRetire.json.item.retiredReason, 'Always close handles in finally');

      // Retire with empty body also succeeds
      const pbAdd2 = await call('/api/config/playbook', 'POST', { title: 'Second rule' });
      const pbRetire2 = await call(`/api/config/playbook/${pbAdd2.json.item.id}/retire`, 'POST');
      assert.equal(pbRetire2.status, 200);
      assert.equal(pbRetire2.json.item.status, 'retired');

      assert.equal((await call(`/api/config/playbook/${pbId}`, 'DELETE')).status, 200);
      assert.equal((await call(`/api/config/playbook/${pbAdd2.json.item.id}`, 'DELETE')).status, 200);

      // Memories CRUD (partial PATCH preserves untouched fields!)
      const memAdd = await call('/api/config/memories', 'POST', {
        key: 'test-timeout',
        content: 'Use --test-timeout=300000',
        kind: 'rule',
        project: 'relie',
        repo: 'relie-core',
      });
      assert.equal(memAdd.status, 200);
      const memId = memAdd.json.item.id;

      const memPartial = await call(`/api/config/memories/${memId}`, 'PATCH', {
        content: 'Always pass --test-timeout=300000',
      });
      assert.equal(memPartial.status, 200);
      assert.equal(memPartial.json.item.key, 'test-timeout');
      assert.equal(memPartial.json.item.kind, 'rule');
      assert.equal(memPartial.json.item.project, 'relie');
      assert.equal(memPartial.json.item.repo, 'relie-core');
      assert.equal(memPartial.json.item.content, 'Always pass --test-timeout=300000');

      // Second memory + unique collision on rename -> 409
      const memAdd2 = await call('/api/config/memories', 'POST', {
        key: 'other-key',
        content: 'Other content',
        project: 'relie',
        repo: 'relie-core',
      });
      const memConflict = await call(`/api/config/memories/${memAdd2.json.item.id}`, 'PATCH', {
        key: 'test-timeout',
      });
      assert.equal(memConflict.status, 409);

      assert.equal((await call(`/api/config/memories/${memId}`, 'DELETE')).status, 200);
      assert.equal((await call(`/api/config/memories/${memAdd2.json.item.id}`, 'DELETE')).status, 200);

      // Settings PATCH (enum, string, secret) + 405 on POST/DELETE
      const permPatch = await call('/api/config/settings/permissionMode', 'PATCH', { value: 'plan' });
      assert.equal(permPatch.status, 200);
      assert.equal(permPatch.json.item.key, 'permissionMode');
      assert.equal(permPatch.json.item.value, 'plan');

      const modelPatch = await call('/api/config/settings/claudeModel', 'PATCH', { claudeModel: 'sonnet' });
      assert.equal(modelPatch.status, 200);
      assert.equal(modelPatch.json.item.value, 'sonnet');

      const acpPatch = await call('/api/config/settings/acpMode', 'PATCH', { value: 'on' });
      assert.equal(acpPatch.status, 200);
      assert.equal(acpPatch.json.item.value, 'on');

      // Review cards: three-way enum, "all" alias normalizes to always
      const reviewPatch = await call('/api/config/settings/reviewCards', 'PATCH', { value: 'off' });
      assert.equal(reviewPatch.status, 200);
      assert.equal(reviewPatch.json.item.value, 'off');
      assert.deepEqual(reviewPatch.json.item.options, ['always', 'auto', 'off']);
      const reviewAll = await call('/api/config/settings/reviewCards', 'PATCH', { value: 'all' });
      assert.equal(reviewAll.json.item.value, 'always');
      assert.equal(JSON.parse(readFileSync(join(workspace, 'settings.json'), 'utf8')).reviewCards, 'always');

      // Secret setting: stored encrypted, never echoed in plaintext
      const rawSecret = 'sk-live-secret-987654321';
      const secretPatch = await call('/api/config/settings/deepseekApiKey', 'PATCH', { value: rawSecret });
      assert.equal(secretPatch.status, 200);
      assert.equal(secretPatch.json.item.key, 'deepseekApiKey');
      assert.equal(secretPatch.json.item.value, 'sk-l•••4321');
      assert.equal(JSON.stringify(secretPatch.json).includes(rawSecret), false);
      assert.equal(readProviderSecrets(workspace).deepseekApiKey, rawSecret);
      const encPath = join(workspace, 'secrets', 'providers.enc.json');
      assert.equal(existsSync(encPath), true);
      assert.equal(readFileSync(encPath, 'utf8').includes(rawSecret), false);

      // GET /api/config also masks the secret and includes read-only plans
      const cfg = await call('/api/config');
      assert.equal(cfg.status, 200);
      const secretRow = cfg.json.settings.find((s) => s.key === 'deepseekApiKey');
      assert.equal(secretRow.value, 'sk-l•••4321');
      assert.equal(cfg.json.plans.length, 1);

      // Clearing secret works
      const secretClear = await call('/api/config/settings/deepseekApiKey', 'PATCH', { value: '' });
      assert.equal(secretClear.status, 200);
      assert.equal(secretClear.json.item.value, '');
      assert.equal(readProviderSecrets(workspace).deepseekApiKey, undefined);

      // Edit-only settings reject POST and DELETE with 405
      assert.equal((await call('/api/config/settings', 'POST', { permissionMode: 'auto' })).status, 405);
      assert.equal((await call('/api/config/settings/permissionMode', 'DELETE')).status, 405);

      // Read-only plans reject POST, PATCH, and DELETE with 405
      assert.equal((await call('/api/config/plans', 'POST', { title: 'Nope' })).status, 405);
      assert.equal((await call('/api/config/plans/plan:sess-plan-1', 'PATCH', { title: 'Nope' })).status, 405);
      assert.equal((await call('/api/config/plans/plan:sess-plan-1', 'DELETE')).status, 405);

      // Jobs CRUD (including approved/enabled toggles via PATCH, duplicate 409, and numeric-id DELETE)
      const jobAdd = await call('/api/config/jobs', 'POST', {
        name: 'nightly-audit',
        project: 'relie-core',
        kind: 'agent',
        prompt: 'Check repo health',
        args: '--fast, --json',
        everyMin: 60,
      });
      assert.equal(jobAdd.status, 200);
      assert.equal(jobAdd.json.ok, true);
      const jobId = jobAdd.json.item.id;
      assert.equal(typeof jobId, 'number');
      assert.equal(jobAdd.json.item.enabled, true);
      assert.equal(jobAdd.json.item.approved, false);
      assert.deepEqual(jobAdd.json.item.args, ['--fast', '--json']);

      const jobAdd2 = await call('/api/config/jobs', 'POST', {
        name: 'sync-plugin',
        kind: 'tool',
        tool: 'plugins/sync.mjs',
        everyMin: 15,
        enabled: false,
        approved: true,
      });
      assert.equal(jobAdd2.status, 200);
      assert.equal(jobAdd2.json.item.enabled, false);
      assert.equal(jobAdd2.json.item.approved, true);

      // Duplicate job name -> 409
      assert.equal(
        (await call('/api/config/jobs', 'POST', { name: 'NIGHTLY-AUDIT', everyMin: 10 })).status,
        409,
      );

      // Partial PATCH updates approved/enabled/everyMin while preserving other fields
      const jobPatch = await call(`/api/config/jobs/${jobId}`, 'PATCH', {
        approved: true,
        enabled: false,
        everyMin: 30,
      });
      assert.equal(jobPatch.status, 200);
      assert.equal(jobPatch.json.item.approved, true);
      assert.equal(jobPatch.json.item.enabled, false);
      assert.equal(jobPatch.json.item.everyMin, 30);
      assert.equal(jobPatch.json.item.prompt, 'Check repo health');

      // Rename conflict -> 409
      assert.equal(
        (await call(`/api/config/jobs/${jobId}`, 'PATCH', { name: 'sync-plugin' })).status,
        409,
      );

      const cfgWithJobs = await call('/api/config');
      assert.equal(cfgWithJobs.status, 200);
      assert.equal(cfgWithJobs.json.jobs.length, 2);

      assert.deepEqual(await call(`/api/config/jobs/${jobId}`, 'DELETE'), {
        status: 200,
        json: { ok: true, id: jobId },
      });
      assert.deepEqual(await call(`/api/config/jobs/${jobAdd2.json.item.id}`, 'DELETE'), {
        status: 200,
        json: { ok: true, id: jobAdd2.json.item.id },
      });
      assert.equal((await call(`/api/config/jobs/${jobId}`, 'DELETE')).status, 404);
    } finally {
      await server?.close();
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('returns accurate 400, 404, 405, and 503 error responses for invalid inputs and missing resources', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-web-config-err-'));
    let server;
    try {
      const testEnv = await startTestServer({ db, workspace });
      server = testEnv.server;
      const { call } = testEnv;

      // Unknown section -> 404
      assert.equal((await call('/api/config/bogus', 'POST', {})).status, 404);
      assert.equal((await call('/api/config/bogus/1', 'PATCH', {})).status, 404);
      assert.equal((await call('/api/config/bogus/1', 'DELETE')).status, 404);

      // Malformed URI encoding -> 400
      assert.equal((await call('/api/config/links/%ZZ', 'DELETE')).status, 400);
      assert.equal((await call('/api/config/playbook/%ZZ/retire', 'POST', {})).status, 400);
      assert.equal((await call('/api/config/reminders/%ZZ/toggle', 'POST')).status, 400);

      // Non-object JSON body -> 400
      assert.equal((await call('/api/config/notes', 'POST', ['not-an-object'])).status, 400);
      assert.equal((await call('/api/config/playbook/1/retire', 'POST', ['bad'])).status, 400);

      // Invalid numeric IDs -> 400
      for (const badId of ['abc', '0', '-5', '1.5']) {
        assert.equal((await call(`/api/config/notes/${badId}`, 'PATCH', { text: 'x' })).status, 400);
        assert.equal((await call(`/api/config/reminders/${badId}/toggle`, 'POST')).status, 400);
        assert.equal((await call(`/api/config/playbook/${badId}/retire`, 'POST', {})).status, 400);
        assert.equal((await call(`/api/config/loops/${badId}`, 'DELETE')).status, 400);
        assert.equal((await call(`/api/config/memories/${badId}`, 'PATCH', { content: 'x' })).status, 400);
        assert.equal((await call(`/api/config/jobs/${badId}`, 'PATCH', { everyMin: 10 })).status, 400);
        assert.equal((await call(`/api/config/jobs/${badId}`, 'DELETE')).status, 400);
      }

      // Missing items -> 404
      assert.equal((await call('/api/config/links/nope', 'PATCH', { path: '/x' })).status, 404);
      assert.equal((await call('/api/config/links/nope', 'DELETE')).status, 404);
      assert.equal((await call('/api/config/projects/nope', 'PATCH', { category: 'x' })).status, 404);
      assert.equal((await call('/api/config/projects/nope', 'DELETE')).status, 404);
      assert.equal((await call('/api/config/notes/999', 'PATCH', { text: 'x' })).status, 404);
      assert.equal((await call('/api/config/notes/999', 'DELETE')).status, 404);
      assert.equal((await call('/api/config/reminders/999', 'PATCH', { title: 'x' })).status, 404);
      assert.equal((await call('/api/config/reminders/999', 'DELETE')).status, 404);
      assert.equal((await call('/api/config/reminders/999/toggle', 'POST')).status, 404);
      assert.equal((await call('/api/config/loops/999', 'PATCH', { name: 'x' })).status, 404);
      assert.equal((await call('/api/config/loops/999', 'DELETE')).status, 404);
      assert.equal((await call('/api/config/playbook/999', 'PATCH', { title: 'x' })).status, 404);
      assert.equal((await call('/api/config/playbook/999', 'DELETE')).status, 404);
      assert.equal((await call('/api/config/playbook/999/retire', 'POST', {})).status, 404);
      assert.equal((await call('/api/config/memories/999', 'PATCH', { content: 'x' })).status, 404);
      assert.equal((await call('/api/config/memories/999', 'DELETE')).status, 404);
      assert.equal((await call('/api/config/jobs/999', 'PATCH', { everyMin: 5 })).status, 404);
      assert.equal((await call('/api/config/jobs/999', 'DELETE')).status, 404);
      assert.equal((await call('/api/config/settings/notASetting', 'PATCH', { value: 'x' })).status, 404);

      // Validation errors -> 400
      assert.equal((await call('/api/config/links', 'POST', { name: 'a', path: '  ' })).status, 400);
      assert.equal((await call('/api/config/projects', 'POST', { name: '  ' })).status, 400);
      assert.equal((await call('/api/config/notes', 'POST', { text: '   ' })).status, 400);
      assert.equal((await call('/api/config/reminders', 'POST', { title: 'Ok', priority: 'high' })).status, 400);
      assert.equal((await call('/api/config/loops', 'POST', { name: 'bad-steps', steps: '[broken' })).status, 400);
      assert.equal((await call('/api/config/playbook', 'POST', { title: 'Bad', kind: 'nope' })).status, 400);
      assert.equal((await call('/api/config/memories', 'POST', { key: '', content: 'x' })).status, 400);
      assert.equal((await call('/api/config/jobs', 'POST', { name: '', everyMin: 5 })).status, 400);
      assert.equal((await call('/api/config/jobs', 'POST', { name: 'bad-int', everyMin: 0 })).status, 400);
      assert.equal((await call('/api/config/jobs', 'POST', { name: 'bad-kind', everyMin: 5, kind: 'cron' })).status, 400);
      assert.equal((await call('/api/config/jobs', 'POST', { name: 'bad-args', everyMin: 5, args: '[broken' })).status, 400);
      assert.equal((await call('/api/config/settings/permissionMode', 'PATCH', { value: 'invalid' })).status, 400);
      assert.equal(
        (await call('/api/config/settings/workerPermissionMode', 'PATCH', { value: 'bypassPermissions' })).status,
        400,
      );
      assert.equal((await call('/api/config/settings/acpMode', 'PATCH', { value: 'maybe' })).status, 400);
      assert.equal((await call('/api/config/settings/reviewCards', 'PATCH', { value: 'sometimes' })).status, 400);
      assert.equal((await call('/api/config/settings/claudeModel', 'PATCH', {})).status, 400);

      // Missing workspace on settings PATCH -> 400; missing db on DB mutation -> 503
      const noDepsHandle = createConfigRoutes({ db: null, workspace: null });
      const resNoWs = makeMockRes();
      await noDepsHandle({
        method: 'PATCH',
        pathname: '/api/config/settings/claudeModel',
        body: { value: 'opus' },
        res: resNoWs,
      });
      assert.equal(resNoWs.status, 400);

      const resNoDb = makeMockRes();
      await noDepsHandle({
        method: 'POST',
        pathname: '/api/config/reminders/1/toggle',
        body: {},
        res: resNoDb,
      });
      assert.equal(resNoDb.status, 503);
    } finally {
      await server?.close();
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('supports brain overview, auto-distill, approve/retire/delete items, and dismiss/delete cases', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-web-config-brain-'));
    let server;
    try {
      const { addBrainCase, addBrainItem, ensureBrainSchema } = await import('../src/infra/db/brain.mjs');
      ensureBrainSchema(db);
      const existing = addBrainItem(db, {
        title: 'Verify before claiming',
        kind: 'rule',
        status: 'approved',
        body: 'Check files before answering.',
        keywords: ['verify'],
      });
      const c1 = addBrainCase(db, {
        correctionText: "nah, you're being shallow, verify first",
        category: 'steering',
        signalScore: 2,
      });
      const c2 = addBrainCase(db, {
        correctionText: 'stop guessing flags, read the CLI help',
        category: 'correction',
        signalScore: 2,
      });

      const handle = createConfigRoutes({
        db,
        workspace,
        runModel: async () =>
          JSON.stringify([
            {
              updateId: existing.id,
              title: 'Verify before claiming',
              kind: 'rule',
              body: 'Always inspect files and run checks before asserting.',
              applies: 'All debugging turns',
              keywords: ['verify', 'shallow'],
            },
            {
              title: 'Read CLI help before guessing flags',
              kind: 'rule',
              body: 'Inspect --help or source instead of guessing CLI flags.',
              applies: 'CLI invocations',
              keywords: ['cli', 'flags'],
            },
          ]),
      });

      // GET /api/config/brain
      const overview = await handle({ method: 'GET', pathname: '/api/config/brain' });
      assert.equal(overview.items.length, 1);
      assert.equal(overview.cases.length, 2);
      assert.equal(overview.stats.pendingCases, 2);

      // DELETE one case before distill
      const delCase = await handle({
        method: 'DELETE',
        pathname: `/api/config/brain/cases/${c2.id}`,
      });
      assert.equal(delCase.ok, true);
      assert.equal(delCase.id, c2.id);

      // POST /api/config/brain/distill with autoApprove: true
      const distilled = await handle({
        method: 'POST',
        pathname: '/api/config/brain/distill',
        body: { engine: 'claude', autoApprove: true },
      });
      assert.equal(distilled.ok, true);
      assert.equal(distilled.result.distilledCases, 1);
      assert.equal(distilled.result.updated.length, 1);
      assert.equal(distilled.result.created.length, 1);
      assert.equal(distilled.result.created[0].status, 'approved');
      assert.equal(distilled.cases.length, 0);

      // Retire, re-approve, and delete the newly created item
      const createdId = distilled.result.created[0].id;
      const retired = await handle({
        method: 'POST',
        pathname: `/api/config/brain/items/${createdId}/retire`,
        body: { reason: 'superseded' },
      });
      assert.equal(retired.item.status, 'retired');

      const reapproved = await handle({
        method: 'POST',
        pathname: `/api/config/brain/items/${createdId}/approve`,
        body: { revive: true },
      });
      assert.equal(reapproved.item.status, 'approved');

      const deleted = await handle({
        method: 'DELETE',
        pathname: `/api/config/brain/${createdId}`,
      });
      assert.equal(deleted.ok, true);
      assert.equal(deleted.id, createdId);

      // Dismiss a fresh case
      const c3 = addBrainCase(db, { correctionText: 'ignore this one', category: 'steering', signalScore: 1 });
      const dismissed = await handle({
        method: 'POST',
        pathname: `/api/config/brain/cases/${c3.id}/dismiss`,
        body: {},
      });
      assert.equal(dismissed.ok, true);
      assert.equal(dismissed.id, c3.id);
      assert.ok(c1.id > 0);
    } finally {
      await server?.close();
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('config routes: brain re-learn a goal (same distill endpoint)', () => {
  it('lists goals in the overview and re-learns one goal via goalId without touching others', async () => {
    const db = createFixture();
    try {
      const { addBrainCase, addBrainItem, ensureBrainSchema, listBrainCases } = await import('../src/infra/db/brain.mjs');
      ensureBrainSchema(db);
      const now = '2026-12-14T00:00:00.000Z';
      db.prepare("INSERT INTO goals (id, title, created_at) VALUES (7, 'Learning platform', ?1), (8, 'Other goal', ?1)").run(now);
      db.prepare("INSERT INTO sessions (id, title, engine, status, created_at, updated_at, goal_id) VALUES ('s7', 't', 'agy', 'idle', ?1, ?1, 7), ('s8', 't', 'claude', 'idle', ?1, ?1, 8)").run(now);
      const turn = db.prepare('INSERT INTO turns (session_id, role, text, created_at) VALUES (?1, ?2, ?3, ?4)');
      turn.run('s7', 'user', 'research it', now);
      turn.run('s7', 'assistant', 'Here are the basics.', now);
      turn.run('s7', 'user', 'I think is kind of stupid to create a static document, keep everything inside one document', now);
      const old = addBrainItem(db, { title: 'Old narrow rule', kind: 'rule', status: 'approved' });
      const done = addBrainCase(db, { sessionId: 's7', goalId: 7, correctionText: 'nah, too shallow, dig deeper' });
      db.prepare("UPDATE brain_cases SET status = 'distilled', promoted_item_id = ?1 WHERE id = ?2").run(old.id, done.id);
      const otherGoal = addBrainCase(db, { sessionId: 's8', goalId: 8, correctionText: 'nah, verify first' });

      let prompt = '';
      const handle = createConfigRoutes({
        db,
        workspace: null,
        runModel: async (p) => {
          prompt = p;
          return JSON.stringify([{ title: 'Go deeper than labels', scope: 'global', caseIds: [done.id], supersedes: [old.id] }]);
        },
      });

      const overview = await handle({ method: 'GET', pathname: '/api/config/brain' });
      assert.deepEqual(overview.goals.map((g) => g.id).sort(), [7, 8]);
      assert.equal(overview.goals.find((g) => g.id === 7).cases, 1);

      const res = await handle({ method: 'POST', pathname: '/api/config/brain/distill', body: { goalId: 7 } });
      assert.equal(res.result.newCases.length, 1, 'missed pushback found by rescan');
      assert.equal(res.result.reopenedCases, 1);
      assert.match(prompt, /LEARNED EARLIER/);
      assert.doesNotMatch(prompt, new RegExp(`Case #${otherGoal.id}\b`));
      assert.equal(res.result.created[0].status, 'inbox', 'drafts by default');
      assert.deepEqual(res.cases.map((c) => c.id), [otherGoal.id], 'only the other goal case is left in the inbox');

      // Approving the draft through the UI route retires what it replaces.
      await handle({ method: 'POST', pathname: `/api/config/brain/items/${res.result.created[0].id}/approve`, body: {} });
      const after = await handle({ method: 'GET', pathname: '/api/config/brain' });
      assert.equal(after.items.find((i) => i.id === old.id).status, 'retired');
      assert.equal(listBrainCases(db, { status: 'all', goalId: 7 }).length, 2);
    } finally {
      db.close();
    }
  });
});

describe('config routes: brain export and import', () => {
  it('exports global or all approved items and imports with dryRun, overview refresh, and 400 validation', async () => {
    const srcDb = createFixture();
    const dstDb = createFixture();
    try {
      const { addBrainItem, ensureBrainSchema, listBrainItems } = await import('../src/infra/db/brain.mjs');
      ensureBrainSchema(srcDb);
      ensureBrainSchema(dstDb);

      const now = '2026-12-14T00:00:00.000Z';
      srcDb.prepare("INSERT INTO goals (id, title, created_at) VALUES (11, 'Release pipeline', ?1)").run(now);
      addBrainItem(srcDb, {
        title: 'Always run tests before commit',
        kind: 'rule',
        status: 'approved',
        body: 'Verify test suite passes.',
      });
      addBrainItem(srcDb, {
        title: 'Scoped release note rule',
        kind: 'gotcha',
        status: 'approved',
        goalId: 11,
        body: 'Include changelog summary.',
      });
      addBrainItem(srcDb, {
        title: 'Pending draft should not export',
        kind: 'rule',
        status: 'inbox',
      });

      const srcHandle = createConfigRoutes({ db: srcDb, workspace: null });
      const dstHandle = createConfigRoutes({ db: dstDb, workspace: null });

      // Export global only
      const globalExport = await srcHandle({
        method: 'POST',
        pathname: '/api/config/brain/export',
        body: { scope: 'global' },
      });
      assert.equal(globalExport.ok, true);
      assert.equal(globalExport.count, 1);
      assert.equal(globalExport.payload.schemaVersion, 2);
      assert.equal(globalExport.payload.counts.global, 1);
      assert.equal(globalExport.payload.counts.scoped, 0);
      assert.equal(globalExport.payload.entries[0].title, 'Always run tests before commit');

      // Export all (global + scoped)
      const allExport = await srcHandle({
        method: 'POST',
        pathname: '/api/config/brain/export',
        body: { scope: 'all' },
      });
      assert.equal(allExport.ok, true);
      assert.equal(allExport.count, 2);
      assert.equal(allExport.payload.counts.global, 1);
      assert.equal(allExport.payload.counts.scoped, 1);
      const scopedEntry = allExport.payload.entries.find((e) => e.title === 'Scoped release note rule');
      assert.equal(scopedEntry.scoped.goalTitle, 'Release pipeline');

      // Dry-run import into dstDb does not persist items or attach overview
      const dryRes = await dstHandle({
        method: 'POST',
        pathname: '/api/config/brain/import',
        body: { payload: allExport.payload, dryRun: true },
      });
      assert.equal(dryRes.ok, true);
      assert.equal(dryRes.imported, 1);
      assert.equal(dryRes.review, 1);
      assert.equal(dryRes.skipped, 0);
      assert.equal(dryRes.total, 2);
      assert.equal(dryRes.items, undefined);
      assert.equal(listBrainItems(dstDb, { includeRetired: true }).length, 0);

      // Live import persists items and returns updated brain overview
      const liveRes = await dstHandle({
        method: 'POST',
        pathname: '/api/config/brain/import',
        body: { payload: allExport.payload, dryRun: false },
      });
      assert.equal(liveRes.ok, true);
      assert.equal(liveRes.imported, 1);
      assert.equal(liveRes.review, 1);
      assert.equal(liveRes.skipped, 0);
      assert.equal(liveRes.total, 2);
      assert.equal(liveRes.items.length, 2);
      assert.equal(liveRes.stats.approved, 1);
      assert.equal(liveRes.stats.inbox, 1);
      assert.ok(Array.isArray(liveRes.cases));
      assert.ok(Array.isArray(liveRes.goals));

      // Bad export scope -> 400
      const badScopeRes = makeMockRes();
      await srcHandle({
        method: 'POST',
        pathname: '/api/config/brain/export',
        body: { scope: 'invalid-scope' },
        res: badScopeRes,
      });
      assert.equal(badScopeRes.status, 400);

      // Bad import payloads and unsupported schemaVersion -> 400
      for (const badPayload of [undefined, null, '{not-valid-json', { schemaVersion: 2 }, { schemaVersion: 99, entries: [] }]) {
        const badRes = makeMockRes();
        await dstHandle({
          method: 'POST',
          pathname: '/api/config/brain/import',
          body: badPayload === undefined ? {} : { payload: badPayload },
          res: badRes,
        });
        assert.equal(badRes.status, 400);
      }
    } finally {
      srcDb.close();
      dstDb.close();
    }
  });
});
