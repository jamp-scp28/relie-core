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

test('format repairs retain the source, question context and per-turn acceptance checks', () => {
  const turns = [
    {id: 11, role:'user', text:'Support all three engines'},
    {id: 12, role:'assistant', text:'<questions>Launch helper?</questions>'},
    {id: 13, role:'user', text:'No'},
    {id: 14, role:'user', text:'/batch-plan here'},
    {id: 15, role:'assistant', text:'Broken draft'},
    {id: 16, role:'user', text:'fix the batch format'},
  ];
  const read = text => planFromTurns([...turns, {role:'assistant', text}], {snapshot:true});
  const create = p => acceptanceSnapshot(p, applyPlanToTasks(body.tasks, p.rows));
  assert.throws(() => create(read(plan)), /U11.*U13/);
  const p = read(plan.replace('Show checks', '[U11] [U13] All engines, no helper'));
  const snapshot = create(p);
  assert.match(snapshot.request, /all three engines.*Launch helper.*No.*fix the batch/s);
  assert.deepEqual(snapshot.sources, ['[U11]', '[U13]']);
  assert.equal(evidencePasses(snapshot, pass), false);
  const proof = '[U11] PASS - [R1] three engines verified\n[U13] PASS - [R1] no helper started\n';
  assert.equal(evidencePasses(snapshot, proof + pass), true);
  assert.equal(evidencePasses(snapshot, proof.replace('[R1]', '[R9]') + pass), false);
  assert.equal(evidencePasses({...snapshot, requirements:[]}, proof + pass), false);
});

test('reject malformed, stale and misdirected plans before creating a batch', async () => {
  const db = createFixture();
  try {
    const br = createBatchRunner({db, runner:{}, workspace:null});
    const launch = (planText, extra={}) => br.startBatch({planText, tasks:body.tasks, ...extra});
    createSession(db, { id: 'source', title: 'Planner', engine: 'claude' });
    addTurn(db, {session:'source',role:'user',text:'/batch-plan deploy'});
    addTurn(db, {session:'source',role:'assistant',text:plan});
    const preview = await br.previewBatchRepo(body);
    assert.deepEqual(preview.review.requirements, ['[R1]']);
    addTurn(db, {session:'source',role:'assistant',text:plan+'\nChanged plan'});
    await assert.rejects(br.startBatch({...body,planTurnId:preview.review.planTurnId}), /source plan changed/);
    const invalid = await br.previewBatchRepo({...body,expectedResult:'stale'});
    assert.match(invalid.review.error, /differs/);
    assert.match(invalid.review.request, /deploy/);
    await assert.rejects(launch(plan.replace('[R1] Show checks','parser fixes')), /numbered requirements/);
    await assert.rejects(launch(plan + '\n## Expected Result\n[R2] conflicting'), /Ambiguous/);
    await assert.rejects(launch('Target repository: relie-core, goal #172.\n' + plan, {goalId:170}), /targets goal #172/);
    await assert.rejects(launch(plan, {expectedResult:'stale draft'}), /differs/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM batches').get().n, 0);
  } finally { db.close(); }
});

test('UNRELATED exclusions accept dash, en/em dash or colon but still need a real reason', () => {
  const rows = extractWavePlan(header + '\n| W1 | Fix | a.mjs | [R1] Done | node --test |');
  const tasks = applyPlanToTasks([{ title: 'Fix', wave: 1 }], rows);
  const base = { rows, expectedResult: '[R1] Done ([U2])', sources: ['[U1]', '[U2]'] };
  for (const sep of [' - ', ' – ', ' — ', ': ']) {
    const planText = '[U1] UNRELATED' + sep + 'research only, already answered\n| W1 | Fix | a.mjs | [R1] Done | node --test |';
    assert.doesNotThrow(() => acceptanceSnapshot({ ...base, planText }, tasks), sep);
  }
  assert.throws(() => acceptanceSnapshot({ ...base, planText: '[U1] UNRELATED: short' }, tasks), /U1/);
});

test('review evidence accepts the plan-style bare UNRELATED line only for unmapped turns (batch 101)', () => {
  const snapshot = {
    sources: ['[U1]', '[U2]'], sourceRefs: { '[U1]': [], '[U2]': ['[R1]'] },
    requirements: ['[R1]'], checks: [{ id: '[T1]' }],
  };
  const rest = '[U2] PASS - [R1] verified in fixture\n[R1] PASS - observed actual rendered block\n[T1] PASS - checked rendered output in fixture\nRESULT: APPROVE_WITH_NOTES';
  for (const sep of [' - ', ' – ', ' — ', ': ']) {
    assert.equal(evidencePasses(snapshot, '[U1] UNRELATED' + sep + 'research-only turn, already answered\n' + rest), true, sep);
  }
  assert.equal(evidencePasses(snapshot, '[U1] PASS - UNRELATED - research-only turn\n' + rest), true);
  assert.equal(evidencePasses(snapshot, '[U1] UNRELATED - short\n' + rest), false);
  assert.equal(evidencePasses(snapshot, '[U1] UNRELATED - research-only turn, already answered\n' + rest.replace('[U2] PASS - [R1] verified in fixture', '[U2] UNRELATED - claimed unrelated but mapped')), false);
});
