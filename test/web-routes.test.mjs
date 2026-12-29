import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createApi, RelieApiError } from '../src/infra/api.mjs';
import { addGoal, closeGoal } from '../src/infra/db/goals.mjs';
import { addTurn, createSession, setStatus } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';
import { recordSessionOrigin, recordTurnAuthor } from '../src/infra/db/provenance.mjs';
import { createRoutes } from '../web/server/routes.mjs';

function makeMockRes() {
  const res = {
    status: null,
    headers: null,
    raw: '',
    json: null,
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers;
    },
    end(payload) {
      res.raw = payload ? String(payload) : '';
      res.json = res.raw ? JSON.parse(res.raw) : null;
    },
  };
  return res;
}

function makeStubApi(overrides = {}) {
  const calls = [];
  const record = (name, value) => async (...args) => {
    calls.push({ name, args });
    return typeof value === 'function' ? value(...args) : value;
  };
  return {
    calls,
    api: {
      models: record('models', { claude: [{ id: 'sonnet', label: 'Sonnet' }], agy: [] }),
      skills: record('skills', [{ name: 'flowmap', description: 'Flowmap' }]),
      links: record('links', [{ name: 'repo', path: '/tmp/repo' }]),
      addLink: record('addLink', { ok: true }),
      updateLink: record('updateLink', { ok: true }),
      deleteLink: record('deleteLink', { ok: true }),
      listProjects: record('listProjects', [{ name: 'core', archived: false }]),
      setProject: record('setProject', { ok: true }),
      renameProject: record('renameProject', { ok: true }),
      deleteProject: record('deleteProject', { ok: true }),
      tagProjectItem: record('tagProjectItem', { ok: true }),
      untagProjectItem: record('untagProjectItem', { ok: true }),
      listNotes: record('listNotes', [{ id: 1, text: 'hello' }]),
      addNote: record('addNote', { id: 2 }),
      updateNote: record('updateNote', { ok: true }),
      deleteNote: record('deleteNote', { ok: true }),
      plugins: record('plugins', [{ name: 'p1', mention: '@p1', enabled: true }]),
      getSettings: record('getSettings', { engine: 'claude' }),
      patchSettings: record('patchSettings', { ok: true }),
      createSession: record('createSession', { id: 's-new', project: 'core' }),
      startForGoal: record('startForGoal', { id: 's-goal', project: 'core' }),
      sendMessage: record('sendMessage', { ok: true }),
      stopSession: record('stopSession', { ok: true }),
      stopBackgroundAgents: record('stopBackgroundAgents', { ok: true }),
      closeSession: record('closeSession', { ok: true }),
      getQueue: record('getQueue', ['q1', 'q2']),
      getActivity: record('getActivity', { activeStep: 'Running tests' }),
      backgroundAgents: record('backgroundAgents', 0),
      removeQueueItem: record('removeQueueItem', ['q2']),
      setSessionGoal: record('setSessionGoal', { ok: true }),
      listApprovals: record('listApprovals', [{ id: 'app-1', tool: 'Bash' }]),
      answerApproval: record('answerApproval', { ok: true }),
      updateGoal: record('updateGoal', { ok: true }),
      reopenGoal: record('reopenGoal', { ok: true }),
      getGoalPause: record('getGoalPause', { paused: true, reason: 'waiting' }),
      answerGoalPause: record('answerGoalPause', { ok: true }),
      pauseGoal: record('pauseGoal', { ok: true }),
      resumeGoal: record('resumeGoal', { ok: true }),
      approveProposal: record('approveProposal', { ok: true }),
      dismissProposal: record('dismissProposal', { ok: true }),
      promoteProposal: record('promoteProposal', { goalId: 9 }),
      listBatches: record('listBatches', [{ id: 1, title: 'b1' }]),
      getBatch: record('getBatch', { id: 1, title: 'b1' }),
      startBatch: record('startBatch', { id: 2 }),
      mergeBatch: record('mergeBatch', { ok: true }),
      openBatchPr: record('openBatchPr', { url: 'https://example/pr/1' }),
      setBatchFinish: record('setBatchFinish', { ok: true }),
      cancelBatch: record('cancelBatch', { ok: true }),
      resolveBatch: record('resolveBatch', { ok: true }),
      restackBatch: record('restackBatch', { ok: true }),
      setBatchAutonomy: record('setBatchAutonomy', { ok: true }),
      listReviews: record('listReviews', { reviews: [] }),
      startReview: record('startReview', { id: 5 }),
      fixWave: record('fixWave', { ok: true }),
      reviewProfiles: record('reviewProfiles', [{ id: 'two-stage' }]),
      gateDiff: record('gateDiff', { diff: '', files: [] }),
      gateCommit: record('gateCommit', { ok: true }),
      dismissParked: record('dismissParked', { ok: true }),
      listTasks: record('listTasks', [{ id: 1, title: 't1' }]),
      addTask: record('addTask', { id: 2 }),
      updateTask: record('updateTask', { ok: true }),
      deleteTask: record('deleteTask', { ok: true }),
      limits: record('limits', { claude: { remaining: 1 } }),
      attach: record('attach', { path: 'downloads/attachments/a.txt' }),
      attachFromClipboard: record('attachFromClipboard', { path: 'downloads/attachments/clip.png' }),
      ...overrides,
    },
  };
}

function makeClientBackedByRoutes(routes) {
  const fetchImpl = async (urlStr, init = {}) => {
    const url = new URL(urlStr);
    const isBinary = init.headers?.['content-type'] === 'application/octet-stream';
    const body =
      init.body === undefined
        ? undefined
        : isBinary
          ? init.body
          : JSON.parse(init.body);
    const res = makeMockRes();
    const handled = await routes({ method: init.method || 'GET' }, res, url, body);
    assert.equal(handled, true, `Expected route to handle ${init.method} ${url.pathname}`);
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      statusText: res.status >= 400 ? 'Error' : 'OK',
      text: async () => res.raw,
    };
  };
  return createApi({ access: { port: 1, token: 't' }, fetchImpl });
}

describe('web/server/routes', () => {
  it('returns false for non-/api routes without writing response', async () => {
    const db = createFixture();
    try {
      const { api } = makeStubApi();
      const handle = createRoutes({ api, db, workspace: '/tmp/ws' });
      for (const path of ['/', '/index.html', '/assets/app.js', '/api-docs']) {
        const res = makeMockRes();
        const handled = await handle({ method: 'GET' }, res, new URL(`http://localhost${path}`), undefined);
        assert.equal(handled, false);
        assert.equal(res.status, null);
      }
    } finally {
      db.close();
    }
  });

  it('returns 404 JSON {error} for unknown /api paths', async () => {
    const db = createFixture();
    try {
      const { api } = makeStubApi();
      const handle = createRoutes({ api, db, workspace: '/tmp/ws' });
      const res = makeMockRes();
      const handled = await handle({ method: 'GET' }, res, new URL('http://localhost/api/nope'), undefined);
      assert.equal(handled, true);
      assert.equal(res.status, 404);
      assert.match(res.headers['content-type'], /application\/json/);
      assert.equal(typeof res.json.error, 'string');
    } finally {
      db.close();
    }
  });

  it('mirrors every /api path+verb in src/infra/api.mjs and dispatches to same-named api method', async () => {
    const db = createFixture();
    try {
      createSession(db, { id: 's1', title: 'Session 1', engine: 'claude', project: 'core' });
      const { api, calls } = makeStubApi();
      const handle = createRoutes({ api, db, workspace: '/tmp/ws' });
      const client = makeClientBackedByRoutes(handle);

      assert.deepEqual(await client.models(), { claude: [{ id: 'sonnet', label: 'Sonnet' }], agy: [] });
      assert.deepEqual(await client.skills(), [{ name: 'flowmap', description: 'Flowmap' }]);
      assert.deepEqual(await client.links(), [{ name: 'repo', path: '/tmp/repo' }]);
      await client.addLink('docs', '/tmp/docs', { project: 'core' });
      await client.updateLink('docs', { path: '/tmp/docs2' });
      await client.deleteLink('docs');

      assert.deepEqual(await client.listProjects(), [{ name: 'core', archived: false }]);
      await client.setProject('core', { archived: true });
      await client.renameProject('core', 'core2');
      await client.deleteProject('core2');
      await client.tagProjectItem({ kind: 'link', ref: 'repo', project: 'core' });
      await client.untagProjectItem({ kind: 'link', ref: 'repo', project: 'core' });

      assert.deepEqual(await client.listNotes(), [{ id: 1, text: 'hello' }]);
      await client.addNote('new note');
      await client.updateNote(1, 'edited');
      await client.deleteNote(1);

      assert.deepEqual(await client.plugins(), [{ name: 'p1', mention: '@p1', enabled: true }]);
      assert.deepEqual(await client.getSettings(), { engine: 'claude' });
      await client.patchSettings({ engine: 'agy' });

      const created = await client.createSession({ prompt: 'hi', engine: 'claude', project: 'core', model: 'sonnet' });
      assert.equal(created.id, 's-new');
      const goalSess = await client.startForGoal(7, { prompt: 'go', engine: 'claude', model: 'sonnet' });
      assert.equal(goalSess.id, 's-goal');
      await client.sendMessage('s1', 'follow up', { queue: true });
      await client.stopSession('s1');
      await client.stopBackgroundAgents('s1');
      await client.closeSession('s1');
      assert.deepEqual(await client.getQueue('s1'), ['q1', 'q2']);
      assert.deepEqual(await client.getActivity('s1'), { activeStep: 'Running tests' });
      assert.deepEqual(await client.removeQueueItem('s1', 0), ['q2']);
      await client.setSessionGoal('s1', 7);

      assert.deepEqual(await client.listApprovals(), [{ id: 'app-1', tool: 'Bash' }]);
      await client.answerApproval('app/1', { allow: true, always: true, answers: { q: 'a' }, message: 'ok' });

      await client.updateGoal(7, { title: 'Updated' });
      await client.reopenGoal(7, 'retry');
      assert.deepEqual(await client.getGoalPause(7), { paused: true, reason: 'waiting' });
      await client.answerGoalPause(7, { answers: { q1: 'yes' }, message: 'go', resumeAfter: true });
      await client.pauseGoal(7, { reason: 'wait' });
      await client.resumeGoal(7, { instructions: 'proceed', markStepDone: true });

      await client.approveProposal(3, { details: 'd', engine: 'claude', fresh: true });
      await client.dismissProposal(3);
      await client.promoteProposal(3, { doneWhen: 'done', nonGoals: 'none' });

      assert.deepEqual(await client.listBatches(7), [{ id: 1, title: 'b1' }]);
      assert.deepEqual(await client.getBatch(1), { id: 1, title: 'b1' });
      await client.startBatch({ title: 'b2', tasks: [] });
      await client.mergeBatch(1);
      await client.openBatchPr(1);
      await client.setBatchFinish(1, 'pr');
      await client.cancelBatch(1);
      await client.resolveBatch(1);
      await client.restackBatch(1);
      await client.setBatchAutonomy(1, 'auto');
      assert.deepEqual(await client.listReviews(1), { reviews: [] });
      await client.startReview(1, { profile: 'two-stage', engine: 'claude', model: 'sonnet' });
      await client.fixWave(1, 5);
      assert.deepEqual(await client.reviewProfiles(), [{ id: 'two-stage' }]);

      assert.deepEqual(await client.gateDiff(4), { diff: '', files: [] });
      await client.gateCommit(4, 'feat: x');
      await client.dismissParked(8);

      assert.deepEqual(await client.listTasks({ all: true }), [{ id: 1, title: 't1' }]);
      await client.addTask({ title: 't2' });
      await client.updateTask(1, { title: 't1-edit' });
      await client.completeTask(1, true);
      await client.deleteTask(1);

      assert.deepEqual(await client.limits(), { claude: { remaining: 1 } });
      await client.attach('note.txt', Buffer.from('abc'));
      await client.attachFromClipboard();

      const calledNames = new Set(calls.map((c) => c.name));
      for (const method of Object.keys(api)) {
        assert.ok(calledNames.has(method), `Expected api.${method} to be invoked`);
      }

      const answerCall = calls.find((c) => c.name === 'answerApproval');
      assert.equal(answerCall.args[0], 'app/1');
      const removeQueueCall = calls.find((c) => c.name === 'removeQueueItem');
      assert.deepEqual(removeQueueCall.args, ['s1', 0]);
      const attachCall = calls.find((c) => c.name === 'attach');
      assert.equal(attachCall.args[0], 'note.txt');
      assert.equal(Buffer.from(attachCall.args[1]).toString('utf8'), 'abc');
      const listTasksCall = calls.find((c) => c.name === 'listTasks');
      assert.deepEqual(listTasksCall.args[0], { all: true });
      const listBatchesCall = calls.find((c) => c.name === 'listBatches');
      assert.equal(listBatchesCall.args[0], '7');
      const answerPauseCall = calls.find((c) => c.name === 'answerGoalPause');
      assert.deepEqual(answerPauseCall.args, ['7', { answers: { q1: 'yes' }, message: 'go', resumeAfter: true }]);
      const resumeCall = calls.find((c) => c.name === 'resumeGoal');
      assert.deepEqual(resumeCall.args, ['7', { instructions: 'proceed', markStepDone: true }]);
    } finally {
      db.close();
    }
  });

  it('returns older closed goals on request without growing the default list', async () => {
    const db = createFixture();
    try {
      for (let i = 0; i < 23; i++) closeGoal(db, addGoal(db, { title: 'Finished ' + i }));
      const handle = createRoutes({ api: {}, db });
      for (const [query, expected] of [['', 20], ['?all=true', 23]]) {
        const res = makeMockRes();
        await handle({ method: 'GET' }, res, new URL('http://localhost/api/goals' + query));
        assert.equal(res.json.goals.length, expected);
      }
    } finally { db.close(); }
  });

  it('indexes goal-less jobs and closed history beyond the snapshot without loading runner data', async () => {
    const db = createFixture();
    try {
      for (let i = 0; i < 151; i++) createSession(db, { id: String(i), title: 'Check', engine: 'codex' });
      recordSessionOrigin(db, { sessionId: '0', origin: 'job' });
      addTurn(db, { session: '0', role: 'user', text: 'Nightly scan' });
      addTurn(db, { session: '0', role: 'assistant', text: 'Long output' });
      setStatus(db, '1', 'closed');
      const { api, calls } = makeStubApi();
      const res = makeMockRes();
      await createRoutes({ api, db })({ method: 'GET' }, res, new URL('http://localhost/api/session-index'));
      assert.equal(res.status, 200);
      const rows = res.json.sessions;
      assert.equal(rows.length, 151);
      const job = rows.find((s) => s.id === '0');
      assert.equal(job.goalId, null);
      assert.equal(job.origin, 'job');
      assert.equal(job.firstPrompt, 'Nightly scan');
      assert.equal('last' in job, false);
      assert.equal(rows.find((s) => s.id === '1').status, 'closed');
      assert.deepEqual(calls, []);
    } finally { db.close(); }
  });

  it('serves GET /api/sessions, GET /api/sessions/:id, and GET /api/goals from db', async () => {
    const db = createFixture();
    try {
      const goalId = addGoal(db, { title: 'Ship web routes', project: 'core' });
      createSession(db, { id: 's-open', title: 'Alpha session', engine: 'claude', project: 'core', goalId });
      createSession(db, { id: 's-closed', title: 'Closed session', engine: 'agy', project: 'core' });
      setStatus(db, 's-closed', 'closed');
      addTurn(db, { session: 's-open', role: 'user', text: 'hello' });
      addTurn(db, { session: 's-open', role: 'assistant', text: 'world' });

      const { api } = makeStubApi();
      const handle = createRoutes({ api, db, workspace: '/tmp/ws' });

      // GET /api/sessions (open default)
      const resOpen = makeMockRes();
      await handle({ method: 'GET' }, resOpen, new URL('http://localhost/api/sessions'), undefined);
      assert.equal(resOpen.status, 200);
      assert.deepEqual(resOpen.json.sessions.map((s) => s.id), ['s-open']);
      assert.equal(resOpen.json.sessions[0].backgroundAgents, 0);

      // GET /api/sessions?open=false&q=Closed
      const resClosed = makeMockRes();
      await handle({ method: 'GET' }, resClosed, new URL('http://localhost/api/sessions?open=false&q=Closed'), undefined);
      assert.equal(resClosed.status, 200);
      assert.deepEqual(resClosed.json.sessions.map((s) => s.id), ['s-closed']);
      assert.equal(resClosed.json.sessions[0].backgroundAgents, 0);

      // GET /api/sessions/:id
      const resDetail = makeMockRes();
      await handle({ method: 'GET' }, resDetail, new URL('http://localhost/api/sessions/s-open'), undefined);
      assert.equal(resDetail.status, 200);
      assert.equal(resDetail.json.session.id, 's-open');
      assert.equal(resDetail.json.session.backgroundAgents, 0);
      assert.equal(resDetail.json.turns.length, 2);
      assert.deepEqual(resDetail.json.activity, { activeStep: 'Running tests' });

      // GET /api/sessions/:id (missing -> 404)
      const resMissing = makeMockRes();
      await handle({ method: 'GET' }, resMissing, new URL('http://localhost/api/sessions/missing'), undefined);
      assert.equal(resMissing.status, 404);
      assert.match(resMissing.json.error, /not found/i);

      // GET /api/goals
      const resGoals = makeMockRes();
      await handle({ method: 'GET' }, resGoals, new URL('http://localhost/api/goals'), undefined);
      assert.equal(resGoals.status, 200);
      assert.equal(resGoals.json.goals.length, 1);
      assert.equal(resGoals.json.goals[0].id, goalId);
      assert.equal(resGoals.json.goals[0].title, 'Ship web routes');
    } finally {
      db.close();
    }
  });

  it('formats thrown RelieApiError, generic Error, and URIError as JSON {error}', async () => {
    const db = createFixture();
    try {
      const { api } = makeStubApi({
        models: async () => {
          throw new RelieApiError('Unavailable', 503);
        },
        limits: async () => {
          throw new Error('boom');
        },
      });
      const handle = createRoutes({ api, db, workspace: '/tmp/ws' });

      const res1 = makeMockRes();
      await handle({ method: 'GET' }, res1, new URL('http://localhost/api/models'), undefined);
      assert.equal(res1.status, 503);
      assert.deepEqual(res1.json, { error: 'Unavailable' });

      const res2 = makeMockRes();
      await handle({ method: 'GET' }, res2, new URL('http://localhost/api/limits'), undefined);
      assert.equal(res2.status, 500);
      assert.deepEqual(res2.json, { error: 'boom' });

      const res3 = makeMockRes();
      await handle({ method: 'DELETE' }, res3, new URL('http://localhost/api/notes/%ZZ'), undefined);
      assert.equal(res3.status, 400);
      assert.equal(typeof res3.json.error, 'string');
    } finally {
      db.close();
    }
  });

  it('includes backgroundAgents on GET /api/sessions rows and GET /api/sessions/:id session with fallback to 0', async () => {
    const db = createFixture();
    try {
      createSession(db, { id: 's-one', title: 'One', engine: 'claude' });
      createSession(db, { id: 's-two', title: 'Two', engine: 'claude' });

      const { api } = makeStubApi({
        backgroundAgents: (id) => (id === 's-one' ? 2 : 0),
      });
      const handle = createRoutes({ api, db, workspace: '/tmp/ws' });

      const resList = makeMockRes();
      await handle({ method: 'GET' }, resList, new URL('http://localhost/api/sessions'), undefined);
      assert.equal(resList.status, 200);
      const byId = Object.fromEntries(resList.json.sessions.map((s) => [s.id, s.backgroundAgents]));
      assert.deepEqual(byId, { 's-one': 2, 's-two': 0 });

      const resDetail = makeMockRes();
      await handle({ method: 'GET' }, resDetail, new URL('http://localhost/api/sessions/s-one'), undefined);
      assert.equal(resDetail.status, 200);
      assert.equal(resDetail.json.session.backgroundAgents, 2);

      // Missing backgroundAgents method or thrown error falls back to 0
      const { api: apiMissing } = makeStubApi({ backgroundAgents: undefined });
      const handleMissing = createRoutes({ api: apiMissing, db, workspace: '/tmp/ws' });
      const resMissingMethod = makeMockRes();
      await handleMissing({ method: 'GET' }, resMissingMethod, new URL('http://localhost/api/sessions/s-one'), undefined);
      assert.equal(resMissingMethod.status, 200);
      assert.equal(resMissingMethod.json.session.backgroundAgents, 0);

      const { api: apiThrows } = makeStubApi({
        backgroundAgents: () => {
          throw new Error('runner unavailable');
        },
      });
      const handleThrows = createRoutes({ api: apiThrows, db, workspace: '/tmp/ws' });
      const resThrowsList = makeMockRes();
      await handleThrows({ method: 'GET' }, resThrowsList, new URL('http://localhost/api/sessions'), undefined);
      assert.equal(resThrowsList.status, 200);
      assert.deepEqual(
        resThrowsList.json.sessions.map((s) => s.backgroundAgents),
        [0, 0],
      );
    } finally {
      db.close();
    }
  });

  it('routes POST /api/sessions/:id/review to api.reviewAction and 501s without it', async () => {
    const db = createFixture();
    try {
      const calls = [];
      const api = { reviewAction: async (id, body) => { calls.push({ id, body }); return { ok: true }; } };
      const res = makeMockRes();
      await createRoutes({ api, db })({ method: 'POST' }, res, new URL('http://localhost/api/sessions/s%201/review'), { action: 'expand', rev: 1 });
      assert.equal(res.status, 200);
      assert.deepEqual(calls, [{ id: 's 1', body: { action: 'expand', rev: 1 } }]);
      const res2 = makeMockRes();
      await createRoutes({ api: {}, db })({ method: 'POST' }, res2, new URL('http://localhost/api/sessions/s1/review'), {});
      assert.equal(res2.status, 501);
    } finally {
      db.close();
    }
  });

  it('enriches GET /api/sessions/:id turns with recorded authors without altering stored turns', async () => {
    const db = createFixture();
    try {
      createSession(db, { id: 's-auth', title: 'A', engine: 'claude', project: 'core' });
      const human = addTurn(db, { session: 's-auth', role: 'user', text: 'same text' });
      const agent = addTurn(db, { session: 's-auth', role: 'user', text: 'same text' });
      addTurn(db, { session: 's-auth', role: 'user', text: 'legacy' });
      addTurn(db, { session: 's-auth', role: 'assistant', text: 'ok' });
      const idOf = (x) => (typeof x === 'object' ? x.id : x);
      recordTurnAuthor(db, { turnId: idOf(human), author: 'human' });
      recordTurnAuthor(db, { turnId: idOf(agent), author: 'agent' });
      const { api } = makeStubApi();
      const res = makeMockRes();
      await createRoutes({ api, db })({ method: 'GET' }, res, new URL('http://localhost/api/sessions/s-auth'), undefined);
      assert.deepEqual(res.json.turns.map((t) => t.author), ['human', 'agent', undefined, undefined]);
      assert.equal(res.json.turns[2].author, undefined);
      assert.equal('author' in res.json.turns[3], false);
    } finally {
      db.close();
    }
  });
});
