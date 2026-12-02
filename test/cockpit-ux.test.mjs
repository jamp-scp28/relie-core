import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createFixture } from './fixtures/schema.mjs';
import { createSession, addTurn } from '../src/infra/db/sessions.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { createApi, modelSettingKey } from '../src/infra/api.mjs';
import { buildSources, currentToken, decodeExtendedKey, emptyInput, fuzzyScore, inputKey, renderSuggestions, suggestions } from '../src/app/input.mjs';
import { composeKey, goalTitle, newComposer, renderComposer, toggleGoal } from '../src/app/compose.mjs';
import { buildSessionList, jumpProject, matchesFilter, renderSessionList } from '../src/app/views/sessions.mjs';
import { windowCommand, openInNewWindow } from '../src/app/windows.mjs';
import { renderChat, runChat } from '../src/app/chat.mjs';
import { cockpitTree, HELP, render, runCockpit } from '../src/app/cockpit.mjs';

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
const k = (name, extra = {}) => ({ name, ...extra });
const tick = () => new Promise((r) => setTimeout(r, 15));

const SOURCES = buildSources({
  skills: [
    { name: 'batch-plan', description: 'Breaks work into waves. More text.' },
    { name: 'brief', description: 'Reads state.' },
    { name: 'secret', description: 'x', userOnly: true },
  ],
  links: [{ name: 'relie', path: 'C:/repos/relie' }, { name: 'relie-core', path: 'C:/repos/relie-core' }],
  plugins: [{ name: 'unad', mention: '@unad', enabled: true }, { name: 'nomention', mention: null }],
  projects: ['Engineering'],
});

describe('prompt input: / and @ completion', () => {
  it('finds the trailing trigger token only at a word start', () => {
    assert.deepEqual(currentToken('fix @rel'), { trigger: '@', query: 'rel', start: 4 });
    assert.deepEqual(currentToken('/br'), { trigger: '/', query: 'br', start: 0 });
    assert.equal(currentToken('see C:/Users'), null);
    assert.equal(currentToken('email a@b'), null);
    assert.equal(currentToken('done @relie '), null);
  });

  it('ranks prefix matches first and skips user-only skills', () => {
    assert.ok(fuzzyScore('br', 'brief') > fuzzyScore('br', 'batch-plan'));
    assert.equal(fuzzyScore('zz', 'brief'), -1);
    const { items } = suggestions(emptyInput('/'), SOURCES);
    assert.deepEqual(items.map((i) => i.name).sort(), ['batch-plan', 'brief']);
    const at = suggestions(emptyInput('use @rel'), SOURCES).items.map((i) => i.name);
    assert.deepEqual(at, ['relie', 'relie-core']);
    assert.ok(suggestions(emptyInput('@un'), SOURCES).items.some((i) => i.name === 'unad'));
  });

  it('picks with arrows, inserts with Tab, closes with Esc', () => {
    let st = emptyInput('ask @rel');
    st = inputKey(st, undefined, k('down'), SOURCES).state;
    st = inputKey(st, undefined, k('tab'), SOURCES).state;
    assert.equal(st.text, 'ask @relie-core ');

    let st2 = emptyInput('/b');
    const esc = inputKey(st2, undefined, k('escape'), SOURCES);
    assert.equal(esc.cancel, undefined);
    assert.equal(suggestions(esc.state, SOURCES).items.length, 0);
    // Enter with the popup closed submits
    const sub = inputKey(esc.state, undefined, k('return'), SOURCES);
    assert.equal(sub.submit, '/b');
    assert.match(stripAnsi(renderSuggestions(emptyInput('/ba'), SOURCES).join('\n')), /> \/batch-plan {2}Breaks work into waves\./);
  });

  it('edits text: typing, backspace, Ctrl+W, Ctrl+U', () => {
    let st = emptyInput();
    for (const ch of 'hi there') st = inputKey(st, ch, k(ch === ' ' ? 'space' : ch), {}).state;
    assert.equal(st.text, 'hi there');
    st = inputKey(st, undefined, k('backspace'), {}).state;
    assert.equal(st.text, 'hi ther');
    st = inputKey(st, undefined, k('w', { ctrl: true }), {}).state;
    assert.equal(st.text, 'hi');
    st = inputKey(st, undefined, k('u', { ctrl: true }), {}).state;
    assert.equal(st.text, '');
  });
});

describe('new-session composer', () => {
  const models = { claude: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }], agy: [{ id: 'g', label: 'Gemini' }] };

  it('toggles goal:, cycles engine/model/project and launches a spec', () => {
    assert.equal(toggleGoal('ship it'), 'goal: ship it');
    assert.equal(toggleGoal('goal: ship it'), 'ship it');
    assert.equal(goalTitle('Goal:  ship it'), 'ship it');
    assert.equal(goalTitle('ship it'), null);

    let c = newComposer({ projects: ['Zeta', 'Engineering', 'Alpha'], preferProject: 'Engineering', models, text: 'fix the list' });
    assert.deepEqual(c.projects, ['', 'Engineering', 'Alpha', 'Zeta']);
    c = composeKey(c, undefined, k('o', { ctrl: true })).state; // opus
    c = composeKey(c, undefined, k('p', { ctrl: true })).state; // Engineering
    c = composeKey(c, undefined, k('g', { ctrl: true })).state;
    const out = composeKey(c, undefined, k('return'));
    assert.deepEqual(out.launch, { prompt: 'goal: fix the list', engine: 'claude', model: 'opus', project: 'Engineering' });
    assert.match(stripAnsi(renderComposer(c)), /Goal {5}fix the list/);

    // engine switch resets the model to the default; Shift+Ctrl+P goes back to auto
    c = composeKey(c, undefined, k('e', { ctrl: true })).state;
    assert.equal(c.engine, 'agy');
    assert.equal(c.modelIdx, 0);
    c = composeKey(c, undefined, k('p', { ctrl: true, shift: true })).state;
    assert.equal(composeKey(c, undefined, k('return')).launch.project, null);
  });

  it('refuses an empty prompt or an empty goal', () => {
    const empty = composeKey(newComposer(), undefined, k('return'));
    assert.equal(empty.launch, undefined);
    assert.match(empty.state.error, /Type what/);
    const noGoal = composeKey(newComposer({ text: 'goal:  ' }), undefined, k('return'));
    assert.equal(noGoal.launch, undefined);
    assert.match(noGoal.state.error, /goal/);
  });

  it('pre-selects engine, model, and project when defaults are supplied', () => {
    const c = newComposer({
      engine: 'agy',
      model: 'flash',
      projects: ['Alpha', 'Engineering'],
      project: 'Engineering',
      models: { claude: [{ id: 'opus', label: 'Opus' }], agy: [{ id: 'flash', label: 'Flash' }] },
      text: 'hello',
    });
    assert.equal(c.engine, 'agy');
    assert.equal(c.modelIdx, 1);
    assert.equal(c.projectIdx, 1);
    assert.equal(c.goalId, null);
    assert.deepEqual(composeKey(c, undefined, k('return')).launch, {
      prompt: 'hello',
      engine: 'agy',
      model: 'flash',
      project: 'Engineering',
    });
  });
});

describe('sessions list', () => {
  const s = (id, title, extra = {}) => ({ id, title, engine: 'claude', status: 'idle', ...extra });
  const tree = [
    {
      category: 'Engineering',
      projects: [
        { name: 'Relie', sessions: [s('a', 'Fix drawer', { goalId: 102 }), s('b', 'Cockpit list', { status: 'running' })] },
        { name: 'Empty', sessions: [] },
        { name: 'RedHuellas', sessions: [s('c', 'Landing page')] },
      ],
    },
    { category: 'Study', projects: [{ name: 'UNAD', sessions: [s('d', 'Quiz')] }] },
  ];

  it('hides empty projects, collapses projects into one selectable row, and filters', () => {
    const plain = buildSessionList(tree);
    assert.equal(plain.hiddenEmpty, 1);
    assert.deepEqual(plain.items.map((i) => i.session.id), ['a', 'b', 'c', 'd']);

    const collapsed = buildSessionList(tree, { collapsed: new Set([plain.items[0].key]) });
    assert.deepEqual(collapsed.items.map((i) => i.type), ['project', 'session', 'session']);
    const text = stripAnsi(renderSessionList(collapsed, { cursor: 0 }).join('\n'));
    assert.match(text, /▸ Relie \(2\) 1 running/);

    const filtered = buildSessionList(tree, { filter: 'eng #102' });
    assert.deepEqual(filtered.items.map((i) => i.session.id), ['a']);
    assert.ok(matchesFilter('study quiz', 'Study', 'UNAD', s('d', 'Quiz')));
    assert.match(stripAnsi(renderSessionList(filtered, { cursor: 0 }).join('\n')), /> ○ Fix drawer #102 \[claude\]/);
  });

  it('scrolls a window around the cursor with more markers', () => {
    const many = [{ category: 'C', projects: [{ name: 'P', sessions: Array.from({ length: 40 }, (_, i) => s(`s${i}`, `Item ${i}`)) }] }];
    const list = buildSessionList(many);
    const lines = renderSessionList(list, { cursor: 30, height: 10 }).map(stripAnsi);
    assert.equal(lines.length, 10);
    assert.match(lines[0], /↑ \d+ more/);
    assert.match(lines[9], /↓ \d+ more/);
    assert.ok(lines.some((l) => l.includes('> ○ Item 30')));
  });

  it('jumps between projects with [ and ]', () => {
    const { items } = buildSessionList(tree);
    assert.equal(jumpProject(items, 0, 1), 2); // Relie -> RedHuellas
    assert.equal(jumpProject(items, 3, 1), 0); // wraps
    assert.equal(jumpProject(items, 1, -1), 0); // start of current project
    assert.equal(jumpProject(items, 2, -1), 0); // previous project
  });

  it('lists sessions with no project under General', () => {
    const db = createFixture();
    createSession(db, { id: 'loose', title: 'Loose chat', engine: 'claude', project: null });
    const t = cockpitTree(db);
    const general = t.find((c) => c.category === 'General');
    assert.equal(general.projects[0].sessions[0].id, 'loose');
  });

  it('renders spinner frame and dim activity line cut to width for running sessions', () => {
    const tree = [
      {
        category: 'Eng',
        projects: [
          {
            name: 'Relie',
            sessions: [
              { id: 's1', title: 'Active', engine: 'claude', status: 'running' },
              { id: 's2', title: 'Idle', engine: 'codex', status: 'idle' },
            ],
          },
        ],
      },
    ];
    const list = buildSessionList(tree, { groupByGoal: false });
    const lines = renderSessionList(list, {
      cursor: 0,
      frame: 2,
      width: 28,
      activity: {
        s1: { activeStep: 'Editing views', files: 4 },
        s2: { activeStep: 'Ignored', files: 1 },
      },
    });
    const plain = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
    assert.match(plain[2], /> ⠹ Active/);
    assert.equal(plain[3], '    ↳ Editing views · +4 fi…');
    assert.equal(Array.from(plain[3]).length, 28);
    assert.match(plain[4], /  ○ Idle/);
    assert.equal(plain.length, 5);
  });
});

describe('windows and chat', () => {
  it('opens Windows Terminal or returns null on win32 when wt is unavailable', () => {
    const wt = windowCommand({ title: 'a;b&c', cmd: 'node', args: ['x.mjs', 'chat', 's1'], cwd: 'C:/ws' }, { platform: 'win32', wt: true });
    assert.equal(wt.cmd, 'wt.exe');
    assert.deepEqual(wt.args, ['-w', 'new', 'new-tab', '--title', 'a b c', '-d', 'C:/ws', '--', 'node', 'x.mjs', 'chat', 's1']);
    const cmd = windowCommand({ title: 'T', cmd: 'C:/Program Files/node.exe', args: ['chat'] }, { platform: 'win32', wt: false });
    assert.equal(cmd, null);
  });

  it('keeps resume flags away from wt and strips nested Claude env on spawn', () => {
    const calls = [];
    const spawn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return null; };
    const env = { PATH: 'C:/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' };
    openInNewWindow(
      { title: 'S', cmd: 'claude', args: ['--resume', 'x', '--add-dir', 'C:/r'], cwd: 'C:/ws' },
      { spawn, platform: 'win32', wt: true, env },
    );
    assert.equal(calls[0].cmd, 'wt.exe');
    const sep = calls[0].args.indexOf('--');
    assert.ok(sep > 0 && calls[0].args[sep + 1] === 'claude', 'command follows the -- separator');
    assert.deepEqual(calls[0].opts.env, { PATH: 'C:/bin' });
    assert.equal(calls[0].opts.cwd, 'C:/ws');
  });

  it('renders the chat with the newest turns at the bottom and the input line', () => {
    const turns = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `msg ${i}` }));
    const frame = stripAnsi(
      renderChat({ session: { id: 's', title: 'T', engine: 'claude', status: 'running', project: 'Relie', goalId: 7 }, turns, input: emptyInput('hello'), height: 20, width: 60 }),
    );
    assert.match(frame, /T \[claude\] Relie · goal #7 ● running/);
    assert.match(frame, /msg 29/);
    assert.doesNotMatch(frame, /msg 0\n/);
    assert.match(frame, /› hello/);
  });
});

describe('api client', () => {
  it('sends the token header and maps createSession', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ session: { id: 'sess-9', project: 'Engineering' } }) };
    };
    const api = createApi({ access: { port: 7777, token: 't0k' }, fetchImpl });
    const out = await api.createSession({ prompt: 'goal: x', engine: 'claude', project: null });
    assert.deepEqual({ id: out.id, project: out.project }, { id: 'sess-9', project: 'Engineering' });
    assert.equal(calls[0].url, 'http://127.0.0.1:7777/api/sessions');
    assert.equal(calls[0].init.headers['x-relie-token'], 't0k');
    assert.deepEqual(JSON.parse(calls[0].init.body), { prompt: 'goal: x', engine: 'claude', project: null });
    assert.equal(modelSettingKey('agy'), 'agyModel');
  });

  it('reports a missing server and HTTP errors plainly', async () => {
    await assert.rejects(createApi({ workspace: 'C:/nowhere-xyz' }).models(), /Relie is not running/);
    const fetchImpl = async () => ({ ok: false, status: 400, statusText: 'Bad', text: async () => '{"error":"A goal needs a title"}' });
    await assert.rejects(createApi({ access: { port: 1, token: 't' }, fetchImpl }).createSession({ prompt: 'x' }), /A goal needs a title/);
  });
});

describe('runCockpit: composer and windows', () => {
  it('launches a session through the API with the picked model, then opens its chat window with w', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();
    createSession(db, { id: 's1', title: 'Existing', engine: 'claude', project: 'Relie', now: '2026-01-01T10:00:00Z' });
    addTurn(db, { session: 's1', role: 'user', text: 'hi' });

    const calls = [];
    const api = {
      available: () => true,
      models: async () => ({ claude: [{ id: 'opus', label: 'Opus' }], agy: [] }),
      skills: async () => [{ name: 'brief', description: 'b' }],
      links: async () => [],
      plugins: async () => [],
      patchSettings: async (p) => calls.push(['patch', p]),
      createSession: async (spec) => {
        calls.push(['create', spec]);
        createSession(db, { id: 's-new', title: 'New one', engine: 'claude', project: 'Relie', now: '2026-01-02T10:00:00Z' });
        return { id: 's-new', project: 'Relie' };
      },
    };
    const opened = [];
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (c) => (output += c.toString('utf8')));
    const done = runCockpit({ tab: 'sessions', db, stdin, stdout, api, openWindow: (s) => opened.push(s.id), refreshMs: 0 });
    await tick();

    stdin.write('n');
    await tick();
    assert.match(stripAnsi(output), /New session/);
    stdin.write('\x0f'); // Ctrl+O -> opus
    stdin.write('do it /br');
    await tick();
    assert.match(stripAnsi(output), /> \/brief/);
    stdin.write('\t'); // accept completion
    stdin.write('\r'); // launch
    await tick();
    await tick();
    assert.deepEqual(calls[0], ['patch', { claudeModel: 'opus' }]);
    assert.deepEqual(calls[1], ['create', { prompt: 'do it /brief', engine: 'claude', project: null }]);
    assert.match(stripAnsi(output), /Launched s-new in Relie/);
    assert.match(stripAnsi(output), /> ○ New one/);

    stdin.write('w');
    await tick();
    assert.deepEqual(opened, ['s-new']);

    // filter, then help, then quit
    stdin.write('/exist');
    await tick();
    assert.match(stripAnsi(output), /1 match\(es\)/);
    stdin.write('\r');
    stdin.write('?');
    await tick();
    assert.match(stripAnsi(output), /Shortcuts/);
    stdin.write('x');
    stdin.write('q');
    await done;
  });
});

describe('cockpit w / W never open in the cockpit window', () => {
  const setup = (openWindow, spawn) => {
    const db = createFixture();
    createSession(db, { id: 's-1', title: 'Raw one', engine: 'claude', project: 'Relie', now: '2026-01-02T10:00:00Z' });
    db.prepare("UPDATE sessions SET cli_id = 'cli-1' WHERE id = 's-1'").run();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (c) => (output += c.toString('utf8')));
    const done = runCockpit({ tab: 'sessions', db, stdin, stdout, openWindow, spawn, refreshMs: 0 });
    return { stdin, done, out: () => stripAnsi(output) };
  };

  it('W resumes the raw CLI in its own window, not a tab of the cockpit window', async () => {
    const specs = [];
    const { stdin, done, out } = setup((spec) => (specs.push(spec), { cmd: 'wt.exe', args: [] }));
    await tick();
    stdin.write('W');
    await tick();
    assert.equal(specs.length, 1);
    assert.equal(specs[0].cmd, 'claude');
    assert.notEqual(specs[0].tab, true, 'must not open as a tab in the cockpit window');
    assert.deepEqual(windowCommand(specs[0], { platform: 'win32', wt: true }).args.slice(0, 2), ['-w', 'new']);
    assert.match(out(), /in a new window/);
    stdin.write('q');
    await done;
  });

  it('W without a terminal does not run raw CLI inside cockpit, while w opens chat directly', async () => {
    const spawned = [];
    const chatted = [];
    const db = createFixture();
    createSession(db, { id: 's-1', title: 'Raw one', engine: 'claude', project: 'Relie', now: '2026-01-02T10:00:00Z' });
    db.prepare("UPDATE sessions SET cli_id = 'cli-1' WHERE id = 's-1'").run();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (c) => (output += c.toString('utf8')));
    const done = runCockpit({
      tab: 'sessions',
      db,
      stdin,
      stdout,
      openWindow: () => null,
      spawn: (...a) => (spawned.push(a), null),
      chat: async ({ id }) => chatted.push(id),
      refreshMs: 0,
    });
    const out = () => stripAnsi(output);
    await tick();
    stdin.write('W');
    await tick();
    assert.deepEqual(spawned, []);
    assert.match(out(), /No terminal to open a new window/);
    stdin.write('w');
    await tick();
    assert.deepEqual(chatted, ['s-1']);
    stdin.write('q');
    await done;
  });

  it('Shift shortcuts still work when the terminal reports keys as CSI-u (left on by a CLI)', async () => {
    const specs = [];
    const { stdin, done, out } = setup((spec) => (specs.push(spec), { cmd: 'wt.exe', args: [] }));
    await tick();
    stdin.write('\x1b[120;2u'); // Shift+X in the kitty keyboard protocol
    await tick();
    assert.match(out(), /Close session s-1 \(Raw one\)\? \[y\/N\]/);
    stdin.write('\x1b[110u'); // 'n' -> cancel
    await tick();
    stdin.write('\x1b[119;2u'); // Shift+W
    await tick();
    assert.equal(specs[0]?.cmd, 'claude');
    stdin.write('q');
    await done;
  });
});

describe('decodeExtendedKey', () => {
  it('maps CSI-u reports to plain keys and leaves everything else alone', () => {
    assert.deepEqual(decodeExtendedKey(undefined, { sequence: '\x1b[120;2u' })[0], 'X');
    assert.deepEqual(decodeExtendedKey(undefined, { sequence: '\x1b[120u' })[0], 'x');
    assert.equal(decodeExtendedKey(undefined, { sequence: '\x1b[13u' })[1].name, 'return');
    assert.equal(decodeExtendedKey(undefined, { sequence: '\x1b[27u' })[1].name, 'escape');
    const [str, key] = decodeExtendedKey(undefined, { sequence: '\x1b[99;5u' });
    assert.equal(str, undefined);
    assert.deepEqual([key.name, key.ctrl], ['c', true]);
    const arrow = { name: 'up', sequence: '\x1b[A' };
    assert.deepEqual(decodeExtendedKey(undefined, arrow), [undefined, arrow]);
    assert.deepEqual(decodeExtendedKey('X', { name: 'x', shift: true, sequence: 'X' })[0], 'X');
  });
});

describe('goal folding', () => {
  const s = (id, extra = {}) => ({ id, title: `T ${id}`, engine: 'agy', status: 'idle', goalId: 100, ...extra });
  const tree = [{ category: 'C', projects: [{ name: 'P', sessions: [s('n1'), s('n2'), s('old1', { status: 'running' }), s('old2'), s('old3'), s('x', { goalId: 7 })] }] }];

  it('keeps running and the newest 2 chats of a busy goal, folds the rest into one row', () => {
    const list = buildSessionList(tree, { goals: new Map([[100, 'evaluate signpath']]) });
    assert.deepEqual(list.items.map((i) => i.type === 'more' ? `more:${i.goalId}` : i.session.id), ['n1', 'n2', 'old1', 'more:100', 'x']);
    const text = stripAnsi(renderSessionList(list, { cursor: 3 }).join('\n'));
    assert.match(text, /> ⋯ 2 more in #100 evaluate signpath \(Enter shows them\)/);

    const goalKey = list.items[3].goalKey;
    const open = buildSessionList(tree, { expandedGoals: new Set([goalKey]) });
    assert.equal(open.items.filter((i) => i.type === 'session').length, 6);
    // a filter always shows every match
    assert.equal(buildSessionList(tree, { filter: 't' }).items.length, 6);
  });
});

describe('goal filtering, grouping, and goal detail view', () => {
  const s = (id, title, extra = {}) => ({ id, title, engine: 'claude', status: 'idle', ...extra });
  const tree = [
    {
      category: 'Engineering',
      projects: [
        {
          name: 'Relie',
          sessions: [
            s('g1', 'Fix drawer', { goalId: 102, status: 'running' }),
            s('l1', 'Loose chat', { goalId: null }),
            s('g2', 'Add tests', { goalId: 102 }),
          ],
        },
      ],
    },
  ];

  it('filters by goals vs no-goal and groups sessions by goal', () => {
    const goalsOnly = buildSessionList(tree, { goalFilter: 'goals' });
    assert.deepEqual(goalsOnly.items.map((i) => i.session.id), ['g1', 'g2']);

    const noGoalOnly = buildSessionList(tree, { goalFilter: 'no-goal' });
    assert.deepEqual(noGoalOnly.items.map((i) => i.session.id), ['l1']);

    const grouped = buildSessionList(tree, {
      groupByGoal: true,
      goals: new Map([[102, 'Fix drawer']]),
    });
    assert.deepEqual(
      grouped.items.map((i) => (i.type === 'goal' ? `goal:${i.goalId}` : i.session.id)),
      ['goal:102', 'g1', 'g2', 'l1'],
    );
    const rendered = stripAnsi(renderSessionList(grouped, { cursor: 0 }).join('\n'));
    assert.match(rendered, /> ◈ #102 Fix drawer \(2\) 1 running/);
    assert.match(rendered, /◇ No goal \(1\)/);
    assert.match(rendered, /○ Loose chat \[claude\] · no goal/);
  });

  it('calls POST /goals/{id}/start via api.startForGoal', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ session: { id: 'sess-g', project: 'Relie' } }) };
    };
    const api = createApi({ access: { port: 7777, token: 't0k' }, fetchImpl });
    const out = await api.startForGoal(102, { prompt: 'verify fix', engine: 'claude', model: 'opus' });
    assert.deepEqual({ id: out.id, project: out.project }, { id: 'sess-g', project: 'Relie' });
    assert.equal(calls[0].url, 'http://127.0.0.1:7777/api/goals/102/start');
    assert.deepEqual(JSON.parse(calls[0].init.body), { prompt: 'verify fix', engine: 'claude', model: 'opus' });
  });

  it('toggles f/b in cockpit, opens Goal Detail from Board or Sessions, and launches a session for the goal', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();
    const goalId = addGoal(db, { project: 'Relie', title: 'Ship cockpit goals', doneWhen: 'tests pass', now: '2026-01-01T10:00:00Z' });
    createSession(db, { id: 's-run', title: 'Running work', engine: 'claude', project: 'Relie', goalId, now: '2026-01-01T10:01:00Z' });
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = 's-run'").run();
    createSession(db, { id: 's-loose', title: 'Loose work', engine: 'claude', project: 'Relie', now: '2026-01-01T10:02:00Z' });

    const calls = [];
    const api = {
      available: () => true,
      models: async () => ({ claude: [], agy: [] }),
      skills: async () => [],
      links: async () => [],
      plugins: async () => [],
      patchSettings: async () => {},
      startForGoal: async (gId, spec) => {
        calls.push(['startForGoal', gId, spec]);
        createSession(db, { id: 's-new-goal', title: 'Follow-up', engine: spec.engine, project: 'Relie', goalId: gId, now: '2026-01-02T10:00:00Z' });
        return { id: 's-new-goal', project: 'Relie' };
      },
    };

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (c) => (output += c.toString('utf8')));
    const done = runCockpit({ tab: 'sessions', db, stdin, stdout, api, refreshMs: 0 });
    await tick();

    // Grouping by goal is on by default; filter to goals only with 'F'
    assert.match(stripAnsi(output), /\[by goal\]/);
    assert.match(stripAnsi(output), /b by-goal \(on\)/);
    stdin.write('F');
    await tick();
    assert.match(stripAnsi(output), /\[goals only · by goal\]/);
    assert.match(stripAnsi(output), /◈ #1 Ship cockpit goals/);

    // The cursor starts on the goal header; press Enter to open Goal Detail
    stdin.write('\r');
    await tick();
    const detailText = stripAnsi(output);
    assert.match(detailText, /Goal #1 \[open\]/);
    assert.match(detailText, /1 running · 1 session\(s\)/);
    assert.match(detailText, /⠋ Running work/);

    // Press 'n' inside Goal Detail to query a new session for this goal
    stdin.write('n');
    await tick();
    assert.match(stripAnsi(output), /Goal {5}#1 Ship cockpit goals/);
    stdin.write('check edge cases\r');
    await tick();
    await tick();
    assert.deepEqual(calls[0], ['startForGoal', goalId, { prompt: 'check edge cases', engine: 'claude', model: null }]);
    assert.match(stripAnsi(output), /Follow-up/);

    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' }); // Esc back from Goal Detail
    await tick();
    stdin.write('q');
    await done;
  });

  it('allows switching to agy and overriding a saved agy model back to Default (CLI)', async () => {
    const db = createFixture();
    const goalId = addGoal(db, { project: 'Relie', title: 'Agy goal' });
    createSession(db, { id: 's-agy-prev', title: 'Prev agy', engine: 'agy', project: 'Relie', goalId, now: '2026-01-01T10:00:00Z' });
    db.prepare('UPDATE sessions SET model = ?1 WHERE id = ?2').run('gemini-4-neon-high', 's-agy-prev');

    const calls = [];
    const api = {
      available: () => true,
      models: async () => ({
        claude: [{ id: 'sonnet', label: 'Sonnet' }],
        agy: [
          { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
          { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
        ],
      }),
      skills: async () => [],
      links: async () => [],
      plugins: async () => [],
      patchSettings: async (p) => calls.push(['patch', p]),
      startForGoal: async (gId, spec) => {
        calls.push(['startForGoal', gId, spec]);
        createSession(db, { id: 's-agy-new', title: 'New agy', engine: spec.engine, project: 'Relie', goalId: gId, now: '2026-01-02T10:00:00Z' });
        return { id: 's-agy-new', project: 'Relie' };
      },
    };
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const done = runCockpit({ tab: 'goals', db, stdin, stdout, api, refreshMs: 0 });
    await tick();

    stdin.write('\r'); // Open Goal Detail
    await tick();
    stdin.write('n'); // New session in goal (defaults to agy + gemini-4-neon-high)
    await tick();
    await tick();
    stdin.write('\x0f'); // Ctrl+O -> gemini-4-hydrogen-medium
    stdin.write('\x0f'); // Ctrl+O -> wraps to Default (CLI) ('')
    stdin.write('run with default\r');
    await tick();
    await tick();

    assert.deepEqual(calls[0], ['patch', { agyModel: '' }]);
    assert.deepEqual(calls[1], ['startForGoal', goalId, { prompt: 'run with default', engine: 'agy', model: null }]);

    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();
    stdin.write('q');
    await done;
  });
});

describe('inbox summary in render and . shortcut', () => {
  it('renders inboxSummary in yellow after the approvals badge and documents . in HELP', () => {
    const out = render({
      tab: 'goals',
      goals: [],
      approvals: [{ id: 'a1' }],
      inbox: [
        { kind: 'approval', key: 'approval:a1', id: 'a1', label: 'Allow bash' },
        { kind: 'goal', key: 'goal:7', id: 7, label: 'Ship it' },
      ],
    });
    const header = out.split('\n')[0];
    assert.ok(header.includes('\x1b[33m[A: Approvals (1)]\x1b[0m  \x1b[33m⚑ 1 approval · 1 goal\x1b[0m'));
    assert.ok(HELP.some(([key]) => key === '.'));
  });

  it('shows Nothing needs you when . is pressed with an empty inbox', async () => {
    const db = createFixture();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const frames = [];
    stdout.on('data', (d) => frames.push(stripAnsi(d.toString())));

    const done = runCockpit({ tab: 'goals', db, stdin, stdout, refreshMs: 0 });
    await tick();

    stdin.write('.');
    await tick();
    assert.ok(frames.join('').includes('Nothing needs you'));

    stdin.write('q');
    await done;
  });
});

describe('command palette (Ctrl+K), quick-approve (y), composer draft, and HELP', () => {
  it('documents Ctrl+K, y, A, B, and Ctrl+R in HELP', () => {
    const keys = HELP.map(([k]) => k);
    for (const expected of ['Ctrl+K', 'y', 'A', 'B', 'Ctrl+R']) {
      assert.ok(keys.includes(expected), `HELP should document ${expected}`);
    }
  });

  it('Ctrl+K palette jumps to goal, opens chat, switches tab, and triggers action', async () => {
    const db = createFixture();
    const goalId = addGoal(db, { project: 'Relie', title: 'Ship palette' });
    createSession(db, { id: 's-pal-1', title: 'Alpha chat', engine: 'claude', project: 'Relie', goalId });

    const openedChats = [];
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (d) => { output += d.toString(); });

    const done = runCockpit({
      tab: 'goals',
      db,
      stdin,
      stdout,
      refreshMs: 0,
      chat: async ({ id }) => {
        openedChats.push(id);
      },
    });
    await tick();

    // 1. Open palette with Ctrl+K and jump to goal
    stdin.write('\x0b'); // Ctrl+K
    await tick();
    assert.match(stripAnsi(output), /\[goal\].*Ship palette/);
    stdin.write('Ship palette\r');
    await tick();
    assert.match(stripAnsi(output), new RegExp(`Goal #${goalId} \\[open\\]`));

    // Esc back to Goals
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();

    // 2. Open palette and switch tab to Sessions
    output = '';
    stdin.write('\x0b');
    await tick();
    stdin.write('Switch to Sessions tab\r');
    await tick();
    assert.match(stripAnsi(output), /Sessions/);

    // 3. Open palette and open chat for session
    stdin.write('\x0b');
    await tick();
    stdin.write('Alpha chat\r');
    await tick();
    assert.deepEqual(openedChats, ['s-pal-1']);

    // 4. Open palette and trigger Help action, then close Help and quit
    output = '';
    stdin.write('\x0b');
    await tick();
    stdin.write('Help\r');
    await tick();
    assert.match(stripAnsi(output), /Shortcuts/);

    stdin.write(' '); // close Help
    await tick();
    stdin.write('q');
    await done;
  });

  it('Ctrl+K inside runChat opens palette and returns navigate target for cockpit', async () => {
    const db = createFixture();
    const goalId = addGoal(db, { project: 'Relie', title: 'Chat palette goal' });
    createSession(db, { id: 's-chat-1', title: 'First chat', engine: 'claude', project: 'Relie', goalId });

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (d) => { output += d.toString(); });

    const api = { available: () => false, listApprovals: async () => [] };
    const chatPromise = runChat({ db, id: 's-chat-1', api, stdin, stdout, refreshMs: 0 });
    await tick();

    stdin.write('\x0b'); // Ctrl+K
    await tick();
    assert.match(stripAnsi(output), /\[goal\].*Chat palette goal/);
    stdin.write('Chat palette goal\r');
    const result = await chatPromise;
    assert.equal(result?.navigate?.kind, 'goal');
    assert.equal(result?.navigate?.id, goalId);
  });

  it('renderChat clamps header and footer lines to terminal width so narrow screens never wrap and duplicate the prompt', () => {
    const frame = renderChat({
      session: { id: 's-narrow', title: 'Very long session title that would wrap in a narrow terminal', engine: 'claude', project: 'Engineering', goalId: 127, status: 'running' },
      turns: [{ role: 'user', text: 'ok commit and fix' }],
      width: 60,
      height: 18,
    });
    const lines = frame.split('\n');
    assert.equal(lines.length, 18);
    for (const line of lines) {
      assert.ok(stripAnsi(line).length <= 60, `line exceeded 60 cols: ${stripAnsi(line)}`);
    }
  });

  it('plain message while running redirects via stopSession + sendMessage, while /queue queues', async () => {
    const db = createFixture();
    createSession(db, { id: 's-redir', title: 'Running chat', engine: 'claude', project: 'Relie' });
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?1").run('s-redir');

    const events = [];
    const api = {
      available: () => true,
      listApprovals: async () => [],
      getQueue: async () => [],
      stopSession: async (id) => {
        events.push(['stop', id]);
      },
      sendMessage: async (id, prompt, opts) => {
        events.push(['send', id, prompt, opts ?? null]);
      },
    };

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const chatPromise = runChat({ db, id: 's-redir', api, stdin, stdout, refreshMs: 0 });
    await tick();

    stdin.write('Do this instead\r');
    await tick();
    await tick();
    assert.deepEqual(events.slice(0, 2), [
      ['stop', 's-redir'],
      ['send', 's-redir', 'Do this instead', null],
    ]);

    stdin.write('/queue Follow up later\r');
    await tick();
    await tick();
    assert.deepEqual(events[2], ['send', 's-redir', 'Follow up later', { queue: true }]);

    stdin.emit('keypress', '\x03', { name: 'c', ctrl: true, sequence: '\x03' });
    await chatPromise;
  });

  it('y quick-approves pending approval on highlighted goal and session via api.answerApproval', async () => {
    const db = createFixture();
    const goalId = addGoal(db, { project: 'Relie', title: 'Approve me' });
    createSession(db, { id: 's-apr-1', title: 'Session needing approval', engine: 'claude', project: 'Relie', goalId });

    let approvals = [
      { id: 'apr-goal', goalId, tool: 'bash', summary: 'Run tests' },
      { id: 'apr-sess', sessionId: 's-apr-1', tool: 'edit', summary: 'Edit file' },
    ];
    const answered = [];
    const api = {
      available: () => true,
      listApprovals: async () => approvals,
      answerApproval: async (id, body) => {
        answered.push([id, body]);
        approvals = approvals.filter((a) => a.id !== id);
      },
    };

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (d) => { output += d.toString(); });

    const done = runCockpit({ tab: 'goals', db, stdin, stdout, api, refreshMs: 0 });
    await tick();

    // On Goals tab, y approves highlighted goal's approval
    stdin.write('y');
    await tick();
    await tick();
    assert.deepEqual(answered[0], ['apr-goal', { allow: true }]);
    assert.match(stripAnsi(output), /Approved apr-goal/);

    // Switch to Sessions tab, move to session row, and y approves session's approval
    stdin.write('2');
    await tick();
    stdin.write('j'); // move from project/goal header to session
    await tick();
    stdin.write('j');
    await tick();
    stdin.write('y');
    await tick();
    await tick();
    assert.deepEqual(answered[1], ['apr-sess', { allow: true }]);
    assert.match(stripAnsi(output), /Approved apr-sess/);

    // Pressing y again with no remaining approval reports none pending
    stdin.write('y');
    await tick();
    assert.match(stripAnsi(output), /No pending approval for selected item/);

    stdin.write('q');
    await done;
  });

  it('saves and restores composer draft across Esc and n, and clears draft on launch', async () => {
    const db = createFixture();
    createSession(db, { id: 's-draft-seed', title: 'Seed', engine: 'claude', project: 'Relie' });

    const launched = [];
    const api = {
      available: () => true,
      models: async () => ({
        claude: [{ id: 'sonnet', label: 'Sonnet' }],
        agy: [{ id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' }],
      }),
      skills: async () => [],
      links: async () => [],
      plugins: async () => [],
      patchSettings: async () => {},
      createSession: async (spec) => {
        launched.push(spec);
        createSession(db, { id: 's-draft-new', title: spec.prompt, engine: spec.engine, project: spec.project ?? 'Relie' });
        return { id: 's-draft-new', project: spec.project ?? 'Relie' };
      },
    };

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (d) => { output += d.toString(); });

    const done = runCockpit({ tab: 'goals', db, stdin, stdout, api, refreshMs: 0 });
    await tick();

    // Open composer, type draft, switch engine to agy, and cancel with Esc
    stdin.write('n');
    await tick();
    await tick();
    stdin.write('\x05'); // Ctrl+E -> agy
    stdin.write('fix flaky test');
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();
    assert.match(stripAnsi(output), /Draft saved/);

    // Re-open composer with n -> draft text and engine are restored
    output = '';
    stdin.write('n');
    await tick();
    await tick();
    const restored = stripAnsi(output);
    assert.match(restored, /fix flaky test/);
    assert.match(restored, /Engine\s+agy/);

    // Launch the restored draft -> clears saved draft
    stdin.write('\r');
    await tick();
    await tick();
    assert.equal(launched.length, 1);
    assert.equal(launched[0].prompt, 'fix flaky test');
    assert.equal(launched[0].engine, 'agy');

    // Opening composer again starts with an empty prompt
    output = '';
    stdin.write('n');
    await tick();
    await tick();
    assert.doesNotMatch(stripAnsi(output), /fix flaky test/);

    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();
    stdin.write('q');
    await done;
  });
});
