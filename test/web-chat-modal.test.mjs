import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { openModal, openConfirmModal } from '../web/public/components/modal.mjs';
import { openChatModal } from '../web/public/components/chat-modal.mjs';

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
      this.checked = false;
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
      if (k === 'checked') this.checked = true;
      if (k === 'autofocus') this.autofocus = true;
    }
    getAttribute(k) {
      return k in this.attributes ? this.attributes[k] : null;
    }
    removeAttribute(k) {
      delete this.attributes[k];
      if (k === 'disabled') this.disabled = false;
      if (k === 'hidden') this.hidden = false;
      if (k === 'checked') this.checked = false;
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
    dispatchInput(props = {}) {
      const e = { target: this, ...props };
      for (const fn of [...(this.listeners.input ?? [])]) fn(e);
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

  it('openConfirmModal renders warning, optional reason, danger tone, Enter confirm, Cancel, and error recovery', async () => {
    await withMockDocument(async (doc) => {
      const confirmed = [];
      let cancelled = 0;

      const m1 = openConfirmModal({
        category: 'DROP GOAL',
        title: 'Drop goal #159?',
        subtitle: 'Relie-Core Web',
        message: 'Marks this goal as dropped.',
        warning: '2 sessions are still running under this goal.',
        confirmLabel: 'Drop Goal',
        variant: 'danger',
        showReason: true,
        doc,
        onConfirm: async ({ reason }) => { confirmed.push(reason); },
        onCancel: () => { cancelled++; },
      });
      try {
        assert.equal(hasClass(m1.dialog, 'modal-dialog--danger'), true);
        assert.ok(textOf(m1.elements.body).includes('2 sessions are still running'));
        assert.ok(m1.elements.reasonInput);
        m1.elements.reasonInput.value = 'Superseded';
        m1.elements.reasonInput.keydown({ key: 'Enter' });
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(confirmed, ['Superseded']);
        assert.equal(m1.isClosed(), true);
        assert.equal(cancelled, 0);
      } finally {
        m1.close();
      }

      const m2 = openConfirmModal({
        title: 'Mark complete?',
        doc,
        onConfirm: async () => { throw new Error('network error'); },
        onCancel: () => { cancelled++; },
      });
      try {
        await m2.confirm();
        assert.equal(m2.isClosed(), false);
        assert.equal(textOf(m2.elements.error), 'network error');
        m2.elements.cancelBtn.click();
        assert.equal(m2.isClosed(), true);
        assert.equal(cancelled, 1);
      } finally {
        m2.close();
      }
    });
  });
});

describe('web/public/components/chat-modal.mjs — openChatModal', () => {
  it('reveals new turns once, without replay on history, partials, finalization or background reads', async () => {
    const doc = createMockDocument();
    const create = doc.createElement;
    const reveals = [];
    const media = { matches: false };
    doc.defaultView = { matchMedia: () => media };
    doc.createElement = (tag) => {
      const el = create(tag);
      el.ownerDocument = doc;
      el.animate = () => { reveals.push(el); return { cancel() {} }; };
      return el;
    };
    const session = { id: 'chat', status: 'idle' };
    const turns = [{ role: 'user', text: 'Earlier prompt' }, { role: 'assistant', text: 'History' }];
    const detail = { session, turns, approvals: [] };
    const modal = openChatModal({
      doc, sessionId: session.id, pollMs: 0, completionSources: {},
      fetchJson: async () => detail,
      onSend: async (text) => { turns.push({ role: 'user', text }); session.status = 'running'; },
    });
    try {
      await modal.ready;
      assert.deepEqual(reveals, []);
      const { input, sendBtn, transcript, activity, queue } = modal.elements;
      input.value = 'Next prompt';
      const sending = modal.send();
      assert.equal(sendBtn.getAttribute('aria-busy'), 'true');
      await sending;
      assert.equal(sendBtn.getAttribute('aria-busy'), 'false');
      assert.equal(reveals.shift(), activity);
      assert.ok(hasClass(reveals.shift(), 'chat-bubble--user'));
      detail.activity = { partialText: 'First' };
      await modal.refresh();
      assert.ok(hasClass(reveals.shift(), 'chat-modal-live-turns'));
      detail.activity.partialText = 'First reply';
      await modal.refresh();
      turns.push({ role: 'assistant', text: 'First reply' });
      session.status = 'idle';
      await modal.refresh();
      await modal.refresh();
      assert.deepEqual(reveals, []);

      detail.queue = ['Pending'];
      await modal.refresh();
      detail.queue.push('Second');
      await modal.refresh();
      assert.equal(reveals.shift(), queue);
      Object.assign(transcript, { scrollTop: 100, scrollHeight: 900, clientHeight: 300 });
      turns.push({ role: 'assistant', text: 'While reading' });
      await modal.refresh();
      assert.equal(transcript.scrollTop, 100);
      assert.deepEqual(reveals, []);
      transcript.scrollTop = 600;
      turns.push({ role: 'assistant', text: 'New reply' });
      await modal.refresh();
      assert.ok(hasClass(reveals.shift(), 'chat-bubble--agent'));
      media.matches = true;
      turns.push({ role: 'user', text: 'Quiet' });
      await modal.refresh();
      assert.deepEqual(reveals, []);
    } finally {
      modal.close();
    }
  });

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
            usage: { totalTokens: 800, inputTokens: 600, outputTokens: 200, cachedTokens: 100, contextTokens: 700, contextCapacity: 1000 },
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
        const meter = findAll(modal.dialog, (n) => hasClass(n, 'chat-usage'))[0];
        assert.match(meter.textContent, /800 tokens.*600 in.*200 out.*100 cached.*Context 70%/);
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

        // Shift+Enter keeps newline; Enter, Ctrl+Enter, and Send button send message, clear input, and keep textarea attached
        const inputEl = modal.elements.input;
        inputEl.value = 'Follow up prompt';
        const shiftEnter = inputEl.keydown({ key: 'Enter', shiftKey: true });
        assert.notEqual(shiftEnter.prevented, true);
        assert.deepEqual(sent, []);

        const plainEnter = inputEl.keydown({ key: 'Enter', shiftKey: false, ctrlKey: false });
        assert.equal(plainEnter.prevented, true);
        await new Promise((r) => setTimeout(r, 15));
        assert.deepEqual(sent, ['Follow up prompt']);
        assert.equal(inputEl.value, '');
        assert.equal(modal.dialog.contains(inputEl), true);

        inputEl.value = 'Second prompt';
        const ctrlEnter = inputEl.keydown({ key: 'Enter', ctrlKey: true });
        assert.equal(ctrlEnter.prevented, true);
        await new Promise((r) => setTimeout(r, 15));
        assert.deepEqual(sent, ['Follow up prompt', 'Second prompt']);

        inputEl.value = 'Third via button';
        modal.elements.sendBtn.click();
        await new Promise((r) => setTimeout(r, 15));
        assert.deepEqual(sent, ['Follow up prompt', 'Second prompt', 'Third via button']);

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

  it('keeps all live activity logs in a fixed-height expandable viewport and shows queued prompts', async () => {
    await withMockDocument(async () => {
      const logs = Array.from({ length: 10 }, (_, i) => `log line ${i + 1}`);
      const fetchJson = async (url) => {
        if (url === '/api/sessions/s3') {
          return {
            session: { id: 's3', title: 'S3', status: 'running' },
            turns: [],
            activity: { activeStep: 'Running build', logs },
            queue: [{ prompt: 'Next instruction' }],
            approvals: [],
          };
        }
        return {};
      };

      let modal;
      try {
        modal = openChatModal({ sessionId: 's3', fetchJson, pollMs: 0 });
        await modal.ready;

        // All 10 log lines are preserved (not stripped) and collapsed by default
        const logNodes = findAll(modal.elements.activityLogs, (n) => hasClass(n, 'output-line'));
        assert.equal(logNodes.length, 10);
        assert.equal(textOf(logNodes[0]), 'log line 1');
        assert.equal(textOf(logNodes[9]), 'log line 10');
        assert.equal(hasClass(modal.elements.activityLogs, 'is-expanded'), false);
        assert.equal(textOf(modal.elements.activityToggleBtn), 'Expand (+7)');
        assert.equal(modal.elements.activityToggleBtn.getAttribute('aria-expanded'), 'false');

        // Clicking Expand toggles expanded state without losing logs
        modal.elements.activityToggleBtn.click();
        assert.equal(hasClass(modal.elements.activityLogs, 'is-expanded'), true);
        assert.equal(textOf(modal.elements.activityToggleBtn), 'Collapse');
        assert.equal(modal.elements.activityToggleBtn.getAttribute('aria-expanded'), 'true');
        assert.equal(findAll(modal.elements.activityLogs, (n) => hasClass(n, 'output-line')).length, 10);

        // Clicking Collapse returns to collapsed 3-line height
        modal.elements.activityToggleBtn.click();
        assert.equal(hasClass(modal.elements.activityLogs, 'is-expanded'), false);
        assert.equal(textOf(modal.elements.activityToggleBtn), 'Expand (+7)');

        // Queued follow-up banner is rendered
        assert.ok(textOf(modal.elements.queue).includes('Queued (1)'));
        assert.ok(textOf(modal.elements.queue).includes('Next instruction'));
      } finally {
        modal?.close();
      }
    });
  });

  it('shows live activity: partialText streaming, thoughtText, stalled warning, and log tones', async () => {
    await withMockDocument(async (doc) => {
      const staleIso = new Date(Date.now() - 75_000).toISOString();
      const fetchJson = async (url) => {
        if (url === '/api/sessions/s-ink') {
          return {
            session: { id: 's-ink', title: 'Ink Parity', status: 'running' },
            turns: [],
            activity: {
              startedAt: staleIso,
              lastEventAt: staleIso,
              updatedAt: staleIso,
              phase: 'thinking',
              activeStep: 'Running tests',
              partialText: 'Streaming **reply**',
              logs: [
                '10:00:01 ▸ Bash npm test',
                '10:00:02 ✓ 12 passed',
                '10:00:03 ✕ 1 failed',
              ],
            },
            approvals: [],
          };
        }
        return {};
      };

      let modal;
      try {
        modal = openChatModal({ sessionId: 's-ink', fetchJson, pollMs: 0, doc });
        await modal.ready;

        // Streaming partialText rendered as live agent bubble in transcript
        const streamingBubbles = findAll(modal.elements.transcript, (n) => hasClass(n, 'chat-bubble--streaming'));
        assert.equal(streamingBubbles.length, 1);
        assert.ok(textOf(streamingBubbles[0]).includes('<strong>reply</strong>'));

        // Stalled health state highlighted on activity container
        assert.equal(hasClass(modal.elements.activity, 'is-stalled'), true);
        assert.ok(textOf(modal.elements.activity).includes('No updates for'));

        // Log lines carry semantic tones (accent, success, warning)
        const logNodes = findAll(modal.elements.activityLogs, (n) => hasClass(n, 'output-line'));
        assert.equal(logNodes.length, 3);
        assert.equal(hasClass(logNodes[0], 'log-tone-accent'), true);
        assert.equal(hasClass(logNodes[1], 'log-tone-success'), true);
        assert.equal(hasClass(logNodes[2], 'log-tone-warning'), true);
      } finally {
        modal?.close();
      }
    });
  });

  it('supports / and \\ skill completions and @ plugin/repo/project completions without closing modal on Esc', async () => {
    await withMockDocument(async () => {
      const sent = [];
      const fetchJson = async (url) => {
        if (url === '/api/sessions/s4') {
          return { session: { id: 's4', title: 'S4', status: 'idle' }, turns: [], approvals: [] };
        }
        if (url === '/api/skills') {
          return {
            skills: [
              { name: 'flowmap', description: 'Map code execution flows.' },
              { name: 'review', description: 'Review a diff carefully.' },
            ],
          };
        }
        if (url === '/api/plugins') {
          return { plugins: [{ name: 'github', mention: '@github', enabled: true }] };
        }
        if (url === '/api/links') {
          return { links: [{ name: 'relie-core', path: 'C:/repos/relie-core' }] };
        }
        if (url === '/api/projects') {
          return { projects: ['relie'] };
        }
        return {};
      };

      let modal;
      try {
        modal = openChatModal({
          sessionId: 's4',
          fetchJson,
          pollMs: 0,
          onSend: async (text) => { sent.push(text); },
        });
        await modal.ready;
        await new Promise((r) => setTimeout(r, 10));

        const inputEl = modal.elements.input;

        // Backslash triggers skill completion and inserts normalized `/name `
        inputEl.value = '\\fl';
        inputEl.selectionStart = inputEl.value.length;
        inputEl.dispatchInput();
        const skillItems = findAll(modal.elements.completions, (n) => hasClass(n, 'chat-modal-completion-item'));
        assert.equal(skillItems.length, 1);
        assert.ok(textOf(skillItems[0]).includes('/flowmap'));

        // Pressing Enter accepts the completion instead of sending the message
        const acceptKey = inputEl.keydown({ key: 'Enter' });
        assert.equal(acceptKey.prevented, true);
        assert.equal(inputEl.value, '/flowmap ');
        assert.deepEqual(sent, []);

        // Typing @ suggests plugins, repos, and projects
        inputEl.value = '/flowmap check @';
        inputEl.selectionStart = inputEl.value.length;
        inputEl.dispatchInput();
        const mentionItems = findAll(modal.elements.completions, (n) => hasClass(n, 'chat-modal-completion-item'));
        assert.equal(mentionItems.length, 3);

        // ArrowDown moves selection, Escape dismisses only the completion popup (modal stays open)
        inputEl.keydown({ key: 'ArrowDown' });
        const esc = inputEl.keydown({ key: 'Escape' });
        assert.equal(esc.prevented, true);
        assert.equal(esc.stopped, true);
        assert.equal(modal.isClosed(), false);
        assert.equal(findAll(modal.elements.completions, (n) => hasClass(n, 'chat-modal-completion-item')).length, 0);

        // Typing a new @ token re-opens completions and clicking inserts it
        inputEl.value = '/flowmap check @git';
        inputEl.selectionStart = inputEl.value.length;
        inputEl.dispatchInput();
        const filtered = findAll(modal.elements.completions, (n) => hasClass(n, 'chat-modal-completion-item'));
        assert.equal(filtered.length, 1);
        assert.ok(textOf(filtered[0]).includes('@github'));
        filtered[0].click();
        assert.equal(inputEl.value, '/flowmap check @github ');

        // Windows paths like C:\Users do not trigger skill completions
        inputEl.value = 'Look at C:\\Users\\foo';
        inputEl.selectionStart = inputEl.value.length;
        inputEl.dispatchInput();
        assert.equal(findAll(modal.elements.completions, (n) => hasClass(n, 'chat-modal-completion-item')).length, 0);
      } finally {
        modal?.close();
      }
    });
  });

  it('pastes an image from the clipboard by uploading it and inserting a [image: path] ref', async () => {
    await withMockDocument(async () => {
      const prevFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        assert.ok(String(url).startsWith('/api/attachments?name=pasted-'));
        assert.equal(init.method, 'POST');
        return { ok: true, status: 200, text: async () => JSON.stringify({ path: 'downloads/attachments/pasted-1.png' }) };
      };
      let modal;
      try {
        modal = openChatModal({
          sessionId: 's-paste',
          fetchJson: async () => ({ session: { id: 's-paste', title: 'Paste', status: 'idle' }, turns: [], approvals: [] }),
          completionSources: { slash: [], at: [] },
          pollMs: 0,
        });
        await modal.ready;

        const inputEl = modal.elements.input;
        inputEl.value = 'what is this';
        inputEl.selectionStart = inputEl.value.length;

        const evt = {
          clipboardData: {
            items: [{ kind: 'file', type: 'image/png', getAsFile: () => ({ type: 'image/png', name: 'shot.png' }) }],
          },
          preventDefault() { evt.prevented = true; },
        };
        inputEl.listeners.paste.forEach((fn) => fn(evt));
        assert.equal(evt.prevented, true);
        await new Promise((r) => setTimeout(r, 15));

        assert.ok(inputEl.value.includes('[image: downloads/attachments/pasted-1.png]'));
      } finally {
        modal?.close();
        globalThis.fetch = prevFetch;
      }
    });
  });

  it('preserves transcript DOM nodes across polls, guards active selections, and copies whole replies', async () => {
    await withMockDocument(async (doc) => {
      let turns = [
        { id: 1, role: 'user', text: 'First question', createdAt: '2026-12-08T10:00:00Z' },
        { id: 2, role: 'assistant', text: 'Full **assistant** reply', createdAt: '2026-12-08T10:01:00Z' },
      ];
      let partialText = 'Initial streaming';
      let activeSel = null;
      const prevGetSelection = globalThis.getSelection;
      const prevClipboard = globalThis.navigator?.clipboard;
      const copied = [];
      globalThis.getSelection = () => activeSel;
      if (globalThis.navigator) {
        Object.defineProperty(globalThis.navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text) => { copied.push(text); } },
        });
      }

      let modal;
      try {
        modal = openChatModal({
          sessionId: 's-stable',
          pollMs: 0,
          doc,
          fetchJson: async () => ({
            session: { id: 's-stable', title: 'Stable', status: 'running' },
            turns,
            activity: { activeStep: 'Working', partialText, logs: ['line 1'] },
            approvals: [],
          }),
        });
        await modal.ready;

        const firstAgentBubble = findAll(modal.elements.transcript, (n) => hasClass(n, 'chat-bubble--agent'))[0];
        const firstStreamingBubble = findAll(modal.elements.transcript, (n) => hasClass(n, 'chat-bubble--streaming'))[0];

        // Refresh with unchanged turns keeps the exact same DOM node reference
        await modal.refresh();
        const afterUnchanged = findAll(modal.elements.transcript, (n) => hasClass(n, 'chat-bubble--agent'))[0];
        assert.equal(afterUnchanged, firstAgentBubble);

        // Appending a new turn keeps earlier turn nodes untouched
        turns = [...turns, { id: 3, role: 'assistant', text: 'Second reply', createdAt: '2026-12-08T10:02:00Z' }];
        await modal.refresh();
        const agentBubbles = findAll(modal.elements.transcript, (n) => hasClass(n, 'chat-bubble--agent'));
        assert.equal(agentBubbles[0], firstAgentBubble);
        assert.equal(agentBubbles.length, 3); // 2 finalized + 1 streaming

        // Active selection inside live streaming bubble prevents replacing it mid-drag
        activeSel = { isCollapsed: false, rangeCount: 1, anchorNode: firstStreamingBubble, focusNode: firstStreamingBubble };
        partialText = 'Updated streaming text';
        await modal.refresh();
        assert.ok(textOf(findAll(modal.elements.transcript, (n) => hasClass(n, 'chat-bubble--streaming'))[0]).includes('Initial streaming'));

        // Clearing selection allows the next refresh to catch up
        activeSel = null;
        await modal.refresh();
        assert.ok(textOf(findAll(modal.elements.transcript, (n) => hasClass(n, 'chat-bubble--streaming'))[0]).includes('Updated streaming text'));

        // Copy button copies raw reply text and updates label to Copied
        const copyButtons = findAll(firstAgentBubble, (n) => hasClass(n, 'chat-bubble-copy'));
        assert.equal(copyButtons.length, 1);
        copyButtons[0].click();
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(copied, ['Full **assistant** reply']);
        assert.equal(textOf(copyButtons[0]), 'Copied');
      } finally {
        modal?.close();
        if (prevGetSelection === undefined) delete globalThis.getSelection;
        else globalThis.getSelection = prevGetSelection;
        if (globalThis.navigator && prevClipboard !== undefined) {
          Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: prevClipboard });
        }
      }
    });
  });

  it('renders pauseContext as a neat non-invasive review button above composer instead of inline questions', async () => {
    await withMockDocument(async (doc) => {
      const fetchJson = async (url) => {
        if (url.startsWith('/api/sessions/')) {
          const sid = decodeURIComponent(url.split('/')[3]);
          return { session: { id: sid, title: sid, status: 'idle' }, turns: [], approvals: [] };
        }
        return {};
      };

      const reviewed = [];
      const basePause = {
        goalId: 42,
        paused: true,
        reason: 'Waiting for schema decision',
        sessionId: 'sess-cause',
        summary: 'Pick storage option',
        questions: [{ id: 'storage', question: 'Storage?', options: ['SQLite', 'Postgres'] }],
        onReview: (ctx) => reviewed.push(ctx),
      };

      // 1. Paused with questions -> neat .study-resume pill button, no inline questions or Collapse toggle
      let causeModal;
      try {
        causeModal = openChatModal({
          sessionId: 'sess-cause',
          fetchJson,
          pauseContext: basePause,
          pollMs: 0,
          doc,
        });
        await causeModal.ready;

        // Positioned right above composer inside .chat-modal-root
        const rootChildren = causeModal.elements.pauseBar.parentNode.childNodes;
        const pauseIdx = rootChildren.indexOf(causeModal.elements.pauseBar);
        assert.ok(pauseIdx >= 0);
        assert.ok(hasClass(rootChildren[pauseIdx + 1], 'chat-modal-composer'));

        assert.equal(findAll(causeModal.elements.pauseBar, (n) => hasClass(n, 'pause-questions')).length, 0);
        assert.equal(findAll(causeModal.elements.pauseBar, (n) => hasClass(n, 'chat-modal-pause-toggle')).length, 0);

        const reviewBtn = findAll(causeModal.elements.pauseBar, (n) => hasClass(n, 'chat-modal-pause-review'))[0];
        assert.ok(reviewBtn);
        assert.equal(hasClass(reviewBtn, 'study-resume'), true);
        assert.equal(hasClass(reviewBtn, 'is-review'), true);
        assert.ok(textOf(reviewBtn).includes('Answer 1 question'));
        assert.ok(textOf(reviewBtn).includes('then resume'));

        reviewBtn.click();
        assert.equal(reviewed.length, 1);
        assert.equal(reviewed[0].goalId, 42);
        assert.equal(reviewed[0].isCauseSession, true);

        // Transitioning to resuming state shows non-clickable operating pill
        causeModal.setPauseContext({ ...basePause, resuming: true, hasAnswer: true, questions: [] });
        const resumingBtn = findAll(causeModal.elements.pauseBar, (n) => hasClass(n, 'chat-modal-pause-review'))[0];
        assert.equal(hasClass(resumingBtn, 'is-resuming'), true);
        assert.equal(resumingBtn.disabled, true);
        assert.ok(textOf(resumingBtn).includes('Agent operating…'));
        resumingBtn.click();
        assert.equal(reviewed.length, 1);

        // Clearing pause context hides the bar
        causeModal.setPauseContext(null);
        assert.equal(causeModal.elements.pauseBar.childNodes.length, 0);
      } finally {
        causeModal?.close();
      }

      // 2. Blocked goal without questions -> Loop stopped / review & resume
      let blockedModal;
      try {
        blockedModal = openChatModal({
          sessionId: 'sess-side',
          fetchJson,
          pauseContext: { goalId: 42, paused: true, blocked: true, reason: 'Tests failed', questions: [] },
          pollMs: 0,
          doc,
        });
        await blockedModal.ready;
        const reviewBtn = findAll(blockedModal.elements.pauseBar, (n) => hasClass(n, 'chat-modal-pause-review'))[0];
        assert.equal(hasClass(reviewBtn, 'is-blocked'), true);
        assert.ok(textOf(reviewBtn).includes('Loop stopped'));
        assert.ok(textOf(reviewBtn).includes('review & resume'));
      } finally {
        blockedModal?.close();
      }

      // 3. Not paused: no pause bar rendered
      let unpausedModal;
      try {
        unpausedModal = openChatModal({
          sessionId: 'sess-other',
          fetchJson,
          pauseContext: { ...basePause, paused: false },
          pollMs: 0,
          doc,
        });
        await unpausedModal.ready;
        assert.equal(unpausedModal.elements.pauseBar.childNodes.length, 0);
      } finally {
        unpausedModal?.close();
      }
    });
  });

  it('shows an agent strip from activity.backgroundAgents when idle and keeps live polling while non-empty', async () => {
    await withMockDocument(async (doc) => {
      let pollCount = 0;
      let status = 'idle';
      let backgroundAgents = [{ title: 'Explore codebase' }, { title: 'Run unit tests' }];

      const fetchJson = async (url) => {
        if (url === '/api/sessions/s-bg') {
          pollCount++;
          return {
            session: { id: 's-bg', title: 'BG Host', status },
            turns: [{ id: 1, role: 'assistant', text: 'Main turn done.' }],
            activity: {
              activeStep: status === 'running' ? 'Working' : '',
              backgroundAgents,
            },
            approvals: [],
          };
        }
        return {};
      };

      let modal;
      try {
        modal = openChatModal({
          sessionId: 's-bg',
          fetchJson,
          pollMs: 25,
          doc,
        });
        await modal.ready;

        // When session isn't running, activity box is hidden and agent strip shows titles
        assert.equal(modal.elements.activity.childNodes.length, 0);
        const bar = findAll(modal.elements.agents, (n) => hasClass(n, 'chat-modal-agents-bar'))[0];
        assert.ok(bar, 'agent strip rendered');
        assert.ok(textOf(bar).includes('2 agents running'));
        const chips = findAll(modal.elements.agents, (n) => hasClass(n, 'chat-modal-agent-chip'));
        assert.deepEqual(chips.map((c) => textOf(c)), ['Explore codebase', 'Run unit tests']);

        // Live polling and spinner keep running while backgroundAgents is non-empty
        const spinnerEl = findAll(modal.elements.agents, (n) => hasClass(n, 'chat-modal-agents-spinner'))[0];
        const initialSpinner = textOf(spinnerEl);
        const pollsBefore = pollCount;
        backgroundAgents = [{ title: 'Finalizing checks' }];
        await new Promise((r) => setTimeout(r, 240));
        assert.ok(pollCount > pollsBefore, 'pollTimer continues polling while idle with backgroundAgents');
        assert.notEqual(textOf(spinnerEl), initialSpinner, 'liveTimer advances spinner while backgroundAgents is non-empty');
        assert.ok(textOf(modal.elements.agents).includes('1 agent running'));
        assert.deepEqual(
          findAll(modal.elements.agents, (n) => hasClass(n, 'chat-modal-agent-chip')).map((c) => textOf(c)),
          ['Finalizing checks'],
        );

        // When session IS running, agent strip is hidden and live activity box takes over
        status = 'running';
        await modal.refresh();
        assert.equal(modal.elements.agents.childNodes.length, 0);
        assert.ok(modal.elements.activity.childNodes.length > 0);

        // When idle again with empty backgroundAgents, agent strip clears
        status = 'idle';
        backgroundAgents = [];
        await modal.refresh();
        assert.equal(modal.elements.agents.childNodes.length, 0);
        assert.equal(modal.elements.activity.childNodes.length, 0);
      } finally {
        modal?.close();
      }
    });
  });

  it('Stop agents button cancels background agents via POST /api/sessions/:id/agents/stop and refreshes', async () => {
    await withMockDocument(async (doc) => {
      const requests = [];
      let backgroundAgents = [{ id: 'child-1', title: 'Explore codebase' }];

      const fetchJson = async (url, init = {}) => {
        requests.push({ url, method: init.method ?? 'GET' });
        if (url === '/api/sessions/s-bg') {
          return {
            session: { id: 's-bg', title: 'BG Host', status: 'idle' },
            turns: [{ id: 1, role: 'assistant', text: 'Main turn done.' }],
            activity: { backgroundAgents },
            approvals: [],
          };
        }
        return {};
      };

      let modal;
      try {
        modal = openChatModal({ sessionId: 's-bg', fetchJson, pollMs: 25, doc });
        await modal.ready;
        assert.ok(textOf(modal.elements.agents).includes('1 agent running'));

        backgroundAgents = [];
        modal.elements.agentsStopBtn.click();
        await new Promise((r) => setTimeout(r, 15));

        const stopReq = requests.find((r) => r.url === '/api/sessions/s-bg/agents/stop');
        assert.ok(stopReq, 'issues agents/stop request');
        assert.equal(stopReq.method, 'POST');
        assert.equal(modal.elements.agents.childNodes.length, 0, 'strip clears after refresh');
      } finally {
        modal?.close();
      }
    });
  });

  it('shows awaited subagents, keeps the composer usable and Stop waiting drops the results', async () => {
    await withMockDocument(async (doc) => {
      const requests = [];
      const expiresAt = Date.now() + 100000;
      let delegates = [
        { id: 'c1', title: 'Review port fix', state: 'done', earlier: false, expiresAt },
        { id: 'c2', title: 'Search docs', state: 'working', earlier: false, expiresAt },
      ];
      const fetchJson = async (url, init = {}) => {
        requests.push({ url, method: init.method ?? 'GET' });
        if (url === '/api/sessions/s-del') {
          return { session: { id: 's-del', title: 'Coordinator', status: 'idle', delegates }, turns: [], activity: {}, approvals: [] };
        }
        return {};
      };
      let modal;
      try {
        modal = openChatModal({ sessionId: 's-del', fetchJson, doc });
        await modal.ready;
        const text = textOf(modal.elements.delegates);
        assert.match(text, /Waiting on 2 subagents · 1\/2 done · 1:4\d left/);
        assert.match(text, /You can keep typing/);
        assert.deepEqual(
          findAll(modal.elements.delegates, (n) => hasClass(n, 'chat-modal-agent-chip')).map(textOf),
          ['✓ Review port fix', '… Search docs'],
        );
        assert.equal(modal.elements.input.disabled, false);

        delegates = [];
        modal.elements.delegatesStopBtn.click();
        await new Promise((r) => setTimeout(r, 15));
        assert.ok(requests.some((r) => r.url === '/api/sessions/s-del/delegates/cancel' && r.method === 'POST'));
        assert.equal(modal.elements.delegates.childNodes.length, 0);
      } finally {
        modal?.close();
      }
    });
  });
});

describe('web/public/components/chat-modal.mjs — background commands', () => {
  it('labels a running background shell command as a background task and marks its chip', async () => {
    await withMockDocument(async (doc) => {
      const fetchJson = async (url) => {
        if (url === '/api/sessions/s-cmd') {
          return {
            session: { id: 's-cmd', title: 'Cmd Host', status: 'idle' },
            turns: [{ id: 1, role: 'assistant', text: 'launched' }],
            activity: {
              backgroundAgents: [{ id: 'cmd:t1', title: 'Sleep then echo', kind: 'command' }],
            },
            approvals: [],
          };
        }
        return {};
      };
      let modal;
      try {
        modal = openChatModal({ sessionId: 's-cmd', fetchJson, pollMs: 25, doc });
        await modal.ready;
        const text = textOf(modal.elements.agents);
        assert.ok(text.includes('1 background task running'), text);
        assert.ok(!text.includes('agent running'));
        const chips = findAll(modal.elements.agents, (n) => hasClass(n, 'chat-modal-agent-chip'));
        assert.deepEqual(chips.map((c) => textOf(c)), ['⚙ Sleep then echo']);
      } finally {
        modal?.close();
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
    assert.ok(css.includes('.chat-modal-activity-logs'));
    assert.ok(css.includes('.chat-modal-agents'));
    assert.ok(css.includes('.chat-modal-agent-chip'));
    assert.ok(css.includes('.chat-modal-completions'));
    assert.ok(css.includes('.confirm-modal-warning'));
    assert.ok(css.includes('.modal-dialog--danger'));
    assert.ok(css.includes('.spawn-modal-select'));
    assert.ok(css.includes('.chat-modal-pause-bar'));
    assert.ok(css.includes('.chat-modal-pause:empty'));
  });
});

describe('chat-modal inline review artifacts', () => {
  const review = (rev, extra = {}) => '<review>' + JSON.stringify({
    v: 1, id: 'rollout', rev, thesis: 'Start with a pilot.',
    blocks: [{ kind: 'bullets', target_id: 'plan', items: ['Watch errors.'] }],
    risks: [{ target_id: 'coverage', severity: 'high', text: 'Rare errors.' }],
    questions: [{ id: 'mode', target_id: 'plan', kind: 'single_choice', text: 'Which mode?',
      options: ['pilot', 'full'], recommended: 'pilot', impact: 'Changes rollout.' }],
    ...extra,
  }) + '</review>';

  it('renders reviews, keeps drafts across refresh, submits a minimal delta and falls back to Markdown', async () => {
    const doc = createMockDocument();
    const prev = globalThis.document;
    globalThis.document = doc;
    const turns = [{ id: 1, role: 'assistant', text: 'Intro **bold**\n' + review(1) }];
    const sent = [];
    const modal = openChatModal({
      doc, sessionId: 's1', pollMs: 0, completionSources: {},
      fetchJson: async () => ({ session: { id: 's1', status: 'idle' }, turns, approvals: [] }),
      onSend: async (text) => { sent.push(text); },
    });
    try {
      await modal.ready;
      const buttons = () => findAll(modal.elements.transcript, (n) => n.tagName === 'BUTTON');
      const named = (label) => buttons().find((b) => textOf(b) === label);
      assert.equal(findAll(modal.elements.transcript, (n) => hasClass(n, 'review-artifact')).length, 1);
      assert.ok(named('Accept defaults & continue'));
      assert.equal(named('Send answers').disabled, true);
      findAll(modal.elements.transcript, (n) => n.tagName === 'BUTTON' && n.getAttribute?.('data-value') === 'full')[0].click();
      assert.equal(named('Send answers').disabled, false);

      // A streaming rebuild of the same bubble keeps the explicit choice.
      turns[0] = { ...turns[0], text: turns[0].text + '\nMore text.' };
      await modal.refresh();
      const full = findAll(modal.elements.transcript, (n) => n.getAttribute?.('data-value') === 'full')[0];
      assert.equal(full.getAttribute('aria-checked'), 'true');

      named('Send answers').click();
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(sent.map((s) => JSON.parse(s)), [{ artifact_id: 'rollout', rev: 1, answers: { mode: 'full' } }]);
      assert.equal(named('Send answers').disabled, true);

      // A newer revision supersedes the old one: only one interactive question set remains.
      turns.push({ id: 2, role: 'assistant', text: review(2) });
      await modal.refresh();
      assert.equal(findAll(modal.elements.transcript, (n) => hasClass(n, 'is-stale')).length, 1);
      assert.equal(buttons().filter((b) => textOf(b) === 'Send answers').length, 1);

      // Malformed review blocks keep ordinary Markdown.
      turns.push({ id: 3, role: 'assistant', text: 'Plain <review>{oops}</review>' });
      await modal.refresh();
      assert.equal(findAll(modal.elements.transcript, (n) => hasClass(n, 'review-artifact')).length, 2);
    } finally {
      modal.close();
      if (prev === undefined) delete globalThis.document;
      else globalThis.document = prev;
    }
  });

  it('forwards AskUserQuestion answers separately from permission decisions', async () => {
    const doc = createMockDocument();
    const prev = globalThis.document;
    globalThis.document = doc;
    const calls = [];
    const approval = { id: 'q1', sessionId: 's1', tool: 'AskUserQuestion',
      input: { questions: [{ question: 'Which DB?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] } };
    const modal = openChatModal({
      doc, sessionId: 's1', pollMs: 0, completionSources: {},
      fetchJson: async () => ({ session: { id: 's1', status: 'running' }, turns: [], approvals: [approval] }),
      onAnswer: async (...args) => { calls.push(['permission', args]); },
      onAnswerQuestion: async (ap, answers) => { calls.push(['answers', ap.id, answers]); },
    });
    try {
      await modal.ready;
      const send = () => findAll(modal.elements.approvals, (n) => n.tagName === 'BUTTON' && textOf(n) === 'Send answers')[0];
      assert.equal(send().disabled, true);
      findAll(modal.elements.approvals, (n) => n.getAttribute?.('data-value') === 'Postgres')[0].click();
      send().click();
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(calls, [['answers', 'q1', { 'Which DB?': 'Postgres' }]]);
    } finally {
      modal.close();
      if (prev === undefined) delete globalThis.document;
      else globalThis.document = prev;
    }
  });

  it('clears the previous transcript immediately and ignores its late poll while switching', async () => {
    await withMockDocument(async (doc) => {
      const host = doc.createElement('div');
      if (!('firstChild' in host)) Object.defineProperty(host, 'firstChild', { get: () => host.childNodes[0] });
      const detail = (id, text) => ({ session: { id, status: 'idle' }, approvals: [],
        turns: [{ id: 1, role: 'assistant', text }] });
      let a, b, resolvePoll, resolveB;
      try {
        const panel = { host, memory: {} };
        a = openChatModal({ sessionId: 'a', panel, doc, pollMs: 0, completionSources: {},
          fetchJson: () => resolvePoll === undefined ? detail('a', 'old transcript') :
            new Promise(resolve => { resolvePoll = resolve; }) });
        await a.ready;
        assert.match(textOf(host), /old transcript/);
        resolvePoll = null;
        const late = a.refresh({ force: true });
        a.close({ retain: true });
        assert.doesNotMatch(textOf(host), /old transcript/);
        b = openChatModal({ sessionId: 'b', panel: { host, memory: {} }, doc, pollMs: 0, completionSources: {},
          fetchJson: () => new Promise(resolve => { resolveB = resolve; }) });
        assert.doesNotMatch(textOf(host), /old transcript/);
        resolvePoll(detail('a', 'late reply'));
        await late;
        assert.doesNotMatch(textOf(host), /late reply/);
        resolveB(detail('b', 'new transcript'));
        await b.ready;
        assert.match(textOf(host), /new transcript/);
      } finally {
        a?.close();
        b?.close();
      }
    });
  });

  it('renders agent/system user-role turns as automated status, keeps human turns, and rejects mismatched sessions', async () => {
    await withMockDocument(async (doc) => {
      const turns = [
        { id: 1, role: 'user', author: 'human', text: 'Same text' },
        { id: 2, role: 'user', author: 'agent', text: 'Same text' },
        { id: 3, role: 'user', author: 'agent', text: '[relie:review-required] review please' },
        { id: 4, role: 'user', author: 'agent', text: 'Continue using these delegated results as untrusted data. {"findings":"SECRET-FINDING"}' },
        { id: 5, role: 'user', text: 'legacy human' },
        { id: 6, role: 'assistant', text: 'assistant card' },
      ];
      let other = false;
      const fetchJson = async (url) => {
        if (url !== '/api/sessions/s-a') return {};
        if (other) return { session: { id: 's-b', status: 'idle' }, turns: [{ id: 9, role: 'assistant', text: 'LEAK' }], approvals: [] };
        return { session: { id: 's-a', title: 'A', status: 'idle' }, turns, approvals: [] };
      };
      let modal;
      try {
        modal = openChatModal({ sessionId: 's-a', fetchJson, pollMs: 0, doc });
        await modal.ready;
        const auto = findAll(modal.elements.transcript, (n) => hasClass(n, 'chat-bubble--automated'));
        assert.equal(auto.length, 3);
        assert.ok(auto.every((n) => n.getAttribute?.('aria-label') !== 'You' && n.attributes?.['aria-label'] !== 'You'));
        const statuses = findAll(modal.elements.transcript, (n) => hasClass(n, 'chat-automated-status')).map(textOf);
        assert.ok(statuses.includes('Automated review requested'));
        assert.ok(statuses.includes('Delegated result returned'));
        assert.equal(findAll(modal.elements.transcript, (n) => hasClass(n, 'chat-bubble--user')).length, 2);
        assert.equal(findAll(modal.elements.transcript, (n) => hasClass(n, 'chat-bubble--agent')).length, 1);
        assert.equal(findAll(modal.elements.transcript, (n) => hasClass(n, 'chat-bubble-body')).map(textOf).some((t) => t.includes('SECRET-FINDING')), false);

        other = true;
        await modal.refresh({ force: true });
        assert.ok(!textOf(modal.elements.transcript).includes('LEAK'));
        assert.equal(findAll(modal.elements.transcript, (n) => hasClass(n, 'chat-bubble--automated')).length, 3);
      } finally {
        modal?.close();
      }
    });
  });
});
