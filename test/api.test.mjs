import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createApi, RelieApiError } from '../src/infra/api.mjs';

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method, headers: init.headers, body });
    const out = await handler({ url, method: init.method, headers: init.headers, body });
    const status = out?.status ?? 200;
    const text = out?.text ?? (out?.json !== undefined ? JSON.stringify(out.json) : '');
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: out?.statusText ?? (status >= 400 ? 'Error' : 'OK'),
      text: async () => text,
    };
  };
  return { fetchImpl, calls };
}

const ACCESS = { port: 4321, token: 'test-token' };

describe('createApi', () => {
  it('throws RelieApiError when workspace has no secrets/api.json', async () => {
    const api = createApi({});
    assert.equal(api.available(), false);
    await assert.rejects(
      () => api.limits(),
      (err) => err instanceof RelieApiError && err.message.includes('not running'),
    );
  });

  it('listApprovals calls GET /approvals and returns array', async () => {
    const approvals = [{ id: 'app-1', session: 's1', tool: 'Bash' }];
    const { fetchImpl, calls } = mockFetch(() => ({ json: approvals }));
    const api = createApi({ access: ACCESS, fetchImpl });

    const res = await api.listApprovals();
    assert.deepEqual(res, approvals);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/api/approvals');
    assert.equal(calls[0].headers['x-relie-token'], 'test-token');
  });

  it('answerApproval calls POST /approvals/:id with allow, answers, and message', async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ json: { ok: true } }));
    const api = createApi({ access: ACCESS, fetchImpl });

    await api.answerApproval('app/1', { allow: true, answers: { q1: 'yes' }, message: 'approved' });
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/api/approvals/app%2F1');
    assert.deepEqual(calls[0].body, { allow: true, answers: { q1: 'yes' }, message: 'approved' });

    await api.answerApproval('app-2', { allow: false });
    assert.deepEqual(calls[1].body, { allow: false });
  });

  it('closeSession calls POST /sessions/:id/close', async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ json: {} }));
    const api = createApi({ access: ACCESS, fetchImpl });

    await api.closeSession('sess-1');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/api/sessions/sess-1/close');
    assert.deepEqual(calls[0].body, {});
  });

  it('getQueue and removeQueueItem manage /sessions/:id/queue', async () => {
    const { fetchImpl, calls } = mockFetch(({ method }) =>
      method === 'GET'
        ? { json: { session: 's1', queue: ['first', 'second'] } }
        : { json: { session: 's1', queue: ['second'] } },
    );
    const api = createApi({ access: ACCESS, fetchImpl });

    assert.deepEqual(await api.getQueue('s1'), ['first', 'second']);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/api/sessions/s1/queue');

    assert.deepEqual(await api.removeQueueItem('s1', 0), ['second']);
    assert.equal(calls[1].method, 'DELETE');
    assert.equal(calls[1].url, 'http://127.0.0.1:4321/api/sessions/s1/queue/0');
  });

  it('getActivity reads .activity from GET /sessions/:id', async () => {
    const activity = {
      activeStep: 'Editing cockpit.mjs',
      bullets: ['Editing cockpit.mjs'],
      filesChanged: ['src/app/cockpit.mjs'],
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const { fetchImpl, calls } = mockFetch(({ url }) =>
      url.endsWith('/sessions/s1') ? { json: { id: 's1', activity } } : { json: { id: 's2' } },
    );
    const api = createApi({ access: ACCESS, fetchImpl });

    assert.deepEqual(await api.getActivity('s1'), activity);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/api/sessions/s1');
    assert.equal(await api.getActivity('s2'), null);
  });

  it('setSessionGoal links and unlinks via POST /sessions/:id/goal', async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ json: { ok: true } }));
    const api = createApi({ access: ACCESS, fetchImpl });

    await api.setSessionGoal('sess-1', 42);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/api/sessions/sess-1/goal');
    assert.deepEqual(calls[0].body, { goalId: 42 });

    await api.setSessionGoal('sess-1', null);
    assert.deepEqual(calls[1].body, { goalId: null });
  });

  it('updateGoal and reopenGoal hit PATCH /goals/:id and POST /goals/:id/reopen', async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ json: { ok: true } }));
    const api = createApi({ access: ACCESS, fetchImpl });

    await api.updateGoal(104, { status: 'done', autopilot: true });
    assert.equal(calls[0].method, 'PATCH');
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/api/goals/104');
    assert.deepEqual(calls[0].body, { status: 'done', autopilot: true });

    await api.reopenGoal(104, 'regression found');
    assert.equal(calls[1].method, 'POST');
    assert.equal(calls[1].url, 'http://127.0.0.1:4321/api/goals/104/reopen');
    assert.deepEqual(calls[1].body, { reason: 'regression found' });
  });

  it('promoteProposal calls POST /proposals/:id/goal', async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ json: { goalId: 105 } }));
    const api = createApi({ access: ACCESS, fetchImpl });

    const res = await api.promoteProposal(7, { doneWhen: 'tests pass', nonGoals: 'refactor' });
    assert.deepEqual(res, { goalId: 105 });
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/api/proposals/7/goal');
    assert.deepEqual(calls[0].body, { doneWhen: 'tests pass', nonGoals: 'refactor' });
  });

  it('gateDiff and gateCommit call /gates/:id/diff and /gates/:id/commit', async () => {
    const { fetchImpl, calls } = mockFetch(({ method }) =>
      method === 'GET' ? { json: { files: ['a.mjs'], diff: '+hi' } } : { json: { sha: 'abc123' } },
    );
    const api = createApi({ access: ACCESS, fetchImpl });

    assert.deepEqual(await api.gateDiff(9), { files: ['a.mjs'], diff: '+hi' });
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/api/gates/9/diff');

    assert.deepEqual(await api.gateCommit(9, 'feat: commit gate'), { sha: 'abc123' });
    assert.equal(calls[1].method, 'POST');
    assert.equal(calls[1].url, 'http://127.0.0.1:4321/api/gates/9/commit');
    assert.deepEqual(calls[1].body, { message: 'feat: commit gate' });

    await api.gateCommit(9);
    assert.deepEqual(calls[2].body, {});
  });

  it('dismissParked calls DELETE /parked/:id', async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ json: { ok: true } }));
    const api = createApi({ access: ACCESS, fetchImpl });

    await api.dismissParked(12);
    assert.equal(calls[0].method, 'DELETE');
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/api/parked/12');
  });

  it('listTasks and completeTask call GET /tasks and PATCH /tasks/:id', async () => {
    const { fetchImpl, calls } = mockFetch(({ method }) =>
      method === 'GET' ? { json: { tasks: [{ id: 1, title: 'Ship it' }] } } : { json: { ok: true } },
    );
    const api = createApi({ access: ACCESS, fetchImpl });

    assert.deepEqual(await api.listTasks(), [{ id: 1, title: 'Ship it' }]);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/api/tasks');

    await api.listTasks({ all: true });
    assert.equal(calls[1].url, 'http://127.0.0.1:4321/api/tasks?all=true');

    await api.completeTask(1);
    assert.equal(calls[2].method, 'PATCH');
    assert.equal(calls[2].url, 'http://127.0.0.1:4321/api/tasks/1');
    assert.deepEqual(calls[2].body, { done: true });

    await api.completeTask(1, false);
    assert.deepEqual(calls[3].body, { done: false });
  });

  it('limits calls GET /limits', async () => {
    const payload = { claude: { remaining: 0.8 }, agy: { remaining: 0.9 } };
    const { fetchImpl, calls } = mockFetch(() => ({ json: payload }));
    const api = createApi({ access: ACCESS, fetchImpl });

    assert.deepEqual(await api.limits(), payload);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/api/limits');
  });

  it('propagates HTTP error status in RelieApiError', async () => {
    const { fetchImpl } = mockFetch(() => ({ status: 404, json: { error: 'No such task' } }));
    const api = createApi({ access: ACCESS, fetchImpl });

    await assert.rejects(
      () => api.completeTask(999),
      (err) => err instanceof RelieApiError && err.status === 404 && err.message.includes('No such task'),
    );
  });
});
