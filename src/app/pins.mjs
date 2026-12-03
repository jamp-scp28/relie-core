/**
 * Remembers the "MAIN" pinned goals (as many as you like) for the cockpit, so core work
 * stays anchored at the top and never gets buried by side chats or prod support.
 * Stored as JSON: { pins: [{ goalId, pinnedAt, lastVisitedAt }] }.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isClosed } from '../domain/goals.mjs';

export function defaultPinsPath() {
  return path.join(os.homedir(), '.relie-core', 'cockpit-pins.json');
}

function normalizeGoalId(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function load(file) {
  if (!file) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data === 'object' && Array.isArray(data.pins)) {
      const seen = new Set();
      const pins = [];
      for (const entry of data.pins) {
        const goalId = normalizeGoalId(entry?.goalId ?? entry);
        if (goalId == null || seen.has(goalId)) continue;
        seen.add(goalId);
        const nowIso = new Date().toISOString();
        pins.push({
          goalId,
          pinnedAt: typeof entry?.pinnedAt === 'string' ? entry.pinnedAt : nowIso,
          lastVisitedAt: typeof entry?.lastVisitedAt === 'string' ? entry.lastVisitedAt : nowIso,
        });
      }
      return { pins };
    }
  } catch {
    // Missing or unreadable: start empty.
  }
  return { pins: [] };
}

/**
 * Creates a pinned-goals store. With `file: null` it lives in memory only (tests, snapshots).
 */
export function createPinsStore({ file = null, now = () => Date.now() } = {}) {
  const nowIso = () => new Date(now()).toISOString();
  const state = load(file) ?? { pins: [] };

  const save = () => {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(state, null, 2));
    } catch {
      // Best effort: pinning is a UI convenience, never block the cockpit on it.
    }
  };

  const findIndex = (goalId) => {
    const id = normalizeGoalId(goalId);
    if (id == null) return -1;
    return state.pins.findIndex((p) => p.goalId === id);
  };

  return {
    list() {
      return state.pins.map((p) => ({ ...p }));
    },
    ids() {
      return state.pins.map((p) => p.goalId);
    },
    isPinned(goalId) {
      return findIndex(goalId) >= 0;
    },
    get(goalId) {
      const idx = findIndex(goalId);
      return idx >= 0 ? { ...state.pins[idx] } : null;
    },
    pin(goalId) {
      const id = normalizeGoalId(goalId);
      if (id == null) return { ok: false, reason: 'invalid' };
      if (findIndex(id) >= 0) return { ok: false, reason: 'already_pinned' };
      const ts = nowIso();
      state.pins.push({ goalId: id, pinnedAt: ts, lastVisitedAt: ts });
      save();
      return { ok: true, goalId: id };
    },
    unpin(goalId) {
      const idx = findIndex(goalId);
      if (idx < 0) return false;
      state.pins.splice(idx, 1);
      save();
      return true;
    },
    toggle(goalId) {
      const id = normalizeGoalId(goalId);
      if (id == null) return { action: 'invalid', goalId: null };
      if (findIndex(id) >= 0) {
        this.unpin(id);
        return { action: 'unpinned', goalId: id };
      }
      const res = this.pin(id);
      if (!res.ok) return { action: res.reason, goalId: id };
      return { action: 'pinned', goalId: id };
    },
    markVisited(goalId) {
      const idx = findIndex(goalId);
      if (idx < 0) return false;
      state.pins[idx].lastVisitedAt = nowIso();
      save();
      return true;
    },
    /** Drops pinned goals that have been closed (done/dropped). */
    pruneClosed(goals) {
      if (!Array.isArray(goals) || state.pins.length === 0) return false;
      const byId = new Map(goals.map((g) => [Number(g.id), g]));
      const before = state.pins.length;
      state.pins = state.pins.filter((p) => {
        const g = byId.get(p.goalId);
        return !g || !isClosed(g.status);
      });
      if (state.pins.length !== before) {
        save();
        return true;
      }
      return false;
    },
  };
}
