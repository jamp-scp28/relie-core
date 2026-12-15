/**
 * Per-lane concurrency scheduler for the background worker and lane key derivation
 * for goals (normalized session `dirs`, or `goal:<id>` when none exist).
 */

function normalizeKeys(keys) {
  if (keys == null) return [];
  if (typeof keys === 'string') return keys ? [keys] : [];
  if (typeof keys[Symbol.iterator] !== 'function') return [];
  const out = [];
  for (const key of keys) {
    if (typeof key === 'string') {
      if (key !== '') out.push(key);
    } else if (key != null) {
      out.push(String(key));
    }
  }
  return out;
}

function normalizeLimit(max) {
  if (max === undefined || max === null) return 1;
  const num = Number(max);
  if (num === Infinity) return Infinity;
  if (!Number.isFinite(num)) return 1;
  return Math.max(0, Math.floor(num));
}

function parseDirs(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeDirKey(dir) {
  if (typeof dir !== 'string') return '';
  const slashed = dir.trim().replace(/\\/g, '/').toLowerCase();
  if (!slashed) return '';
  const collapsed = slashed.replace(/^\/{3,}/, '/').replace(/([^/])\/+/g, '$1/');
  const stripped = collapsed.replace(/\/+$/, '');
  return stripped || '/';
}

/**
 * Creates a concurrency-limited lane scheduler whose active lanes are tracked by `id`
 * and mutually excluded on overlapping `keys`.
 */
export function createLaneScheduler({ max = 1 } = {}) {
  const limit = normalizeLimit(max);
  const lanes = new Map();

  function hasOverlap(candidateKeys) {
    if (candidateKeys.length === 0 || lanes.size === 0) return false;
    for (const lane of lanes.values()) {
      for (const key of candidateKeys) {
        if (lane.keys.has(key)) return true;
      }
    }
    return false;
  }

  function canStart(id, keys) {
    if (id === undefined || id === null) return false;
    if (lanes.size >= limit) return false;
    if (lanes.has(id)) return false;
    const keyList = normalizeKeys(keys);
    return !hasOverlap(keyList);
  }

  function start(id, keys, fn) {
    if (typeof fn !== 'function') return false;
    if (!canStart(id, keys)) return false;

    const lane = {
      keys: new Set(normalizeKeys(keys)),
      done: null,
    };
    lanes.set(id, lane);

    let raw;
    try {
      raw = fn();
    } catch (err) {
      raw = Promise.reject(err);
    }

    lane.done = Promise.resolve(raw)
      .finally(() => {
        if (lanes.get(id) === lane) {
          lanes.delete(id);
        }
      })
      .catch(() => {});

    return true;
  }

  function has(id) {
    return lanes.has(id);
  }

  function size() {
    return lanes.size;
  }

  function active() {
    return [...lanes.keys()];
  }

  async function settleAll(ms) {
    if (lanes.size === 0) return true;

    let timedOut = false;
    const waitAll = (async () => {
      while (lanes.size > 0 && !timedOut) {
        await Promise.all([...lanes.values()].map((lane) => lane.done));
      }
      return !timedOut;
    })();

    if (ms === undefined || ms === null || ms === Infinity) {
      return waitAll;
    }

    const timeoutMs = Number.isFinite(Number(ms)) ? Math.max(0, Number(ms)) : 0;
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(false);
      }, timeoutMs);
    });

    try {
      const settled = await Promise.race([waitAll, timeoutPromise]);
      return timedOut ? false : Boolean(settled);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  return {
    canStart,
    start,
    has,
    size,
    active,
    settleAll,
  };
}

/**
 * Returns lowercased, slash-normalized `dirs` of `goalId`'s newest session with dirs,
 * or `['goal:<id>']` when no session for that goal has dirs.
 */
export function goalLaneKeys(db, goalId) {
  if (db && goalId != null) {
    const rows = db
      .prepare(
        `SELECT dirs FROM sessions
         WHERE goal_id = ?1
         ORDER BY updated_at DESC, created_at DESC, rowid DESC`,
      )
      .all(goalId);

    for (const row of rows) {
      const dirs = parseDirs(row?.dirs);
      const keys = [];
      const seen = new Set();
      for (const dir of dirs) {
        const key = normalizeDirKey(dir);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        keys.push(key);
      }
      if (keys.length > 0) return keys;
    }
  }
  return [`goal:${goalId}`];
}
