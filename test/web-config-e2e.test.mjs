import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createFixture } from './fixtures/schema.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { attachGoalLoop, ensureLoopsSchema } from '../src/infra/db/loops.mjs';
import { readProviderSecrets } from '../src/infra/settings.mjs';
import { runWeb } from '../web/server/index.mjs';

const fakeApi = {
  listApprovals: async () => [],
  getActivity: async () => null,
};

function makeCaller(baseUrl, token = 'tok') {
  return async (path, method = 'GET', body) => {
    const headers = { 'x-relie-token': token };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
}

describe('relie-web config end to end', () => {
  it('requires auth for /api/config, links config-modal.css in index.html, and serves config-modal.css', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-web-config-e2e-assets-'));
    let web;
    try {
      web = await runWeb({
        db,
        workspace,
        api: fakeApi,
        token: 'tok',
        pollMs: 50,
        pinsFile: null,
        seenFile: null,
      });

      const unauth = await fetch(`${web.url}/api/config`);
      assert.equal(unauth.status, 401);
      await unauth.arrayBuffer();

      const page = await fetch(`${web.url}/?t=tok`);
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /<link\s+rel="stylesheet"\s+href="\.\/config-modal\.css"\s*\/>/);

      const cookie = page.headers.get('set-cookie').split(';')[0];
      const css = await fetch(`${web.url}/config-modal.css`, { headers: { cookie } });
      assert.equal(css.status, 200);
      assert.match(css.headers.get('content-type') || '', /text\/css/);
      const cssText = await css.text();
      assert.match(cssText, /\.config-modal/);
      assert.match(cssText, /\.config-sidebar/);
    } finally {
      await web?.close();
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('supports live HTTP CRUD for projects and links through runWeb', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-web-config-e2e-proj-links-'));
    let web;
    try {
      web = await runWeb({
        db,
        workspace,
        api: fakeApi,
        token: 'tok',
        pollMs: 50,
        pinsFile: null,
        seenFile: null,
      });
      const call = makeCaller(web.url);

      // Projects: Create -> Read -> Update (rename + metadata + archive toggle) -> Delete
      const createdProj = await call('/api/config/projects', 'POST', {
        name: 'Web Core',
        category: 'Engineering',
        tools: 'git, node',
      });
      assert.equal(createdProj.status, 200);
      assert.equal(createdProj.json.ok, true);
      assert.equal(createdProj.json.item.name, 'Web Core');
      assert.equal(createdProj.json.item.category, 'Engineering');
      assert.deepEqual(createdProj.json.item.tools, ['git', 'node']);
      assert.equal(createdProj.json.item.archived, false);

      const renamedProj = await call(
        `/api/config/projects/${encodeURIComponent('Web Core')}`,
        'PATCH',
        { name: 'Platform', category: 'Core', tools: ['node', 'pnpm'], archived: true },
      );
      assert.equal(renamedProj.status, 200);
      assert.equal(renamedProj.json.item.name, 'Platform');
      assert.equal(renamedProj.json.item.category, 'Core');
      assert.deepEqual(renamedProj.json.item.tools, ['node', 'pnpm']);
      assert.equal(renamedProj.json.item.archived, true);

      const unarchivedProj = await call('/api/config/projects/Platform', 'PATCH', { archived: false });
      assert.equal(unarchivedProj.status, 200);
      assert.equal(unarchivedProj.json.item.archived, false);

      // Links: Create -> Duplicate 409 -> Partial PATCH -> Rename/Unmap -> Read -> Delete
      const createdLink = await call('/api/config/links', 'POST', {
        name: '@docs',
        path: 'docs-folder',
        project: 'Platform',
      });
      assert.equal(createdLink.status, 200);
      assert.deepEqual(createdLink.json.item, {
        name: 'docs',
        path: resolve(workspace, 'docs-folder'),
        project: 'Platform',
        mapped: true,
      });

      const dupLink = await call('/api/config/links', 'POST', { name: 'docs', path: 'other' });
      assert.equal(dupLink.status, 409);

      const patchedLink = await call('/api/config/links/docs', 'PATCH', {
        path: 'docs-v2',
      });
      assert.equal(patchedLink.status, 200);
      assert.deepEqual(patchedLink.json.item, {
        name: 'docs',
        path: resolve(workspace, 'docs-v2'),
        project: 'Platform',
        mapped: true,
      });

      const renamedLink = await call('/api/config/links/docs', 'PATCH', {
        name: 'handbook',
        project: '',
      });
      assert.equal(renamedLink.status, 200);
      assert.deepEqual(renamedLink.json.item, {
        name: 'handbook',
        path: resolve(workspace, 'docs-v2'),
        project: null,
        mapped: false,
      });

      const cfg = await call('/api/config');
      assert.equal(cfg.status, 200);
      assert.deepEqual(
        cfg.json.projects.map((p) => p.name),
        ['Platform'],
      );
      assert.deepEqual(
        cfg.json.links.map((l) => l.name),
        ['handbook'],
      );

      assert.deepEqual(await call('/api/config/links/handbook', 'DELETE'), {
        status: 200,
        json: { ok: true, id: 'handbook' },
      });
      assert.deepEqual(await call('/api/config/projects/Platform', 'DELETE'), {
        status: 200,
        json: { ok: true, id: 'Platform' },
      });

      const after = await call('/api/config');
      assert.equal(after.json.links.length, 0);
      assert.equal(after.json.projects.length, 0);
      assert.equal((await call('/api/config/projects/Platform', 'DELETE')).status, 404);
      assert.equal((await call('/api/config/links/handbook', 'DELETE')).status, 404);
    } finally {
      await web?.close();
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('supports live HTTP CRUD for loops, settings, and reminders through runWeb', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-web-config-e2e-lsr-'));
    let web;
    try {
      const goalId = addGoal(db, { title: 'Config E2E goal', project: 'relie-core' });
      web = await runWeb({
        db,
        workspace,
        api: fakeApi,
        token: 'tok',
        pollMs: 50,
        pinsFile: null,
        seenFile: null,
      });
      const call = makeCaller(web.url);

      // Loops: Create -> Read via /api/config & /api/loops -> Update -> Attached 409 -> Detach -> Delete
      const createdLoop = await call('/api/config/loops', 'POST', {
        name: 'release-loop',
        description: 'Plan, build, verify',
        steps: 'plan, build, verify',
        doneWhen: 'all checks green',
        hardStops: ['deploy'],
      });
      assert.equal(createdLoop.status, 200);
      assert.equal(createdLoop.json.ok, true);
      const loopId = createdLoop.json.item.id;
      assert.equal(typeof loopId, 'number');
      assert.deepEqual(createdLoop.json.item.steps, ['plan', 'build', 'verify']);

      // Loop created via /api/config/loops is also visible on goal-routes' GET /api/loops
      const goalLoopsList = await call('/api/loops');
      assert.equal(goalLoopsList.status, 200);
      assert.deepEqual(goalLoopsList.json.loops, [
        { id: loopId, name: 'release-loop', description: 'Plan, build, verify', steps: 3 },
      ]);

      const updatedLoop = await call(`/api/config/loops/${loopId}`, 'PATCH', {
        name: 'release-v2',
        description: 'Build and verify',
        steps: [{ id: 'build', prompt: 'Build package' }, { id: 'verify', prompt: 'Run tests' }],
      });
      assert.equal(updatedLoop.status, 200);
      assert.equal(updatedLoop.json.item.name, 'release-v2');
      assert.equal(updatedLoop.json.item.steps.length, 2);

      // Attaching loop to goal prevents delete (409) until detached
      ensureLoopsSchema(db);
      attachGoalLoop(db, { goalId, templateId: loopId });
      assert.equal((await call(`/api/config/loops/${loopId}`, 'DELETE')).status, 409);

      assert.equal((await call(`/api/goals/${goalId}/loop`, 'DELETE')).status, 200);
      assert.deepEqual(await call(`/api/config/loops/${loopId}`, 'DELETE'), {
        status: 200,
        json: { ok: true, id: loopId },
      });

      // Settings: Read -> Update enum/string/secret -> Verify masking & persistence -> Clear -> 405 on POST/DELETE
      const permPatch = await call('/api/config/settings/permissionMode', 'PATCH', { value: 'plan' });
      assert.equal(permPatch.status, 200);
      assert.equal(permPatch.json.item.key, 'permissionMode');
      assert.equal(permPatch.json.item.value, 'plan');

      const modelPatch = await call('/api/config/settings/claudeModel', 'PATCH', { value: 'sonnet' });
      assert.equal(modelPatch.status, 200);
      assert.equal(modelPatch.json.item.value, 'sonnet');

      const rawKey = 'sk-e2e-secret-99887766';
      const secretPatch = await call('/api/config/settings/deepseekApiKey', 'PATCH', { value: rawKey });
      assert.equal(secretPatch.status, 200);
      assert.equal(secretPatch.json.item.value, 'sk-e•••7766');
      assert.equal(JSON.stringify(secretPatch.json).includes(rawKey), false);
      assert.equal(readProviderSecrets(workspace).deepseekApiKey, rawKey);
      const encPath = join(workspace, 'secrets', 'providers.enc.json');
      assert.equal(existsSync(encPath), true);
      assert.equal(readFileSync(encPath, 'utf8').includes(rawKey), false);

      assert.equal((await call('/api/config/settings', 'POST', { value: 'auto' })).status, 405);
      assert.equal((await call('/api/config/settings/permissionMode', 'DELETE')).status, 405);
      assert.equal((await call('/api/config/settings/permissionMode', 'PATCH', { value: 'invalid' })).status, 400);

      // Reminders: Create -> Update -> Toggle done/open -> Verify in GET /api/config -> Delete
      const createdRem = await call('/api/config/reminders', 'POST', {
        title: 'Weekly sync',
        due: '2026-12-10',
        dueTime: '10:00',
        priority: 2,
        project: 'relie-core',
      });
      assert.equal(createdRem.status, 200);
      const remId = createdRem.json.item.id;
      assert.equal(createdRem.json.item.schedule, '2026-12-10 10:00');
      assert.equal(createdRem.json.item.enabled, true);

      const updatedRem = await call(`/api/config/reminders/${remId}`, 'PATCH', {
        title: 'Team weekly sync',
        dueTime: '11:30',
      });
      assert.equal(updatedRem.status, 200);
      assert.equal(updatedRem.json.item.title, 'Team weekly sync');
      assert.equal(updatedRem.json.item.schedule, '2026-12-10 11:30');
      assert.equal(updatedRem.json.item.priority, 2);

      const toggledOff = await call(`/api/config/reminders/${remId}/toggle`, 'POST');
      assert.equal(toggledOff.status, 200);
      assert.equal(toggledOff.json.done, true);
      assert.equal(toggledOff.json.enabled, false);
      assert.equal(toggledOff.json.item.enabled, false);

      const toggledOn = await call(`/api/config/reminders/${remId}/toggle`, 'POST');
      assert.equal(toggledOn.status, 200);
      assert.equal(toggledOn.json.done, false);
      assert.equal(toggledOn.json.enabled, true);
      assert.equal(toggledOn.json.item.enabled, true);

      const cfg = await call('/api/config');
      assert.equal(cfg.status, 200);
      assert.equal(cfg.json.loops.length, 0);
      assert.equal(cfg.json.settings.find((s) => s.key === 'permissionMode')?.value, 'plan');
      assert.equal(cfg.json.settings.find((s) => s.key === 'claudeModel')?.value, 'sonnet');
      assert.equal(cfg.json.settings.find((s) => s.key === 'deepseekApiKey')?.value, 'sk-e•••7766');
      assert.equal(cfg.json.reminders.length, 1);
      assert.equal(cfg.json.reminders[0].title, 'Team weekly sync');

      // Clear secret and delete reminder
      const clearedSecret = await call('/api/config/settings/deepseekApiKey', 'PATCH', { value: '' });
      assert.equal(clearedSecret.status, 200);
      assert.equal(clearedSecret.json.item.value, '');
      assert.equal(readProviderSecrets(workspace).deepseekApiKey, undefined);

      assert.deepEqual(await call(`/api/config/reminders/${remId}`, 'DELETE'), {
        status: 200,
        json: { ok: true, id: remId },
      });
      const after = await call('/api/config');
      assert.equal(after.json.reminders.length, 0);
      assert.equal((await call(`/api/config/reminders/${remId}/toggle`, 'POST')).status, 404);
    } finally {
      await web?.close();
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('supports live HTTP CRUD for jobs (including approved/enabled) through runWeb', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-web-config-e2e-jobs-'));
    let web;
    try {
      web = await runWeb({
        db,
        workspace,
        api: fakeApi,
        token: 'tok',
        pollMs: 50,
        pinsFile: null,
        seenFile: null,
      });
      const call = makeCaller(web.url);

      const created = await call('/api/config/jobs', 'POST', {
        name: 'nightly-audit',
        project: 'relie-core',
        kind: 'agent',
        prompt: 'Check repo health',
        args: '--fast, --json',
        everyMin: 60,
      });
      assert.equal(created.status, 200);
      assert.equal(created.json.ok, true);
      const jobId = created.json.item.id;
      assert.equal(typeof jobId, 'number');
      assert.equal(created.json.item.enabled, true);
      assert.equal(created.json.item.approved, false);

      assert.equal(
        (await call('/api/config/jobs', 'POST', { name: 'nightly-audit', everyMin: 15 })).status,
        409,
      );

      const patched = await call(`/api/config/jobs/${jobId}`, 'PATCH', {
        name: 'nightly-audit-v2',
        approved: true,
        enabled: false,
        everyMin: 30,
        kind: 'tool',
        tool: 'plugins/audit.mjs',
        args: '["--strict"]',
      });
      assert.equal(patched.status, 200);
      assert.equal(patched.json.item.name, 'nightly-audit-v2');
      assert.equal(patched.json.item.approved, true);
      assert.equal(patched.json.item.enabled, false);
      assert.equal(patched.json.item.everyMin, 30);
      assert.equal(patched.json.item.kind, 'tool');
      assert.equal(patched.json.item.tool, 'plugins/audit.mjs');
      assert.deepEqual(patched.json.item.args, ['--strict']);

      const cfg = await call('/api/config');
      assert.equal(cfg.status, 200);
      assert.equal(cfg.json.jobs.length, 1);
      assert.equal(cfg.json.jobs[0].id, jobId);
      assert.equal(cfg.json.jobs[0].approved, true);
      assert.equal(cfg.json.jobs[0].enabled, false);

      assert.deepEqual(await call(`/api/config/jobs/${jobId}`, 'DELETE'), {
        status: 200,
        json: { ok: true, id: jobId },
      });

      const after = await call('/api/config');
      assert.equal(after.json.jobs.length, 0);
      assert.equal((await call(`/api/config/jobs/${jobId}`, 'PATCH', { enabled: true })).status, 404);
      assert.equal((await call(`/api/config/jobs/${jobId}`, 'DELETE')).status, 404);
    } finally {
      await web?.close();
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
