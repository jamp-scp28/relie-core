import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createFixture } from './fixtures/schema.mjs';
import { createBatchRunner } from '../src/infra/batch-runner.mjs';
import { getBatch } from '../src/infra/db/batches.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';
import { applyPlanToTasks, extractWavePlan, planFromTurns } from '../src/domain/batch-plan.mjs';
import { acceptanceSnapshot, evidencePasses } from '../src/domain/batch-acceptance.mjs';

const header = '| Wave | Task | Owned Files | Expected Outcome | Verification |\n|---|---|---|---|---|';
const names = ['Visibility', 'Intent', 'Gates', 'Retirement', 'Claude hooks', 'Brain wiring', 'Resumed scope', 'Integration'];
const wave = i => i < 5 ? 1 : i < 7 ? 2 : 3;
const tables = names.map((name, i) => [
  [0, 5, 7].includes(i) ? '\n### Wave ' + wave(i) + '\n' + header : '',
  '| W' + wave(i) + ' | ' + name + ' | file' + i + '.mjs | Outcome ' + i + ' | Run case ' + i + ' |',
].filter(Boolean).join('\n')).join('\n');

test('batch 95 shape preserves all three tables and eight tasks', () => {
  assert.equal(planFromTurns([{role:'assistant', text:tables}, {role:'user', text:'/batch-plan new request'}]), null);
  const rows = extractWavePlan(tables);
  assert.equal(rows.length, 8);
  const tasks = applyPlanToTasks(names.map((title,i) => ({title, wave: wave(i)})), rows);
  assert.deepEqual(tasks.map(t => t.verification), names.map((_,i) => 'Run case ' + i));
  assert.throws(() => acceptanceSnapshot({ rows }, tasks.slice(1)), /8 plan rows/);
  assert.throws(() => acceptanceSnapshot({ rows, expectedResult: '[R9] missing' }, tasks), /R9.*no task/);
});

test('chat review plan expands T7 and T8 ranges without losing individual evidence checks', () => {
  const refs = names.map((_, i) => '[R' + (i + 1) + ']');
  const labels = [...refs.slice(0, 6), '[R1–R7]', '[R1–R8]'];
  const text = '**What You Are Approving (Expected Result)**\n- ' + refs.join(' ') + '\n\n' +
    tables.replace(/Outcome (\d)/g, (_, i) => '**' + labels[i] + '** Outcome ' + i);
  const source = planFromTurns([{ role: 'assistant', text }]);
  const tasks = applyPlanToTasks(names.map((title, i) => ({ title, wave: wave(i), prompt: labels[i] })), source.rows);
  const snapshot = acceptanceSnapshot(source, tasks);
  assert.deepEqual(snapshot.requirements, refs);
  assert.deepEqual(snapshot.checks[6].refs, refs.slice(0, 7));
  assert.deepEqual(snapshot.checks[7].refs, refs);
});

test('requirement ranges preserve unknown, uncovered and mismatched ID errors', () => {
  const check = (expectedResult, expectedOutcome, prompt = '') => acceptanceSnapshot(
    { expectedResult, rows: [{}] }, [{ expectedOutcome, prompt, verification: 'Test' }]);
  assert.deepEqual(check('[R1-R3]', '[R1–R2][R2][R3]').checks[0].refs, ['[R1]', '[R2]', '[R3]']);
  assert.throws(() => check('[R1-R3]', '[R1][R3]'), /R2.*has no task/);
  assert.throws(() => check('[R1][R3]', '[R1–R3]'), /unknown requirement/);
  assert.throws(() => check('[R1]', '[R1]', '[R1-R2]'), /prompt and outcome disagree/);
  assert.throws(() => check('[R3–R1]', '[R1]'), /Invalid requirement range/);
  assert.throws(() => check('[R1]', '[R1-999999999]'), /Invalid requirement range/);
});

const pass = '[R1] PASS - observed actual rendered block\n[T1] PASS - checked rendered output in fixture\nRESULT: APPROVE';
const plan = '## Expected Result\n- [R1] Show checks\n\n' + header +
  '\n| 1 | Visibility | a.mjs | [R1] Check visible | Inspect rendered block |';
const body = { sourceSessionId: 'source', autonomy: 'auto', tasks: [{ title: 'Visibility', prompt: 'Edit a.mjs' }] };

for (const mode of ['approve', 'correct', 'missing', 'repeat']) {
  test('planned auto review ' + mode, async () => {
    const db = createFixture();
    try {
      createSession(db, { id: 'source', title: 'Planner', engine: 'claude' });
      addTurn(db, {session: 'source', role: 'user', text: '/batch-plan preserve original repro'});
      addTurn(db, {session: 'source', role: 'assistant', text: plan});
      let reviews = 0;
      const calls = [];
      const runner = {
        async send(session, prompt) {
          calls.push(prompt);
          if (prompt.startsWith('Review batch')) {
            reviews++;
            const text = mode === 'missing' ? 'RESULT: APPROVE'
              : mode === 'repeat' || (mode === 'correct' && reviews === 1)
                ? '[R1] FAIL - only eligible\nRESULT: NEEDS_FIX' : pass;
            addTurn(db, {session, role: 'assistant', text});
          }
          return {status:'idle'};
        },
      };
      const br = createBatchRunner({db, runner, workspace:null});
      await assert.rejects(br.startBatch({...body, tasks:[...body.tasks,...body.tasks]}), /1 plan rows/);
      const {id} = await br.startBatch(body);
      const stop = ['missing','repeat'].includes(mode);
      for (let i = 0; i < 100; i++) {
        const state = getBatch(db, id);
        if (state.status === 'merged' || (stop && state.reviews.length === (mode === 'repeat' ? 2 : 1)
          && state.reviews.at(-1).status === 'completed')) break;
        await delay(10);
      }
      const b = getBatch(db,id);
      assert.equal(b.status, stop ? 'completed' : 'merged');
      assert.equal(reviews, ['repeat','correct'].includes(mode) ? 2 : 1);
      assert.equal(b.tasks.length, reviews);
      assert.match(calls[0], /preserve original repro/);
      assert.match(calls[0], /Inspect rendered block/);
      assert.match(calls[1], /preserve original repro/);
      assert.equal(b.tasks[0].expectedOutcome, '[R1] Check visible');
      assert.equal(evidencePasses(b.preflight.acceptance, pass.split('\n').slice(1).join('\n')), false);
    } finally {db.close();}
  });
}
