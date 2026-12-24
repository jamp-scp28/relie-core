/**
 * Pure domain rules for goal PRs: ticket extraction, canonical PR/stack resolution,
 * open-PR gating, signal sync, and visibility.
 */

const TICKET_RE = /\b([A-Z]{2,10}-\d+)\b/;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function int(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/**
 * Extracts a ticket key like `ABC-123` from free text, or `''` when none is found.
 * @param {unknown} text
 * @returns {string}
 */
export function ticketFromText(text) {
  if (typeof text !== 'string') return '';
  const match = TICKET_RE.exec(text);
  return match ? match[1] : '';
}

/**
 * PRs that are still relevant (everything except superseded layers).
 * @param {unknown} prs
 * @returns {Array<Record<string, unknown>>}
 */
export function visiblePrs(prs) {
  return (Array.isArray(prs) ? prs : []).filter(
    (p) => p && typeof p === 'object' && !Array.isArray(p) && p.state !== 'superseded',
  );
}

function isStackGroup(members) {
  return members.length > 1 || members.some((m) => int(m.layerCount, 1) > 1);
}

/**
 * Resolves the canonical PR representation for a goal:
 * - `{ kind: 'single', pr }` when one PR remains, or
 * - `{ kind: 'stack', stackKey, layers }` with `layers` ordered by `layerIndex`
 *   when the visible PRs form a stacked set.
 * Returns `null` when there are no visible PRs.
 * @param {unknown} prs
 * @returns {{ kind: 'single', pr: Record<string, unknown> }
 *   | { kind: 'stack', stackKey: string, layers: Array<Record<string, unknown>> }
 *   | null}
 */
export function canonicalPrFor(prs) {
  const list = visiblePrs(prs);
  if (list.length === 0) return null;

  const groups = new Map();
  for (const pr of list) {
    const key = text(pr.stackKey);
    // Only a non-empty stack key can form a stack; unrelated PRs (empty key) stay singles.
    if (key) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(pr);
    }
  }

  let stackKey = null;
  let stackMembers = [];
  for (const [key, members] of groups) {
    if (isStackGroup(members) && members.length >= stackMembers.length) {
      stackKey = key;
      stackMembers = members;
    }
  }

  if (stackMembers.length > 0) {
    const layers = [...stackMembers].sort(
      (a, b) => int(a.layerIndex, 0) - int(b.layerIndex, 0) || int(a.number, 0) - int(b.number, 0),
    );
    return { kind: 'stack', stackKey, layers };
  }

  const single = [...list].sort((a, b) => int(b.number, 0) - int(a.number, 0))[0];
  return { kind: 'single', pr: single };
}

/**
 * Decides whether a new PR may be opened for `{ repo, ticket, branch, stackKey }`.
 * Allowed only when nothing is open for the same repo/ticket, or when the request is
 * another (not-yet-open) layer of the same open stack.
 * @param {unknown} prs
 * @param {{ repo?: unknown, ticket?: unknown, branch?: unknown, stackKey?: unknown }} [opts]
 * @returns {{ allowed: boolean, existing: ReturnType<typeof canonicalPrFor> }}
 */
export function mayOpenPr(prs, { repo = '', ticket = '', branch = '', stackKey = '' } = {}) {
  const cleanRepo = text(repo);
  const cleanTicket = text(ticket);
  const cleanBranch = text(branch);
  const cleanStackKey = text(stackKey);

  const open = (Array.isArray(prs) ? prs : []).filter(
    (p) => p && typeof p === 'object' && !Array.isArray(p) && p.state === 'open',
  );

  const sameTicket = open.filter((p) => {
    if (cleanRepo && text(p.repo) !== cleanRepo) return false;
    if (cleanTicket && text(p.ticket) !== cleanTicket) return false;
    return true;
  });

  if (sameTicket.length === 0) {
    return { allowed: true, existing: null };
  }

  if (cleanStackKey) {
    const sameStack = sameTicket.filter((p) => text(p.stackKey) === cleanStackKey);
    if (sameStack.length > 0) {
      const branchTaken = sameStack.some((p) => text(p.branch) === cleanBranch);
      return { allowed: !branchTaken, existing: canonicalPrFor(sameTicket) };
    }
    return { allowed: false, existing: canonicalPrFor(sameTicket) };
  }

  return { allowed: false, existing: canonicalPrFor(sameTicket) };
}

function signalState(raw) {
  const state = text(raw?.state).toLowerCase();
  const mergeCommit = text(raw?.mergeCommit ?? raw?.merge_commit);
  if (state === 'merged' || raw?.merged === true || mergeCommit) return 'merged';
  if (raw?.closed === true) return 'superseded';
  if (state === 'open' || state === '' || state === 'created') return 'open';
  // closed / canceled / declined / superseded without a merge commit -> superseded.
  return 'superseded';
}

function normalizeSignalPr(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const repo = text(raw.repo);
  const branch = text(raw.branch);
  if (!repo && !branch) return null;

  const number = Number(raw.number);
  return {
    repo,
    ticket: text(raw.ticket),
    branch,
    base: text(raw.base),
    number: Number.isFinite(number) ? number : null,
    url: text(raw.url),
    stackKey: text(raw.stackKey ?? raw.stack_key),
    layerIndex: int(raw.layerIndex ?? raw.layer_index, 0),
    layerCount: int(raw.layerCount ?? raw.layer_count, 1),
    layerName: text(raw.layerName ?? raw.layer_name),
    state: signalState(raw),
    supersededBy: text(raw.supersededBy ?? raw.superseded_by),
    headSha: text(raw.headSha ?? raw.head_sha),
    mergeCommit: text(raw.mergeCommit ?? raw.merge_commit),
  };
}

/**
 * Normalizes `<goal-signal>` PR entries into the `goal_prs` row shape, translating the
 * provider state: `merged` (or any entry with a merge commit) -> `merged`, `open` -> `open`,
 * and any closed-but-not-merged state -> `superseded`.
 * @param {unknown} prs
 * @returns {Array<Record<string, unknown>>}
 */
export function syncFromSignalPrs(prs) {
  if (!Array.isArray(prs)) return [];
  return prs.map(normalizeSignalPr).filter(Boolean);
}
