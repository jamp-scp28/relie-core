import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { brainItemSimilarity, redistill, rescanSessionCorrections, resolveDistillScope, runAutoDistill } from '../src/app/brain.mjs';
import { buildDistillPrompt, parseDistillResponse } from '../src/domain/brain/hooks.mjs';
import { detectCorrectionSignal } from '../src/domain/brain/nlp.mjs';
import { addBrainCase, addBrainItem, approveBrainItem, ensureBrainSchema, getBrainItem, listBrainCases } from '../src/infra/db/brain.mjs';

function openMemDb() {
  const db = new DatabaseSync(':memory:');
  ensureBrainSchema(db);
  return db;
}

// Real pushbacks from a session where the old detector caught only half of them.
const LONG_PUSHBACK =
  'BAD! space repetition but following which methods? writing reading but which methods how, e.g. do we create ' +
  'something for e.g. 10 lectures 4 of them we highlight important keys then ask questions u see where im going? ' +
  'basically ok learning u can learn memorize but that is stupid most of the time u are just memorizing. ' +
  'BUT WE ARE not going to get anywhere if you continue just exploring the basics and superficial stuff, ' +
  'PLEASE TRY INFERING how i think so you can think ahead and be proactive!';

describe('brain/capture: thinking-style pushback', () => {
  it('flags dismissive, depth, anticipate-intent, preference and "ok but" steers', () => {
    const mustFlag = [
      LONG_PUSHBACK,
      'I think is kind of stupid to create an static document with 0 interaction, keep everything inside one document',
      'ok but with the ai we need an api key and not everyone will use it, i dont want to deal with saving credentials, think ahead',
      'this is just textbook stuff, go deeper',
    ];
    for (const prompt of mustFlag) {
      const s = detectCorrectionSignal({ prompt, prevReplyTail: 'Done.' });
      assert.equal(s.isCorrection, true, `expected correction (score=${s.score}, ${s.reasons}) for: ${prompt.slice(0, 60)}`);
    }
  });

  it('does not flag plain requests, lone "ok but" additions, or acronym-heavy prompts', () => {
    const mustNot = [
      'ok but also add the docs',
      'please evaluate the MET folder and the PDF files, evaluate only',
      'check the API and the CLI JSON output',
      'can you research the most effective approaches for each category',
    ];
    for (const prompt of mustNot) {
      const s = detectCorrectionSignal({ prompt, prevReplyTail: 'Done.' });
      assert.equal(s.isCorrection, false, `unexpected correction (score=${s.score}, ${s.reasons}) for: ${prompt}`);
    }
  });
});

describe('brain/distill prompt: extract thinking, not topics', () => {
  it('shows the FULL pushback, the prior ask, and groups cases per session with the goal title', () => {
    const cases = [
      { id: 6, sessionId: 's1', goalId: 168, project: 'eng', category: 'steering', reasons: ['dismissive_judgment'],
        promptNExcerpt: 'research the most effective approaches', replyNExcerpt: 'Key findings: spaced repetition…', correctionText: LONG_PUSHBACK },
      { id: 9, sessionId: 's2', correctionText: 'nah, verify first' },
      { id: 5, sessionId: 's1', goalId: 168, correctionText: 'lets do it right: research first' },
    ];
    const prompt = buildDistillPrompt(cases, [], { goalTitles: { 168: 'Learning Platform' } });
    assert.match(prompt, /think ahead and be proactive/, 'the end of a long pushback must reach the model');
    assert.match(prompt, /User had asked: "research the most effective approaches"/);
    assert.match(prompt, /## Session s1 · goal #168 "Learning Platform"/);
    assert.ok(prompt.indexOf('Case #5') < prompt.indexOf('Case #6'), 'cases in a session are in order');
    assert.match(prompt, /domain-free/);
    assert.match(prompt, /"scope":"global\|goal\|project"/);
    assert.doesNotMatch(prompt, /For suggestion_redirect cases/);
  });

  it('renders suggestion_redirect cases with options, recommended choice, and what the user did instead asking for domain-free rules', () => {
    const cases = [
      {
        id: 21,
        sessionId: 's-redir',
        goalId: 173,
        category: 'suggestion_redirect',
        signalSource: 'suggestion_redirect',
        reasons: ['alternative_proposal'],
        question: 'Which way should we go?',
        options: ['Prototype helper now', 'Benchmark existing tool', 'Both'],
        recommended: 'Prototype helper now',
        promptNExcerpt: 'compare latency against Skydive',
        correctionText: 'What about reusing the existing tool with a cheaper API instead?',
      },
      {
        id: 22,
        sessionId: 's-redir',
        goalId: 173,
        signalSource: 'suggestion_redirect',
        reasons: ['new_direction'],
        replyNExcerpt: JSON.stringify({
          question: 'Next step?',
          options: ['Decompile binary', 'Design wrapper'],
          recommended: 'Design wrapper',
        }),
        correctionText: 'Let us measure runtime latency before designing anything.',
      },
    ];
    const prompt = buildDistillPrompt(cases, [], { goalTitles: { 173: 'Suggestion outcomes' } });
    assert.match(prompt, /For suggestion_redirect cases/);
    assert.match(prompt, /domain-free rules/);
    assert.match(prompt, /### Case #21 \[suggestion_redirect, signals: alternative_proposal\]/);
    assert.match(prompt, /Question offered: "Which way should we go\?"/);
    assert.match(prompt, /Options offered: "Prototype helper now" \| "Benchmark existing tool" \| "Both"/);
    assert.match(prompt, /Recommended option: "Prototype helper now"/);
    assert.match(prompt, /What the user did instead: "What about reusing the existing tool with a cheaper API instead\?"/);

    assert.match(prompt, /### Case #22 \[suggestion_redirect, signals: new_direction\]/);
    assert.match(prompt, /Question offered: "Next step\?"/);
    assert.match(prompt, /Options offered: "Decompile binary" \| "Design wrapper"/);
    assert.match(prompt, /Recommended option: "Design wrapper"/);
    assert.match(prompt, /What the user did instead: "Let us measure runtime latency before designing anything\."/);
    assert.doesNotMatch(prompt, /Agent reply \(tail\): "\{"question"/);
  });

  it('parses scope, goalId, supersedes and rootCause', () => {
    const [c] = parseDistillResponse(
      '[{"title":"Infer the real goal","scope":"goal","goalId":168,"supersedes":[12,"x"],"rootCause":"literal answer","caseIds":[6]}]',
    );
    assert.equal(c.scope, 'goal');
    assert.equal(c.goalId, 168);
    assert.deepEqual(c.supersedes, [12]);
    assert.equal(c.rootCause, 'literal answer');
  });

  it('resolves scope from supporting cases and never leaks goal decisions globally', () => {
    const cases = [{ goalId: 168, project: 'eng' }];
    assert.deepEqual(resolveDistillScope({ scope: 'goal', goalId: 999 }, cases), { goalId: 168, project: null, unresolved: false });
    assert.deepEqual(resolveDistillScope({ scope: 'global', project: 'eng' }, cases), { goalId: null, project: null, unresolved: false });
    assert.equal(resolveDistillScope({ scope: 'goal' }, []).unresolved, true);
  });
});

describe('brain/distill apply', () => {
  it('saves global principles + goal decisions, caps always, and retires superseded topic-bound rules', async () => {
    const db = openMemDb();
    try {
      const topicBound = addBrainItem(db, { title: 'Name study methods', kind: 'rule', status: 'approved', body: 'For exam prep…' });
      const c = addBrainCase(db, { sessionId: 's1', goalId: 168, project: 'eng', correctionText: LONG_PUSHBACK });
      const res = await runAutoDistill(db, {
        autoApprove: true,
        runModel: async (prompt) => {
          assert.match(prompt, /be proactive/);
          return JSON.stringify([
            { title: 'Go past labels to mechanics', scope: 'global', caseIds: [c.id], supersedes: [topicBound.id], triggers: { always: true } },
            { title: 'Infer the underlying goal and propose the next step', scope: 'global', caseIds: [c.id], triggers: { always: true } },
            { title: 'Third always rule', scope: 'global', caseIds: [c.id], triggers: { always: true } },
            { title: 'Optimise for transfer, not recall', scope: 'goal', goalId: 168, caseIds: [c.id], triggers: { always: true } },
          ]);
        },
      });
      const [a, b, third, goalRule] = res.created;
      assert.equal(a.goalId, null);
      assert.equal(a.triggers.always, true);
      assert.equal(b.triggers.always, true);
      assert.equal(third.triggers.always, false, 'at most 2 always-on principles per run');
      assert.equal(goalRule.goalId, 168);
      assert.equal(goalRule.triggers.always, false, 'goal entries are scoped, not always-on');
      assert.equal(getBrainItem(db, topicBound.id).status, 'retired');
      assert.equal(res.retired.length, 1);
    } finally {
      db.close();
    }
  });

  it('keeps unresolved goal entries as inbox drafts and does not retire without approval', async () => {
    const db = openMemDb();
    try {
      const old = addBrainItem(db, { title: 'Old', kind: 'rule', status: 'approved' });
      const c = addBrainCase(db, { correctionText: 'nah you are being shallow' });
      const res = await runAutoDistill(db, {
        autoApprove: true,
        runModel: async () => JSON.stringify([{ title: 'Goal thing', scope: 'goal', caseIds: [c.id], supersedes: [old.id] }]),
      });
      assert.equal(res.created[0].status, 'inbox');
      assert.equal(getBrainItem(db, old.id).status, 'approved');
    } finally {
      db.close();
    }
  });
});

describe('brain/rescan', () => {
  it('backfills missed pushbacks once, with the prior ask and reply', () => {
    const db = openMemDb();
    try {
      const turns = [
        { id: 1, role: 'user', text: 'evaluate the folder' },
        { id: 2, role: 'assistant', text: 'Here is the evaluation.' },
        { id: 3, role: 'user', text: 'I think is kind of stupid to create a static document, keep everything inside one document' },
        { id: 4, role: 'assistant', text: 'Added section 5.' },
        { id: 5, role: 'user', text: 'great, continue' },
      ];
      const first = rescanSessionCorrections(db, { sessionId: 's1', turns, goalId: 7 });
      assert.equal(first.logged.length, 1);
      assert.equal(first.logged[0].turnN1Id, 3);
      assert.equal(first.logged[0].goalId, 7);
      assert.equal(first.logged[0].promptNExcerpt, 'evaluate the folder');
      const again = rescanSessionCorrections(db, { sessionId: 's1', turns, goalId: 7 });
      assert.equal(again.logged.length, 0);
      assert.equal(listBrainCases(db, { status: 'all' }).length, 1);
    } finally {
      db.close();
    }
  });
});

describe('brain/redistill: re-run safely without duplicates', () => {
  function seedSessionDb() {
    const db = openMemDb();
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, goal_id INTEGER, project TEXT, created_at TEXT);
             CREATE TABLE turns (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, text TEXT);`);
    db.prepare("INSERT INTO sessions VALUES ('s1', 42, 'eng', '2026-01-01')").run();
    db.prepare("INSERT INTO sessions VALUES ('s2', 99, 'eng', '2026-01-01')").run();
    const t = db.prepare('INSERT INTO turns (session_id, role, text) VALUES (?1, ?2, ?3)');
    t.run('s1', 'user', 'research the approaches');
    t.run('s1', 'assistant', 'Here are the basics.');
    t.run('s1', 'user', LONG_PUSHBACK);
    t.run('s1', 'assistant', 'Rewrote it.');
    t.run('s1', 'user', 'I think is kind of stupid to create a static document, keep everything inside one document');
    t.run('s2', 'assistant', 'Done.');
    t.run('s2', 'user', 'nah you are being shallow, verify first');
    return db;
  }

  it('rescans the goal, reopens its distilled cases, flags prior items, and stays scoped to the goal', async () => {
    const db = seedSessionDb();
    try {
      // An earlier, shallow distill of the first pushback.
      const old = addBrainItem(db, { title: 'Name study methods', kind: 'rule', status: 'approved', body: 'For exam prep name methods.' });
      const early = addBrainCase(db, { sessionId: 's1', goalId: 42, correctionText: LONG_PUSHBACK });
      db.prepare("UPDATE brain_cases SET status='distilled', promoted_item_id=?1 WHERE id=?2").run(old.id, early.id);
      // A case from another goal must not be touched.
      const other = addBrainCase(db, { sessionId: 's2', goalId: 99, correctionText: 'nah you are being shallow, verify first' });

      let seenPrompt = '';
      const res = await redistill(db, {
        goalId: 42,
        runModel: async (prompt) => {
          seenPrompt = prompt;
          return JSON.stringify([{ title: 'Go past labels to mechanics', scope: 'global', caseIds: [early.id], supersedes: [old.id] }]);
        },
      });
      assert.equal(res.newCases.length, 1, 'only the missed pushback is new; the long one already had a case');
      assert.equal(res.reopenedCases, 1);
      assert.deepEqual(res.priorItemIds, [old.id]);
      assert.match(seenPrompt, new RegExp(`\[B#${old.id}\].*LEARNED EARLIER`));
      assert.match(seenPrompt, /RE-distillation/);
      assert.doesNotMatch(seenPrompt, new RegExp(`Case #${other.id}\b`), 'other goals stay out of a goal redistill');
      assert.equal(listBrainCases(db, { status: 'inbox' }).length, 1, 'only the other goal case remains in the inbox');

      // Approving the draft retires what it supersedes.
      approveBrainItem(db, res.created[0].id);
      assert.equal(getBrainItem(db, old.id).status, 'retired');

      // Running it again logs nothing new.
      const again = await redistill(db, { goalId: 42, runModel: async () => '[]' });
      assert.equal(again.newCases.length, 0);
    } finally {
      db.close();
    }
  });

  it('merges a near-duplicate rule into the existing one instead of adding a copy', async () => {
    const db = openMemDb();
    try {
      const existing = addBrainItem(db, {
        title: 'Infer the real goal and think one step ahead',
        kind: 'rule',
        status: 'approved',
        body: 'Infer what the user is after and anticipate the next problem.',
      });
      const c = addBrainCase(db, { correctionText: 'think ahead, be proactive' });
      const res = await runAutoDistill(db, {
        autoApprove: true,
        runModel: async () =>
          JSON.stringify([{ title: 'Think one step ahead and infer the real goal', body: 'Infer the user goal and anticipate the next problem.', caseIds: [c.id] }]),
      });
      assert.equal(res.created.length, 0);
      assert.equal(res.updated.length, 1);
      assert.equal(res.updated[0].id, existing.id);
      assert.ok(brainItemSimilarity({ title: 'Grow one living document' }, existing) < 0.6);
    } finally {
      db.close();
    }
  });
});
