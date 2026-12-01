/**
 * Remembers which sessions the user has looked at in the cockpit, so sessions that finished
 * since the last visit can be highlighted. Stored as JSON: { since, seen: { [id]: iso } }.
 * `since` is when tracking started: older activity counts as already seen.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_ENTRIES = 2000;

export function defaultSeenPath() {
  return path.join(os.homedir(), '.relie-core', 'cockpit-seen.json');
}

function load(file, nowIso) {
  if (!file) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data === 'object' && typeof data.since === 'string') {
      return { since: data.since, seen: data.seen && typeof data.seen === 'object' ? data.seen : {} };
    }
  } catch {
    // Missing or unreadable: start tracking from now.
  }
  return { since: nowIso, seen: {} };
}

/**
 * Creates a seen store. With `file: null` it lives in memory only (tests, snapshots).
 * `now` returns epoch ms.
 */
export function createSeenStore({ file = null, now = () => Date.now() } = {}) {
  const nowIso = () => new Date(now()).toISOString();
  const state = load(file, nowIso()) ?? { since: nowIso(), seen: {} };
  let fresh = file ? !fs.existsSync(file) : false;

  const save = () => {
    if (!file) return;
    try {
      const ids = Object.keys(state.seen);
      if (ids.length > MAX_ENTRIES) {
        ids
          .sort((a, b) => Date.parse(state.seen[a]) - Date.parse(state.seen[b]))
          .slice(0, ids.length - MAX_ENTRIES)
          .forEach((id) => delete state.seen[id]);
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(state));
      fresh = false;
    } catch {
      // Best effort: highlighting is a convenience, never block the cockpit on it.
    }
  };
  if (fresh) save();

  return {
    /** True when the session finished (not running, not closed) after the user last opened it. */
    isUnseen(session) {
      if (!session?.id || session.status === 'running' || session.status === 'closed') return false;
      const updated = Date.parse(session.updatedAt ?? '');
      if (!Number.isFinite(updated)) return false;
      const seenAt = Date.parse(state.seen[session.id] ?? state.since);
      return updated > seenAt;
    },
    /** Marks the session as seen up to now (or its last update, whichever is later). */
    markSeen(session) {
      if (!session?.id) return;
      const updated = Date.parse(session.updatedAt ?? '');
      const at = Math.max(now(), Number.isFinite(updated) ? updated : 0);
      state.seen[session.id] = new Date(at).toISOString();
      save();
    },
  };
}
