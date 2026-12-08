import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { h } from '../web/public/lib/h.mjs';
import { describeApproval, renderApprovalCard, resetApprovalCards } from '../web/public/components/approval-card.mjs';

/** Just enough DOM for `h()`. */
class MockNode {
  constructor(nodeType, tagName = null) {
    Object.assign(this, { nodeType, tagName, childNodes: [], attributes: {}, listeners: {}, className: '', style: {} });
    this.classList = {
      toggle: (cls, on) => {
        const set = new Set(this.className.split(' ').filter(Boolean));
        if (on) set.add(cls);
        else set.delete(cls);
        this.className = [...set].join(' ');
      },
    };
  }
  appendChild(child) {
    this.childNodes.push(child);
    return child;
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
}

const findAll = (node, pred) => [...(pred(node) ? [node] : []), ...node.childNodes.flatMap((c) => findAll(c, pred))];
const byClass = (root, cls) => findAll(root, (n) => String(n.className).split(' ').includes(cls));
const text = (node) => (node.nodeType === 3 ? node.textContent : node.childNodes.map(text).join(''));
const buttons = (root) => findAll(root, (n) => n.tagName === 'BUTTON');

const LONG_COMMAND = ['cd repo && git status', 'npm test -- --grep loop', 'node scripts/a.mjs', 'echo done', 'git log -5'].join('\n');

describe('web/public/components/approval-card', () => {
  let previousDocument;
  before(() => {
    previousDocument = globalThis.document;
    globalThis.document = {
      createElement: (tag) => new MockNode(1, tag.toUpperCase()),
      createTextNode: (value) => Object.assign(new MockNode(3), { textContent: String(value) }),
    };
  });
  after(() => {
    globalThis.document = previousDocument;
  });
  beforeEach(() => resetApprovalCards());

  it('describes tools in plain words and keeps the agent description apart from the command', () => {
    const bash = describeApproval({ tool: 'Bash', input: { command: LONG_COMMAND, description: 'Run the loop tests' }, summary: LONG_COMMAND });
    assert.equal(bash.kind, 'command');
    assert.equal(bash.label, 'Run command');
    assert.equal(bash.description, 'Run the loop tests');
    assert.equal(bash.detail, LONG_COMMAND);
    assert.equal(bash.lines, 5);
    assert.equal(bash.clamped, true);

    assert.deepEqual(
      ['Edit', 'Read', 'WebFetch', 'mcp__github__create_issue', 'SomethingElse'].map((tool) => describeApproval({ tool }).label),
      ['Edit file', 'Read file', 'Fetch URL', 'github · create issue', 'SomethingElse'],
    );
    const short = describeApproval({ tool: 'Edit', input: { file_path: 'src/a.mjs' }, summary: 'src/a.mjs' });
    assert.equal(short.detail, 'src/a.mjs');
    assert.equal(short.description, '', 'a summary that repeats the detail is not shown twice');
    assert.equal(short.clamped, false);
  });

  it('renders a clamped command with a Show all toggle that survives re-renders', () => {
    const approval = { id: 'ap-1', tool: 'Bash', input: { command: LONG_COMMAND, description: 'Run the loop tests' } };
    const card = renderApprovalCard(h, approval, { sessionLabel: 'Fix loop' });
    assert.ok(card.className.includes('is-clampable'));
    assert.ok(!card.className.includes('is-expanded'));
    assert.equal(text(byClass(card, 'approval-card-label')[0]), '⚠ Run command');
    assert.equal(text(byClass(card, 'approval-card-desc')[0]), 'Run the loop tests');
    assert.equal(text(byClass(card, 'approval-card-code')[0]), LONG_COMMAND);

    const toggle = byClass(card, 'approval-card-toggle')[0];
    assert.equal(text(toggle), 'Show all (5 lines)');
    toggle.listeners.click({ currentTarget: toggle });
    assert.ok(card.className.includes('is-expanded'));
    assert.equal(toggle.textContent, 'Show less');

    // A poll re-render keeps it open.
    assert.ok(renderApprovalCard(h, approval).className.includes('is-expanded'));
  });

  it('answers through onAnswer and sends questions to the chat', () => {
    const answers = [];
    const opened = [];
    const approval = { id: 'ap-2', tool: 'Bash', input: { command: 'ls' } };
    const card = renderApprovalCard(h, approval, { onAnswer: (a, allow, always) => answers.push([a.id, allow, always]) });
    assert.equal(byClass(card, 'approval-card-toggle').length, 0);
    for (const b of buttons(card)) b.listeners.click();
    assert.deepEqual(answers, [['ap-2', true, false], ['ap-2', true, true], ['ap-2', false, false]]);

    const question = {
      id: 'ap-3',
      tool: 'AskUserQuestion',
      input: { questions: [{ question: 'Which DB?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] },
    };
    const qCard = renderApprovalCard(h, question, { onOpen: (a) => opened.push(a.id), sessionLabel: 'Plan' });
    assert.match(text(qCard), /Which DB\?/);
    assert.deepEqual(byClass(qCard, 'chip').map(text), ['SQLite', 'Postgres']);
    assert.deepEqual(buttons(qCard).map(text), ['Plan', 'Answer in chat', 'Deny']);
    buttons(qCard)[1].listeners.click();
    assert.deepEqual(opened, ['ap-3']);
  });
});
