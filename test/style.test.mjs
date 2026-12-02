import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clipVisible, fitRow, highlightRow, HIGHLIGHT, visLen } from '../src/app/views/style.mjs';
import { buildSessionList, matchesFilter, promptPreview, renderSessionList, sessionLabel } from '../src/app/views/sessions.mjs';
import { renderGoalsView } from '../src/app/views/goals.mjs';

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

describe('row styling', () => {
  it('clips styled text by visible width and closes open colours', () => {
    const s = `\x1b[35m#117\x1b[0m a very long session title that keeps going`;
    const out = clipVisible(s, 12);
    assert.equal(visLen(out), 12);
    assert.equal(stripAnsi(out), '#117 a very…');
    assert.ok(out.endsWith('\x1b[0m'));
    assert.equal(clipVisible('short', 12), 'short');
    assert.equal(fitRow('abc', null), 'abc');
  });

  it('highlights with a background bar instead of reverse video, across inner resets', () => {
    const row = `  > \x1b[35m#117\x1b[0m title \x1b[2m[claude]\x1b[0m`;
    const out = highlightRow(row, 40);
    assert.doesNotMatch(out, /\x1b\[7m/);
    assert.doesNotMatch(out, /\x1b\[2m/); // dim parts would fade into the bar
    assert.ok(out.startsWith(HIGHLIGHT));
    // Every reset inside the row re-applies the bar, so the whole row stays highlighted.
    const parts = out.split('\x1b[0m');
    for (const p of parts.slice(1, -1)) assert.ok(p.startsWith(HIGHLIGHT));
    assert.equal(visLen(out), 39);
  });
});

describe('list rows fit the terminal width', () => {
  const long = 'relie-core ui/ux improvements, hey see this [image: downloads/attachments/pasted.png], hmm as u can see that is super difficult to read and analyze';
  const tree = [
    {
      category: 'Engineering',
      projects: [
        {
          name: 'relie-core',
          sessions: [
            { id: 'a', title: long, engine: 'claude', status: 'idle', goalId: 117 },
            { id: 'b', title: long, engine: 'agy', status: 'idle', goalId: 117 },
          ],
        },
      ],
    },
  ];

  for (const groupByGoal of [false, true]) {
    it(`sessions tab (groupByGoal=${groupByGoal}) never wraps`, () => {
      const list = buildSessionList(tree, { groupByGoal, goals: new Map([[117, long]]) });
      const lines = renderSessionList(list, { cursor: 0, width: 80, badgeForSession: () => '' });
      for (const l of lines) assert.ok(visLen(l) <= 79, `too wide: ${stripAnsi(l)}`);
      assert.ok(lines.some((l) => l.includes(HIGHLIGHT)));
      assert.ok(!lines.some((l) => l.includes('\x1b[7m')));
    });
  }

  it('goals tab never wraps', () => {
    const goals = [{ id: 117, title: long, status: 'working', project: 'relie-core', liveSessions: 1 }];
    const out = renderGoalsView({ goals, cursor: 0, width: 60 });
    for (const l of out.split('\n')) assert.ok(visLen(l) <= 59, `too wide: ${stripAnsi(l)}`);
    assert.match(out, /\x1b\[48;5;237m/);
  });
});

describe('session labels', () => {
  it('prefers a short title, then the first message, then the title', () => {
    assert.equal(promptPreview('  goal:  fix  it\n[image: C:/a b/c.png] now '), 'fix it [image] now');
    assert.equal(sessionLabel({ shortTitle: 'Short', firstPrompt: 'first', title: 'T' }), 'Short');
    assert.equal(sessionLabel({ firstPrompt: 'hey merge it', title: 'Goal title' }), 'hey merge it');
    assert.equal(sessionLabel({ firstPrompt: null, title: 'Goal title' }), 'Goal title');
    assert.equal(sessionLabel({ id: 'sess-1' }), 'sess-1');
  });

  it('shows the first message in the sessions tab and finds it with the filter', () => {
    const s = { id: 'a', title: 'Goal title', firstPrompt: 'hey merge the wave work', engine: 'claude', status: 'idle', goalId: 7 };
    const list = buildSessionList([{ category: 'C', projects: [{ name: 'P', sessions: [s] }] }]);
    assert.match(stripAnsi(renderSessionList(list, { cursor: 0 }).join('\n')), /hey merge the wave work/);
    assert.ok(matchesFilter('wave work', 'C', 'P', s));
  });
});
