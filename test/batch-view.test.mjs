import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  renderBatchDraft,
  batchDraftKey,
  renderBatchView,
  batchViewKey,
  batchLaunchRequest,
} from '../src/app/views/batch.mjs';

function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

const BASE_DRAFT = {
  goalId: 108,
  title: 'Wire up batch lifecycle',
  concurrency: 2,
  tasks: [
    { id: 1, title: 'Create batch view', wave: 1, skip: false, repo: 'relie-core' },
    { id: 2, title: 'Wire cockpit handlers', wave: 2, skip: true, repo: 'relie-core' },
  ],
};

const BASE_BATCH = {
  id: 42,
  goalId: 108,
  status: 'running',
  title: 'Goal #108 batch',
  currentWave: 1,
  totalWaves: 2,
  tasks: [
    { id: 237, title: 'Create batch view', wave: 1, status: 'running', sessionId: 'sess-237' },
    { id: 238, title: 'Add batch API', wave: 1, status: 'failed', error: 'ENOENT: missing route', sessionId: 'sess-238' },
    { id: 239, title: 'Wire cockpit', wave: 2, status: 'done', sessionId: 'sess-239' },
  ],
};

describe('renderBatchDraft', () => {
  it('renders placeholder when draft is null', () => {
    assert.equal(stripAnsi(renderBatchDraft({ draft: null })), '(no batch draft)');
  });

  it('renders concurrency, wave badges, skip state, and footer hints', () => {
    const frame = renderBatchDraft({
      draft: BASE_DRAFT,
      cursor: 0,
      statusMessage: 'Adjusted wave',
    });
    assert.match(frame, /\x1b\[48;5;237m/);
    const plain = stripAnsi(frame);
    assert.match(plain, /Batch Draft \(Goal #108\)/);
    assert.match(plain, /Wire up batch lifecycle/);
    assert.match(plain, /concurrency: 2 · 1 active · 1 skipped · 2 wave\(s\)/);
    assert.match(plain, /> \[run\]\s+W1 Create batch view \(relie-core\)/);
    assert.match(plain, /  \[skip\] W2 Wire cockpit handlers \(relie-core\)/);
    assert.match(plain, /Adjusted wave/);
    assert.match(plain, /Space skip · \+\/- wave · \[\/\] concurrency · e agent · m\/M model · Enter launch · Esc cancel/);
  });

  it('renders empty tasks placeholder and truncates when height is constrained', () => {
    const emptyPlain = stripAnsi(renderBatchDraft({ draft: { concurrency: 1, tasks: [] } }));
    assert.match(emptyPlain, /\(no tasks in draft\)/);

    const many = {
      concurrency: 3,
      tasks: Array.from({ length: 12 }, (_, i) => ({
        id: i + 1,
        title: `Task ${i}`,
        wave: 1,
        skip: false,
      })),
    };
    const plain = stripAnsi(renderBatchDraft({ draft: many, cursor: 6, height: 11 }));
    assert.match(plain, /↑ \d+ more/);
    assert.match(plain, /Task 6/);
    assert.match(plain, /↓ \d+ more/);
  });
});

describe('batchDraftKey', () => {
  it('navigates, toggles skip, adjusts wave and concurrency without mutating state', () => {
    const state = { draft: BASE_DRAFT, cursor: 0 };

    const moved = batchDraftKey(state, 'down');
    assert.equal(moved.intent, null);
    assert.equal(moved.state.cursor, 1);
    assert.equal(state.cursor, 0);

    const skipped = batchDraftKey(state, ' ');
    assert.equal(skipped.intent, null);
    assert.equal(skipped.state.draft.tasks[0].skip, true);
    assert.equal(BASE_DRAFT.tasks[0].skip, false);

    const waveUp = batchDraftKey(state, '+');
    assert.equal(waveUp.state.draft.tasks[0].wave, 2);
    assert.equal(BASE_DRAFT.tasks[0].wave, 1);

    const waveDownClamp = batchDraftKey(state, '-');
    assert.equal(waveDownClamp.state.draft.tasks[0].wave, 1);

    const concUp = batchDraftKey(state, { sequence: ']', name: ']' });
    assert.equal(concUp.state.draft.concurrency, 3);
    assert.equal(BASE_DRAFT.concurrency, 2);

    const concDown = batchDraftKey(state, '[');
    assert.equal(concDown.state.draft.concurrency, 1);
    const concClamp = batchDraftKey(concDown.state, '[');
    assert.equal(concClamp.state.draft.concurrency, 1);
  });

  it('emits launchBatch on Enter and cancel on Esc', () => {
    const state = { draft: BASE_DRAFT, cursor: 0 };
    assert.deepEqual(batchDraftKey(state, '\r').intent, { type: 'launchBatch', draft: BASE_DRAFT });
    assert.deepEqual(batchDraftKey(state, { name: 'return' }).intent, { type: 'launchBatch', draft: BASE_DRAFT });

    assert.deepEqual(batchDraftKey(state, '\x1b').intent, { type: 'cancel' });
    assert.deepEqual(batchDraftKey(state, { name: 'escape', meta: true }).intent, { type: 'cancel' });
    assert.equal(batchDraftKey(state, '\x1b[15~').intent, null);
  });
});

describe('renderBatchView', () => {
  it('renders placeholder when batch is null', () => {
    assert.equal(stripAnsi(renderBatchView({ batch: null })), '(no batch selected)');
  });

  it('renders wave progress, task status/error, risk tier, latest review verdict, and footer', () => {
    const frame = renderBatchView({
      batch: BASE_BATCH,
      summary: {
        riskTier: 'high',
        latestReview: { verdict: 'changes_requested', summary: 'Fix missing route' },
      },
      cursor: 0,
      frame: 2,
      statusMessage: 'Review complete',
    });

    assert.match(frame, /\x1b\[48;5;237m/);
    assert.match(frame, /\x1b\[32m⠹\x1b\[0m/);
    assert.match(frame, /\x1b\[31m↳ ENOENT: missing route\x1b\[0m/);

    const plain = stripAnsi(frame);
    assert.match(plain, /Batch #42 \[running\] \(Goal #108\)/);
    assert.match(plain, /Wave 1\/2 · 1\/3 done · 1 running · 1 failed/);
    assert.match(plain, /Risk: high · Review: changes_requested \(Fix missing route\)/);
    assert.match(plain, /Tasks \(3\)/);
    assert.match(plain, /> ⠹ W1 #237 Create batch view \(running\)/);
    assert.match(plain, /  ✗ W1 #238 Add batch API \(failed\)/);
    assert.match(plain, /  ✓ W2 #239 Wire cockpit \(done\)/);
    assert.match(plain, /Review complete/);
    assert.match(plain, /M merge · x cancel · R resolve · r review · F fix · v transcript · Esc back/);
  });

  it('truncates long task lists when height is constrained', () => {
    const batch = {
      id: 99,
      status: 'working',
      tasks: Array.from({ length: 12 }, (_, i) => ({
        id: i + 1,
        title: `Worker ${i}`,
        wave: 1,
        status: 'pending',
      })),
    };
    const plain = stripAnsi(renderBatchView({ batch, cursor: 6, height: 12 }));
    assert.match(plain, /↑ \d+ more/);
    assert.match(plain, /Worker 6/);
    assert.match(plain, /↓ \d+ more/);
  });
});

describe('batchViewKey', () => {
  it('emits batch actions with exact case sensitivity and task transcript on v', () => {
    const state = { batch: BASE_BATCH, summary: {}, cursor: 1 };

    assert.deepEqual(batchViewKey(state, 'M').intent, { type: 'mergeBatch', batch: BASE_BATCH });
    assert.equal(batchViewKey(state, 'm').intent, null);

    assert.deepEqual(batchViewKey(state, 'x').intent, { type: 'cancelBatch', batch: BASE_BATCH });
    assert.equal(batchViewKey(state, 'X').intent, null);

    assert.deepEqual(batchViewKey(state, 'R').intent, { type: 'resolveBatch', batch: BASE_BATCH });
    assert.deepEqual(batchViewKey(state, 'r').intent, { type: 'reviewBatch', batch: BASE_BATCH });

    assert.deepEqual(batchViewKey(state, 'F').intent, { type: 'fixBatch', batch: BASE_BATCH });
    assert.equal(batchViewKey(state, 'f').intent, null);

    assert.deepEqual(batchViewKey(state, 'v').intent, {
      type: 'viewTaskTranscript',
      batch: BASE_BATCH,
      task: BASE_BATCH.tasks[1],
      sessionId: 'sess-238',
    });

    assert.deepEqual(batchViewKey(state, '\x1b').intent, { type: 'back' });
  });

  it('navigates tasks and handles empty/missing batch safely', () => {
    const state = { batch: BASE_BATCH, cursor: 0 };
    const down = batchViewKey(state, 'down');
    assert.equal(down.state.cursor, 1);
    assert.equal(state.cursor, 0);

    const upWrap = batchViewKey(state, 'up');
    assert.equal(upWrap.state.cursor, 2);

    assert.equal(batchViewKey({ batch: null, cursor: 0 }, 'M').intent, null);
    assert.equal(batchViewKey({ batch: { id: 1, tasks: [] }, cursor: 0 }, 'v').intent, null);
    assert.deepEqual(batchViewKey({ batch: null, cursor: 0 }, '\x1b').intent, { type: 'back' });
  });
});

describe('Batch Draft agent and model', () => {
  const MODELS = { claude: [{ id: 'sonnet', label: 'Sonnet' }, { id: 'opus', label: 'Opus' }], agy: [{ id: 'gemini-pro', label: 'Gemini Pro' }] };
  const draft = {
    ...BASE_DRAFT,
    models: MODELS,
    tasks: BASE_DRAFT.tasks.map((t) => ({ ...t, prompt: t.title, engine: 'claude' })),
  };

  it('shows the agent and model, defaulting to the tasks engine and the CLI default', () => {
    const out = stripAnsi(renderBatchDraft({ draft }));
    assert.ok(out.includes('agent: claude'));
    assert.ok(out.includes('model: Default (CLI)'));
    assert.ok(out.includes('e agent'));
    assert.ok(out.includes('m/M model'));
  });

  it('m / M cycle the model forward and back, wrapping around', () => {
    let state = { draft, cursor: 0 };
    state = batchDraftKey(state, 'm').state;
    assert.equal(state.draft.model, 'sonnet');
    state = batchDraftKey(state, 'm').state;
    assert.equal(state.draft.model, 'opus');
    state = batchDraftKey(state, 'm').state;
    assert.equal(state.draft.model, '');
    state = batchDraftKey(state, { name: 'm', shift: true, sequence: 'M' }).state;
    assert.equal(state.draft.model, 'opus');
    assert.ok(stripAnsi(renderBatchDraft(state)).includes('model: Opus'));
  });

  it('e cycles the agent and resets the model', () => {
    let state = { draft: { ...draft, model: 'opus' }, cursor: 0 };
    state = batchDraftKey(state, 'e').state;
    assert.equal(state.draft.engine, 'agy');
    assert.equal(state.draft.model, '');
    state = batchDraftKey(state, 'm').state;
    assert.equal(state.draft.model, 'gemini-pro');
    state = batchDraftKey(state, 'e').state;
    assert.equal(state.draft.engine, 'claude');
  });

  it('launch request runs active tasks with the chosen agent and model', () => {
    const req = batchLaunchRequest({ ...draft, engine: 'agy', model: 'gemini-pro' });
    assert.equal(req.goalId, 108);
    assert.equal(req.maxConcurrency, 2);
    assert.equal(req.tasks.length, 1);
    assert.equal(req.tasks[0].engine, 'agy');
    assert.equal(req.tasks[0].model, 'gemini-pro');
  });

  it('launch request leaves the model out when it is the CLI default', () => {
    const req = batchLaunchRequest(draft);
    assert.equal(req.tasks[0].engine, 'claude');
    assert.ok(!('model' in req.tasks[0]));
  });

  it('launch request includes proposalIdsToConsume for active tasks only', () => {
    const req = batchLaunchRequest({
      goalId: 110,
      title: 'Goal #110 batch',
      tasks: [
        { proposalId: 1920, title: 'Create grants.mjs', prompt: 'Create grants.mjs', wave: 1, skip: false },
        { proposalId: 1921, title: 'Skipped step', prompt: 'Skipped step', wave: 1, skip: true },
        { proposalId: 1922, title: 'Update runner.mjs', prompt: 'Update runner.mjs', wave: 2, skip: false },
      ],
    });
    assert.deepEqual(req.proposalIdsToConsume, [1920, 1922]);
  });
});
