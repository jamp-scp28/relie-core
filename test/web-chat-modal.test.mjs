import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { openModal } from '../web/public/components/modal.mjs';
import { openChatModal, openSpawnModal } from '../web/public/components/chat-modal.mjs';

function createMockDocument() {
  const doc = {
    activeElement: null,
    listeners: {},
    body: null,
    addEventListener(type, fn) {
      this.listeners[type] = this.listeners[type] ?? [];
      this.listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!this.listeners[type]) return;
      this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
    },
    dispatchKey(props, target = null) {
      const evt = {
        preventDefault() { evt.prevented = true; },
        stopPropagation() { evt.stopped = true; },
        target: target ?? this.activeElement ?? this.body,
        ...props,
      };
      for (const fn of [...(this.listeners.keydown ?? [])]) fn(evt);
      return evt;
    },
    createElement: (tag) => new MockNode(1, tag.toUpperCase()),
    createTextNode: (text) => {
      const n = new MockNode(3);
      n.textContent = String(text);
      return n;
    },
    createDocumentFragment: () => new MockNode(11),
  };

  class MockNode {
    constructor(nodeType, tagName = null) {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.parentNode = null;
      this.childNodes = [];
      this.attributes = {};
      this.style = {};
      this.dataset = {};
      this.listeners = {};
      this.className = '';
      this.innerHTML = '';
      this.value = '';
      this.disabled = false;
      this.hidden = false;
      this.autofocus = false;
    }
    appendChild(child) {
      if (child.nodeType === 11) {
        for (const c of [...child.childNodes]) {
          c.parentNode = this;
          this.childNodes.push(c);
        }
      } else {
        child.parentNode = this;
        this.childNodes.push(child);
      }
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      this.parentNode?.removeChild(this);
    }
    replaceChildren(...nodes) {
      for (const old of this.childNodes) old.parentNode = null;
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === 'disabled') this.disabled = true;
      if (k === 'hidden') this.hidden = true;
      if (k === 'autofocus') this.autofocus = true;
    }
    getAttribute(k) {
      return k in this.attributes ? this.attributes[k] : null;
    }
    removeAttribute(k) {
      delete this.attributes[k];
      if (k === 'disabled') this.disabled = false;
      if (k === 'hidden') this.hidden = false;
    }
    addEventListener(type, fn) {
      this.listeners[type] = this.listeners[type] ?? [];
      this.listeners[type].push(fn);
    }
    removeEventListener(type, fn) {
      if (!this.listeners[type]) return;
      this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
    }
    focus() {
      doc.activeElement = this;
    }
    contains(target) {
      if (this === target) return true;
      return this.childNodes.some((c) => c.contains?.(target));
    }
    click(evt = {}) {
      const e = {
        preventDefault() { e.prevented = true; },
        stopPropagation() { e.stopped = true; },
        target: this,
        ...evt,
      };
      for (const fn of [...(this.listeners.click ?? [])]) fn(e);
      return e;
    }
    keydown(props) {
      const e = {
        preventDefault() { e.prevented = true; },
        stopPropagation() { e.stopped = true; },
        target: this,
        ...props,
      };
      for (const fn of [...(this.listeners.keydown ?? [])]) fn(e);
      return e;
    }
  }

  doc.body = new MockNode(1, 'BODY');
  return doc;
}

function withMockDocument(fn) {
  const prev = globalThis.document;
  const doc = createMockDocument();
  globalThis.document = doc;
  try {
    return fn(doc);
  } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
}

function findAll(root, pred, out = []) {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const child of root.childNodes ?? []) findAll(child, pred, out);
  return out;
}

function textOf(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent ?? '';
  if (node.innerHTML) return node.innerHTML;
  return (node.childNodes ?? []).map(textOf).join('');
}

const hasClass = (node, cls) => String(node?.className ?? '').split(/\s+/).includes(cls);

describe('web/public/components/modal.mjs', () => {
  it('renders category, title, subtitle, close button, body, and actions, and closes on close button or backdrop', () => {
    withMockDocument((doc) => {
      let closes = 0;
      let actionClicks = 0;
      const opener = doc.createElement('button');
      opener.focus();

      const modal = openModal({
        category: 'SESSION',
        title: 'Synthesize Alpha',
        subtitle: 'running • claude-sonnet',
        body: 'Hello body',
        actions: [{ label: 'Apply', variant: 'primary', onClick: () => { actionClicks++; } }],
        onClose: () => { closes++; },
      });

      try {
        assert.equal(doc.body.childNodes.length, 1);
        assert.equal(textOf(findAll(modal.dialog, (n) => hasClass(n, 'modal-category'))[0]), 'SESSION');
        assert.equal(textOf(findAll(modal.dialog, (n) => hasClass(n, 'modal-title'))[0]), 'Synthesize Alpha');
        assert.equal(textOf(findAll(modal.dialog, (n) => hasClass(n, 'modal-subtitle'))[0]), 'running • claude-sonnet');
        assert.equal(textOf(modal.bodyEl), 'Hello body');

        const actionBtn = findAll(modal.actionsEl, (n) => n.tagName === 'BUTTON')[0];
        actionBtn.click();
        assert.equal(actionClicks, 1);

        // Clicking inside the dialog must NOT close the modal.
        modal.dialog.click({ target: modal.dialog });
        assert.equal(modal.isClosed(), false);

        // Clicking the backdrop closes and restores focus.
        modal.backdrop.click({ target: modal.backdrop });
        assert.equal(modal.isClosed(), true);
        assert.equal(closes, 1);
        assert.equal(doc.body.childNodes.length, 0);
        assert.equal(doc.activeElement, opener);

        // Second close is a no-op.
        modal.close();
        assert.equal(closes, 1);
      } finally {
        modal.close();
      }
    });
  });

  it('closes on Escape and traps Tab / Shift+Tab focus within the dialog', () => {
    withMockDocument((doc) => {
      const btnA = doc.createElement('button');
      const btnB = doc.createElement('button');
      let closes = 0;
      const modal = openModal({
        title: 'Focus Test',
        body: [btnA],
        actions: [btnB],
        onClose: () => { closes++; },
      });

      try {
        // Initial focus lands on the first focusable element (the close button).
        assert.equal(doc.activeElement, modal.closeButton);

        // Shift+Tab from first element wraps to last focusable element (btnB).
        const shiftTab = doc.dispatchKey({ key: 'Tab', shiftKey: true });
        assert.equal(shiftTab.prevented, true);
        assert.equal(doc.activeElement, btnB);

        // Tab from last element wraps back to first focusable element (closeButton).
        const forwardTab = doc.dispatchKey({ key: 'Tab', shiftKey: false });
        assert.equal(forwardTab.prevented, true);
        assert.equal(doc.activeElement, modal.closeButton);

        // Escape closes the modal.
        const esc = doc.dispatchKey({ key: 'Escape' });
        assert.equal(esc.prevented, true);
        assert.equal(modal.isClosed(), true);
        assert.equal(closes, 1);
      } finally {
        modal.close();
      }
    });
  });
});

describe('web/public/components/chat-modal.mjs — openChatModal', () => {
  it('polls /api/sessions/:id, renders markdown transcript bubbles, approvals, Ctrl+Enter send, and Stop', async () => {
    await withMockDocument(async (doc) => {
      let pollCount = 0;
      const fetchCalls = [];
      const sent = [];
      const stopped = [];
      const answered = [];

      const fetchJson = async (url) => {
        fetchCalls.push(url);
        if (url === '/api/sessions/sess%2F1') {
          pollCount++;
          return {
            session: {
              id: 'sess/1',
              title: 'Research Runner',
              engine: 'claude',
              model: 'sonnet-4',
              project: 'relie',
              status: stopped.length ? 'idle' : 'running',
            },
            turns: [
              { id: 1, role: 'user', text: 'Check **security**', createdAt: '2026-12-08T10:15:00Z' },
              { id: 2, role: 'assistant', text: '# Done\n\nSaw `<script>bad</script>` & `ok`', createdAt: '2026-12-08T10:16:00Z' },
            ],
            activity: stopped.length ? null : { activeStep: 'Running tests', logs: ['ok 1'] },
            approvals: answered.length === 0
              ? [{ id: 'app-1', sessionId: 'sess/1', tool: 'Bash', summary: 'npm test' }]
              : [],
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      let modal;
      try {
        modal = openChatModal({
          sessionId: 'sess/1',
          fetchJson,
          pollMs: 25,
          onSend: async (text) => { sent.push(text); },
          onStop: async (sid) => { stopped.push(sid); },
          onAnswer: async (a, allow, always) => { answered.push([a.id, allow, always]); },
        });

        await modal.ready;

        // Header reflects fetched session
        assert.equal(textOf(findAll(modal.dialog, (n) => hasClass(n, 'modal-category'))[0]), 'CLAUDE');
        assert.equal(textOf(findAll(modal.dialog, (n) => hasClass(n, 'modal-title'))[0]), 'Research Runner');
        assert.ok(textOf(findAll(modal.dialog, (n) => hasClass(n, 'modal-subtitle'))[0]).includes('running'));

        // User vs AI bubbles rendered with markdown.mjs (and escaped HTML)
        const userBubbles = findAll(modal.dialog, (n) => hasClass(n, 'chat-bubble--user'));
        const agentBubbles = findAll(modal.dialog, (n) => hasClass(n, 'chat-bubble--agent'));
        assert.equal(userBubbles.length, 1);
        assert.equal(agentBubbles.length, 1);
        assert.ok(textOf(userBubbles[0]).includes('<strong>security</strong>'));
        assert.ok(textOf(agentBubbles[0]).includes('<h1>Done</h1>'));
        assert.ok(!textOf(agentBubbles[0]).includes('<script>'));

        // Approval card rendered and actionable
        const approvalBtns = findAll(modal.elements.approvals, (n) => n.tagName === 'BUTTON');
        assert.deepEqual(approvalBtns.map((b) => textOf(b)), ['Allow', 'Allow for session', 'Deny']);
        approvalBtns[1].click();
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(answered, [['app-1', true, true]]);

        // Stop button present while running
        assert.ok(findAll(modal.dialog, (n) => hasClass(n, 'chat-modal-stop')).length === 1);
        modal.elements.stopBtn.click();
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(stopped, ['sess/1']);

        // Ctrl+Enter sends message, clears input, and keeps the same textarea instance attached
        const inputEl = modal.elements.input;
        inputEl.value = 'Follow up prompt';
        const enterOnly = inputEl.keydown({ key: 'Enter', ctrlKey: false });
        assert.notEqual(enterOnly.prevented, true);
        assert.deepEqual(sent, []);

        const ctrlEnter = inputEl.keydown({ key: 'Enter', ctrlKey: true });
        assert.equal(ctrlEnter.prevented, true);
        await new Promise((r) => setTimeout(r, 15));
        assert.deepEqual(sent, ['Follow up prompt']);
        assert.equal(inputEl.value, '');
        assert.equal(modal.dialog.contains(inputEl), true);

        // Wait for at least one interval poll to fire
        const beforePoll = pollCount;
        await new Promise((r) => setTimeout(r, 60));
        assert.ok(pollCount > beforePoll, `expected pollCount (${pollCount}) > ${beforePoll}`);

        // Closing stops further polling
        modal.close();
        const atClose = pollCount;
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(pollCount, atClose);
      } finally {
        modal?.close();
      }
    });
  });

  it('fetches /api/approvals when /api/sessions/:id omits approvals and uses fetchJson defaults for send/stop/answer', async () => {
    await withMockDocument(async () => {
      const requests = [];
      const fetchJson = async (url, init = {}) => {
        requests.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
        if (url === '/api/sessions/s2') {
          return { session: { id: 's2', title: 'S2', status: 'running' }, turns: [] };
        }
        if (url === '/api/approvals') {
          return [
            { id: 'a1', session: 's2', tool: 'Write', summary: 'edit file' },
            { id: 'a2', session: 'other', tool: 'Bash', summary: 'ignore' },
          ];
        }
        return { ok: true };
      };

      let modal;
      try {
        modal = openChatModal({ sessionId: 's2', fetchJson, pollMs: 0 });
        await modal.ready;

        const cards = findAll(modal.elements.approvals, (n) => hasClass(n, 'chat-modal-approval'));
        assert.equal(cards.length, 1);
        assert.ok(textOf(cards[0]).includes('edit file'));

        modal.elements.input.value = 'hi';
        await modal.send();
        await modal.stop();
        await modal.answer({ id: 'a1' }, true, false);

        assert.ok(requests.some((r) => r.url === '/api/sessions/s2/messages' && r.body.prompt === 'hi'));
        assert.ok(requests.some((r) => r.url === '/api/sessions/s2/stop' && r.method === 'POST'));
        assert.ok(requests.some((r) => r.url === '/api/approvals/a1' && r.body.allow === true));
      } finally {
        modal?.close();
      }
    });
  });
});

describe('web/public/components/chat-modal.mjs — openSpawnModal', () => {
  it('populates parent options, validates empty prompt, and invokes onSpawn({parentId, prompt, parent})', async () => {
    await withMockDocument(async () => {
      const spawned = [];
      let modal;
      try {
        modal = openSpawnModal({
          parents: [
            { id: 'node-1', title: 'Orchestrator' },
            { id: 'node-2', title: 'Researcher' },
          ],
          onSpawn: async (payload) => { spawned.push(payload); },
        });

        const options = findAll(modal.elements.select, (n) => n.tagName === 'OPTION');
        assert.equal(options.length, 2);
        assert.equal(textOf(options[0]), 'Orchestrator');
        assert.equal(textOf(options[1]), 'Researcher');

        // Empty prompt shows validation error and stays open
        await modal.submit();
        assert.equal(spawned.length, 0);
        assert.equal(modal.isClosed(), false);
        assert.ok(textOf(modal.elements.error).length > 0);

        // Select second parent and enter question, then submit via Enter
        modal.elements.select.value = 'node-2';
        modal.elements.input.value = 'Compare unit economics';
        modal.elements.input.keydown({ key: 'Enter' });
        await new Promise((r) => setTimeout(r, 10));

        assert.equal(spawned.length, 1);
        assert.deepEqual(spawned[0], {
          parentId: 'node-2',
          prompt: 'Compare unit economics',
          parent: { id: 'node-2', title: 'Researcher' },
        });
        assert.equal(modal.isClosed(), true);
      } finally {
        modal?.close();
      }
    });
  });

  it('cancels cleanly without calling onSpawn and keeps modal open if onSpawn rejects', async () => {
    await withMockDocument(async () => {
      let called = 0;
      const m1 = openSpawnModal({
        parents: ['p1'],
        onSpawn: () => { called++; },
      });
      try {
        m1.elements.cancelBtn.click();
        assert.equal(m1.isClosed(), true);
        assert.equal(called, 0);
      } finally {
        m1.close();
      }

      const m2 = openSpawnModal({
        parents: ['p1'],
        onSpawn: async () => { throw new Error('spawn failed'); },
      });
      try {
        m2.elements.input.value = 'Why?';
        await m2.submit();
        assert.equal(m2.isClosed(), false);
        assert.equal(textOf(m2.elements.error), 'spawn failed');
      } finally {
        m2.close();
      }
    });
  });
});

describe('web/public/modal.css & index.html', () => {
  it('defines modal, chat bubble, and spawn modal styles and links modal.css in index.html', () => {
    const css = readFileSync(join(process.cwd(), 'web/public/modal.css'), 'utf8');
    const html = readFileSync(join(process.cwd(), 'web/public/index.html'), 'utf8');

    assert.ok(html.includes('./modal.css'));
    assert.ok(css.includes('.modal-backdrop'));
    assert.ok(css.includes('.modal-dialog'));
    assert.ok(css.includes('.chat-bubble--user'));
    assert.ok(css.includes('.chat-bubble--agent'));
    assert.ok(css.includes('.spawn-modal-select'));
  });
});
