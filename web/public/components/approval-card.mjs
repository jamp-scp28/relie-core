/**
 * Pending-approval card shared by the right panel and the chat modal: a readable label for the
 * tool, the agent's own description, the command/file/URL in a clamped monospace block with a
 * "Show all" toggle, any questions, and Allow / Allow for session / Deny.
 * Render-only apart from the expand toggle, which flips a class in place so polling re-renders
 * keep it (open ids are remembered for the page's lifetime).
 */

const expandedIds = new Set();

/** Lines shown before the code block is clamped; longer text gets a "Show all" toggle. */
export const CLAMP_LINES = 4;
const CLAMP_CHARS = 280;

const str = (v) => (typeof v === 'string' ? v.trim() : '');

function toolLabel(tool) {
  const name = str(tool);
  const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
  if (mcp) return { kind: 'mcp', label: `${mcp[1]} · ${mcp[2].replace(/_/g, ' ')}` };
  const lower = name.toLowerCase();
  if (['bash', 'execute', 'shell', 'run_command', 'terminal'].includes(lower)) return { kind: 'command', label: 'Run command' };
  if (['write', 'edit', 'multiedit', 'notebookedit', 'str_replace_editor', 'apply_patch'].includes(lower)) return { kind: 'file', label: 'Edit file' };
  if (lower === 'read') return { kind: 'file', label: 'Read file' };
  if (['webfetch', 'fetch', 'websearch'].includes(lower)) return { kind: 'web', label: lower === 'websearch' ? 'Web search' : 'Fetch URL' };
  if (lower === 'askuserquestion') return { kind: 'question', label: 'Question for you' };
  if (lower === 'exitplanmode') return { kind: 'plan', label: 'Approve plan' };
  return { kind: 'other', label: name || 'Approval' };
}

/**
 * Turns a raw approval into what the card shows.
 * @returns {{ kind: string, label: string, tool: string, description: string, detail: string,
 *   lines: number, clamped: boolean, questions: Array<{question: string, options: string[]}> }}
 */
export function describeApproval(a = {}) {
  const input = a.input && typeof a.input === 'object' ? a.input : {};
  const { kind, label } = toolLabel(a.tool);
  const detail =
    str(input.command) ||
    str(input.file_path) ||
    str(input.path) ||
    str(input.url) ||
    str(input.query) ||
    str(input.plan) ||
    str(a.summary) ||
    str(a.question) ||
    (Object.keys(input).length && kind !== 'question' ? JSON.stringify(input, null, 2) : '');
  // The agent's own one-liner (Bash sends `description`); skip it when it just repeats the detail.
  const description = [str(input.description), str(a.summary)].find((d) => d && d !== detail && d.length < 300) ?? '';
  const questions = (Array.isArray(a.questions) ? a.questions : Array.isArray(input.questions) ? input.questions : [])
    .map((q) => ({
      question: str(q?.question) || str(q?.header) || str(q),
      options: (Array.isArray(q?.options) ? q.options : []).map((o) => str(o?.label) || str(o)).filter(Boolean),
    }))
    .filter((q) => q.question);
  const lines = detail ? detail.split(/\r?\n/).length : 0;
  return {
    kind,
    label,
    tool: str(a.tool),
    description,
    detail,
    lines,
    clamped: lines > CLAMP_LINES || detail.length > CLAMP_CHARS,
    questions,
  };
}

function ageLabel(createdAt, now = Date.now()) {
  const t = Date.parse(createdAt ?? '');
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/**
 * @param {Function} h hyperscript helper
 * @param {object} approval `{id, sessionId, tool, input, summary, questions?, createdAt}`
 * @param {{
 *   onAnswer?: (approval: object, allow: boolean, always: boolean) => void,
 *   onOpen?: (approval: object) => void,   // opens the session chat (needed to answer questions)
 *   sessionLabel?: string,
 *   className?: string,
 *   now?: number,
 * }} [opts]
 */
export function renderApprovalCard(h, approval, { onAnswer, onOpen, sessionLabel = '', className = '', now } = {}) {
  const info = describeApproval(approval);
  const id = String(approval?.id ?? '');
  const open = expandedIds.has(id);
  const age = ageLabel(approval?.createdAt, now);

  let card = null;
  const toggle = info.clamped
    ? h(
        'button',
        {
          type: 'button',
          class: 'approval-card-toggle',
          onClick: (event) => {
            const next = !expandedIds.has(id);
            if (next) expandedIds.add(id);
            else expandedIds.delete(id);
            card?.classList?.toggle('is-expanded', next);
            if (event?.currentTarget) event.currentTarget.textContent = next ? 'Show less' : `Show all (${info.lines} lines)`;
          },
        },
        open ? 'Show less' : `Show all (${info.lines} lines)`,
      )
    : null;

  card = h(
    'div',
    {
      class: ['approval-card', `is-${info.kind}`, info.clamped ? 'is-clampable' : '', open ? 'is-expanded' : '', className],
      'data-approval-id': id,
    },
    h(
      'div',
      { class: 'approval-card-head' },
      h('span', { class: 'approval-card-label' }, `⚠ ${info.label}`),
      info.tool && info.tool !== info.label ? h('span', { class: 'approval-card-tool' }, info.tool) : null,
      age ? h('span', { class: 'approval-card-age' }, age) : null,
    ),
    sessionLabel
      ? onOpen
        ? h('button', { type: 'button', class: 'approval-card-session', title: 'Open the session chat', onClick: () => onOpen(approval) }, sessionLabel)
        : h('div', { class: 'approval-card-session' }, sessionLabel)
      : null,
    info.description ? h('div', { class: 'approval-card-desc' }, info.description) : null,
    info.detail ? h('pre', { class: 'approval-card-code', title: info.clamped ? '' : info.detail }, info.detail) : null,
    toggle,
    info.questions.length
      ? h(
          'ul',
          { class: 'approval-card-questions' },
          info.questions.map((q) =>
            h(
              'li',
              null,
              h('div', null, q.question),
              q.options.length ? h('div', { class: 'approval-card-options' }, q.options.map((o) => h('span', { class: 'chip' }, o))) : null,
            ),
          ),
        )
      : null,
    h(
      'div',
      { class: 'approval-card-actions' },
      info.kind === 'question' && onOpen
        ? h('button', { type: 'button', class: 'btn btn-small btn-primary', onClick: () => onOpen(approval) }, 'Answer in chat')
        : h('button', { type: 'button', class: 'btn btn-small btn-ok', onClick: () => onAnswer?.(approval, true, false) }, 'Allow'),
      info.kind === 'question' ? null : h('button', { type: 'button', class: 'btn btn-small', onClick: () => onAnswer?.(approval, true, true) }, 'Allow for session'),
      h('button', { type: 'button', class: 'btn btn-small btn-danger', onClick: () => onAnswer?.(approval, false, false) }, 'Deny'),
    ),
  );
  return card;
}

/** Test hook: forget which cards were expanded. */
export function resetApprovalCards() {
  expandedIds.clear();
}
