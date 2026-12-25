import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createFixture } from './fixtures/schema.mjs';
import { createBatchRunner } from '../src/infra/batch-runner.mjs';
import { getBatch } from '../src/infra/db/batches.mjs';
import { addTurn } from '../src/infra/db/sessions.mjs';
import { addBrainItem, ensureBrainSchema } from '../src/infra/db/brain.mjs';

for (const mode of ['worker','resolver','review','quota']) {
  test('batch delivery through ' + mode, async () => {
    const db = createFixture();
    try {
      db.prepare("INSERT INTO goals (id,title,project,status,created_at) VALUES (7,'fix','core','open','now')").run();
      ensureBrainSchema(db);
      const rule = addBrainItem(db, {kind:'rule', status:'approved', goalId:7, title:'SCOPE_MARKER', body:'Verify actual output'});
      const sent = [];
      let reviews = 0;
      const runner = {async send(sessionId,prompt,opts) {
        const turnId = addTurn(db, {session:sessionId,role:'user',text:prompt});
        sent.push({sessionId,prompt,opts,turnId});
        opts.onPromptDelivered?.({sessionId,turnId});
        let text = 'work done';
        if (mode === 'quota') text = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits.';
        if (prompt.startsWith('Review batch')) text = ++reviews === 1
          ? '[T1] FAIL - missing evidence\nRESULT: NEEDS_FIX'
          : '[R1] PASS - observed expected output\n[T1] PASS - observed expected output\nRESULT: APPROVE';
        addTurn(db, {session:sessionId,role:'assistant',text});
        return {status:mode === 'resolver' && sent.length === 1 ? 'error' : 'idle'};
      }};
      const br = createBatchRunner({db,runner,workspace:null});
      const {id} = await br.startBatch({goalId:7, autonomy:'auto', tasks:[{title:'Build',prompt:'Do work'}],
        planText:mode === 'review' ? '## Expected Result\n- [R1] Output\n| Wave | Task | Expected Outcome | Verification |\n|---|---|---|---|\n| 1 | Build | [R1] output | Check result |' : undefined});
      const expected = mode === 'quota' ? 'blocked' : 'merged';
      for(let i=0; i<200 && getBatch(db,id).status !== expected; i++) await delay(10);
      await delay(20);
      assert.equal(getBatch(db,id).status,expected);
      assert.equal(sent.length, {worker:1,quota:1,resolver:2,review:4}[mode]);
      if (mode === 'review') {
        assert.match(sent[0].prompt,/Check result/);
        assert.match(sent[2].prompt,/Fix the issues reported in the batch review/);
        assert.match(sent[2].prompt,/missing evidence/);
        assert.notEqual(sent[2].sessionId, sent[0].sessionId);
        assert.match(sent[2].opts.note, /SCOPE_MARKER/);
        assert.equal(getBatch(db,id).tasks.find(t => t.title === 'Fix review findings').sessionId, sent[2].sessionId);
      }
      if (mode === 'resolver') assert.match(sent[1].prompt,/Audit and resolve/);
      for(const {sessionId,turnId,opts} of sent) {
        assert.match(opts.note,/SCOPE_MARKER/);
        assert.match(opts.note,/Block force-push/);
        assert.equal(db.prepare('SELECT count(*) n FROM brain_injections WHERE session_id=? AND turn_id=? AND item_id=?').get(sessionId,turnId,rule.id).n,1);
      }
    } finally {db.close();}
  });
}
