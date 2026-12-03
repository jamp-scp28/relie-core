import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { goalViewKey, isPushGate, renderGoalView } from '../src/app/views/goal.mjs';
import { isEscapeKey, KEYPRESS_OPTS } from '../src/app/input.mjs';

function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

const BASE_GOAL = {
  id: 104,
  project: 'Engineering',
  status: 'working',
  title: 'Improve cockpit goal detail view',
  doneWhen: 'All sections and actions render and emit intents',
  nonGoals: 'Server endpoints',
  autopilot: true,
};

describe('renderGoalView', () => {
  it('renders placeholder when no goal is selected', () => {
    const plain = stripAnsi(renderGoalView({ goal: null }));
    assert.equal(plain, '(no goal selected)');
  });

  it('shows sessions that finished since they were last opened as yellow "finished", not idle', () => {
    const sessions = [
      { id: 'a', title: 'Fresh result', engine: 'claude', status: 'idle' },
      { id: 'b', title: 'Already read', engine: 'claude', status: 'idle' },
      { id: 'c', title: 'Broke', engine: 'claude', status: 'error' },
      { id: 'd', title: 'Busy', engine: 'claude', status: 'running' },
    ];
    const isUnseen = (s) => s.id === 'a' || s.id === 'c';
    const frame = renderGoalView({ goal: BASE_GOAL, sessions, isUnseen, width: 100 });
    const plain = stripAnsi(frame);
    assert.match(plain, /● finished\s+claude\s+Fresh result/);
    assert.match(plain, /○ idle\s+claude\s+Already read/);
    assert.match(plain, /✕ error\s+claude\s+Broke/, 'errors stay red even when unopened');
    assert.match(frame, /\x1b\[1m\x1b\[33m●/);
    assert.match(plain, /2 finished, not opened/);
    assert.doesNotMatch(stripAnsi(renderGoalView({ goal: BASE_GOAL, sessions, width: 100 })), /finished/);
  });

  it('renders goal metadata, autopilot, gates, claims, sessions, and footer (no events list)', () => {
    const now = Date.parse('2026-12-01T12:10:00Z');
    const frame = renderGoalView({
      goal: BASE_GOAL,
      sessions: [
        {
          id: 'sess-1',
          title: 'Worker 1',
          engine: 'claude',
          status: 'running',
          updatedAt: '2026-12-01T12:05:00Z',
        },
        {
          id: 'sess-2',
          shortTitle: 'Worker 2',
          engine: 'codex',
          status: 'idle',
          updatedAt: '2026-12-01T10:10:00Z',
        },
      ],
      gates: [
        { id: 7, text: '[Gate] Commit the 2 file(s) changed in relie-core' },
        'Push relie-core: 1 commit ahead',
      ],
      claims: [
        { path: 'src/app/views/goal.mjs', sessionId: 'sess-1' },
        { path: 'test/goal-view.test.mjs', session_id: 'sess-2' },
      ],
      events: [
        {
          id: 12,
          at: '2026-12-01T12:08:00Z',
          kind: 'status',
          data: 'from: open to: working reason: started batch',
        },
        {
          id: 11,
          at: '2026-12-01T11:10:00Z',
          kind: 'note',
          data: 'Added gates and claims',
        },
      ],
      cursor: 0,
      now,
      statusMessage: 'Saved note',
    });

    assert.match(frame, /\x1b\[48;5;237m/); // selected session highlighted
    const plain = stripAnsi(frame);

    assert.match(plain, /Goal #104 \[working\] \(Engineering\) autopilot:on/);
    assert.match(plain, /Improve cockpit goal detail view/);
    assert.match(plain, /Done when: All sections and actions render/);
    assert.match(plain, /Out of scope: Server endpoints/);
    assert.match(plain, /1 running · 2 session\(s\)/);

    assert.match(plain, /Gates \(2\)/);
    assert.match(plain, /#7 Commit the 2 file\(s\) changed in relie-core/);
    assert.match(plain, /Push relie-core: 1 commit ahead/);

    assert.match(plain, /Claims \(2\)/);
    assert.match(plain, /src\/app\/views\/goal\.mjs \(sess-1\)/);
    assert.match(plain, /test\/goal-view\.test\.mjs \(sess-2\)/);

    assert.match(plain, /Related sessions/);
    assert.match(plain, /STATUS\s+ENGINE\s+AGE\s+TITLE/);
    assert.match(plain, /> ⠋ running\s+claude\s+5m  Worker 1/);
    assert.match(plain, /  ○ idle\s+codex\s+2h  Worker 2/);

    assert.doesNotMatch(plain, /Events/);
    assert.doesNotMatch(plain, /started batch|Added gates and claims/);

    assert.match(plain, /Saved note/);
    assert.match(plain, /goal\s+s status · c close · r reopen · A autopilot · p pause\/resume · u rules · L loop · N note · G gate · Esc back/);
    assert.match(plain, /session ↑\/↓ move · \/ filter · Enter chat · v\/→ transcript · w window · R raw CLI · n new session · X close session/);
    // No steps / batches → their keys are not advertised.
    assert.doesNotMatch(plain, /a approve|B batch draft|b batch/);
  });

  it('fits every line to the width, flags errors, and collapses rows that repeat the goal prompt', () => {
    const prompt = 'Fix the approvals so they pop up in the integrated cockpit chat for dotnet build and git';
    const frame = renderGoalView({
      goal: { ...BASE_GOAL, title: prompt },
      sessions: [
        { id: 'a', title: `${prompt} /batch-plan`, engine: 'claude', status: 'idle' },
        { id: 'b', title: `${prompt.slice(0, 40)}...`, engine: 'agy', status: 'error' },
        { id: 'c', title: 'x'.repeat(300), engine: 'agy', status: 'idle' },
      ],
      batches: [{ id: 46, status: 'completed', title: `Goal #104: ${prompt}`, tasks: [{ id: 1, wave: 1, status: 'done' }] }],
      width: 80,
      cursor: 2,
    });
    const plain = stripAnsi(frame);
    for (const line of plain.split('\n')) assert.ok(Array.from(line).length < 80, `too wide: ${line}`);
    assert.match(plain, /○ idle\s+claude\s+goal prompt \+ \/batch-plan · Fix the approvals/);
    assert.match(plain, /✕ error\s+agy\s+goal prompt · Fix the approvals/);
    assert.match(frame, /\x1b\[1m\x1b\[31merror/);
    assert.match(plain, /x+…/);
  });

  it('shows the first message sent to each session instead of the inherited goal title', () => {
    const title = 'relie-core ui/ux improvements, hey see this [image: downloads/attachments/pasted-1.png], hard to read';
    const frame = renderGoalView({
      goal: { ...BASE_GOAL, title },
      sessions: [
        { id: 'a', title, firstPrompt: 'hey lets merge the wave work that just completed', engine: 'claude', status: 'idle' },
        { id: 'b', title, firstPrompt: `goal: ${title}`, engine: 'claude', status: 'idle' },
        { id: 'c', title, firstPrompt: 'hey [image: downloads/attachments/x.png] the highlight is unreadable', engine: 'claude', status: 'idle' },
      ],
      width: 120,
    });
    const plain = stripAnsi(frame);
    assert.match(plain, /claude\s+hey lets merge the wave work that just completed/);
    assert.match(plain, /claude\s+goal prompt · relie-core ui\/ux improvements, hey see this \[image\]/);
    assert.match(plain, /claude\s+hey \[image\] the highlight is unreadable/);
  });

  it('renders spinner frame and dim activity line cut to width for running sessions', () => {
    const activity = new Map([
      ['sess-1', { activeStep: 'Running unit tests across modules', files: ['a.mjs', 'b.mjs', 'c.mjs'] }],
      ['sess-2', { activeStep: 'Should not show when idle', files: 2 }],
    ]);
    const frame = renderGoalView({
      goal: BASE_GOAL,
      sessions: [
        { id: 'sess-1', title: 'Worker 1', engine: 'claude', status: 'running' },
        { id: 'sess-2', title: 'Worker 2', engine: 'codex', status: 'idle' },
      ],
      activity,
      frame: 3,
      width: 32,
    });
    assert.match(frame, /\x1b\[32m⠸\x1b\[0m/);
    assert.match(frame, /\x1b\[2m {6}↳ Running unit tests acro…\x1b\[0m/);
    const plain = stripAnsi(frame);
    assert.doesNotMatch(plain, /Should not show when idle/);
    const actLine = plain.split('\n').find((l) => l.includes('↳'));
    assert.equal(Array.from(actLine).length, 32);
  });

  it('renders autopilot:off and empty sessions cleanly', () => {
    const plain = stripAnsi(
      renderGoalView({
        goal: { ...BASE_GOAL, autopilot: false, doneWhen: '', nonGoals: '' },
        sessions: [],
      }),
    );
    assert.match(plain, /autopilot:off/);
    assert.match(plain, /\(no sessions linked to this goal yet — press n to start one\)/);
    assert.doesNotMatch(plain, /Gates \(/);
    assert.doesNotMatch(plain, /Claims \(/);
    assert.doesNotMatch(plain, /Events \(/);
  });

  it('truncates long session lists when height is constrained', () => {
    const sessions = Array.from({ length: 12 }, (_, i) => ({
      id: `s-${i}`,
      title: `Session ${i}`,
      engine: 'claude',
      status: 'idle',
    }));
    const plain = stripAnsi(
      renderGoalView({
        goal: BASE_GOAL,
        sessions,
        cursor: 6,
        height: 14,
      }),
    );
    assert.match(plain, /↑ \d+ more/);
    assert.match(plain, /↓ \d+ more/);
    assert.match(plain, /> ○ idle\s+claude\s+Session 6/);
  });
});

describe('goalViewKey', () => {
  it('emits goal-level actions even when sessions list is empty', () => {
    const state = {
      goal: { ...BASE_GOAL, autopilot: false },
      sessions: [],
      gates: [{ id: 1, text: 'Commit files' }],
      cursor: 0,
    };

    assert.deepEqual(goalViewKey(state, 's').intent, { type: 'setStatus', goal: state.goal });
    assert.deepEqual(goalViewKey(state, 'c').intent, { type: 'closeGoal', goal: state.goal });
    assert.deepEqual(goalViewKey(state, 'r').intent, { type: 'reopenGoal', goal: state.goal });
    assert.deepEqual(goalViewKey(state, 'A').intent, {
      type: 'toggleAutopilot',
      goal: state.goal,
      autopilot: true,
    });
    assert.deepEqual(
      goalViewKey(state, { name: 'a', sequence: 'A', shift: true }).intent,
      { type: 'toggleAutopilot', goal: state.goal, autopilot: true },
    );
    assert.deepEqual(goalViewKey(state, 'n').intent, { type: 'newSession' });
    assert.deepEqual(goalViewKey(state, 'N').intent, { type: 'addNote', goal: state.goal });
    assert.deepEqual(
      goalViewKey(state, { name: 'n', sequence: 'N', shift: true }).intent,
      { type: 'addNote', goal: state.goal },
    );
    assert.deepEqual(goalViewKey(state, 'G').intent, {
      type: 'gateAction',
      goal: state.goal,
      gates: state.gates,
      gate: state.gates[0],
    });
    assert.deepEqual(
      goalViewKey(state, { name: 'g', sequence: 'G', shift: true }).intent,
      { type: 'gateAction', goal: state.goal, gates: state.gates, gate: state.gates[0] },
    );

    // Lowercase a (when no steps) / g should not trigger autopilot / gate
    assert.equal(goalViewKey(state, 'a').intent, null);
    assert.equal(goalViewKey(state, 'g').intent, null);
    assert.equal(goalViewKey(state, 'D').intent, null);
    assert.equal(goalViewKey(state, 'B').intent, null);
    assert.equal(goalViewKey(state, 'b').intent, null);
  });

  it('returns null intent for goal actions when no goal is present', () => {
    const state = { goal: null, sessions: [], cursor: 0 };
    assert.equal(goalViewKey(state, 's').intent, null);
    assert.equal(goalViewKey(state, 'c').intent, null);
    assert.equal(goalViewKey(state, 'r').intent, null);
    assert.equal(goalViewKey(state, 'A').intent, null);
    assert.equal(goalViewKey(state, 'N').intent, null);
    assert.equal(goalViewKey(state, 'G').intent, null);
    assert.deepEqual(goalViewKey(state, 'escape').intent, { type: 'back' });
  });

  it('navigates sessions and emits session actions without mutating state', () => {
    const s0 = { id: 's0', title: 'Zero' };
    const s1 = { id: 's1', title: 'One' };
    const state = { goal: BASE_GOAL, sessions: [s0, s1], cursor: 0 };

    const up = goalViewKey(state, 'up');
    assert.equal(up.intent, null);
    assert.equal(up.state.cursor, 1);
    assert.equal(state.cursor, 0);

    const down = goalViewKey(up.state, 'j');
    assert.equal(down.state.cursor, 0);

    assert.deepEqual(goalViewKey(state, 'v').intent, { type: 'viewTranscript', session: s0 });
    assert.deepEqual(goalViewKey(state, 'w').intent, {
      type: 'openWindow',
      session: s0,
      resume: false,
    });
    assert.deepEqual(goalViewKey(state, 'W').intent, {
      type: 'openWindow',
      session: s0,
      resume: true,
    });
    assert.deepEqual(goalViewKey(state, { name: 'return', sequence: '\r' }).intent, {
      type: 'chat',
      session: s0,
    });
    assert.deepEqual(goalViewKey(state, 'R').intent, { type: 'resume', session: s0 });
  });

  it('reads shifted letters from real readline keypress objects (name lowercased, shift flag)', () => {
    const s0 = { id: 's0', title: 'Zero' };
    const state = { goal: BASE_GOAL, sessions: [s0], cursor: 0 };
    assert.equal(goalViewKey(state, { name: 'x', sequence: 'X', shift: true }).intent?.type, 'closeSession');
    assert.equal(goalViewKey(state, { name: 'x', sequence: 'X', shift: false }).intent?.type, 'closeSession', 'Caps Lock X');
    assert.equal(goalViewKey(state, { name: 'x', sequence: 'x', shift: false }).intent, null);
    assert.equal(goalViewKey(state, { name: 'r', sequence: 'R', shift: true }).intent?.type, 'resume');
    assert.equal(goalViewKey(state, { name: 'w', sequence: 'W', shift: true }).intent?.resume, true);
  });

  it('X closes the selected session; lowercase x does nothing', () => {
    const s0 = { id: 's0', title: 'Zero' };
    const s1 = { id: 's1', title: 'One' };
    const state = { goal: BASE_GOAL, sessions: [s0, s1], cursor: 1 };

    assert.deepEqual(goalViewKey(state, 'X').intent, { type: 'closeSession', session: s1 });
    assert.deepEqual(
      goalViewKey(state, { name: 'x', sequence: 'X', shift: true }).intent,
      { type: 'closeSession', session: s1 },
    );
    assert.equal(goalViewKey(state, 'x').intent, null);
    assert.equal(goalViewKey({ ...state, sessions: [] }, 'X').intent, null);
  });

  it('treats every form of bare Esc as back, and ignores other escape sequences', () => {
    const state = { goal: BASE_GOAL, sessions: [{ id: 's0' }], cursor: 0 };
    const back = { type: 'back' };
    assert.deepEqual(goalViewKey(state, '\x1b').intent, back);
    assert.deepEqual(goalViewKey(state, '\x1b\x1b').intent, back);
    assert.deepEqual(goalViewKey(state, { name: 'escape', sequence: '\x1b' }).intent, back);
    assert.deepEqual(goalViewKey(state, { name: 'escape', sequence: '\x1b\x1b', meta: true }).intent, back);
    assert.deepEqual(goalViewKey(state, { sequence: '\x1b' }).intent, back);

    // SS3 arrows navigate; unknown sequences and Alt+letter are no-ops.
    assert.equal(goalViewKey({ ...state, sessions: [{ id: 'a' }, { id: 'b' }] }, '\x1bOB').state.cursor, 1);
    assert.equal(goalViewKey(state, '\x1bc').intent, null);
    assert.equal(goalViewKey(state, '\x1b[1;5C').intent, null);
    assert.equal(goalViewKey(state, { name: 'c', sequence: '\x1bc', meta: true }).intent, null);
  });

  it('renders Steps (with wave tags) and Batches (summarizeBatch) sections', () => {
    const plain = stripAnsi(
      renderGoalView({
        goal: BASE_GOAL,
        steps: [
          { id: 10, text: '[Wave 1] Build goal view sections' },
          { id: 11, text: '[Wave 2] Wire cockpit handlers' },
        ],
        batches: [
          {
            id: 42,
            title: 'Goal #104 batch',
            status: 'running',
            tasks: [
              { id: 1, wave: 1, status: 'done' },
              { id: 2, wave: 1, status: 'running' },
              { id: 3, wave: 2, status: 'queued' },
            ],
          },
        ],
        stepCursor: 1,
      }),
    );

    assert.match(plain, /Steps \(2\) \(B batch draft\)/);
    assert.match(plain, /  \[W1\] #10 Build goal view sections/);
    assert.match(plain, /> \[W2\] #11 Wire cockpit handlers/);
    assert.match(plain, /Batches \(1\) \(b latest\)/);
    assert.match(plain, /• #42 \[running\] Goal #104 batch · 1\/3 \(33%\) · 1 running · W1:1\/2 W2:0\/1/);
    assert.match(plain, /a approve · D dismiss · B batch draft · b batch · Esc back/);
  });

  it('emits approveStep, dismissStep, openBatchDraft, openBatch, and selected gate', () => {
    const s1 = { id: 10, text: '[Wave 1] Step one' };
    const s2 = { id: 11, text: 'Step two' };
    const b1 = { id: 42, status: 'running', tasks: [] };
    const g1 = { id: 1, text: 'Commit files' };
    const g2 = { id: 2, text: '[Gate] Push relie-core: 1 commit(s) ahead of origin/main.' };

    const state = {
      goal: BASE_GOAL,
      sessions: [],
      steps: [s1, s2],
      stepCursor: 1,
      batches: [b1],
      gates: [g1, g2],
      gateCursor: 1,
      cursor: 0,
    };

    assert.deepEqual(goalViewKey(state, 'a').intent, { type: 'approveStep', goal: BASE_GOAL, step: s2 });
    assert.deepEqual(goalViewKey(state, 'D').intent, { type: 'dismissStep', goal: BASE_GOAL, step: s2 });
    assert.deepEqual(goalViewKey(state, 'B').intent, { type: 'openBatchDraft', goal: BASE_GOAL, steps: [s1, s2] });
    assert.deepEqual(goalViewKey(state, 'b').intent, { type: 'openBatch', goal: BASE_GOAL, batch: b1 });
    assert.deepEqual(goalViewKey(state, 'G').intent, {
      type: 'gateAction',
      goal: BASE_GOAL,
      gates: [g1, g2],
      gate: g2,
    });

    // B only offers draft when shouldOfferBatchRun is true (2+ steps or wave-tagged)
    assert.equal(goalViewKey({ ...state, steps: [{ id: 12, text: 'Single plain step' }] }, 'B').intent, null);
    assert.deepEqual(
      goalViewKey({ ...state, steps: [{ id: 12, text: '[Wave 1] Single wave step' }] }, 'B').intent,
      { type: 'openBatchDraft', goal: BASE_GOAL, steps: [{ id: 12, text: '[Wave 1] Single wave step' }] },
    );

    assert.equal(isPushGate(g2), true);
    assert.equal(isPushGate(g1), false);
  });
});

describe('isEscapeKey / KEYPRESS_OPTS', () => {
  it('recognises bare Esc only', () => {
    assert.equal(isEscapeKey('\x1b', {}), true);
    assert.equal(isEscapeKey('\x1b\x1b', undefined), true);
    assert.equal(isEscapeKey(undefined, { name: 'escape', meta: true }), true);
    assert.equal(isEscapeKey(undefined, { sequence: '\x1b' }), true);
    assert.equal(isEscapeKey('\x1b[A', { name: 'up', sequence: '\x1b[A' }), false);
    assert.equal(isEscapeKey('\x1bOA', {}), false);
    assert.equal(isEscapeKey('x', { name: 'x', sequence: 'x' }), false);
    assert.equal(isEscapeKey(undefined, undefined), false);
  });

  it('uses a short escape timeout', () => {
    assert.equal(KEYPRESS_OPTS.escapeCodeTimeout, 50);
  });
});

describe('goal view / session filter', () => {
  const sessions = [
    { id: 's1', title: 'Fix header width', engine: 'claude', status: 'idle' },
    { id: 's2', title: 'Batch plan review', engine: 'codex', status: 'running' },
    { id: 's3', title: 'Header colours', engine: 'codex', status: 'closed' },
  ];
  const base = { goal: BASE_GOAL, sessions, cursor: 0 };
  const type = (state, text) => [...text].reduce((st, ch) => goalViewKey(st, ch).state, state);

  it('/ starts typing; text narrows the list live and resets the cursor', () => {
    let st = goalViewKey({ ...base, cursor: 2 }, '/').state;
    assert.equal(st.filterTyping, true);
    st = type(st, 'header');
    assert.equal(st.filter, 'header');
    assert.equal(st.cursor, 0);
    const plain = stripAnsi(renderGoalView(st));
    assert.match(plain, /\/header/);
    assert.match(plain, /2 of 3/);
    assert.match(plain, /Fix header width/);
    assert.match(plain, /Header colours/);
    assert.doesNotMatch(plain, /Batch plan review/);
  });

  it('typing keys that are shortcuts (n, X, s) edits the filter instead of acting', () => {
    const st = goalViewKey({ ...base, filterTyping: true, filter: '' }, 'n');
    assert.equal(st.intent, null);
    assert.equal(st.state.filter, 'n');
    assert.equal(goalViewKey({ ...base, filterTyping: true, filter: 'a' }, { name: 'space', sequence: ' ' }).state.filter, 'a ');
  });

  it('all words must match (title, engine, status)', () => {
    const st = { ...base, filter: 'codex header' };
    const plain = stripAnsi(renderGoalView(st));
    assert.match(plain, /Header colours/);
    assert.doesNotMatch(plain, /Fix header width/);
    assert.match(plain, /filter: codex header \(1 of 3\)/);
  });

  it('Enter keeps the filter; cursor and actions act on the filtered list', () => {
    let st = type(goalViewKey(base, '/').state, 'codex');
    st = goalViewKey(st, { name: 'return', sequence: '\r' }).state;
    assert.equal(st.filterTyping, false);
    assert.equal(st.filter, 'codex');
    st = goalViewKey(st, 'j').state;
    assert.equal(st.cursor, 1);
    const { intent } = goalViewKey(st, { name: 'return', sequence: '\r' });
    assert.equal(intent.type, 'chat');
    assert.equal(intent.session.id, 's3');
  });

  it('↓ while typing keeps the filter and moves', () => {
    const st = goalViewKey({ ...base, filterTyping: true, filter: 'codex' }, { name: 'down', sequence: '\x1b[B' }).state;
    assert.equal(st.filterTyping, false);
    assert.equal(st.filter, 'codex');
    assert.equal(st.cursor, 1);
  });

  it('backspace and Ctrl+U edit; Esc while typing clears and stops', () => {
    let st = { ...base, filterTyping: true, filter: 'abc' };
    st = goalViewKey(st, { name: 'backspace', sequence: '\x7f' }).state;
    assert.equal(st.filter, 'ab');
    st = goalViewKey(st, { name: 'u', ctrl: true, sequence: '\x15' }).state;
    assert.equal(st.filter, '');
    st = goalViewKey({ ...st, filter: 'x' }, { name: 'escape', sequence: '\x1b' }).state;
    assert.equal(st.filter, '');
    assert.equal(st.filterTyping, false);
  });

  it('Esc with an active filter clears it and keeps the selection; a second Esc goes back', () => {
    const filtered = { ...base, filter: 'codex', cursor: 1 }; // s3
    const res = goalViewKey(filtered, { name: 'escape', sequence: '\x1b' });
    assert.equal(res.intent, null);
    assert.equal(res.state.filter, '');
    assert.equal(res.state.cursor, 2);
    assert.equal(goalViewKey(res.state, { name: 'escape', sequence: '\x1b' }).intent.type, 'back');
  });

  it('shows a hint when nothing matches, and lists / in the footer', () => {
    const plain = stripAnsi(renderGoalView({ ...base, filter: 'zzz' }));
    assert.match(plain, /no sessions match "zzz"/);
    assert.match(stripAnsi(renderGoalView(base)), /\/ filter/);
  });
});

describe('renderGoalView notes', () => {
  const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
  const goal = { id: 7, title: 'Ship it', status: 'working' };
  const now = Date.parse('2026-12-02T12:00:00Z');

  it('shows the goal notes below the sessions, newest first, with their age', () => {
    const out = strip(renderGoalView({
      goal,
      sessions: [{ id: 's1', title: 'one', status: 'idle', engine: 'claude' }],
      notes: [
        { id: 2, at: '2026-12-02T11:55:00Z', text: 'hello hello' },
        { id: 1, at: '2026-12-02T09:00:00Z', text: 'merged batch #50 into main' },
      ],
      notesTotal: 2,
      now,
    }));
    assert.match(out, /Notes \(2\)/);
    assert.ok(out.indexOf('Notes (2)') > out.indexOf('Related sessions'));
    assert.match(out, /•\s+5m\s+hello hello/);
    assert.match(out, /•\s+3h\s+merged batch #50 into main/);
    assert.ok(out.indexOf('hello hello') < out.indexOf('merged batch'));
  });

  it('wraps long notes to the width instead of cutting them to one line', () => {
    const text = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
    const out = strip(renderGoalView({ goal, notes: [{ id: 1, at: '', text }], notesTotal: 1, width: 60 }));
    const lines = out.split('\n');
    const start = lines.findIndex((l) => l.includes('word0'));
    assert.ok(start >= 0);
    assert.ok(lines[start + 1].includes('word') && !lines[start + 1].includes('•'));
    for (const l of lines.slice(start, start + 4)) assert.ok(l.length <= 59, l);
    assert.match(out, /word29/);
  });

  it('says how many older notes are hidden, and omits the section when there are none', () => {
    const out = strip(renderGoalView({ goal, notes: [{ id: 9, at: '', text: 'x' }], notesTotal: 4 }));
    assert.match(out, /Notes \(4\)/);
    assert.match(out, /… 3 older/);
    assert.doesNotMatch(strip(renderGoalView({ goal })), /Notes \(/);
  });

  it('renders rules, loop info, and paused loop banner, and emits resumeGoal/setRules/manageLoop intents', () => {
    const pausedGoal = { ...goal, autopilot: true, rules: 'Plan before coding' };
    const loop = { templateId: 1, currentStep: 1, state: { paused: true, pauseReason: 'Waiting for plan review' } };
    const loopTemplate = { id: 1, name: 'tdd', steps: ['plan', 'implement', 'verify'] };
    const out = strip(renderGoalView({ goal: pausedGoal, loop, loopTemplate }));
    assert.match(out, /Rules: Plan before coding/);
    assert.match(out, /Loop: tdd \(step 2\/3\)/);
    assert.match(out, /Paused: Waiting for plan review \(press p to resume\)/);

    assert.deepEqual(
      goalViewKey({ goal: pausedGoal, loop, sessions: [] }, { name: 'p', sequence: 'p' }).intent,
      { type: 'resumeGoal', goal: pausedGoal },
    );
    assert.deepEqual(
      goalViewKey({ goal: pausedGoal, loop, sessions: [] }, { name: 'u', sequence: 'u' }).intent,
      { type: 'setRules', goal: pausedGoal },
    );
    assert.deepEqual(
      goalViewKey({ goal: pausedGoal, loop, sessions: [] }, { name: 'L', sequence: 'L', shift: true }).intent,
      { type: 'manageLoop', goal: pausedGoal, loop },
    );
  });
});
