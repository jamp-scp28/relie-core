/**
 * Pure inbox builder and helpers for items needing user attention:
 * pending approvals, goals needing input, and unseen finished sessions.
 */
import { needsYou } from './views/goals.mjs';
import { sessionLabel } from './views/sessions.mjs';

function oneLine(s) {
  return String(s ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
}

function timestamp(at) {
  if (typeof at === 'number') return Number.isFinite(at) ? at : Infinity;
  if (!at) return Infinity;
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? ms : Infinity;
}

function sortOldestFirst(items) {
  return items.sort((a, b) => {
    const ta = timestamp(a.at);
    const tb = timestamp(b.at);
    return ta === tb ? 0 : ta - tb;
  });
}

function approvalItem(a) {
  const id = a.id;
  const label = oneLine(a.summary || a.prompt || a.title || a.tool || id);
  const at = a.createdAt ?? a.updatedAt ?? a.at ?? null;
  return { kind: 'approval', key: `approval:${id}`, id, label, at };
}

function goalItem(g) {
  const id = g.id;
  const label = oneLine(g.shortTitle || g.title || (id != null ? `#${id}` : ''));
  const at = g.lastEventAt ?? g.updatedAt ?? g.createdAt ?? g.at ?? null;
  return { kind: 'goal', key: `goal:${id}`, id, label, at };
}

function sessionItem(s) {
  const id = s.id;
  const label = oneLine(sessionLabel(s));
  const at = s.updatedAt ?? s.createdAt ?? s.at ?? null;
  return { kind: 'session', key: `session:${id}`, id, label, at };
}

/**
 * Builds the sorted inbox list: approvals first, then goals passing `needsYou`,
 * then sessions where `isUnseen(s)` is true; oldest `at` first within each kind.
 */
export function buildInbox({ approvals = [], goals = [], sessions = [], isUnseen = () => false } = {}) {
  const unseenCheck = typeof isUnseen === 'function' ? isUnseen : () => false;

  const approvalItems = sortOldestFirst(
    (Array.isArray(approvals) ? approvals : []).filter(Boolean).map(approvalItem),
  );
  const goalItems = sortOldestFirst(
    (Array.isArray(goals) ? goals : []).filter((g) => g && needsYou(g)).map(goalItem),
  );
  const sessionItems = sortOldestFirst(
    (Array.isArray(sessions) ? sessions : []).filter((s) => s && unseenCheck(s)).map(sessionItem),
  );

  return [...approvalItems, ...goalItems, ...sessionItems];
}

/**
 * Returns the item after `lastKey`, wrapping around to the start;
 * returns the first item if `lastKey` is missing or not found, or `null` if empty.
 */
export function nextInboxItem(items, lastKey) {
  if (!Array.isArray(items) || items.length === 0) return null;
  if (lastKey == null || lastKey === '') return items[0];
  const idx = items.findIndex((item) => item?.key === lastKey);
  if (idx === -1) return items[0];
  return items[(idx + 1) % items.length];
}

/**
 * Formats a compact one-line summary of inbox items (e.g. `⚑ 2 approvals · 1 goal · 3 finished`),
 * or `''` when the inbox is empty.
 */
export function inboxSummary(items) {
  if (!Array.isArray(items) || items.length === 0) return '';
  let approvals = 0;
  let goals = 0;
  let finished = 0;
  for (const item of items) {
    if (item?.kind === 'approval') approvals += 1;
    else if (item?.kind === 'goal') goals += 1;
    else if (item?.kind === 'session') finished += 1;
  }
  const parts = [];
  if (approvals > 0) parts.push(`${approvals} ${approvals === 1 ? 'approval' : 'approvals'}`);
  if (goals > 0) parts.push(`${goals} ${goals === 1 ? 'goal' : 'goals'}`);
  if (finished > 0) parts.push(`${finished} finished`);
  return parts.length > 0 ? `⚑ ${parts.join(' · ')}` : '';
}
