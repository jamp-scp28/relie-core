import { buildTurnNote } from '../src/app/turn-note.mjs';
import { coordinatorStepPrompt } from '../src/app/worker.mjs';
import { recordAttempt } from '../src/app/adaptive-brain.mjs';
import { reviewFor } from '../src/infra/delegate-review.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFixture } from './fixtures/schema.mjs';
import { createSession, addTurn } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { dispatchCommand } from '../src/api/cli/commands.mjs';
import { parseCliArgs } from '../src/api/cli/args.mjs';
import { gitRun } from '../src/infra/batch-runner.mjs';
import { launchWriters, writerFor } from '../src/infra/delegate-writers.mjs';
import { awaitingDelegates, cancelReturns, deliverReturns } from '../src/app/delegate-results.mjs';

const git = async (cwd,...args) => (await gitRun(cwd,args)).stdout;

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(),'relie-writer-'));
  const db = createFixture();
  t.after(() => { db.close(); rmSync(dir,{recursive:true,force:true,maxRetries:3}); });
  const repo = join(dir,'demo');
  mkdirSync(repo);
  await git(repo,'init','-b','main');
  await git(repo,'config','core.autocrlf','false');
  await git(repo,'config','user.name','Fixture');
  await git(repo,'config','user.email','test@example.invalid');
  writeFileSync(join(repo,'file.txt'),'original\n');
  await git(repo,'add','.');
  await git(repo,'commit','-m','init');
  createSession(db,{id:'p',engine:'codex',title:'parent'});
  db.prepare("UPDATE sessions SET dirs=?,status='running'").run(JSON.stringify([repo]));
  addTurn(db,{session:'p',role:'user',text:'Implement'});
  const sent = [];
  const api = createStandaloneApi({db, runner:{send(id,prompt,opts) {
    sent.push({id,prompt,opts});
    addTurn(db,{session:id,role:'user',text:prompt});
    db.prepare("UPDATE sessions SET status='running' WHERE id=?").run(id);
  }}});
  const assign = async (file,...more) => JSON.parse(await dispatchCommand(db,parseCliArgs([
    'delegate','--role','execute','--return-result','--engine','codex','--repo',repo,
    '--own',file,...more.flatMap(p=>['--own',p]),'--json','Implement '+file
  ]),{env:{RELIE_SESSION_ID:'p'},api}));
  function complete(worker,file,ready=true,content='updated\n') {
    writeFileSync(join(worker.checkout,file),content);
    addTurn(db,{session:worker.id,role:'assistant',text:ready?'Checks passed\nRESULT: READY':'Tests failed'});
    db.prepare("UPDATE sessions SET status='idle' WHERE id=?").run(worker.id);
  }
  async function deliver() {
    db.exec("UPDATE sessions SET status='idle' WHERE id='p'");
    await deliverReturns(db,api);
  }
  return {db,api,repo,assign,complete,deliver,sent};
}

test('two isolated writers integrate sequentially and leave dirty base untouched',async t=>{
  const {db,api,repo,assign,complete,deliver,sent}=await setup(t);
  writeFileSync(join(repo,'file.txt'),'local changes\n');
  const a=await assign('file.txt');
  await assert.rejects(assign('file.txt'),/Overlapping/);
  const b=await assign('second file.txt');
  assert.equal(a.integration,b.integration);
  assert.notEqual(a.checkout,b.checkout);
  await launchWriters(db,api);
  assert.equal(sent.length,2,JSON.stringify(writerFor(db,a.id)));
  assert.equal(sent[0].opts.cwd,a.checkout);
  assert.deepEqual(sent[1].opts.dirs,[]);
  complete(b,'second file.txt');
  await deliver();
  assert.equal(sent.length,2);
  assert.equal(awaitingDelegates(db,'p'),true);
  complete(a,'file.txt');
  await deliver();
  assert.equal(sent.length,3);
  assert.equal(sent[2].id,'p');
  assert.ok(sent[2].opts.dirs.includes(a.integration));
  assert.equal(awaitingDelegates(db,'p'),false);
  // If the results wait in the queue behind a user turn, the refresh at run time keeps the checkout.
  assert.match(sent[2].prompt,/^Inspect the integration checkout.*\nResults for request \d+\.\n/s);
  assert.ok(sent[2].opts.refreshQueuedTurn().dirs.includes(a.integration));
  for(const [worker,file] of [[a,'file.txt'],[b,'second file.txt']]) {
    assert.equal(writerFor(db,worker.id).state,'integrated',sent[2].prompt);
    assert.equal(readFileSync(join(a.integration,file),'utf8'),'updated\n');
  }
  assert.equal(await git(repo,'rev-parse','HEAD'),a.base);
  assert.equal(readFileSync(join(repo,'file.txt'),'utf8'),'local changes\n');
  await deliverReturns(db,api);
  assert.equal(sent.length,3);
});

test('out of scope changes and missing readiness block integration',async t=>{
  const {db,api,assign,complete,deliver,sent}=await setup(t);
  const a=await assign('file.txt');
  const b=await assign('b.txt');
  await launchWriters(db,api);
  complete(a,'other.txt');
  complete(b,'b.txt',false);
  await deliver();
  assert.match(sent.at(-1).prompt,/Outside assignment: other.txt/);
  assert.match(sent.at(-1).prompt,/did not confirm/);
  assert.equal(await git(a.checkout,'rev-parse','HEAD'),a.base);
});

test('conflict aborts cleanly on integration checkout',async t=>{
  const {db,api,repo,assign,complete,deliver,sent}=await setup(t);
  const a=await assign('file.txt');
  await launchWriters(db,api);
  await git(repo,'worktree','add','-b',a.target,a.integration,a.base);
  writeFileSync(join(a.integration,'file.txt'),'conflicting\n');
  await git(a.integration,'commit','-am','conflict');
  complete(a,'file.txt');
  await deliver();
  assert.match(sent.at(-1).prompt,/merge conflicts in file.txt/);
  assert.equal(await git(a.integration,'status','--porcelain'),'');
  assert.equal(readFileSync(join(a.integration,'file.txt'),'utf8'),'conflicting\n');
});

test('staged rename validates both paths and integrates without restaging deletion',async t=>{
  const {db,api,assign,complete,deliver}=await setup(t);
  const a=await assign('file.txt','renamed.txt');
  await launchWriters(db,api);
  await git(a.checkout,'mv','file.txt','renamed.txt');
  complete(a,'renamed.txt');
  await deliver();
  const result=writerFor(db,a.id);
  assert.equal(result.state,'integrated',result.detail);
  assert.deepEqual(JSON.parse(result.detail).changed.sort(),['file.txt','renamed.txt']);
});

test('loop migration preserves planning boundaries and unrelated prompts',()=>{
  const note = buildTurnNote({ prompt:'/batch-plan Add search', includeAdaptiveCli:true, includeNextSteps:true });
  assert.match(note,/Planning alone does not authorize/);
  assert.doesNotMatch(note,/Wave-by-Wave Plan/);
  assert.match(coordinatorStepPrompt('/batch-plan --auto Add search',{}),/isolated delegated writers/);
  assert.match(coordinatorStepPrompt('/batch-plan --auto Add search',{hardStops:['launch-batch']}),/Planning only/);
  assert.match(coordinatorStepPrompt('/batch-plan Add search',{}),/Planning only/);
  assert.equal(coordinatorStepPrompt('Discuss /batch-plan',{}),'Discuss /batch-plan');
});

for (const stale of [false,true]) test('review binds to integrated head and cleanup protects changes, stale='+stale,async t=>{
  const {db,api,assign,complete,deliver,sent}=await setup(t);
  const a=await assign('file.txt');
  await launchWriters(db,api);
  complete(a,'file.txt');
  await deliver();
  const call = async args => JSON.parse(await dispatchCommand(db,parseCliArgs(['delegate','--json',...args]),
    {env:{RELIE_SESSION_ID:'p'},api:{...api,whenIdle:null}}));
  recordAttempt(db, { sessionId:a.id, attemptId:'writer-attempt', decisionId:'writer-decision',
    role:'execute', engine:'codex', model:'test', outcome:'pending', accepted:null });
  const review=await call(['--role','review','--engine','codex','--review-of',a.id,'--return-result','Check edits']);
  assert.equal(sent.at(-1).opts.cwd,a.integration);
  assert.equal(sent.at(-1).opts.permissionMode,'auto'); // inherits the coordinator's workspace mode, no prompts
  assert.ok(sent.filter(s => s.opts.cwd === a.checkout).every(s => s.opts.permissionMode === 'auto'));
  if (stale) await git(a.integration,'commit','--allow-empty','-m','changed');
  addTurn(db,{session:review.id,role:'assistant',text:'Checked the diff\nRESULT: APPROVE'});
  db.prepare("UPDATE sessions SET status='idle' WHERE id=?").run(review.id);
  await deliver();
  assert.equal(reviewFor(db,review.id).verdict,stale?'stale':'approve');
  const metric = db.prepare("SELECT * FROM brain_turn_metrics WHERE attempt_id='writer-attempt'").get();
  assert.equal(metric.accepted, stale ? null : 1);
  assert.equal(metric.outcome, stale ? 'pending' : 'accepted');
  const cleanup=()=>call(['--cleanup-writer',a.id]);
  if (stale) {
    await assert.rejects(cleanup,/needs approval/);
    assert.ok(existsSync(a.checkout));
  } else {
    writeFileSync(join(a.checkout,'extra'),'preserve');
    await assert.rejects(cleanup,/local changes/);
    rmSync(join(a.checkout,'extra'));
    const receipt=await cleanup();
    assert.equal(receipt.retainedBranch,a.branch);
    assert.equal(existsSync(a.checkout),false);
    assert.ok(existsSync(a.integration));
  }
});

test('run combined code in the reviewed checkout and release both writers',async t=>{
  const {db,api,repo,assign,complete,deliver,sent}=await setup(t);
  const lib=await assign('sum.mjs');
  const check=await assign('sum.test.mjs');
  await launchWriters(db,api);
  complete(lib,'sum.mjs',true,'export const sum = (a,b) => a+b;\n');
  complete(check,'sum.test.mjs',true,[
    "import { sum } from './sum.mjs';",
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "test('sum',()=>assert.equal(sum(19,23),42));",
    '',
  ].join('\n'));
  await deliver();
  assert.match(sent.at(-1).prompt,/test the combined result/);
  const cwd = lib.integration;
  assert.equal(await git(cwd,'status','--porcelain'),'');
  // Start an independent test runner in the disposable integration checkout.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const output=execFileSync(process.execPath,['--test','--test-timeout=300000','--test-reporter=tap','sum.test.mjs'],
    {cwd,env,timeout:30000,windowsHide:true,encoding:'utf8'});
  assert.match(output,/# pass 1/);
  const head=await git(cwd,'rev-parse','HEAD');
  const call = async args => JSON.parse(await dispatchCommand(db,parseCliArgs(['delegate','--json',...args]),
    {env:{RELIE_SESSION_ID:'p'},api:{...api,whenIdle:null}}));
  const review=await call(['--role','review','--engine','codex','--review-of',check.id,'--return-result','Verify combined result']);
  assert.equal(sent.at(-1).opts.cwd,cwd);
  assert.equal(reviewFor(db,review.id).head,head);
  addTurn(db,{session:review.id,role:'assistant',text:'sum.test.mjs passed\nRESULT: APPROVE'});
  db.prepare("UPDATE sessions SET status='idle' WHERE id=?").run(review.id);
  await deliver();
  for(const child of [lib,check]) {
    await call(['--cleanup-writer',child.id]);
    assert.equal(existsSync(child.checkout),false);
  }
  assert.equal(await git(cwd,'rev-parse','HEAD'),head);
  assert.equal(await git(repo,'rev-parse','HEAD'),lib.base);
});

test('cancellation before dispatch prevents launch',async t=>{
  const {db,api,assign,sent}=await setup(t);
  await assign('file.txt');
  cancelReturns(db,'p');
  await launchWriters(db,api);
  assert.equal(sent.length,0);
});

test('a user message before dispatch does not cancel the writer',async t=>{
  const {db,api,assign,sent}=await setup(t);
  const writer=await assign('file.txt');
  addTurn(db,{session:'p',role:'user',text:'Something else meanwhile'});
  await launchWriters(db,api);
  assert.deepEqual(sent.map(s=>s.id),[writer.id]);
  assert.equal(writerFor(db,writer.id).state,'working');
});
