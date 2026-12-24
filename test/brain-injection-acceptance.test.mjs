import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFixture } from './fixtures/schema.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { addTurn } from '../src/infra/db/sessions.mjs';
import { addBrainItem, ensureBrainSchema, listBrainItems } from '../src/infra/db/brain.mjs';
import { GIT_FORCE_PUSH_CHECK_ID, GIT_NO_VERIFY_CHECK_ID } from '../src/infra/db/git-checks.mjs';

const audit = 'hey lets evaluate the checks in @relie-core sessions are rules check being properly injected into conversation and latest fixes we applied? audit please i need to make sure our checks ->> rules logic is working correctly';

test('actual outgoing notes retain both default Git checks against high scoring competitors', async () => {
  const db = createFixture();
  try {
    ensureBrainSchema(db);
    for (let i = 10; i <= 17; i++) {
      addBrainItem(db, {kind:'rule', status:'approved', title:'Evaluate checks and rules ' + i,
        body: i === 14 ? 'ALWAYS_MARKER' : 'Audit the latest fixes for injection',
        evidenceCount:100, triggers: i === 14 ? {always:true} : {keywords:['evaluate']}});
    }
    for (const status of ['retired','inbox','approved']) {
      addBrainItem(db, {kind:'check', status, title:'HIDDEN_' + status,
        triggers: {always:true, inject:status !== 'approved'}});
    }
    const sent = [];
    const runner = {
      async send(sessionId, prompt, opts) {
        const turnId = addTurn(db, {session:sessionId, role:'user', text:prompt});
        sent.push({turnId, text:prompt + (opts.note ?? '')});
        if (sent.length > 1) opts.onPromptDelivered({sessionId, turnId});
        return {status:sent.length === 1 ? 'error' : 'idle'};
      },
      sessionIds: () => [],
    };
    const api = createStandaloneApi({db, runner, workspace:null});
    const {id} = await api.createSession({engine:'codex', prompt:audit});
    const checks = listBrainItems(db, {kind:'check'}).filter(c =>
      [GIT_FORCE_PUSH_CHECK_ID,GIT_NO_VERIFY_CHECK_ID].includes(c.checkId));
    assert.equal(checks.length,2);
    assert.equal(db.prepare('SELECT count(*) n FROM brain_injections').get().n,0);
    for (let i=1; i<=20; i++) {
      await api.sendMessage(id, i === 1 ? audit : i === 7 ? "nah, you're being shallow, verify first instead of guessing" : 'continue');
      const {turnId,text} = sent.at(-1);
      const refresh = i === 1 || i === 7 || i % 5 === 0;
      assert.doesNotMatch(text,/HIDDEN_/);
      assert.equal(text.includes('ALWAYS_MARKER'),refresh,'always at turn ' + i);
      for (const check of checks) {
        assert.equal(text.includes('[B#' + check.id + '] (check) ' + check.title),refresh,'check at turn ' + i);
        assert.equal(db.prepare('SELECT count(*) n FROM brain_injections WHERE turn_id=? AND item_id=?').get(turnId,check.id).n,Number(refresh));
      }
    }
    assert.equal(db.prepare('SELECT count(*) n FROM brain_turn_deliveries').get().n,20);
    const next = sent.at(-1);
    assert.ok(next.text.includes('Block force-push'));
  } finally {db.close();}
});
