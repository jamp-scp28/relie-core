import { createFixture } from './schema.mjs';
import { addGoal } from '../../src/infra/db/goals.mjs';
import { ensureLoopsSchema, attachGoalLoop, createLoopTemplate } from '../../src/infra/db/loops.mjs';
import { addTurn, createSession, getTurns } from '../../src/infra/db/sessions.mjs';
import { createReviewActions } from '../../src/app/review-actions.mjs';
import { readGoalPause } from '../../src/app/loop-pause.mjs';
import { formatQuestionAnswers } from '../../src/domain/loop-questions.mjs';
import { createRoutes } from '../../web/server/routes.mjs';

export const RESEARCH_REVIEW_REV1 = {
  v: 1,
  id: 'retry_policy',
  rev: 1,
  provenance: 'Verified · 6 files · src/infra/runner.mjs',
  thesis: 'Require idempotency keys before enabling automatic write retries.\nDirect blind retries can double-bill under timeout races.',
  blocks: [
    {
      kind: 'comparison',
      target_id: 'strategy_table',
      title: 'Retry strategies',
      criteria: ['Safety', 'Latency', 'Migration'],
      recommended: 'idempotency_keys',
      options: [
        {
          id: 'idempotency_keys',
          target_id: 'opt_keys',
          label: 'Idempotency keys',
          detail: 'Persist caller-supplied keys for 24h before committing.',
          values: [
            {
              target_id: 'cell_keys_safety',
              value: 'High',
              evidence: 'Trace #42 showed 0 duplicate commits across 500 timeout replays.',
              assumption: 'Callers forward a stable key per logical write.',
            },
            'Low (+2ms)',
            'Medium',
          ],
        },
        {
          id: 'disable_retries',
          target_id: 'opt_disable',
          label: 'Disable retries',
          values: ['High', 'Zero', 'Low'],
        },
        {
          id: 'bounded_backoff',
          target_id: 'opt_backoff',
          label: 'Bounded backoff',
          values: ['Low', 'Medium', 'Low'],
        },
      ],
    },
    {
      kind: 'flow',
      target_id: 'retry_flow',
      title: 'Write recovery path',
      nodes: [
        { target_id: 'node_send', label: 'Send write' },
        { target_id: 'node_timeout', label: 'Timeout check', detail: 'Triggers after 4s without ACK.' },
        { target_id: 'node_retry', label: 'Keyed retry', evidence: 'Checked against ledger table.' },
      ],
      edges: [
        { from: 'node_send', to: 'node_timeout', label: 'no ack' },
        { from: 'node_timeout', to: 'node_retry', label: 'has key' },
      ],
    },
  ],
  risks: [
    {
      target_id: 'risk_dup_writes',
      severity: 'critical',
      text: 'Legacy mobile clients without keys could still duplicate writes during rollout.',
      requires_consent: true,
      evidence: '14% of requests in staging lacked X-Idempotency-Key.',
      assumption: 'Feature flag gates retries per client version.',
    },
    {
      target_id: 'risk_key_ttl',
      severity: 'high',
      text: 'Keys expiring under 24h may allow late offline replays.',
    },
  ],
  disclosures: [
    {
      target_id: 'disc_trace',
      title: 'Duplicate write trace',
      summary: 'Inspect the staging timeout replay log and ledger query.',
    },
    {
      target_id: 'disc_bench',
      title: 'Latency overhead',
      summary: 'Review p50/p99 lookup timings across 10k keyed writes.',
    },
  ],
  questions: [
    {
      id: 'mode',
      target_id: 'strategy_table',
      kind: 'single_choice',
      text: 'Which retry rollout mode should we ship?',
      impact: 'Determines how timed-out writes recover in production.',
      options: ['keys', 'disable', 'backoff'],
      recommended: 'keys',
      allowOther: true,
    },
    {
      id: 'guards',
      target_id: 'retry_flow',
      kind: 'multi_choice',
      text: 'Which rollout safeguards should accompany this change?',
      impact: 'Controls observability and failure containment.',
      options: ['telemetry', 'dead_letter', 'alerting'],
      default: ['telemetry', 'alerting'],
    },
    {
      id: 'consent_writes',
      target_id: 'risk_dup_writes',
      kind: 'confirm',
      text: 'Proceed with rollout while legacy clients are gated?',
      impact: 'Explicit sign-off on the critical duplicate-write risk.',
      recommended: true,
      requires_consent: true,
    },
  ],
};

export const CODING_REVIEW_REV2 = {
  v: 1,
  id: 'retry_policy',
  rev: 2,
  provenance: 'Diff · src/infra/runner.mjs:142',
  thesis: 'Enforce header validation before retrying mutations.',
  blocks: [
    {
      kind: 'diff',
      target_id: 'code_diff',
      title: 'Mutation retry guard',
      before: 'return retry(request);',
      after: 'if (!request.key) throw new Error("missing key");\nreturn retry(request, { key: request.key });',
    },
    {
      kind: 'metrics',
      target_id: 'rollout_metrics',
      title: 'Verification summary',
      items: [
        { target_id: 'metric_dups', label: 'Duplicate writes', value: 0 },
        { target_id: 'metric_p99', label: 'p99 overhead', value: '2.1 ms' },
      ],
    },
  ],
  risks: [
    {
      target_id: 'risk_header_name',
      severity: 'high',
      text: 'Custom proxies may strip non-standard headers if misconfigured.',
    },
  ],
  disclosures: [
    {
      target_id: 'disc_diff_tests',
      title: 'Regression test matrix',
      summary: 'View the 12 timeout and replay cases added in rev 2.',
    },
  ],
  questions: [
    {
      id: 'key_header',
      target_id: 'code_diff',
      kind: 'short_text',
      text: 'Which HTTP header name should carry the idempotency key?',
      impact: 'Locks the wire contract for web and mobile clients.',
      default: 'Idempotency-Key',
    },
    {
      id: 'mode',
      target_id: 'rollout_metrics',
      kind: 'single_choice',
      text: 'Target deployment scope for rev 2?',
      impact: 'Chooses canary vs full rollout.',
      options: ['canary', 'full'],
      recommended: 'canary',
      allowOther: true,
    },
  ],
};

export const NO_QUESTIONS_REVIEW = {
  v: 1,
  id: 'audit_summary',
  rev: 1,
  provenance: 'Audit · 3 modules',
  thesis: 'No schema migration is required for the read-only cache.',
  blocks: [
    {
      kind: 'bullets',
      target_id: 'audit_points',
      title: 'Key findings',
      items: [
        'All existing indexes cover session lookup.',
        'Cache evicts LRU entries at 200 items.',
        'Zero breaking API changes.',
      ],
    },
  ],
  risks: [
    {
      target_id: 'risk_memory',
      severity: 'medium',
      text: 'Unbounded detail text must remain capped at 4000 chars.',
    },
  ],
  disclosures: [
    {
      target_id: 'disc_audit_log',
      title: 'Query plan output',
      summary: 'Inspect EXPLAIN QUERY PLAN for session turns.',
    },
  ],
};

export function formatReviewTurn(prose, artifact, { fenced = false } = {}) {
  const json = JSON.stringify(artifact);
  const body = fenced ? `\n\`\`\`json\n${json}\n\`\`\`\n` : json;
  return `${prose}\n\n<review>${body}</review>`;
}

export const PLAIN_MARKDOWN_AND_BATCH_TURN = [
  'Here is a normal Markdown response with **emphasis** and a table:',
  '',
  '| Check | Status |',
  '|---|---|',
  '| Streaming | Preserved |',
  '',
  'Example tag in inline code: `<review>{"v":1,"id":"example","rev":1,"thesis":"x","blocks":[]}</review>`',
  '',
  '```xml',
  '<review>{"v":1,"id":"fenced_example","rev":1,"thesis":"Do not extract","blocks":[{"kind":"bullets","target_id":"b","items":["x"]}]}</review>',
  '```',
  '',
  '<next-steps>',
  '- [W1] Keep ordinary batch planning intact',
  '</next-steps>',
  '',
  '<wave-plan>',
  '[{"wave":1,"task":"Keep batch plan","ownedFiles":["src/a.mjs"],"expectedOutcome":"Preserved","verification":"node --test"}]',
  '</wave-plan>',
].join('\n');

export const MALFORMED_STREAM_TURNS = {
  unclosedStreaming: 'Checking retry logs...\n\n<review>{"v":1,"id":"retry_policy","rev":1,"thesis":"Still streaming',
  invalidJson: 'Fallback prose stays visible.\n\n<review>{not valid json</review>',
  unsupportedVersion: 'Unsupported schema version:\n\n<review>{"v":2,"id":"future","rev":1,"thesis":"Future","blocks":[]}</review>',
  incompleteBlock:
    'Incomplete visual block:\n\n<review>' +
    JSON.stringify({
      v: 1,
      id: 'broken_block',
      rev: 1,
      thesis: 'Should fall back to code fence.',
      blocks: [{ kind: 'bullets', target_id: 'missing_items' }],
    }) +
    '</review>',
};

export const LOOP_QUESTIONS_PAYLOAD = {
  summary: 'Confirm retry rollout settings before the loop enters the implementation wave.',
  questions: [
    {
      id: 'flag',
      text: 'Feature flag name for retry gating?',
      options: ['enableKeyedRetries', 'keyedRetryMode'],
      optionDescriptions: ['Matches boolean feature-flag naming', 'Allows multi-mode rollout values'],
      recommended: 'enableKeyedRetries',
      allowOther: true,
    },
    {
      id: 'safeguards',
      kind: 'multi_choice',
      text: 'Safeguards to enable in staging?',
      options: ['metrics', 'alerts', 'shadow_log'],
      impact: 'Determines staging validation coverage.',
      allowOther: true,
    },
    {
      id: 'owner',
      kind: 'short_text',
      text: 'On-call owner handle?',
      impact: 'Recorded in rollout checklist.',
      default: '@payments-eng',
    },
    {
      id: 'prod_gate',
      kind: 'confirm',
      text: 'Allow staging rollout before legacy mobile clients upgrade?',
      impact: 'Requires explicit consent because 14% of staging clients lack keys.',
      recommended: true,
      requires_consent: true,
    },
  ],
};

export const LOOP_ASSISTANT_TURN = [
  'Finished read-only scout of `src/infra/runner.mjs` and `src/infra/db/sessions.mjs`.',
  '',
  '<loop-questions>',
  JSON.stringify(LOOP_QUESTIONS_PAYLOAD),
  '</loop-questions>',
  '',
  `<review>${JSON.stringify(RESEARCH_REVIEW_REV1)}</review>`,
].join('\n');

export const LAZY_EVIDENCE_FIXTURES = {
  disc_trace: 'Timeout trace #42: POST /v1/charges retried after 4012ms.\n<script>window.__xss=1</script>\nLedger prevented duplicate commit.',
  disc_bench: 'Benchmark (10k writes): p50 +0.6ms, p99 +2.1ms with SQLite WAL index.',
  disc_diff_tests: '12 cases: missing key rejected (400), duplicate key returns cached 200, expired key rotates cleanly.',
  disc_audit_log: 'SCAN turns USING INDEX idx_turns_session (0 temp B-trees).',
};

export function createApprovalFixtures(sessionId = 'sess-review-1') {
  return [
    {
      id: 'apr-question-1',
      sessionId,
      tool: 'AskUserQuestion',
      createdAt: '2026-12-24T12:00:00Z',
      input: {
        questions: [
          {
            question: 'Which environment should run the soak test?',
            options: [
              { label: 'staging', description: 'Mirrors production traffic' },
              { label: 'local', description: 'Fast offline fixture' },
            ],
          },
          {
            question: 'Which suites to include?',
            multiSelect: true,
            options: [{ label: 'unit' }, { label: 'replay' }],
          },
        ],
      },
    },
    {
      id: 'apr-bash-1',
      sessionId,
      tool: 'Bash',
      createdAt: '2026-12-24T12:01:00Z',
      input: {
        command: 'npm run db:migrate -- --env=staging',
        description: 'Run staging schema migration',
      },
    },
  ];
}

export function makeMockRes() {
  const res = {
    status: null,
    headers: null,
    raw: '',
    json: null,
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers;
    },
    end(payload) {
      res.raw = payload ? String(payload) : '';
      res.json = res.raw ? JSON.parse(res.raw) : null;
    },
  };
  return res;
}

/**
 * Isolated end-to-end fixture combining SQLite, createReviewActions, loop pause state,
 * pending approvals, and createRoutes HTTP dispatching. Always call `close()` in `finally`.
 */
export function createReviewFlowHarness({
  sessionId = 'sess-review-1',
  withPauseGoal = false,
  initialTurns = null,
  approvals = null,
  evidenceMap = LAZY_EVIDENCE_FIXTURES,
  failOnceTargets = new Set(),
  includeReviewAction = true,
} = {}) {
  const db = createFixture();
  const sentMessages = [];
  const approvalAnswers = [];
  const generatedDetails = [];
  const routeCalls = [];
  const failedOnce = new Set();
  let pendingApprovals = approvals ? structuredClone(approvals) : createApprovalFixtures(sessionId);
  let activity = null;
  let goalId = null;
  let templateId = null;

  if (withPauseGoal) {
    ensureLoopsSchema(db);
    goalId = addGoal(db, { title: 'Harden Write Retries', project: 'relie' });
    const tpl = createLoopTemplate(db, {
      name: 'Delivery Loop',
      steps: [
        { key: 'scout', title: 'Scout (read-only)' },
        { key: 'decide', title: 'Architecture Decision' },
        { key: 'implement', title: 'Implement' },
      ],
    });
    templateId = tpl.id;
  }

  createSession(db, {
    id: sessionId,
    title: 'Retry Policy Review',
    engine: 'claude',
    project: 'relie',
    status: 'idle',
    ...(goalId != null ? { goalId } : {}),
  });

  const seededTurns = initialTurns ?? [
    { role: 'user', text: 'Should we enable automatic retries on write timeouts?' },
    { role: 'assistant', text: formatReviewTurn('Summary of the write retry audit:', RESEARCH_REVIEW_REV1) },
  ];
  for (const turn of seededTurns) {
    addTurn(db, { session: sessionId, role: turn.role, text: turn.text });
  }

  if (withPauseGoal && goalId != null) {
    const lastTurn = getTurns(db, sessionId).at(-1);
    attachGoalLoop(db, {
      goalId,
      templateId,
      currentStep: 1,
      coordinatorSessionId: sessionId,
      state: {
        paused: true,
        pauseReason: 'Waiting for human answers on retry rollout',
        pause: {
          reason: 'Waiting for human answers on retry rollout',
          kind: 'questions',
          sessionId,
          at: new Date().toISOString(),
          afterTurnId: lastTurn?.id ?? 0,
        },
      },
    });
  }

  const sendMessage = async (sid, text, opts = {}) => {
    sentMessages.push({ sessionId: sid, text, opts });
    const id = addTurn(db, { session: sid, role: 'user', text });
    return { ok: true, id };
  };

  const listApprovals = async () => pendingApprovals;

  const answerApproval = async (id, payload = {}) => {
    approvalAnswers.push({ id: String(id), payload });
    pendingApprovals = pendingApprovals.filter((a) => String(a.id) !== String(id));
    return { ok: true, id: String(id) };
  };

  const generateDetail = async ({ sessionId: sid, turnId, review, targetId }) => {
    generatedDetails.push({ sessionId: sid, turnId, artifactId: review.id, rev: review.rev, targetId });
    if (failOnceTargets.has(targetId) && !failedOnce.has(targetId)) {
      failedOnce.add(targetId);
      throw new Error(`Transient evidence failure for ${targetId}`);
    }
    return evidenceMap[targetId] ?? null;
  };

  const reviewActions = createReviewActions({
    db,
    sendMessage,
    listApprovals,
    answerApproval,
    generateDetail,
  });

  const api = {
    getActivity: async () => activity,
    getQueue: async () => [],
    backgroundAgents: async () => 0,
    backgroundCommands: async () => 0,
    skills: async () => [],
    links: async () => [],
    plugins: async () => [],
    listProjects: async () => [],
    sendMessage,
    stopSession: async () => ({ ok: true }),
    stopBackgroundAgents: async () => ({ ok: true }),
    listApprovals,
    answerApproval,
    getGoalPause: async (gid) => readGoalPause(db, gid),
    answerGoalPause: async (gid, { answers = null, message = '', resumeAfter = false } = {}) => {
      const pause = readGoalPause(db, gid);
      const formatted = formatQuestionAnswers(pause?.questions ?? [], answers, message);
      await sendMessage(pause.sessionId, formatted, { author: 'human' });
      const updated = readGoalPause(db, gid);
      return { ok: true, text: formatted, resumeAfter: Boolean(resumeAfter), pause: updated };
    },
    resumeGoal: async (gid, { instructions = '', markStepDone = false } = {}) => ({
      ok: true,
      goalId: Number(gid),
      instructions,
      markStepDone: Boolean(markStepDone),
    }),
    ...(includeReviewAction ? { reviewAction: (sid, body) => reviewActions.handle(sid, body) } : {}),
  };

  const handleRoute = createRoutes({ api, db, workspace: null });

  async function requestRoute(method, path, body = undefined) {
    const url = new URL(path, 'http://localhost');
    const res = makeMockRes();
    const handled = await handleRoute({ method }, res, url, body);
    routeCalls.push({ method, path, body, status: res.status, json: res.json });
    return { handled, status: res.status, json: res.json, headers: res.headers };
  }

  async function fetchJson(path, init = {}) {
    const method = String(init.method ?? 'GET').toUpperCase();
    const body = init.body === undefined ? undefined : typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    const { handled, status, json } = await requestRoute(method, path, body);
    if (!handled) throw new Error(`Unhandled route: ${method} ${path}`);
    if (status < 200 || status >= 300) {
      const err = new Error(String(json?.error ?? `HTTP ${status}`));
      err.status = status;
      throw err;
    }
    return json;
  }

  return {
    db,
    api,
    sessionId,
    goalId,
    sentMessages,
    approvalAnswers,
    generatedDetails,
    routeCalls,
    reviewActions,
    requestRoute,
    fetchJson,
    setActivity(next) {
      activity = next;
    },
    setApprovals(next) {
      pendingApprovals = structuredClone(next);
    },
    addAssistantTurn(text) {
      return addTurn(db, { session: sessionId, role: 'assistant', text });
    },
    addUserTurn(text) {
      return addTurn(db, { session: sessionId, role: 'user', text });
    },
    close() {
      db.close();
    },
  };
}

/** Complete DOM shim for exercising openChatModal and openPauseReviewModal in Node tests. */
export function createReviewDomShim() {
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
      this.textContent = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this.autofocus = false;
      this.tabIndex = 0;
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    appendChild(child) {
      if (child.nodeType === 11) {
        for (const c of [...child.childNodes]) {
          c.parentNode = this;
          this.childNodes.push(c);
        }
      } else {
        if (child.parentNode) child.parentNode.removeChild(child);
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
    replaceChild(next, prev) {
      const idx = this.childNodes.indexOf(prev);
      if (idx < 0) return prev;
      if (next.parentNode) next.parentNode.removeChild(next);
      next.parentNode = this;
      prev.parentNode = null;
      this.childNodes[idx] = next;
      return prev;
    }
    replaceChildren(...nodes) {
      for (const old of this.childNodes) old.parentNode = null;
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      this.parentNode?.removeChild(this);
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === 'disabled') this.disabled = true;
      if (k === 'hidden') this.hidden = true;
      if (k === 'checked') this.checked = true;
      if (k === 'open') this.open = true;
      if (k === 'value') this.value = String(v);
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
      if (k === 'open') this.open = false;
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
    dispatchEvent(type, props = {}) {
      const e = {
        type,
        preventDefault() {
          e.prevented = true;
        },
        stopPropagation() {
          e.stopped = true;
        },
        target: this,
        currentTarget: this,
        ...props,
      };
      const results = [];
      for (const fn of [...(this.listeners[type] ?? [])]) {
        results.push(fn(e));
      }
      e.results = results;
      return e;
    }
    click(props = {}) {
      return this.dispatchEvent('click', props);
    }
    keydown(props = {}) {
      return this.dispatchEvent('keydown', props);
    }
    input(value) {
      if (value !== undefined) this.value = value;
      return this.dispatchEvent('input');
    }
    async toggle(open) {
      this.open = open;
      const e = this.dispatchEvent('toggle');
      await Promise.all(e.results);
      return e;
    }
  }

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
        preventDefault() {
          evt.prevented = true;
        },
        stopPropagation() {
          evt.stopped = true;
        },
        target: target ?? this.activeElement ?? this.body,
        ...props,
      };
      for (const fn of [...(this.listeners.keydown ?? [])]) fn(evt);
      return evt;
    },
    createElement: (tag) => new MockNode(1, tag.toUpperCase()),
    createTextNode: (value) => {
      const n = new MockNode(3);
      n.textContent = String(value);
      return n;
    },
    createDocumentFragment: () => new MockNode(11),
  };
  doc.body = new MockNode(1, 'BODY');
  return doc;
}

export function withDom(fn) {
  const prev = globalThis.document;
  const doc = createReviewDomShim();
  globalThis.document = doc;
  const restore = () => {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  };
  try {
    const out = fn(doc);
    if (out && typeof out.then === 'function') {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

export function findAll(root, pred, out = []) {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const child of root.childNodes ?? []) findAll(child, pred, out);
  return out;
}

export const hasClass = (node, cls) => String(node?.className ?? '').split(/\s+/).includes(cls);
export const byTag = (root, tag) => findAll(root, (n) => n.tagName === tag.toUpperCase());
export const byClass = (root, cls) => findAll(root, (n) => hasClass(n, cls));
export const textOf = (node) => {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent ?? '';
  if (node.innerHTML) return node.innerHTML;
  return (node.childNodes ?? []).map(textOf).join(' ').replace(/\s+/g, ' ').trim();
};
export const findButton = (root, label) => byTag(root, 'BUTTON').find((b) => textOf(b) === label);
export const findTargetButton = (root, targetId) =>
  findAll(root, (n) => (n.tagName === 'BUTTON' || n.getAttribute?.('role') === 'button') && n.dataset?.targetId === targetId)[0];
