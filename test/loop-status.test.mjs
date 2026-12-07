import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loopStatus } from '../src/app/loop-status.mjs';
import { createFixture } from './fixtures/schema.mjs';
import { addGoal, getGoal, updateGoal } from '../src/infra/db/goals.mjs';
import { ensureLoopsSchema } from '../src/infra/db/loops.mjs';

describe('loopStatus', () => {
  it('explains a missing worker and a goal with nothing to launch', () => {
    const ws = mkdtempSync(join(tmpdir(), 'loop-status-'));
    const db = createFixture();
    ensureLoopsSchema(db);
    try {
      const id = addGoal(db, { title: 'g' });
      updateGoal(db, id, { autopilot: true });
      const check = () => loopStatus({ db, workspace: ws, goal: getGoal(db, id), isAlive: () => true });

      assert.match(check().text, /no worker/);

      mkdirSync(join(ws, '.relie-core'), { recursive: true });
      writeFileSync(join(ws, '.relie-core', 'worker.lock'), JSON.stringify({ pid: 1, heartbeatMs: Date.now() }));
      assert.match(check().text, /no loop attached/);

      writeFileSync(join(ws, '.relie-core', 'worker-state.json'), JSON.stringify({ pid: 1, desktop: true }));
      assert.match(check().text, /Desktop is open/);

      db.prepare("INSERT INTO sessions (id, title, engine, status, created_at, updated_at, goal_id) VALUES ('s1','t','claude','idle','n','n',?1)").run(id);
      db.prepare("INSERT INTO proposals (session_id, text, kind, goal_id, created_at) VALUES ('s1','[Wave 1] do it','step',?1,'n')").run(id);
      // Wave steps alone aren't a batch plan: the session must also have written the plan table.
      assert.doesNotMatch(check().text, /batch plan/);
      db.prepare("INSERT INTO turns (session_id, role, text, created_at) VALUES ('s1','assistant',?1,'n')").run(
        '| Wave | Task | Owned Files | Expected Outcome | Verification |\n|---|---|---|---|---|\n| 1 | do it | `a.mjs` | done | node --test |',
      );
      assert.match(check().text, /press w to review the batch plan \(1 tasks\)/);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
