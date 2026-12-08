import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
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
      web = await runWeb({ db, workspace: null, api: fakeApi, token: 'tok', pollMs: 50 });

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

      const js = await fetch(`${web.url}/components/canvas.mjs`, { headers: { cookie } });
      assert.equal(js.status, 200);
      assert.match(js.headers.get('content-type'), /javascript/);
    } finally {
      await web?.close();
      db.close();
    }
  });
});
