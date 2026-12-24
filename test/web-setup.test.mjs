import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse as parsePath, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { main as relieWebMain } from '../bin/relie-web.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { initializeWorkspace } from '../src/infra/db/bootstrap.mjs';
import { openDb } from '../src/infra/db/mod.mjs';
import { getSetupStatus, readOnboarding } from '../src/infra/onboarding.mjs';
import { normalizeAgentStatuses } from '../web/public/components/onboarding.mjs';
import { readWebAccess } from '../web/server/access.mjs';
import { runWeb } from '../web/server/index.mjs';
import { validateWorkspacePath } from '../web/server/setup.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'relie-web-setup-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    });
}

function createSilentStream() {
  let text = '';
  return {
    write(chunk) {
      text += String(chunk);
      return true;
    },
    text() {
      return text;
    },
  };
}

function createFakeSpawn(handlers) {
  return (cmd, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};

    queueMicrotask(() => {
      const handler = handlers[cmd] ?? handlers['*'];
      const res = typeof handler === 'function' ? handler(cmd, args) : handler;
      if (!res || res.enoent) {
        const err = Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' });
        child.emit('error', err);
        return;
      }
      if (res.stdout) child.stdout.emit('data', Buffer.from(res.stdout, 'utf8'));
      if (res.stderr) child.stderr.emit('data', Buffer.from(res.stderr, 'utf8'));
      child.emit('close', res.exitCode ?? 0, null);
    });

    return child;
  };
}

async function apiJson(url, path, { method = 'GET', token, cookie, body, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (token !== undefined) reqHeaders['x-relie-token'] = token;
  if (cookie !== undefined) reqHeaders.cookie = cookie;
  if (body !== undefined) reqHeaders['content-type'] = 'application/json';
  const res = await fetch(`${url}${path}`, {
    method,
    headers: reqHeaders,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    json: text ? JSON.parse(text) : null,
  };
}

describe('web/server/setup.mjs path validation & authenticated pre-DB setup', () => {
  it('validates workspace paths and rejects traversal, relative, control chars, and root paths', () => {
    const rootDir = parsePath(tmpdir()).root;
    assert.throws(() => validateWorkspacePath(null), { status: 400 });
    assert.throws(() => validateWorkspacePath('   '), { status: 400 });
    assert.throws(() => validateWorkspacePath('relative/workspace'), { status: 400 });
    assert.throws(() => validateWorkspacePath(`${tmpdir()}/a/../b`), { status: 400 });
    assert.throws(() => validateWorkspacePath(`${tmpdir()}\\a\\..\\b`), { status: 400 });
    assert.throws(() => validateWorkspacePath(`${join(tmpdir(), 'bad')}\0ws`), { status: 400 });
    assert.throws(() => validateWorkspacePath(rootDir), { status: 400 });

    const allowedRoot = join(tmpdir(), 'allowed-root');
    const inside = join(allowedRoot, 'proj');
    const outside = join(tmpdir(), 'outside-root', 'proj');
    assert.equal(validateWorkspacePath(inside, { allowedRoots: [allowedRoot] }), resolve(inside));
    assert.throws(
      () => validateWorkspacePath(outside, { allowedRoots: [allowedRoot] }),
      { status: 403 },
    );
  });

  it('rejects unauthenticated requests, runs setup before openDb/workers, and transitions to live Study', async () => {
    await withTempDir(async (dir) => {
      const home = join(dir, 'home');
      const ws = join(home, 'source', 'relie-workspace');
      const neutralCwd = join(dir, 'cwd');
      mkdirSync(home, { recursive: true });
      mkdirSync(neutralCwd, { recursive: true });

      const events = [];
      let workerStopped = false;
      const fakeSpawn = createFakeSpawn({
        claude: { stdout: '{"loggedIn":true,"email":"dev@example.com"}', exitCode: 0 },
        codex: { stderr: 'Not logged in. Run codex login.', exitCode: 1 },
        agy: { enoent: true },
      });

      const web = await runWeb({
        port: 0,
        token: 'setup-tok-1234567890',
        pollMs: 50,
        env: { HOME: home, RELIE_CODEX_BIN: 'codex', RELIE_AGY_BIN: 'agy' },
        cwd: neutralCwd,
        homeDir: home,
        pinsFile: join(dir, 'pins.json'),
        seenFile: join(dir, 'seen.json'),
        agentSpawn: fakeSpawn,
        openDbImpl: (file, opts) => {
          events.push(`openDb:${file}`);
          return openDb(file, opts);
        },
        connectApiImpl: async ({ db, workspace }) => {
          events.push(`connectApi:${workspace}`);
          return {
            isStandalone: true,
            listApprovals: async () => [],
            getActivity: async () => null,
            shutdown: () => {},
          };
        },
        hostWorkerImpl: ({ workspace }) => {
          events.push(`hostWorker:${workspace}`);
          return async () => {
            workerStopped = true;
          };
        },
      });

      try {
        // Unauthorized requests rejected before setup
        for (const [method, path] of [
          ['GET', '/api/setup/status'],
          ['POST', '/api/setup/workspace'],
          ['GET', '/api/setup/agents'],
          ['POST', '/api/setup/agents'],
          ['POST', '/api/setup/complete'],
        ]) {
          const noAuth = await apiJson(web.url, path, { method });
          assert.equal(noAuth.status, 401, `${method} ${path} without token must be 401`);
          const badAuth = await apiJson(web.url, path, { method, token: 'wrong-token' });
          assert.equal(badAuth.status, 401, `${method} ${path} with wrong token must be 401`);
        }

        // Foreign Origin rejected
        const badOrigin = await apiJson(web.url, '/api/setup/status', {
          token: web.token,
          headers: { origin: 'http://evil.example' },
        });
        assert.equal(badOrigin.status, 403);

        // Authenticate via ?t= cookie
        const paired = await apiJson(web.url, `/api/setup/status?t=${encodeURIComponent(web.token)}`);
        assert.equal(paired.status, 200);
        const setCookie = paired.headers.get('set-cookie');
        assert.ok(setCookie);
        const cookie = setCookie.split(';')[0];

        assert.equal(paired.json.needsSetup, true);
        assert.equal(paired.json.ready, false);
        assert.equal(paired.json.reason, 'fresh');
        assert.equal(paired.json.initialized, false);
        assert.equal(paired.json.workerStarted, false);
        assert.deepEqual(events, []);

        // DB routes are gated before initialization
        const preSnapshot = await apiJson(web.url, '/api/snapshot', { cookie });
        assert.equal(preSnapshot.status, 503);
        assert.equal(preSnapshot.json.needsSetup, true);

        const preSessions = await apiJson(web.url, '/api/sessions', { cookie });
        assert.equal(preSessions.status, 503);
        assert.deepEqual(events, []);

        // Bad workspace payloads rejected over HTTP
        const unauthBrowse = await apiJson(web.url, '/api/setup/browse');
        assert.equal(unauthBrowse.status, 401);

        const traversalBrowse = await apiJson(web.url, `/api/setup/browse?path=${encodeURIComponent(`${dir}/a/../b`)}`, { cookie });
        assert.equal(traversalBrowse.status, 400);

        mkdirSync(join(dir, 'browse-parent', 'existing-ws'), { recursive: true });
        writeFileSync(join(dir, 'browse-parent', 'existing-ws', 'relie.db'), '');
        mkdirSync(join(dir, 'browse-parent', 'empty-dir'), { recursive: true });
        const browseRes = await apiJson(
          web.url,
          `/api/setup/browse?path=${encodeURIComponent(join(dir, 'browse-parent', 'not-created-yet'))}`,
          { cookie },
        );
        assert.equal(browseRes.status, 200);
        assert.equal(browseRes.json.path, join(dir, 'browse-parent'));
        assert.equal(browseRes.json.entries[0].name, 'existing-ws');
        assert.equal(browseRes.json.entries[0].hasDb, true);
        assert.equal(browseRes.json.entries[1].name, 'empty-dir');
        assert.equal(browseRes.json.entries[1].hasDb, false);

        const relWs = await apiJson(web.url, '/api/setup/workspace', {
          method: 'POST',
          cookie,
          body: { path: 'relative/path' },
        });
        assert.equal(relWs.status, 400);

        const traversalWs = await apiJson(web.url, '/api/setup/workspace', {
          method: 'POST',
          cookie,
          body: { path: `${dir}/a/../b` },
        });
        assert.equal(traversalWs.status, 400);

        const fileTarget = join(dir, 'not-a-dir.txt');
        writeFileSync(fileTarget, 'hi');
        const fileWs = await apiJson(web.url, '/api/setup/workspace', {
          method: 'POST',
          cookie,
          body: { path: fileTarget },
        });
        assert.equal(fileWs.status, 400);

        const missingOpen = await apiJson(web.url, '/api/setup/workspace', {
          method: 'POST',
          cookie,
          body: { mode: 'open', path: join(dir, 'does-not-exist') },
        });
        assert.equal(missingOpen.status, 404);

        // Create workspace initializes SQLite via W1 initializeWorkspace without starting workers
        const createdWs = await apiJson(web.url, '/api/setup/workspace', {
          method: 'POST',
          cookie,
          body: { mode: 'create', path: ws, name: 'Temp Study' },
        });
        assert.equal(createdWs.status, 200);
        assert.equal(createdWs.json.ok, true);
        assert.equal(createdWs.json.workspace.path, ws);
        assert.equal(createdWs.json.workspace.name, 'Temp Study');
        assert.equal(createdWs.json.workspace.created, true);
        for (const cwd of [neutralCwd, ws]) {
          const restart = getSetupStatus({ env: {}, homeDir: home, cwd });
          assert.equal(restart.needsSetup, true);
          assert.equal(restart.reason, 'interrupted');
          assert.equal(restart.workspace, ws);
          assert.equal(restart.completedAt, null);
        }
        assert.equal(createdWs.json.initialized, false);
        assert.equal(createdWs.json.workerStarted, false);
        assert.equal(existsSync(join(ws, 'relie.db')), true);
        assert.deepEqual(events, []);

        // Agent readiness reports redacted status and maps cleanly for Study onboarding UI
        const agentsRes = await apiJson(web.url, '/api/setup/agents', { cookie });
        assert.equal(agentsRes.status, 200);
        assert.equal(agentsRes.json.anyReady, true);
        assert.deepEqual(agentsRes.json.readyAgents, ['claude']);
        assert.equal(agentsRes.json.agents.claude.status, 'ready');
        assert.equal(agentsRes.json.agents.claude.output.includes('dev@example.com'), false);
        assert.equal(agentsRes.json.agents.codex.status, 'login-required');
        assert.equal(agentsRes.json.agents.codex.installed, true);
        assert.equal(agentsRes.json.agents.codex.authenticated, false);
        assert.equal(agentsRes.json.agents.agy.status, 'missing');

        const uiNormalized = normalizeAgentStatuses(agentsRes.json);
        assert.equal(uiNormalized.find((a) => a.id === 'claude').status, 'ready');
        assert.equal(uiNormalized.find((a) => a.id === 'codex').status, 'needs_auth');
        assert.equal(uiNormalized.find((a) => a.id === 'agy').status, 'missing');

        // Retry rejects invalid agents and supports re-checking a single agent
        const badAgentRetry = await apiJson(web.url, '/api/setup/agents', {
          method: 'POST',
          cookie,
          body: { agents: ['not-an-agent'] },
        });
        assert.equal(badAgentRetry.status, 400);

        const retryCodex = await apiJson(web.url, '/api/setup/agents', {
          method: 'POST',
          cookie,
          body: { agentId: 'codex' },
        });
        assert.equal(retryCodex.status, 200);
        assert.equal(retryCodex.json.list.length, 1);
        assert.equal(retryCodex.json.list[0].engine, 'codex');

        // Still no openDb or hostWorker before complete
        assert.deepEqual(events, []);

        // Complete rejects unsupported defaultAgent
        const badComplete = await apiJson(web.url, '/api/setup/complete', {
          method: 'POST',
          cookie,
          body: { defaultAgent: 'bogus-cli' },
        });
        assert.equal(badComplete.status, 400);
        assert.deepEqual(events, []);

        // Complete setup initializes Study runtime & worker in order
        const completed = await apiJson(web.url, '/api/setup/complete', {
          method: 'POST',
          cookie,
          body: { defaultAgent: 'claude' },
        });
        assert.equal(completed.status, 200);
        assert.equal(completed.json.ok, true);
        assert.equal(completed.json.completed, true);
        assert.equal(completed.json.initialized, true);
        assert.equal(completed.json.workerStarted, true);
        assert.equal(completed.json.workspace, ws);
        assert.equal(completed.json.defaultAgent, 'claude');
        assert.equal(completed.json.skipped, false);
        assert.equal(completed.json.status.needsSetup, false);
        assert.equal(completed.json.status.ready, true);

        assert.deepEqual(events, [
          `openDb:${join(ws, 'relie.db')}`,
          `connectApi:${ws}`,
          `hostWorker:${ws}`,
        ]);

        const persisted = readOnboarding({ homeDir: home });
        assert.equal(persisted.workspace, ws);
        assert.equal(persisted.defaultAgent, 'claude');
        assert.equal(persisted.workspaceName, 'Temp Study');

        // Live Study endpoints now work on the same server & cookie
        const verifyDb = openDb(join(ws, 'relie.db'), { readonly: false });
        try {
          addGoal(verifyDb, { title: 'First study goal', project: 'onboarding' });
        } finally {
          verifyDb.close();
        }
        const snap = await apiJson(web.url, '/api/snapshot', { cookie });
        assert.equal(snap.status, 200);
        assert.ok(snap.json.goals.some((g) => g.title === 'First study goal'));
      } finally {
        await web.close();
      }
      assert.equal(workerStopped, true);
    });
  });

  it('rejects incompatible/corrupt databases and allows opening a valid existing workspace without data loss', async () => {
    await withTempDir(async (dir) => {
      const home = join(dir, 'home');
      const badWs = join(dir, 'bad-ws');
      const existingWs = join(dir, 'existing-ws');
      mkdirSync(home, { recursive: true });
      mkdirSync(badWs, { recursive: true });
      writeFileSync(join(badWs, 'relie.db'), 'not a sqlite database');

      initializeWorkspace(existingWs);
      const seedDb = openDb(join(existingWs, 'relie.db'), { readonly: false });
      try {
        addGoal(seedDb, { title: 'Preexisting Goal', project: 'core' });
      } finally {
        seedDb.close();
      }

      const web = await runWeb({
        port: 0,
        token: 'tok-open-existing-1234',
        pollMs: 50,
        env: { HOME: home },
        homeDir: home,
        pinsFile: join(dir, 'pins.json'),
        seenFile: join(dir, 'seen.json'),
        hostWorkerImpl: () => async () => {},
        connectApiImpl: async () => ({
          isStandalone: true,
          listApprovals: async () => [],
          getActivity: async () => null,
        }),
      });

      try {
        const corruptRes = await apiJson(web.url, '/api/setup/workspace', {
          method: 'POST',
          token: web.token,
          body: { mode: 'open', path: badWs },
        });
        assert.equal(corruptRes.status, 409);
        assert.equal(readFileSync(join(badWs, 'relie.db'), 'utf8'), 'not a sqlite database');

        const openRes = await apiJson(web.url, '/api/setup/workspace', {
          method: 'POST',
          token: web.token,
          body: { mode: 'open', path: existingWs },
        });
        assert.equal(openRes.status, 200);
        assert.equal(openRes.json.workspace.created, false);

        // Continue without an agent (skipped: true)
        const doneRes = await apiJson(web.url, '/api/setup/complete', {
          method: 'POST',
          token: web.token,
          body: { skipped: true },
        });
        assert.equal(doneRes.status, 200);
        assert.equal(doneRes.json.defaultAgent, null);
        assert.equal(doneRes.json.skipped, true);

        const snap = await apiJson(web.url, '/api/snapshot', { token: web.token });
        assert.equal(snap.status, 200);
        assert.ok(snap.json.goals.some((g) => g.title === 'Preexisting Goal'));
      } finally {
        await web.close();
      }
    });
  });

  it('wires bin/relie-web.mjs main across fresh setup, restart persistence, and --setup reopen without premature workers', async () => {
    await withTempDir(async (dir) => {
      const home = join(dir, 'home');
      const neutralCwd = join(dir, 'cwd');
      const ws = join(dir, 'relie-ws');
      const ws2 = join(dir, 'relie-ws-2');
      mkdirSync(home, { recursive: true });
      mkdirSync(neutralCwd, { recursive: true });

      // 1. First run on fresh home: must enter setup before openDb or hostWorker
      const firstEvents = [];
      const firstCtrl = new AbortController();
      let firstWeb = null;
      const firstOut = createSilentStream();
      const firstErr = createSilentStream();

      const firstPromise = relieWebMain(['--port', '0'], {
        env: { HOME: home },
        cwd: neutralCwd,
        homeDir: home,
        stdout: firstOut,
        stderr: firstErr,
        signal: firstCtrl.signal,
        openDb: (file, opts) => {
          firstEvents.push(`openDb:${file}`);
          return openDb(file, opts);
        },
        connectApi: async ({ workspace }) => {
          firstEvents.push(`connectApi:${workspace}`);
          return {
            isStandalone: true,
            listApprovals: async () => [],
            getActivity: async () => null,
            shutdown: () => {},
          };
        },
        hostWorker: ({ workspace }) => {
          firstEvents.push(`hostWorker:${workspace}`);
          return async () => {
            firstEvents.push(`stopWorker:${workspace}`);
          };
        },
        checkAgentReadiness: async () => ({
          checkedAt: '2026-12-24T12:00:00.000Z',
          anyReady: false,
          readyAgents: [],
          agents: {},
          list: [
            {
              engine: 'claude',
              label: 'Claude Code',
              status: 'missing',
              ready: false,
              command: 'claude',
              summary: 'Claude Code CLI (claude) was not found.',
              action: 'Install Claude Code.',
              output: '',
            },
          ],
        }),
        onReady: async ({ web, setupRequired }) => {
          firstWeb = web;
          assert.equal(setupRequired, true);
          assert.deepEqual(firstEvents, []);
          assert.match(firstOut.text(), /setup required/);

          // Create workspace and enable autoWorker in settings.json before complete;
          // worker must STILL wait for /api/setup/complete.
          const wsRes = await apiJson(web.url, '/api/setup/workspace', {
            method: 'POST',
            token: web.token,
            body: { mode: 'create', path: ws },
          });
          assert.equal(wsRes.status, 200);
          writeFileSync(join(ws, 'settings.json'), JSON.stringify({ autoWorker: true }));
          assert.deepEqual(firstEvents, []);

          const completeRes = await apiJson(web.url, '/api/setup/complete', {
            method: 'POST',
            token: web.token,
            body: { skipped: true },
          });
          assert.equal(completeRes.status, 200);
          assert.equal(completeRes.json.initialized, true);
          assert.equal(completeRes.json.workerStarted, true);
          assert.deepEqual(firstEvents, [
            `openDb:${join(ws, 'relie.db')}`,
            `connectApi:${ws}`,
            `hostWorker:${ws}`,
          ]);

          const snap = await apiJson(web.url, '/api/snapshot', { token: web.token });
          assert.equal(snap.status, 200);
          firstCtrl.abort();
        },
      });

      try {
        const code = await firstPromise;
        assert.equal(code, 0);
      } finally {
        firstCtrl.abort();
      }

      assert.ok(firstEvents.includes(`stopWorker:${ws}`));
      const savedAccess = readWebAccess(ws);
      assert.equal(savedAccess.token, firstWeb.token);

      // 2. Restart without CLI flags: remembers onboarding, skips setup, reuses saved token
      const secondEvents = [];
      const secondCtrl = new AbortController();
      const secondOut = createSilentStream();
      const secondPromise = relieWebMain(['--port', '0'], {
        env: { HOME: home },
        cwd: neutralCwd,
        homeDir: home,
        stdout: secondOut,
        stderr: createSilentStream(),
        signal: secondCtrl.signal,
        openDb: (file, opts) => {
          secondEvents.push(`openDb:${file}`);
          return openDb(file, opts);
        },
        connectApi: async ({ workspace }) => {
          secondEvents.push(`connectApi:${workspace}`);
          return {
            isStandalone: true,
            listApprovals: async () => [],
            getActivity: async () => null,
            shutdown: () => {},
          };
        },
        hostWorker: ({ workspace }) => {
          secondEvents.push(`hostWorker:${workspace}`);
          return async () => {};
        },
        onReady: async ({ web, setupRequired }) => {
          assert.equal(setupRequired, false);
          assert.equal(web.token, firstWeb.token);
          assert.deepEqual(secondEvents, [
            `openDb:${join(ws, 'relie.db')}`,
            `connectApi:${ws}`,
            `hostWorker:${ws}`,
          ]);

          const status = await apiJson(web.url, '/api/setup/status', { token: web.token });
          assert.equal(status.status, 200);
          assert.equal(status.json.needsSetup, false);
          assert.equal(status.json.initialized, true);
          assert.equal(status.json.workspace, ws);

          // Setup can be reopened manually from Study
          const reopened = await apiJson(web.url, '/api/setup/status?reopen=1', { token: web.token });
          assert.equal(reopened.status, 200);
          assert.equal(reopened.json.needsSetup, true);
          assert.equal(reopened.json.reason, 'reopened');
          assert.equal(reopened.json.initialized, true);
          secondCtrl.abort();
        },
      });

      try {
        assert.equal(await secondPromise, 0);
      } finally {
        secondCtrl.abort();
      }

      // 3. Manual --setup flag starts in setup BEFORE openDb/hostWorker and supports switching workspace
      const thirdEvents = [];
      const thirdCtrl = new AbortController();
      const thirdPromise = relieWebMain(['--port', '0', '--setup'], {
        env: { HOME: home },
        cwd: neutralCwd,
        homeDir: home,
        stdout: createSilentStream(),
        stderr: createSilentStream(),
        signal: thirdCtrl.signal,
        openDb: (file, opts) => {
          thirdEvents.push(`openDb:${file}`);
          return openDb(file, opts);
        },
        connectApi: async ({ workspace }) => {
          thirdEvents.push(`connectApi:${workspace}`);
          return {
            isStandalone: true,
            listApprovals: async () => [],
            getActivity: async () => null,
            shutdown: () => {},
          };
        },
        hostWorker: ({ workspace }) => {
          thirdEvents.push(`hostWorker:${workspace}`);
          return async () => {};
        },
        onReady: async ({ web, setupRequired }) => {
          assert.equal(setupRequired, true);
          assert.deepEqual(thirdEvents, []);

          const status = await apiJson(web.url, '/api/setup/status', { token: web.token });
          assert.equal(status.json.needsSetup, true);
          assert.equal(status.json.reason, 'reopened');
          assert.equal(status.json.initialized, false);
          assert.equal(status.json.workerStarted, false);

          const complete = await apiJson(web.url, '/api/setup/complete', {
            method: 'POST',
            token: web.token,
            body: { path: ws2, skipped: true },
          });
          assert.equal(complete.status, 200);
          assert.equal(complete.json.workspace, ws2);
          assert.equal(complete.json.status.needsSetup, false);
          assert.deepEqual(thirdEvents, [
            `openDb:${join(ws2, 'relie.db')}`,
            `connectApi:${ws2}`,
            `hostWorker:${ws2}`,
          ]);
          thirdCtrl.abort();
        },
      });

      try {
        assert.equal(await thirdPromise, 0);
      } finally {
        thirdCtrl.abort();
      }
      assert.equal(readOnboarding({ homeDir: home }).workspace, ws2);
    });
  });

  it('resumes interrupted setup on default legacy path at Screen 2 after restart', async () => {
    await withTempDir(async (dir) => {
      const home = join(dir, 'home');
      const neutralCwd = join(dir, 'cwd');
      const defaultWs = join(home, 'source', 'relie-workspace');
      mkdirSync(home, { recursive: true });
      mkdirSync(neutralCwd, { recursive: true });

      const ac1 = new AbortController();
      const firstPromise = relieWebMain(['--port', '0'], {
        env: { HOME: home },
        cwd: neutralCwd,
        homeDir: home,
        stdout: createSilentStream(),
        stderr: createSilentStream(),
        signal: ac1.signal,
        hostWorker: () => async () => {},
        connectApi: async () => ({
          isStandalone: true,
          listApprovals: async () => [],
          getActivity: async () => null,
          shutdown: () => {},
        }),
        onReady: async ({ web, setupRequired }) => {
          assert.equal(setupRequired, true);
          const wsRes = await apiJson(web.url, '/api/setup/workspace', {
            method: 'POST',
            token: web.token,
            body: { mode: 'create', path: defaultWs },
          });
          assert.equal(wsRes.status, 200);
          ac1.abort();
        },
      });
      assert.equal(await firstPromise, 0);

      // Restart before Screen 2 completion -> must NOT skip setup as legacy
      const ac2 = new AbortController();
      let resumedWorkerStarted = false;
      const secondPromise = relieWebMain(['--port', '0'], {
        env: { HOME: home },
        cwd: neutralCwd,
        homeDir: home,
        stdout: createSilentStream(),
        stderr: createSilentStream(),
        signal: ac2.signal,
        hostWorker: () => {
          resumedWorkerStarted = true;
          return async () => {};
        },
        connectApi: async () => ({
          isStandalone: true,
          listApprovals: async () => [],
          getActivity: async () => null,
          shutdown: () => {},
        }),
        onReady: async ({ web, setupRequired, setupStatus }) => {
          assert.equal(setupRequired, true);
          assert.equal(setupStatus.reason, 'interrupted');
          assert.equal(resumedWorkerStarted, false);
          const status = await apiJson(web.url, '/api/setup/status', { token: web.token });
          assert.equal(status.status, 200);
          assert.equal(status.json.needsSetup, true);
          assert.equal(status.json.reason, 'interrupted');
          assert.equal(status.json.step, 'agents');
          assert.equal(status.json.workspace, defaultWs);
          ac2.abort();
        },
      });
      assert.equal(await secondPromise, 0);
    });
  });

  it('prints --help including --setup when invoked as CLI', () => {
    const out = execFileSync(process.execPath, [join(REPO_ROOT, 'bin', 'relie-web.mjs'), '--help'], {
      encoding: 'utf8',
    });
    assert.match(out, /--setup/);
    assert.match(out, /relie-web/);
  });

  it('boots bin/relie-web.mjs in a fresh subprocess, enforces auth, and completes setup into Study', async () => {
    await withTempDir(async (dir) => {
      const home = join(dir, 'home');
      const neutralCwd = join(dir, 'cwd');
      const ws = join(dir, 'subproc-ws');
      mkdirSync(home, { recursive: true });
      mkdirSync(neutralCwd, { recursive: true });

      const child = spawn(
        process.execPath,
        [join(REPO_ROOT, 'bin', 'relie-web.mjs'), '--port', '0'],
        {
          cwd: neutralCwd,
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            RELIE_WORKSPACE: '',
            RELIE_ONBOARDING_PATH: '',
            RELIE_WEB_PORT: '',
            RELIE_WEB_TOKEN: '',
            RELIE_SETUP: '',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      let stdout = '';
      let stderr = '';
      try {
        const loginUrl = await new Promise((resolvePromise, rejectPromise) => {
          const timer = setTimeout(() => {
            rejectPromise(new Error(`Timed out waiting for relie-web banner.\nstdout: ${stdout}\nstderr: ${stderr}`));
          }, 15_000);
          timer.unref?.();

          child.stdout.on('data', (chunk) => {
            stdout += chunk.toString('utf8');
            const m = /Open:\s*(http:\/\/127\.0\.0\.1:\d+\/\?t=[^\s\r\n]+)/.exec(stdout);
            if (m) {
              clearTimeout(timer);
              resolvePromise(m[1]);
            }
          });
          child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
          });
          child.once('exit', (code) => {
            clearTimeout(timer);
            rejectPromise(new Error(`relie-web exited early (${code}).\nstdout: ${stdout}\nstderr: ${stderr}`));
          });
        });

        const parsed = new URL(loginUrl);
        const baseUrl = parsed.origin;
        const token = parsed.searchParams.get('t');
        assert.ok(token);

        const unauth = await apiJson(baseUrl, '/api/setup/status');
        assert.equal(unauth.status, 401);

        const status = await apiJson(baseUrl, '/api/setup/status', { token });
        assert.equal(status.status, 200);
        assert.equal(status.json.needsSetup, true);
        assert.equal(status.json.initialized, false);
        assert.equal(status.json.workerStarted, false);

        const wsRes = await apiJson(baseUrl, '/api/setup/workspace', {
          method: 'POST',
          token,
          body: { mode: 'create', path: ws },
        });
        assert.equal(wsRes.status, 200);
        assert.equal(wsRes.json.workspace.created, true);

        const doneRes = await apiJson(baseUrl, '/api/setup/complete', {
          method: 'POST',
          token,
          body: { skipped: true },
        });
        assert.equal(doneRes.status, 200);
        assert.equal(doneRes.json.initialized, true);

        const snap = await apiJson(baseUrl, '/api/snapshot', { token });
        assert.equal(snap.status, 200);
        assert.deepEqual(snap.json.goals, []);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
          await new Promise((done) => {
            const t = setTimeout(() => {
              try {
                child.kill('SIGKILL');
              } catch {
                // ignore
              }
              done();
            }, 3000);
            t.unref?.();
            child.once('exit', () => {
              clearTimeout(t);
              done();
            });
          });
        }
      }
    });
  });
});
