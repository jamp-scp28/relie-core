import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFixture } from './fixtures/schema.mjs';
import { codexWindows, providerWindows, recordProviderLimits, saveUsage, sessionUsage } from '../src/infra/provider-usage.mjs';
import { upsertUsageWindows } from '../src/infra/db/usage.mjs';
import { ADAPTIVE_ROUTES, readAdaptiveSummary } from '../web/server/adaptive-routes.mjs';

const usage = db => ADAPTIVE_ROUTES.find(r => r[1] === '/api/adaptive/usage')[2]({db});

test('Codex log tails retain observation time and ignore expired and unrelated data', async () => {
  const home = mkdtempSync(join(tmpdir(), 'usage-'));
  try {
    const now = Date.parse('2026-12-24T12:30:00Z');
    const dir = join(home, 'sessions', '2026','12','24');
    mkdirSync(dir,{recursive:true});
    const payload = { type: 'token_count', rate_limits: { limit_id: 'codex',
      primary: {used_percent:47, window_minutes:300}, secondary:{used_percent:0, window_minutes:10080} } };
    writeFileSync(join(dir,'rollout-test.jsonl'), JSON.stringify({type:'event_msg',timestamp:new Date(now),payload}) + '\n{partial');
    const rows = await codexWindows(home,now);
    assert.deepEqual(rows.map(w=>w.remaining),[0.53,1]);
    assert.deepEqual(await codexWindows(home,now+1801000),[]);
  } finally { rmSync(home,{recursive:true,force:true}); }
});

test('dashboard shows current subscription windows without replacing newer readings or counting expired limits', () => {
  const db=createFixture();
  try {
    const now=Math.floor(Date.now()/1000);
    recordProviderLimits(db,'claude',{rate_limit_info:{rateLimitType:'five_hour',utilization:0.25,resetsAt:now+300}});
    upsertUsageWindows(db,providerWindows('claude',{rate_limit_info:{rateLimitType:'five_hour',utilization:1}},'default',now-60));
    recordProviderLimits(db,'agy',{command:{data:{groups:[
      {name:'Gemini Models',buckets:[{window:'weekly',remaining_fraction:0.39}]},
      {name:'Claude and GPT models',buckets:[{window:'5h',remaining_fraction:1}]}
    ]}}});
    recordProviderLimits(db,'codex',{rate_limits:{primary:{used_percent:95,resets_at:now-1}}});
    assert.deepEqual(readAdaptiveSummary(db).remaining,{agy:0.39,claude:0.75});
    assert.deepEqual(usage(db).subscription.filter(w=>w.engine==='agy').map(w=>w.pool).sort(),['claude','gemini']);
    assert.equal(usage(db).subscription.find(w=>w.engine==='codex').stale,true);
    saveUsage(db,'s','codex',{inputTokens:1200,outputTokens:300,totalTokens:1500,cachedTokens:500});
    assert.equal(sessionUsage(db,'s').totalTokens,1500);
    saveUsage(db,'s','codex',null);
    assert.equal(sessionUsage(db,'s').totalTokens,undefined);
  } finally { db.close(); }
});
