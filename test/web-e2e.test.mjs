import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFixture } from './fixtures/schema.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';
import { runWeb } from '../web/server/index.mjs';

const fakeApi = {
  listApprovals: async () => [],
  getActivity: async () => null,
};

describe('relie-web end to end', () => {
  it('serves the UI behind the token and answers sessions, session detail and tree routes', async () => {
    const db = createFixture();
    let web;
    try {
      createSession(db, { id: 'trunk-1', title: 'Trunk', engine: 'claude' });
      addTurn(db, { session: 'trunk-1', role: 'user', text: 'hello' });
      web = await runWeb({ db, workspace: null, api: fakeApi, token: 'tok', pollMs: 50, pinsFile: null, seenFile: null });

      const denied = await fetch(`${web.url}/api/sessions`);
      assert.equal(denied.status, 401);

      const page = await fetch(`${web.url}/?t=tok`);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /main\.mjs/);
      const cookie = page.headers.get('set-cookie').split(';')[0];

      const get = async (path) => {
        const res = await fetch(`${web.url}${path}`, { headers: { cookie } });
        return { status: res.status, json: await res.json() };
      };

      const sessions = await get('/api/sessions');
      assert.equal(sessions.status, 200);
      assert.ok(sessions.json.sessions.some((s) => s.id === 'trunk-1'));

      const detail = await get('/api/sessions/trunk-1');
      assert.equal(detail.json.turns[0].text, 'hello');

      const tree = await get('/api/tree/trunk-1');
      assert.equal(tree.json.trunk.id, 'trunk-1');
      assert.deepEqual(tree.json.branches, []);

      assert.equal((await get('/api/tree/nope')).status, 404);

      const js = await fetch(`${web.url}/components/study/cockpit.mjs`, { headers: { cookie } });
      assert.equal(js.status, 200);
      assert.match(js.headers.get('content-type'), /javascript/);

      const sky = await fetch(`${web.url}/constellations.svg`, { headers: { cookie } });
      assert.equal(sky.status, 200);
      assert.match(sky.headers.get('content-type'), /^image\/svg\+xml/);
    } finally {
      await web?.close();
      db.close();
    }
  });

  it('toggles MAIN pins, returns goal detail, adds goal notes, and includes pins in the snapshot', async () => {
    const db = createFixture();
    const dir = mkdtempSync(join(tmpdir(), 'relie-web-'));
    let web;
    try {
      const goalId = addGoal(db, { title: 'Ship the web UI', project: 'relie' });
      createSession(db, { id: 'g-sess', title: 'Goal session', engine: 'claude', goalId });
      web = await runWeb({
        db,
        workspace: null,
        api: fakeApi,
        token: 'tok',
        pollMs: 50,
        pinsFile: join(dir, 'pins.json'),
        seenFile: join(dir, 'seen.json'),
      });
      const headers = { 'x-relie-token': 'tok', 'content-type': 'application/json' };
      const req = async (method, path, body) => {
        const res = await fetch(`${web.url}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, json: await res.json() };
      };

      const pinned = await req('POST', `/api/pins/${goalId}`);
      assert.equal(pinned.json.action, 'pinned');
      assert.deepEqual(pinned.json.pins, [goalId]);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'pins.json'), 'utf8')).pins.map((p) => p.goalId), [goalId]);

      const snap = await req('GET', '/api/snapshot');
      assert.deepEqual(snap.json.pins, [goalId]);
      assert.ok(snap.json.goals.some((g) => g.id === goalId));

      assert.equal((await req('POST', `/api/goals/${goalId}/notes`, { text: 'first note' })).status, 200);
      const detail = await req('GET', `/api/goals/${goalId}/detail`);
      assert.equal(detail.json.goal.title, 'Ship the web UI');
      assert.equal(detail.json.notes[0].text, 'first note');
      assert.deepEqual(detail.json.sessions.map((s) => s.id), ['g-sess']);
      assert.equal((await req('GET', '/api/goals/99999/detail')).status, 404);

      assert.equal((await req('POST', `/api/pins/${goalId}`)).json.action, 'unpinned');
    } finally {
      await web?.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
