import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';
import { createSession, addTurn } from '../src/infra/db/sessions.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { awaitChild, cancelReturns, deliverReturns, requestTurn } from '../src/app/delegate-results.mjs';
import { dispatchCommand } from '../src/api/cli/commands.mjs';
import { parseCliArgs } from '../src/api/cli/args.mjs';
import { runWeb } from '../web/server/index.mjs';
import { loadGoalDetail } from '../web/server/goal-routes.mjs';
import { makeKit, readPalette } from '../web/public/components/study/svg.mjs';
import { recordSessionOrigin } from '../src/infra/db/provenance.mjs';
import { batchView, mapView } from '../web/public/components/study/views.mjs';
import { goalMap } from '../web/public/lib/study-model.mjs';

function setup(t) {
  const db = createFixture();
  t.after(() => db.close());
  const now = new Date().toISOString();
  const goalId = addGoal(db, { project: 'relie', title: 'Research', now });
  createSession(db, { id:'p', title:'Coordinator', engine:'codex', project:'relie', goalId, now });
  addTurn(db,{session:'p',role:'user',text:'Find the parser'});
  const request = requestTurn(db,'p');
  const messages = [];
  const api = { sendMessage: async (...args) => messages.push(args) };
  function child(id) {
    createSession(db, { id, title:id, engine:'claude', parentId:'p', goalId, now });
    addTurn(db,{session:id,role:'user',text:'Search'});
  }
  return { db, request, api, messages, child, goalId };
}

test('Haiku search inherits goal and returns only after coordinator yields', async t => {
  const {db,api,messages,child,goalId} = setup(t);
  api.createSession = async opts => {
    assert.equal(opts.parentId,'p');
    assert.equal(opts.goalId,goalId);
    assert.equal(opts.permissionMode,'plan');
    assert.equal(opts.project,'relie');
    assert.equal(opts.model,'haiku');
    child('a');
    addTurn(db,{session:'a',role:'assistant',text:'parser.mjs'});
    return {id:'a'};
  };
  const ctx = {api,env:{RELIE_SESSION_ID:'p'}};
  db.exec("UPDATE sessions SET status='running' WHERE id='p'");
  const args = ['--role','search','--engine','claude','--model','haiku','--json'];
  const route = JSON.parse(await dispatchCommand(db,parseCliArgs(['route','explain',...args]),ctx));
  assert.equal(route.route.quotaEvidence,'unknown');
  const receipt = JSON.parse(await dispatchCommand(db,parseCliArgs(['delegate',...args,'--return-result','Search']),ctx));
  assert.equal(receipt.returnTo,'p');
  await deliverReturns(db,api);
  assert.equal(messages.length,0);
  db.exec("UPDATE sessions SET status='idle' WHERE id='p'");
  await Promise.all([deliverReturns(db,api),deliverReturns(db,api)]);
  assert.equal(messages.length,1);
  assert.equal(messages[0][0],'p');
  assert.match(messages[0][1],/parser.mjs/);
  assert.doesNotMatch(messages[0][1],/integration checkout/);
  assert.equal(messages[0][2].author,'agent');
});

test('standalone registers before dispatch and resumes through the parent API',async t => {
  const { db, request, goalId } = setup(t);
  const sent = [];
  const api = createStandaloneApi({ db, runner: {
    send(id,prompt,opts) {
      sent.push({ id,prompt,opts });
      if (id !== 'p') {
        assert.equal(db.prepare('SELECT parent FROM delegate_returns WHERE child=?').get(id).parent,'p');
        addTurn(db,{session:id,role:'user',text:prompt});
        addTurn(db,{session:id,role:'assistant',text:'result 42'});
      }
    }
  }});
  t.after(() => api.shutdown());
  const child = await api.createSession({prompt:'Find forty two', engine:'claude', model:'haiku',
    returnRequest:request, parentId:'p', origin:'agent', permissionMode:'plan', goalId});
  assert.equal(sent[0].id,child.id);
  assert.equal(sent[0].opts.permissionMode,'plan');
  await deliverReturns(db,api);
  assert.equal(sent[1].id,'p');
  assert.equal(sent[1].opts.author,'agent');
  assert.match(sent[1].prompt,/result 42/);
});

test('one coordinator owns awaited, detached and later agents alongside unrelated sessions', t => {
  const {db,request,child,goalId} = setup(t);
  for (const id of ['a','b','c']) child(id);
  awaitChild(db,'p',request,'a');
  recordSessionOrigin(db,{sessionId:'b',origin:'agent',parentSessionId:'p'});
  addTurn(db,{session:'p',role:'user',text:'Next request'});
  awaitChild(db,'p',requestTurn(db,'p'),'c');
  const detail = loadGoalDetail(db,goalId);
  assert.equal(detail.sessions.find(s => s.id === 'b').delegated,true);
  detail.sessions.unshift({id:'other',title:'Other',createdAt:'2000-01-01'});
  const map = goalMap(detail.goal,detail);
  assert.equal(map.groups.length,1);
  const [group] = map.groups;
  assert.deepEqual(map.targets.map(b => b.key),[group.key]);
  assert.equal(group.members[0].sessionId,'p');
  assert.deepEqual(group.members.slice(1).map(b => b.sessionId).sort(),['a','b','c']);
  assert.equal(group.waves.length,3);
  assert.equal(map.main.id,'other');
  const svg = batchView(makeKit(readPalette()), { goal:detail.goal, map, group,
    listRows:group.members, listOffset:0, phase:-1 });
  assert.match(svg,/COORDINATOR/);
  for (const id of ['p','a','b','c']) assert.match(svg,new RegExp('node:s:'+id));
});

test('web host recovers pending handoff and exposes the group after restart', async t => {
  const {db,api,request,child,messages,goalId} = setup(t);
  const start = () => runWeb({db, workspace:null, api, token:'test', pollMs:25, pinsFile:null, seenFile:null});
  child('a');
  awaitChild(db,'p',request,'a');
  const first = await start();
  try {
    assert.equal(messages.length,0);
  } finally {
    await first.close();
  }
  addTurn(db,{session:'a',role:'assistant',text:'found'});
  const web = await start();
  try {
    for (let i = 0; !messages.length && i < 40; i++) await new Promise(resolve => setTimeout(resolve,25));
    assert.equal(messages.length,1);
    const detail = loadGoalDetail(db,goalId);
    const map = goalMap(detail.goal,detail);
    assert.equal(map.groups[0].children[0].sessionId,'a');
    assert.equal(map.groups[0].parent.id,'p');
    const svg = mapView(makeKit(readPalette()), { goal: detail.goal, map, decisions: [] });
    assert.match(svg,/AGENTS/);
    assert.match(svg,/group:agents-p:1/);
    assert.doesNotMatch(svg,/BATCH agents/);
  } finally {
    await web.close();
  }
});

test('siblings return together, failed and timed out work is identified',async t => {
  const {db,api,request,child,messages} = setup(t);
  for(const id of ['a','b']) { child(id); awaitChild(db,'p',request,id,0); }
  db.exec("UPDATE sessions SET status='error' WHERE id='a'");
  await deliverReturns(db,api,100);
  assert.equal(messages.length,0);
  await deliverReturns(db,api,240001);
  assert.equal(messages.length,1);
  assert.match(messages[0][1],/failed.*timeout/s);
});

for (const reason of ['cancel','new request']) test(reason + ' prevents stale resume',async t => {
  const {db,api,request,child,messages} = setup(t);
  child('a');
  awaitChild(db,'p',request,'a',0);
  if (reason === 'cancel') cancelReturns(db,'p');
  else addTurn(db,{session:'p',role:'user',text:'Different request'});
  await deliverReturns(db,api,300000);
  assert.equal(messages.length,0);
});

test('agent groups include descendants across requests without hiding unrelated sessions', () => {
  const goal = {id:1,title:'Feature'};
  const sessions = [{id:'p'},{id:'other'},
    {id:'a',parentId:'p',delegated:true,request:1},
    {id:'b',parentId:'a',delegated:true,request:2},
    {id:'c',parentId:'p',delegated:true,request:3}].map(s=>({...s,title:s.id,status:'idle'}));
  const map = goalMap(goal,{goal,sessions});
  assert.deepEqual(map.groups.map(g=>g.done),[3]);
  assert.equal(map.groups[0].children.find(c=>c.sessionId==='b').parentId,'a');
  assert.deepEqual(map.targets.map(t=>t.key).sort(),['b:agents-p','s:other']);
  assert.equal(map.branches.length,4);
});
